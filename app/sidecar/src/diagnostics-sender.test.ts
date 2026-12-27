/**
 * The promises the sender makes to the operator. No test reaches the real service: `fetch` is a
 * {@link FakeService}, or the real one pointed at a server on this machine.
 */

import { type TestContext, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import type { LogText, LogWindow } from "./diagnostics-report.ts";
import { DiagnosticsSender, type DiagnosticsSenderDeps } from "./diagnostics-sender.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 9, 26, 17);
const INSTALL = "01234567-89ab-4cde-8f01-23456789abcd";

interface Report {
  trigger: string;
  sentAt: string;
  from: string | null;
  to: string;
  install: string;
  firmware: Record<string, string>;
  files: Array<{ name: string; text: string }>;
}

/** Stands in for the service: records each upload and answers with `reply`, or hangs until aborted. */
class FakeService {
  readonly uploads: Array<{ report: Report; signal: AbortSignal }> = [];
  reply: () => Response = () => Response.json({ id: "r1" }, { status: 201 });
  hang = false;
  readonly fetch: typeof globalThis.fetch = (_url, init) => {
    const signal = init!.signal!;
    this.uploads.push({ report: JSON.parse(gunzipSync(init!.body as Buffer).toString("utf8")) as Report, signal });
    if (!this.hang) return Promise.resolve().then(this.reply);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason as Error));
    });
  };
}

interface Rig {
  sender: DiagnosticsSender;
  service: FakeService;
  /** The window of each reading of the logs: a send begins with one, in the tick that lets it go. */
  reads: LogWindow[];
  /** What a reading finds. */
  logs: LogText[];
  /** What `diagnostics.json` holds. */
  file: { text: string | null };
  logged: string[];
  /** Pass this much time, a second at a time as the app's watch does. */
  pass(ms: number): void;
  /** Wait for a send that began to end, whether it went or failed. */
  settled(): Promise<void>;
}

const NEWS: LogText = { name: "sidecar.log", entries: [{ time: START, text: "2026-10-26T17:00:00Z a light dropped\n" }] };

async function rig(file: string | null, overrides: Partial<DiagnosticsSenderDeps> = {}): Promise<Rig> {
  const service = new FakeService();
  const reads: LogWindow[] = [];
  const logged: string[] = [];
  const saved = { text: file };
  const logs = [NEWS];
  let now = START;
  const sender = await DiagnosticsSender.load({
    endpoint: "http://service.invalid/v1/reports",
    stateFile: join(tmpdir(), "tallybot-no-such-dir", "state.json"),
    appVersion: "1.4.0",
    log: (message) => logged.push(message),
    now: () => now,
    fetch: service.fetch,
    readText: () =>
      saved.text === null
        ? Promise.reject(Object.assign(new Error("no such file"), { code: "ENOENT" }))
        : Promise.resolve(saved.text),
    writeText: (_path, text) => {
      saved.text = text;
      return Promise.resolve();
    },
    collectLogs: (_dir, window) => {
      reads.push(window);
      return Promise.resolve([...logs]);
    },
    ...overrides,
  });
  return {
    sender,
    service,
    reads,
    logs,
    file: saved,
    logged,
    pass: (ms) => {
      for (let left = ms; left > 0; left -= SECOND) {
        now += SECOND;
        sender.tick(SECOND);
      }
    },
    settled: () => until("the send to end", () => sender.state.activity.kind !== "sending"),
  };
}

const ON = JSON.stringify({ enabled: true, installId: INSTALL, lastSentAt: null });

