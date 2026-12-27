import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { type LogText, type ReportHead, buildReport, collectLogs, homeRedactor, readState } from "./diagnostics-report.ts";

const never = new AbortController().signal;

/** Run `body` in a throwaway directory holding `files`. */
async function withFiles(files: Record<string, string>, body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "tallybot-report-"));
  try {
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Each log's text, as a report would carry it. */
function textOf(logs: readonly LogText[]): Record<string, string> {
  return Object.fromEntries(logs.map(({ name, entries }) => [name, entries.map((entry) => entry.text).join("")]));
}

const HEAD: ReportHead = {
  format: 1,
  install: "01234567-89ab-4cde-8f01-23456789abcd",
  sentAt: "2026-10-26T18:00:00.000Z",
  trigger: "manual",
  app: "1.4.0",
  os: "Linux 6",
  firmware: { "aa:bb:cc:dd:ee:01": "1.3.0" },
  from: null,
  to: "2026-10-26T17:59:59.000Z",
  state: { sourceIp: "10.0.0.5" },
};

// ── Which lines ──────────────────────────────────────────────────────────────

test("only lines later than the last send, up to the report's end, are collected, whichever way they're stamped", async () => {
  await withFiles(
    {
      // 17:00 to 18:00 UTC is the window; this log's stamps are local time at +02:00.
      "sidecar.log":
        "2026-10-26 18:59:59.999+02:00 before\n    at before (stack)\n" +
        "2026-10-26 19:00:00.000+02:00 already sent\n" +
        "2026-10-26 19:00:00.001+02:00 first\n    at first (stack)\n" +
        "2026-10-26 20:00:00.000+02:00 last\n" +
        "2026-10-26 20:00:00.001+02:00 after\n    at after (stack)\n",
      "shell.log":
        "2026-10-26T17:00:00Z already sent\n2026-10-26T17:30:00Z shell\n2026-10-26T18:00:00.5Z after\n",
    },
    async (dir) => {
      const window = { after: Date.UTC(2026, 9, 26, 17), until: Date.UTC(2026, 9, 26, 18) };
      assert.deepEqual(textOf(await collectLogs(dir, window, never)), {
        "sidecar.log":
          "2026-10-26 19:00:00.001+02:00 first\n    at first (stack)\n2026-10-26 20:00:00.000+02:00 last\n",
        "shell.log": "2026-10-26T17:30:00Z shell\n",
      });
    },
  );
});

test("rotated files are joined oldest first, and no other file beside them is read", async () => {
  const line = (minute: number, text: string): string => `2026-10-26T17:0${minute}:00Z ${text}\n`;
  await withFiles(
    {
      "sidecar.log": line(4, "live"),
      "sidecar.log.1": line(3, "one"),
      "sidecar.log.2": line(2, "two"),
      "sidecar.log.10": line(1, "ten"),
      "shell.log.1": line(1, "shell"),
      "sidecar.log.bak": line(1, "SECRET"),
      "sidecar.log.1.old": line(1, "SECRET"),
      "sidecar.logs": line(1, "SECRET"),
      "obs.log": line(1, "SECRET"),
      "state.json.damaged": line(1, "SECRET"),
    },
    async (dir) => {
      assert.deepEqual(textOf(await collectLogs(dir, { after: null, until: Date.UTC(2027, 0) }, never)), {
        "sidecar.log": line(1, "ten") + line(2, "two") + line(3, "one") + line(4, "live"),
        "shell.log": line(1, "shell"),
      });
    },
  );
});

test("a rotated file last written before the window is skipped, and no line of the window is lost by it", async () => {
  const after = Date.UTC(2026, 9, 26, 17);
  const line = (time: number, text: string): string => `${new Date(time).toISOString()} ${text}\n`;
  const written: Record<string, number> = {
    "sidecar.log": after - 60_000, // Windows may leave the time of a file held open for writing stale
    "sidecar.log.1": after + 1, // rotated away just after the last report
    "sidecar.log.2": after - 1,
  };
  await withFiles(
    {
      "sidecar.log": line(after + 2000, "live"),
      "sidecar.log.1": line(after - 1, "already sent") + line(after + 1, "rotated"),
      // Stamped inside the window, which shows whether this file was read.
      "sidecar.log.2": line(after + 1, "READ"),
    },
    async (dir) => {
      for (const [name, time] of Object.entries(written)) await utimes(join(dir, name), time / 1000, time / 1000);
      const logs = await collectLogs(dir, { after, until: after + 5000 }, never);
      assert.equal(textOf(logs)["sidecar.log"], line(after + 1, "rotated") + line(after + 2000, "live"));
    },
  );
});

// ── The home folder ──────────────────────────────────────────────────────────

test("collected lines, stack traces included, have this user's home folder replaced", async () => {
  const path = join(homedir(), "secret-dir", "state.json");
  await withFiles(
    { "sidecar.log": `2026-10-26T17:00:00Z read ${path}\n    at ${path}:1:2\n` },
    async (dir) => {
      const text = textOf(await collectLogs(dir, { after: null, until: Date.UTC(2027, 0) }, never))["sidecar.log"]!;
      const redacted = path.replace(homedir(), "~");
      assert.equal(text, `2026-10-26T17:00:00Z read ${redacted}\n    at ${redacted}:1:2\n`);
    },
  );
});

test("the home folder is found with any slashes and in any case", () => {
  const redact = homeRedactor("C:\\Users\\Jo (AV)");
  assert.equal(redact("open C:\\Users\\Jo (AV)\\x.log"), "open ~\\x.log");
  assert.equal(redact('{"p":"C:\\\\Users\\\\Jo (AV)\\\\x.log"}'), '{"p":"~\\\\x.log"}');
  assert.equal(redact("file:///c:/users/JO (av)/x.log"), "file:///~/x.log");
  assert.equal(redact("two: C:\\Users\\Jo (AV), C:/Users/Jo (AV)."), "two: ~, ~.");
  assert.equal(homeRedactor("/home/jo")("in '/home/jo'"), "in '~'");
});

test("another folder whose name starts with the home folder's is left alone", () => {
  const redact = homeRedactor("/home/jo");
  for (const path of ["/home/joanna/x", "/home/jo2/x", "/home/jo-anne/x", "/home/jo_b/x", "/home/joé/x"]) {
    assert.equal(redact(path), path);
  }
  assert.equal(homeRedactor("/")("disk / is full"), "disk / is full", "a home of / names nobody");
});

test(
  "another folder whose name continues the home folder's after a dot is left alone",
  () => {
    assert.equal(homeRedactor("/home/jo")("/home/jo.smith/x"), "/home/jo.smith/x");
  },
);

// ── The report ───────────────────────────────────────────────────────────────

test("a report is gzipped JSON of the agreed shape, its text intact", async () => {
  const text = '2026-10-26T17:00:00Z "quoted" C:\\x\ttab é 🎥\n';
  const logs = [
    { name: "sidecar.log", entries: [{ time: 1, text }, { time: 2, text }] },
    { name: "shell.log", entries: [] },
  ];
  const report: unknown = JSON.parse(gunzipSync(await buildReport(HEAD, logs, 5_000_000, never)).toString("utf8"));
  assert.deepEqual(report, { ...HEAD, files: [{ name: "sidecar.log", text: text + text }] });
});

test("a report over the limit loses its oldest lines across both logs, and says so", async () => {
  // Hex noise, so gzip can't make the lines vanish. The logs take turns: even times, then odd.
  let seed = 1;
  const noise = (): string => {
    let hex = "";
    while (hex.length < 200) hex += ((seed = (seed * 48271) % 2147483647) >>> 0).toString(16);
    return hex;
  };
  const log = (name: string, first: number): LogText => ({
    name,
    entries: Array.from({ length: 200 }, (_, i) => ({ time: first + 2 * i, text: `${first + 2 * i} ${noise()}\n` })),
  });
  const limit = 20_000;
  const body = await buildReport(HEAD, [log("sidecar.log", 0), log("shell.log", 1)], limit, never);
  assert.ok(body.length <= limit, `${body.length} bytes`);

  const report = JSON.parse(gunzipSync(body).toString("utf8")) as {
    truncated?: boolean;
    files: Array<{ name: string; text: string }>;
  };
  assert.equal(report.truncated, true);
  const times = report.files
    .flatMap(({ text }) => text.trimEnd().split("\n").map((line) => Number(line.split(" ")[0])))
    .sort((a, b) => a - b);
  assert.ok(times.length > 50, `most of what fits is kept, not ${times.length} lines`);
  const oldest = 400 - times.length;
  assert.deepEqual(times, Array.from({ length: times.length }, (_, i) => oldest + i), "exactly the newest lines");
});

test("a damaged state file is reported as its raw text, and a missing one as null", async () => {
  await withFiles({ "state.json": '{"sourceIp": "10.' }, async (dir) => {
    assert.equal(await readState(join(dir, "state.json")), '{"sourceIp": "10.');
    assert.equal(await readState(join(dir, "none.json")), null);
  });
});
