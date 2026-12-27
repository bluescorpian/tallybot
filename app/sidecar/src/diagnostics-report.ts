/**
 * What a diagnostics report holds: the log lines of a time window, and the gzipped JSON they are
 * uploaded in. When one is sent, and to whom, is `diagnostics-sender.ts`'s business.
 *
 * It runs beside live lights, so nothing here blocks: files are read in chunks, the JSON is
 * produced piece by piece as gzip (on libuv's thread pool) asks for it, and `signal` stops either
 * between two pieces.
 */

import { type FileHandle, open, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

/**
 * The logs a report carries: the sidecar's (`log-file.ts`) and the shell's (`log.rs`), which rotate
 * alike (`name`, then `name.1`, the newest rotated file, up to the oldest).
 */
const LOG_NAMES = ["sidecar.log", "shell.log"] as const;

/**
 * The timestamp that starts each entry: the sidecar's local time with its offset
 * (`2026-10-26 19:33:21.042+02:00`) or the shell's RFC 3339 UTC (`2026-10-27T19:33:21.042Z`, its
 * fraction absent on a whole second).
 */
const STAMP = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)) /;

/** What the sender's own lines start with, so they can be told from news worth sending. */
export const OWN_LINE = "[diagnostics] ";

/** Text handed to gzip at a time. */
const PIECE_CHARS = 64 * 1024;

/** One log entry: its line, and any unstamped lines after it (the rest of a stack trace). */
export interface LogEntry {
  /** Milliseconds since the epoch. */
  time: number;
  /** Complete lines, each with its newline. */
  text: string;
}

/** One log's entries in the order they were written, its rotated files joined. */
export interface LogText {
  name: string;
  entries: LogEntry[];
}

/** A window of log time: entries later than `after` (null: from the beginning) up to `until`. */
export interface LogWindow {
  after: number | null;
  until: number;
}

/** Everything in a report but its logs; the fields are the service's contract. */
export interface ReportHead {
  format: 1;
  install: string;
  sentAt: string;
  trigger: "automatic" | "manual";
  app: string;
  os: string;
  /** MAC → firmware version. */
  firmware: Record<string, string>;
  from: string | null;
  to: string;
  /** `state.json` parsed, or its raw text if it isn't JSON; null when there is none. */
  state: unknown;
}

/**
 * Replaces the user's home folder with `~`: log lines hold file paths, and on Windows those name the
 * account. Matches it with single, doubled (inside JSON or a quoted path) or forward slashes, and in
 * any case, since Windows paths ignore it.
 */
export function homeRedactor(home: string): (text: string) => string {
  const parts = home.split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  // A home of "/" or "C:\" names nobody, and would match nearly everything.
  if (parts.filter((part) => part !== "").length < 2) return (text) => text;
  const pattern = new RegExp(`${parts.join("[\\\\/]+")}(?!\\.?[\\p{L}\\p{N}_-])`, "giu");
  return (text) => text.replace(pattern, "~");
}

/** Read the entries of `window` from the logs in `dir`. A log that doesn't exist yet is empty. */
export async function collectLogs(dir: string, window: LogWindow, signal: AbortSignal): Promise<LogText[]> {
  const names = await readdir(dir);
  const logs: LogText[] = [];
  const redact = homeRedactor(homedir());
  for (const name of LOG_NAMES) {
    logs.push({ name, entries: await readLog(dir, name, rotations(names, name), window, redact, signal) });
  }
  return logs;
}

/** Whether the logs hold anything besides the sender's own lines (which the shell's log mirrors). */
export function hasNews(logs: readonly LogText[]): boolean {
  return logs.some(({ entries }) => entries.some((entry) => !entry.text.includes(OWN_LINE)));
}

/** The files of the log `name` present in `names`, newest first. */
function rotations(names: readonly string[], name: string): string[] {
  const age = (file: string): number => (file === name ? 0 : Number(file.slice(name.length + 1)));
  return names
    .filter((file) => file === name || (file.startsWith(`${name}.`) && /^\d+$/.test(file.slice(name.length + 1))))
    .sort((a, b) => age(a) - age(b));
}

