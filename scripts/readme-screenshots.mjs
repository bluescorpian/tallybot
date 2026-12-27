#!/usr/bin/env node
// Regenerates the README's images, assets/*.png, from the app's demo data.
//
// Serves the frontend in a plain browser (no Tauri, so the page uses the mock backend), then
// drives headless Chrome over its debugging protocol, because some shots need a click first.
// Corners are rounded in the PNG's alpha channel: GitHub strips CSS from READMEs.
//
// Needs: pnpm deps installed in app/, a Chrome or Chromium binary, ImageMagick (`magick`).
// Usage: node scripts/readme-screenshots.mjs
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const root = join(import.meta.dirname, "..");
const WIDTH = 800; // the app's default window
const HEIGHT = 600; // unless the shot says otherwise
const SCALE = 2;
const RADIUS = 10;
const PORT = 5187;

/** `open` runs in the page before the capture, to bring up a menu or dialog. */
const SHOTS = [
	{ file: "screenshot.png", query: "demo=hero", height: 440 },
	{
		file: "screenshot-light-menu.png",
		query: "",
		open: `document.querySelectorAll(".tray button")[2].click()`,
	},
	{
		file: "screenshot-installer.png",
		query: "demo=unflashed",
		open: `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Set up as a light")).click();
			setTimeout(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Next").click(), 600)`,
	},
];

async function until(what, probe) {
	for (let i = 0; i < 60; i++) {
		const got = await probe().catch(() => null);
		if (got) return got;
		await sleep(500);
	}
	throw new Error(`timed out waiting for ${what}`);
}

function findChrome() {
	for (const name of ["chromium", "chromium-browser", "google-chrome"]) {
		try {
			return execFileSync("which", [name], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
		} catch {}
	}
	throw new Error("no chromium or google-chrome on PATH");
}

const tmp = mkdtempSync(join(tmpdir(), "tallybot-shots-"));
const chrome = findChrome();
const children = [];
try {
	children.push(
		spawn("node_modules/.bin/vite", ["dev", "--port", String(PORT), "--strictPort"], {
			cwd: join(root, "app"),
			stdio: "ignore",
		}),
		spawn(
			chrome,
			["--headless=new", "--disable-gpu", "--hide-scrollbars", "--remote-debugging-port=0", `--user-data-dir=${tmp}/profile`, "about:blank"],
			{ stdio: "ignore" },
		),
	);
	await until("the dev server", async () => (await fetch(`http://localhost:${PORT}/`)).ok);
	const page = await until("Chrome", async () => {
		const port = readFileSync(`${tmp}/profile/DevToolsActivePort`, "utf8").split("\n")[0];
		const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
		return targets.find((t) => t.type === "page");
	});

	const ws = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve);
		ws.addEventListener("error", reject);
	});
	let id = 0;
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const mine = ++id;
			const onmessage = ({ data }) => {
				const m = JSON.parse(data);
				if (m.id !== mine) return;
				ws.removeEventListener("message", onmessage);
				if (m.error || m.result.exceptionDetails) reject(new Error(`${method}: ${data}`));
				else resolve(m.result);
			};
			ws.addEventListener("message", onmessage);
			ws.send(JSON.stringify({ id: mine, method, params }));
		});

	for (const { file, query, open, height = HEIGHT } of SHOTS) {
		await send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height, deviceScaleFactor: SCALE, mobile: false });
		await send("Page.navigate", { url: `http://localhost:${PORT}/?${query}` });
		await sleep(4000); // first load compiles; notices and entry motion settle
		if (open) {
			await send("Runtime.evaluate", { expression: open });
			await sleep(1600);
			// opened by script, so the ring that marks keyboard focus would show
			await send("Runtime.evaluate", { expression: "document.activeElement?.blur()" });
			await sleep(300);
		}
		const { data } = await send("Page.captureScreenshot", { format: "png" });
		const raw = join(tmp, file);
		writeFileSync(raw, Buffer.from(data, "base64"));
		const [w, h, r] = [WIDTH, height, RADIUS].map((n) => n * SCALE);
		execFileSync("magick", [
			...[raw, "-alpha", "set"],
			...["(", "-size", `${w}x${h}`, "xc:none", "-fill", "white", "-draw", `roundrectangle 0,0 ${w - 1},${h - 1} ${r},${r}`, ")"],
			...["-compose", "DstIn", "-composite", join(root, "assets", file)],
		]);
		console.log(`wrote assets/${file}`);
	}
	ws.close();
} finally {
	const gone = children.map((c) => new Promise((resolve) => (c.exitCode === null ? c.once("exit", resolve) : resolve())));
	for (const c of children) c.kill();
	await Promise.all(gone);
	rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
