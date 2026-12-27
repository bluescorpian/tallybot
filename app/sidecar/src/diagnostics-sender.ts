/**
 * Sending diagnostics to the developer, for an operator who turned it on or pressed Send now.
 *
 * The promises it keeps, whatever else changes:
 *  - Off until turned on, and turning it off stops everything at once, an upload in flight included.
 *  - It never affects a show. A failure is this module's {@link DiagnosticsState} and a log line,
 *    never a fault on the board, and no method here throws or rejects.
 *
 * While it is on, what is new goes every {@link EVERY_MS}, a show included: a PC that is put to sleep or
 * switched off with everything still connected gives no later moment to send in. The last piece of such
 * a session goes shortly after the next launch or wake.
 *
 * Policy, upload and the setting's own file; what a report holds is `diagnostics-report.ts`. Time
 * within a run is counted in ticks, so neither a clock change nor a PC that slept can bring a send
 * forward; the wall clock only dates reports and the last send.
 */

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { release, type as osType, version as osVersion } from "node:os";
import { dirname, join } from "node:path";

import { writeFileAtomically } from "./atomic-write.ts";
import { OWN_LINE, buildReport, collectLogs, hasNews, readState } from "./diagnostics-report.ts";
import { describeError } from "./faults.ts";
import type { DiagnosticsActivity, DiagnosticsState } from "./ipc.ts";

const MINUTE_MS = 60_000;
/** The wait between automatic sends, and before looking again when the logs hold nothing new. */
const EVERY_MS = 15 * MINUTE_MS;
/** The wait after a launch or a wake: the network, and the lights, come first. */
const SETTLE_MS = MINUTE_MS;
/** The wait after the service turned a report down for good: the next may do no better. */
const REFUSED_MS = 6 * 60 * MINUTE_MS;
/** Waits before the retries of a failed automatic send; the last repeats. */
const RETRY_MS = [5, 10, 20, 40, 60].map((minutes) => minutes * MINUTE_MS);
/** A report ends this long before now: lines newer than that may still be on their way to disk. */
const UNSETTLED_MS = 1000;
/** The service's limits (its wire contract). */
const MAX_BODY_BYTES = 5_000_000;
const REQUEST_TIMEOUT_MS = MINUTE_MS;
const MAX_RETRY_AFTER_MS = 24 * 60 * MINUTE_MS;

const FILE_NAME = "diagnostics.json";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

type Trigger = "automatic" | "manual";

export interface DiagnosticsSenderDeps {
  /** Where reports are POSTed. */
  endpoint: string;
  /** The state file; the logs and this feature's `diagnostics.json` are beside it. */
  stateFile: string;
  appVersion: string;
  log: (message: string) => void;
  /** Overrides for tests: the wall clock, the network and the filesystem. */
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  readText?: (path: string) => Promise<string>;
  writeText?: (path: string, text: string) => Promise<void>;
  collectLogs?: typeof collectLogs;
}

/** What `diagnostics.json` holds. */
interface Saved {
  enabled: boolean;
  /** The random id reports carry, made when the operator first turns this on or sends. */
  installId: string | null;
  /** How far the logs have been sent, in epoch ms: the end of the last report that arrived. */
  lastSentAt: number | null;
}

/** One send, from reading the logs to the service's reply. */
interface Run {
  /** Becomes "manual" when Send now is pressed during an automatic one. */
  trigger: Trigger;
  /** The logs held something to send and it is on its way. */
  uploading: boolean;
  readonly abort: AbortController;
}

/** An upload the service or the network turned down; `message` finishes "Couldn't send: …". */
class SendError extends Error {
  /** Whether the same report may do better later. */
  readonly retriable: boolean;
  /** The wait the service asked for, if any. */
  readonly retryAfterMs: number;
  constructor(message: string, options: { retriable: boolean; retryAfterMs?: number }) {
    super(message);
    this.retriable = options.retriable;
    this.retryAfterMs = options.retryAfterMs ?? 0;
  }
}