async function readLog(
  dir: string,
  name: string,
  files: readonly string[],
  window: LogWindow,
  redact: (text: string) => string,
  signal: AbortSignal,
): Promise<LogEntry[]> {
  const entries: LogEntry[] = [];
  /** The entry an unstamped line belongs to, or null when that entry is outside the window. */
  let current: LogEntry | null = null;
  const add = (line: string): void => {
    const stamp = STAMP.exec(line);
    if (!stamp) {
      if (current) current.text += `${redact(line)}\n`;
      return;
    }
    const time = Date.parse(`${stamp[1]}T${stamp[2]}`);
    const wanted = time > (window.after ?? -Infinity) && time <= window.until;
    current = wanted ? { time, text: `${redact(line)}\n` } : null;
    if (current) entries.push(current);
  };

  // All opened, newest first, before any is read: an open file keeps its contents when a rotation
  // renames it, so one that happens meanwhile can't move lines past us.
  const handles: FileHandle[] = [];
  const unreadable: string[] = [];
  try {
    for (const file of files) {
      try {
        const handle = await open(join(dir, file));
        handles.push(handle);
        // Last written before the window, so neither it nor the older files hold anything new: during
        // a show this saves reading some 25 MB every time. Never judged for the live file: Windows
        // may not update the time of a file still open for writing, as the shell keeps its log.
        if (file !== name && window.after !== null && (await handle.stat()).mtimeMs < window.after) {
          await handles.pop()!.close();
          break;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") unreadable.push(`${file} (${code})`);
      }
    }
    for (const handle of handles.reverse()) {
      let tail = "";
      for await (const chunk of handle.createReadStream({ encoding: "utf8", autoClose: false })) {
        signal.throwIfAborted();
        const lines = (tail + chunk).split("\n");
        tail = lines.pop() ?? "";
        lines.forEach(add);
      }
      if (tail !== "") add(tail);
    }
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
  }
  // One unreadable file mustn't hold up every later report, so this one goes without it and says so.
  if (unreadable.length > 0) {
    entries.push({ time: window.until, text: `${OWN_LINE}not included, couldn't be read: ${unreadable.join(", ")}\n` });
  }
  return entries;
}

/** Read the state file for a report. */
export async function readState(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  } catch {
    return text;
  }
}

/**
 * The report as gzipped JSON of at most `maxBytes`. One that would be larger loses its oldest
 * entries, across the logs, and says `"truncated": true`.
 */
export async function buildReport(
  head: ReportHead,
  logs: readonly LogText[],
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  let body = await compress(head, logs, false, signal);
  while (body.length > maxBytes && logs.some((log) => log.entries.length > 0)) {
    // Log text compresses evenly enough that the overshoot says how much to keep; the margin
    // makes a second round rare.
    logs = keepNewest(logs, 0.9 * (maxBytes / body.length));
    body = await compress(head, logs, true, signal);
  }
  return body;
}

/** Drop the oldest entries so that at most `share` of the text remains, always dropping some. */
function keepNewest(logs: readonly LogText[], share: number): LogText[] {
  let budget = share * logs.reduce((sum, log) => sum + log.entries.reduce((n, entry) => n + entry.text.length, 0), 0);
  // Walk back from the newest entry of any log until the budget is spent. Each log is already in
  // order, so this is a merge rather than a sort of every line.
  const kept = logs.map((log) => log.entries.length);
  for (;;) {
    let newest = -1;
    logs.forEach((log, i) => {
      const entry = log.entries[kept[i]! - 1];
      if (entry && (newest < 0 || entry.time > logs[newest]!.entries[kept[newest]! - 1]!.time)) newest = i;
    });
    if (newest < 0) break;
    budget -= logs[newest]!.entries[kept[newest]! - 1]!.text.length;
    if (budget < 0) break;
    kept[newest]!--;
  }
  return logs.map((log, i) => ({ name: log.name, entries: log.entries.slice(kept[i]) }));
}

async function compress(
  head: ReportHead,
  logs: readonly LogText[],
  truncated: boolean,
  signal: AbortSignal,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await pipeline(
    Readable.from(reportJson(head, logs, truncated)),
    createGzip(),
    async (gzipped: AsyncIterable<Buffer>) => {
      for await (const chunk of gzipped) chunks.push(chunk);
    },
    { signal },
  );
  return Buffer.concat(chunks);
}

/** The report's JSON in pieces: stringifying tens of megabytes at once would stall the lights. */
function* reportJson(head: ReportHead, logs: readonly LogText[], truncated: boolean): Generator<string> {
  yield `${JSON.stringify({ ...head, ...(truncated ? { truncated } : {}) }).slice(0, -1)},"files":[`;
  let separator = "";
  for (const { name, entries } of logs) {
    if (entries.length === 0) continue;
    yield `${separator}{"name":${JSON.stringify(name)},"text":"`;
    separator = ",";
    let piece = "";
    for (const entry of entries) {
      piece += entry.text;
      if (piece.length < PIECE_CHARS) continue;
      yield JSON.stringify(piece).slice(1, -1);
      piece = "";
    }
    if (piece !== "") yield JSON.stringify(piece).slice(1, -1);
    yield '"}';
  }
  yield "]}";
}