async function until(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  // A few turns first: what is awaited may not have begun to change the state yet.
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const uploading = (r: Rig, count = 1): Promise<void> => until("an upload", () => r.service.uploads.length === count);

/** Assert that nothing leaves, however long the app stays open. */
async function assertSilent(r: Rig): Promise<void> {
  const reads = r.reads.length;
  const uploads = r.service.uploads.length;
  r.pass(24 * HOUR);
  await r.settled();
  assert.equal(r.reads.length, reads, "no send began");
  assert.equal(r.service.uploads.length, uploads, "nothing was uploaded");
}

// ── Consent ──────────────────────────────────────────────────────────────────

for (const [what, file] of [
  ["missing", null],
  ["cut short", '{"enabled": true, "inst'],
  ["empty", ""],
  ["not an object", "null"],
  ["not plainly on", '{"enabled": "true"}'],
] as const) {
  test(`a settings file that is ${what} means off, and nothing is sent`, async () => {
    const r = await rig(file);
    assert.equal(r.sender.state.enabled, false);
    await assertSilent(r);
  });
}

test("turning it on lasts across a restart, under the same random id", async () => {
  const r = await rig(null);
  r.sender.setEnabled(true);
  await r.sender.stop();
  const { installId } = r.sender.state;
  assert.match(installId ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

  const again = await rig(r.file.text);
  assert.equal(again.sender.state.enabled, true);
  assert.equal(again.sender.state.installId, installId);
});

test("turning it off cancels the upload in flight, and nothing goes after it", async () => {
  const r = await rig(ON);
  r.service.hang = true;
  r.pass(MINUTE);
  await uploading(r);

  r.sender.setEnabled(false);
  assert.equal(r.service.uploads[0]!.signal.aborted, true);
  assert.deepEqual(r.sender.state, { enabled: false, installId: INSTALL, lastSentAt: null, activity: { kind: "idle" } });
  await assertSilent(r);
  assert.equal((JSON.parse(r.file.text!) as { enabled: boolean }).enabled, false);
});

test("turning it off while the logs are still being read stops the send before it uploads", async () => {
  let finishReading = (): void => {};
  const r = await rig(ON, {
    collectLogs: () => new Promise((resolve) => (finishReading = () => resolve([NEWS]))),
  });
  r.pass(MINUTE);
  r.sender.setEnabled(false);
  finishReading();
  await until("the send to wind up", () => true);
  // Long enough for the report to be built and handed over, were it still going.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(r.service.uploads.length, 0);
});

// ── What goes, and how often ─────────────────────────────────────────────────

test("Send now with sending off sends one report at once, and doesn't turn it on", async () => {
  const r = await rig(null);
  r.sender.noteFirmware("aa:bb:cc:dd:ee:01", "1.3.0");
  r.sender.sendNow();
  assert.deepEqual(r.sender.state.activity, { kind: "sending" });
  await r.settled();

  const { report } = r.service.uploads[0]!;
  assert.equal(report.trigger, "manual");
  assert.equal(report.from, null);
  assert.equal(report.install, r.sender.state.installId);
  assert.deepEqual(report.firmware, { "aa:bb:cc:dd:ee:01": "1.3.0" });
  assert.deepEqual(report.files, [{ name: "sidecar.log", text: NEWS.entries[0]!.text }]);
  assert.equal(r.sender.state.enabled, false);
  assert.equal(r.sender.state.lastSentAt, report.to);
  await assertSilent(r);
});

test("automatic sends go a minute after launch, then every 15 minutes, each starting where the last ended", async () => {
  const lastSentAt = new Date(START - MINUTE).toISOString();
  const r = await rig(JSON.stringify({ enabled: true, installId: INSTALL, lastSentAt }));
  let from = lastSentAt;
  for (const [i, wait] of [MINUTE, 15 * MINUTE, 15 * MINUTE].entries()) {
    r.pass(wait - SECOND);
    assert.equal(r.reads.length, i, "not before its time");
    r.pass(SECOND);
    await uploading(r, i + 1);
    await r.settled();
    const { report } = r.service.uploads[i]!;
    assert.equal(report.trigger, "automatic");
    assert.equal(report.from, from);
    assert.equal(r.sender.state.lastSentAt, report.to);
    from = report.to;
  }
});

test("turning it on sends at the next tick", async () => {
  const r = await rig(null);
  r.sender.setEnabled(true);
  r.pass(SECOND);
  await uploading(r);
  assert.equal(r.service.uploads[0]!.report.trigger, "automatic");
});

test("a PC that wakes sends a minute later, not when the 15 minutes are up", async () => {
  const r = await rig(ON);
  r.pass(MINUTE);
  await uploading(r);
  await r.settled();

  r.pass(5 * MINUTE);
  r.sender.pcSlept();
  r.pass(MINUTE - SECOND);
  assert.equal(r.reads.length, 1);
  r.pass(SECOND);
  await uploading(r, 2);
});

test("no automatic report is sent for the sender's own log lines alone, only once something else is logged", async () => {
  const r = await rig(ON);
  r.logs.splice(0, 1, {
    name: "shell.log",
    entries: [{ time: START, text: "2026-10-26T17:00:00Z [sidecar] [diagnostics] sent report r0\n" }],
  });
  r.pass(MINUTE);
  await until("the logs to be looked at", () => r.reads.length === 1);

  r.logs.push(NEWS);
  r.pass(15 * MINUTE - SECOND);
  assert.equal(r.reads.length, 1, "it looks again only after 15 minutes");
  r.pass(SECOND);
  await uploading(r);
  // The first upload of all is the one with the news.
  assert.ok(r.service.uploads[0]!.report.files.some(({ name }) => name === NEWS.name));
});

// ── Failures ─────────────────────────────────────────────────────────────────

test("a failed automatic send is retried with growing waits up to an hour, then recovers", async () => {
  const r = await rig(ON);
  r.service.reply = () => new Response("", { status: 503 });
  r.pass(MINUTE);
  for (const [i, minutes] of [5, 10, 20, 40, 60, 60].entries()) {
    await uploading(r, i + 1);
    await r.settled();
    const { activity } = r.sender.state;
    assert.ok(activity.kind === "failed" && activity.retryAt !== null, "the operator is told of the retry");
    const { sentAt } = r.service.uploads[i]!.report;
    assert.equal(Date.parse(activity.retryAt) - Date.parse(sentAt), minutes * MINUTE);
    r.pass(minutes * MINUTE - SECOND);
    assert.equal(r.reads.length, i + 1, `no retry before ${minutes} min`);
    if (i === 5) r.service.reply = () => Response.json({ id: "r1" }, { status: 201 });
    r.pass(SECOND);
  }
  await uploading(r, 7);
  await r.settled();
  assert.deepEqual(r.sender.state.activity, { kind: "idle" });
  assert.notEqual(r.sender.state.lastSentAt, null);
});

test("a 429's Retry-After is respected", async () => {
  const r = await rig(ON);
  r.service.reply = () => new Response("", { status: 429, headers: { "Retry-After": "7200" } });
  r.pass(MINUTE);
  await uploading(r);
  await r.settled();
  r.pass(2 * HOUR - SECOND);
  assert.equal(r.reads.length, 1);
  r.pass(SECOND);
  assert.equal(r.reads.length, 2);
});

test("a Retry-After too long to be a date is a wait of a day", async () => {
  const r = await rig(ON);
  r.service.reply = () => new Response("", { status: 429, headers: { "Retry-After": "9".repeat(17) } });
  r.pass(MINUTE);
  await uploading(r);
  await until("the failure to be logged", () => r.logged.some((line) => line.includes("send failed")));
  assert.doesNotThrow(() => r.sender.state);
  r.pass(24 * HOUR - SECOND);
  assert.equal(r.reads.length, 1);
  r.pass(SECOND);
  assert.equal(r.reads.length, 2);
});

test("a report the service refuses is next tried 6 hours later", async () => {
  const r = await rig(ON);
  r.service.reply = () => new Response("", { status: 400 });
  r.pass(MINUTE);
  await uploading(r);
  await r.settled();
  const { activity } = r.sender.state;
  assert.ok(activity.kind === "failed" && activity.retryAt !== null);
  r.pass(6 * HOUR - SECOND);
  assert.equal(r.reads.length, 1);
  r.pass(SECOND);
  assert.equal(r.reads.length, 2);
});

for (const [what, reply, wait] of [
  ["cuts short the wait after an ordinary failure", () => new Response("", { status: 503 }), MINUTE],
  [
    "doesn't shorten a Retry-After",
    () => new Response("", { status: 429, headers: { "Retry-After": "7200" } }),
    2 * HOUR,
  ],
  ["doesn't shorten the wait after a refusal", () => new Response("", { status: 400 }), 6 * HOUR],
] as const) {
  test(`a wake ${what}, and the retry time shown is the real one`, async () => {
    const r = await rig(ON);
    r.service.reply = reply;
    r.pass(MINUTE);
    await uploading(r);
    await r.settled();

    let shown = r.sender.state.activity;
    r.sender.on("change", () => (shown = r.sender.state.activity));
    r.sender.pcSlept();
    const { sentAt } = r.service.uploads[0]!.report;
    assert.ok(shown.kind === "failed" && shown.retryAt !== null);
    assert.equal(Date.parse(shown.retryAt) - Date.parse(sentAt), wait);
    r.pass(wait - SECOND);
    assert.equal(r.reads.length, 1);
    r.pass(SECOND);
    assert.equal(r.reads.length, 2);
  });
}

test("a retry that finds nothing new to send shows the later time of the next one", async () => {
  const r = await rig(ON);
  r.logs.length = 0;
  r.service.reply = () => new Response("", { status: 503 });
  r.sender.sendNow(); // goes even with nothing new
  await uploading(r);
  await r.settled();

  let shown = r.sender.state.activity;
  r.sender.on("change", () => (shown = r.sender.state.activity));
  r.pass(5 * MINUTE);
  await until("the logs to be looked at", () => r.reads.length === 2);
  assert.ok(shown.kind === "failed" && shown.retryAt !== null);
  assert.equal(Date.parse(shown.retryAt), START + 20 * MINUTE);
});

test("a Send now that fails says so and isn't retried by itself", async () => {
  const r = await rig(null);
  r.service.reply = () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) });
  };
  r.sender.sendNow();
  await r.settled();
  const { activity } = r.sender.state;
  assert.ok(activity.kind === "failed" && activity.retryAt === null);
  assert.match(activity.reason, /ENOTFOUND/);
  assert.equal(r.sender.state.lastSentAt, null);
  await assertSilent(r);
});