// Typed events (the interface merges with the class and is erased at build).
export interface DiagnosticsSender {
  on(event: "change", listener: () => void): this;
  emit(event: "change"): boolean;
}

export class DiagnosticsSender extends EventEmitter {
  readonly #deps: DiagnosticsSenderDeps;
  readonly #now: () => number;
  readonly #saved: Saved;
  /** Serialises writes of the file, which share a temp file. Never rejects. */
  #writes: Promise<void> = Promise.resolve();
  readonly #firmware = new Map<string, string>();

  #stopped = false;
  /** What is left of the wait before the next automatic attempt. */
  #waitMs = SETTLE_MS;
  #failures = 0;
  /** The current wait is the service's doing, so a wake doesn't shorten it. */
  #heldOff = false;
  #run: Run | null = null;
  #failure: { reason: string; retrying: boolean } | null = null;

  private constructor(deps: DiagnosticsSenderDeps, saved: Saved) {
    super();
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#saved = saved;
  }

  /** Load the setting. A missing or unreadable file means off: consent is never assumed. */
  static async load(deps: DiagnosticsSenderDeps): Promise<DiagnosticsSender> {
    let raw: Partial<Record<"enabled" | "installId" | "lastSentAt", unknown>> = {};
    try {
      const parsed: unknown = JSON.parse(await (deps.readText ?? readUtf8)(settingsPath(deps)));
      if (typeof parsed === "object" && parsed !== null) raw = parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        deps.log(`${OWN_LINE}couldn't read ${FILE_NAME}, so sending is off: ${describeError(err)}`);
      }
    }
    const sent = typeof raw.lastSentAt === "string" ? Date.parse(raw.lastSentAt) : NaN;
    return new DiagnosticsSender(deps, {
      enabled: raw.enabled === true,
      installId: typeof raw.installId === "string" && UUID.test(raw.installId) ? raw.installId : null,
      lastSentAt: Number.isNaN(sent) ? null : sent,
    });
  }

  get state(): DiagnosticsState {
    const { enabled, installId, lastSentAt } = this.#saved;
    return { enabled, installId, lastSentAt: isoOrNull(lastSentAt), activity: this.#activity() };
  }

  #activity(): DiagnosticsActivity {
    if (this.#run && (this.#run.uploading || this.#run.trigger === "manual")) return { kind: "sending" };
    if (!this.#failure) return { kind: "idle" };
    const { reason, retrying } = this.#failure;
    return { kind: "failed", reason, retryAt: retrying ? isoOrNull(this.#now() + this.#waitMs) : null };
  }

  // ── What the operator does ─────────────────────────────────────────────────────

  setEnabled(enabled: boolean): void {
    if (this.#stopped || enabled === this.#saved.enabled) return;
    this.#saved.enabled = enabled;
    this.#failures = 0;
    this.#failure = null;
    if (enabled) {
      this.#saved.installId ??= randomUUID();
      this.#waitMs = 0;
    } else {
      this.#cancel();
    }
    this.#deps.log(`${OWN_LINE}sending turned ${enabled ? "on" : "off"}`);
    this.#save();
    this.emit("change");
  }

  /** Send once, now, whether or not automatic sending is on. */
  sendNow(): void {
    if (this.#stopped) return;
    if (this.#run) {
      this.#run.trigger = "manual";
    } else {
      this.#failure = null;
      if (this.#saved.installId === null) {
        this.#saved.installId = randomUUID();
        this.#save();
      }
      void this.#send("manual");
    }
    this.emit("change");
  }

  // ── What the orchestrator reports ──────────────────────────────────────────────

  noteFirmware(mac: string, version: string): void {
    this.#firmware.set(mac, version);
  }

  /** The PC slept: what was logged before it goes soon, but not before the network is back. */
  pcSlept(): void {
    this.#waitMs = this.#heldOff ? Math.max(this.#waitMs, SETTLE_MS) : SETTLE_MS;
    if (this.#failure) this.emit("change"); // its retry time moved
  }

  tick(elapsedMs: number): void {
    if (this.#stopped) return;
    this.#waitMs = Math.max(0, this.#waitMs - elapsedMs);
    if (this.#saved.enabled && !this.#run && this.#waitMs === 0) void this.#send("automatic");
  }

  /** Stop for good, and wait for the setting to be on disk. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#cancel();
    await this.#writes;
  }

  // ── Sending ────────────────────────────────────────────────────────────────────

  /** The last send, or null for one dated in the future: the clock was wrong then or is now. */
  #lastSentAt(): number | null {
    const last = this.#saved.lastSentAt;
    return last !== null && last <= this.#now() ? last : null;
  }

  /** Abandon the send in progress, if any. */
  #cancel(): void {
    const run = this.#run;
    this.#run = null;
    run?.abort.abort();
  }

  /** One send. Never rejects; once cancelled ({@link #cancel}) it changes nothing more. */
  async #send(trigger: Trigger): Promise<void> {
    const run: Run = { trigger, uploading: false, abort: new AbortController() };
    this.#run = run;
    const cancelled = (): boolean => this.#run !== run;
    const { signal } = run.abort;
    try {
      const after = this.#lastSentAt();
      const until = this.#now() - UNSETTLED_MS;
      const collect = this.#deps.collectLogs ?? collectLogs;
      const logs = await collect(dirname(this.#deps.stateFile), { after, until }, signal);
      if (cancelled()) return;
      if (run.trigger === "automatic" && !hasNews(logs)) {
        this.#run = null;
        this.#waitMs = EVERY_MS;
        this.#heldOff = false;
        if (this.#failure) this.emit("change"); // its retry time moved
        return;
      }
      run.uploading = true;
      this.#failure = null;
      this.emit("change");

      const state = await readState(this.#deps.stateFile);
      const install = (this.#saved.installId ??= randomUUID());
      const body = await buildReport(
        {
          format: 1,
          install,
          sentAt: new Date(this.#now()).toISOString(),
          trigger: run.trigger,
          app: this.#deps.appVersion,
          os: describeOs(),
          firmware: Object.fromEntries(this.#firmware),
          from: isoOrNull(after),
          to: new Date(until).toISOString(),
          state,
        },
        logs,
        MAX_BODY_BYTES,
        signal,
      );
      if (cancelled()) return;
      const id = await this.#upload(body, install, signal);
      if (cancelled()) return;

      this.#run = null;
      this.#failures = 0;
      this.#waitMs = EVERY_MS;
      this.#heldOff = false;
      this.#saved.lastSentAt = until;
      this.#deps.log(`${OWN_LINE}sent report ${id} (${run.trigger}, ${Math.ceil(body.length / 1000)} kB)`);
      this.#save();
      this.emit("change");
    } catch (err) {
      if (cancelled()) return;
      this.#run = null;
      this.#failed(run.trigger, err);
      this.emit("change");
    }
  }

  #failed(trigger: Trigger, err: unknown): void {
    // Anything but the upload being turned down is this PC's: a file that can't be read, say.
    const failure = err instanceof SendError ? err : new SendError(describeError(err), { retriable: true });
    const backoff = RETRY_MS[Math.min(this.#failures, RETRY_MS.length - 1)]!;
    this.#failures++;
    this.#heldOff = !failure.retriable || failure.retryAfterMs > 0;
    this.#waitMs = failure.retriable ? Math.max(backoff, failure.retryAfterMs) : REFUSED_MS;
    this.#failure = {
      reason: `Couldn't send: ${failure.message}.`,
      retrying: this.#saved.enabled,
    };
    this.#deps.log(`${OWN_LINE}the ${trigger} send failed: ${failure.message}`);
  }

  /** POST one report and return the id the service gave it; throws a {@link SendError} otherwise. */
  async #upload(body: Buffer, install: string, signal: AbortSignal): Promise<string> {
    let response: Response;
    let id: string | null = null;
    try {
      response = await (this.#deps.fetch ?? globalThis.fetch)(this.#deps.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/gzip",
          "X-TallyBot-Install": install,
          "X-TallyBot-Version": this.#deps.appVersion,
        },
        body, // a Buffer has a known length, so fetch sends Content-Length, not chunks
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      if (response.status === 201) {
        id = reportId(await response.text());
      } else {
        await response.body?.cancel();
      }
    } catch (err) {
      throw new SendError(describeNetworkError(err), { retriable: true });
    }
    if (id === null) throw rejection(response, this.#now());
    return id;
  }

  // ── Persistence ────────────────────────────────────────────────────────────────

  /** Queue a write of the setting. A failed one is told here, not as a fault on the board. */
  #save(): void {
    const { enabled, installId, lastSentAt } = this.#saved;
    const text = `${JSON.stringify({ enabled, installId, lastSentAt: isoOrNull(lastSentAt) }, null, 2)}\n`;
    this.#writes = this.#writes
      .then(() => (this.#deps.writeText ?? writeFileAtomically)(settingsPath(this.#deps), text))
      .catch((err: unknown) => {
        this.#deps.log(`${OWN_LINE}couldn't save ${FILE_NAME}: ${describeError(err)}`);
        if (this.#stopped) return;
        this.#failure = {
          reason: `Couldn't save this setting (${describeError(err)}). It applies for now, but may be back to what it was after a restart.`,
          retrying: false,
        };
        this.emit("change");
      });
  }
}

function settingsPath(deps: DiagnosticsSenderDeps): string {
  return join(dirname(deps.stateFile), FILE_NAME);
}

function readUtf8(path: string): Promise<string> {
  return readFile(path, "utf8");
}

function isoOrNull(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/** E.g. `Windows 11 Pro 10.0.26100` or `Linux 6.18.7`. Elsewhere `os.version()` is a build stamp. */
function describeOs(): string {
  return `${process.platform === "win32" ? osVersion() : osType()} ${release()}`;
}

/** The id in a 201's `{"id": …}`, or null when the body isn't that. */
function reportId(body: string): string | null {
  try {
    const reply = JSON.parse(body) as { id?: unknown } | null;
    return typeof reply?.id === "string" ? reply.id.slice(0, 64) : null;
  } catch {
    return null;
  }
}

/** What a reply other than a proper 201 means. */
function rejection(response: Response, now: number): SendError {
  const { status } = response;
  if (status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), now);
    return new SendError("the server has had too many reports from here for now", { retriable: true, retryAfterMs });
  }
  if (status === 413) return new SendError("the server says the report is too large", { retriable: false });
  if (status >= 500) return new SendError(`the server has a problem (${status})`, { retriable: true });
  if (status >= 400 && status !== 408) {
    return new SendError(`the server refused the report (${status})`, { retriable: false });
  }
  // A redirect or a page where an id should be: a hotspot's sign-in page, most likely.
  return new SendError(`something other than TallyBot's server answered (${status})`, { retriable: true });
}

/**
 * A Retry-After header (seconds, or an HTTP date) as a wait in ms; 0 when absent or unreadable, and
 * never over a day: whatever answered may have sent nonsense, and a huge wait isn't a valid date.
 */
function parseRetryAfter(value: string | null, now: number): number {
  if (value === null) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return ms > 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : 0;
}

function describeNetworkError(err: unknown): string {
  if ((err as Error).name === "TimeoutError") return `the server took longer than ${REQUEST_TIMEOUT_MS / 1000} s to answer`;
  // fetch reports every connection failure as "fetch failed", with the reason in its cause.
  const cause = (err as Error).cause ?? err;
  const code = (cause as NodeJS.ErrnoException).code ?? describeError(cause);
  return `the server can't be reached (${code}). Check this PC's internet connection`;
}