test("logs that can't be read, and a setting that can't be saved, are only the sender's own failure", async () => {
  const r = await rig(null, {
    collectLogs: () => Promise.reject(new Error("EACCES: logs")),
    writeText: () => Promise.reject(new Error("ENOSPC: disk")),
  });
  const failure = (): string => {
    const { activity } = r.sender.state;
    return activity.kind === "failed" ? activity.reason : activity.kind;
  };
  r.sender.setEnabled(true);
  await until("the failed save", () => failure() !== "idle");
  assert.match(failure(), /ENOSPC/);
  assert.equal(r.sender.state.enabled, true, "it applies for now");

  r.sender.sendNow();
  await until("the failed send", () => /EACCES/.test(failure()));
});

test("stopping the app cancels the upload in flight, and nothing goes after it", async () => {
  const r = await rig(ON);
  r.service.hang = true;
  r.pass(MINUTE);
  await uploading(r);
  await r.sender.stop();
  assert.equal(r.service.uploads[0]!.signal.aborted, true);
  r.sender.sendNow();
  await assertSilent(r);
});

// ── On the wire ──────────────────────────────────────────────────────────────

/** A sender with every real edge, reporting to a server on this machine that answers `status`. */
async function overHttp(t: TestContext, status: number, headers: Record<string, string> = {}) {
  const requests: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(status, headers).end('{"id":"r1"}');
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dir = await mkdtemp(join(tmpdir(), "tallybot-sender-"));
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const stateFile = join(dir, "state.json");
  await writeFile(stateFile, '{"sourceIp":"10.0.0.5"}');
  await writeFile(join(dir, "sidecar.log"), "2026-10-26T17:00:00Z a light dropped\n");
  const deps: DiagnosticsSenderDeps = {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/reports`,
    stateFile,
    appVersion: "1.4.0",
    log: () => {},
  };
  const sender = await DiagnosticsSender.load(deps);
  sender.sendNow();
  await until("the send to end", () => sender.state.activity.kind !== "sending");
  await sender.stop();
  return { requests, sender, deps };
}

test("a report goes out as the service's contract has it, and is remembered on disk", async (t) => {
  const { requests, sender, deps } = await overHttp(t, 201);
  assert.equal(requests.length, 1);
  const { method, url, headers, body } = requests[0]!;
  const { installId, lastSentAt } = sender.state;
  assert.equal(`${method} ${url}`, "POST /v1/reports");
  assert.equal(headers["content-type"], "application/gzip");
  assert.equal(headers["x-tallybot-install"], installId);
  assert.equal(headers["x-tallybot-version"], "1.4.0");
  assert.equal(headers["content-length"], String(body.length));
  assert.equal(headers["transfer-encoding"], undefined);

  const { os, sentAt, ...report } = JSON.parse(gunzipSync(body).toString("utf8")) as Record<string, unknown>;
  assert.ok(typeof os === "string" && os !== "");
  assert.ok(!Number.isNaN(Date.parse(String(sentAt))));
  assert.deepEqual(report, {
    format: 1,
    install: installId,
    trigger: "manual",
    app: "1.4.0",
    firmware: {},
    from: null,
    to: lastSentAt,
    state: { sourceIp: "10.0.0.5" },
    files: [{ name: "sidecar.log", text: "2026-10-26T17:00:00Z a light dropped\n" }],
  });
  assert.deepEqual((await DiagnosticsSender.load(deps)).state, sender.state);
});

test("a redirect isn't followed, and doesn't count as sent", async (t) => {
  const { requests, sender } = await overHttp(t, 302, { Location: "/elsewhere" });
  assert.deepEqual(requests.map(({ url }) => url), ["/v1/reports"]);
  assert.equal(sender.state.activity.kind, "failed");
  assert.equal(sender.state.lastSentAt, null);
});
