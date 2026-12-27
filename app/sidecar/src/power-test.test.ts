import { test } from "node:test";
import assert from "node:assert/strict";

import { PowerTest } from "./power-test.ts";
import type { BridgeTxPower } from "./ipc.ts";

const LIGHT = "aa:bb:cc:dd:ee:01";
const OTHER = "aa:bb:cc:dd:ee:02";
/** Sends to each light a second. Not the real 4, so that losses can be set in 5% steps. */
const SENDS = 20;

/**
 * A rig the test runs on: what each light loses depends on the power in force. Power is recorded once
 * a second, as the end under test has it.
 */
function setup(options: { home?: BridgeTxPower; order?: number[] } = {}) {
  const home = options.home ?? "full";
  const orders = options.order ?? [0];
  let pair = 0;
  const weak = new Set([LIGHT]);
  const logs: string[] = [];
  const bridge: BridgeTxPower[] = [];
  const light: BridgeTxPower[] = [];
  let bridgePower = home;
  const lightPower = new Map<string, BridgeTxPower>();
  const rig = {
    weak,
    logs,
    /** Each end's power, second by second. */
    bridge,
    light,
    bridgePower: () => bridgePower,
    lightPower: (mac: string) => lightPower.get(mac) ?? "full",
    loss: (_mac: string): number => 0.4,
    recentLoss: 0.4,
    canSetPower: true,
    run(seconds: number): void {
      for (let s = 0; s < seconds; s++) {
        const failed = Math.round(SENDS * rig.loss(LIGHT));
        test.tick([{ mac: LIGHT, acked: SENDS - failed, failed }]);
        bridge.push(bridgePower);
        light.push(rig.lightPower(LIGHT));
      }
    },
    finished: () => logs.filter((line) => line.includes("finished")),
  };
  const test = new PowerTest({
    weakLights: () => [...weak],
    recentLoss: () => rig.recentLoss,
    canSetPower: () => rig.canSetPower,
    bridgePower: () => home,
    setBridgePower: (power) => (bridgePower = power),
    setLightPower: (mac, power) => lightPower.set(mac, power),
    log: (line) => logs.push(line),
    random: () => orders[pair++ % orders.length]!,
  });
  return { test, rig };
}

/** Run until `power()` reads reduced. */
function untilReduced(rig: ReturnType<typeof setup>["rig"], power: () => BridgeTxPower): void {
  for (let s = 0; s < 200 && power() !== "reduced"; s++) rig.run(1);
  assert.equal(power(), "reduced");
}

/** Run until `count` runs have finished (or far too long has passed). */
function finishRuns(rig: ReturnType<typeof setup>["rig"], count: number): void {
  for (let s = 0; s < 20_000 && rig.finished().length < count; s++) rig.run(1);
  assert.equal(rig.finished().length, count);
}

test("no power changes while every link is fine, or while the weak light acknowledges nothing at all", () => {
  const { rig } = setup();
  rig.weak.clear();
  rig.run(120);
  rig.weak.add(LIGHT);
  rig.recentLoss = 1;
  rig.loss = () => 1;
  rig.run(120);
  assert.deepEqual(rig.logs, []);
  assert.ok([...rig.bridge, ...rig.light].every((power) => power === "full"));
});

test("every 40 s pair holds 20 s at each power, in either order, and leaves the other end alone", () => {
  const { rig } = setup({ order: [0, 0.9] });
  rig.run(160);
  const blocks: BridgeTxPower[] = [];
  for (let at = 0; at < 160; at += 20) {
    const block = rig.bridge.slice(at, at + 20);
    assert.ok(block.every((power) => power === block[0]), `block at ${at} s holds one power`);
    blocks.push(block[0]!);
  }
  assert.deepEqual(blocks, ["full", "reduced", "reduced", "full", "full", "reduced", "reduced", "full"]);
  assert.ok(rig.light.every((power) => power === "full"));
});

test("runs test the bridge and the lights in turn, ending at full; lights that can't be set are skipped", () => {
  const { rig } = setup();
  finishRuns(rig, 1);
  assert.ok(rig.bridge.includes("reduced"));
  assert.ok(!rig.light.includes("reduced"));
  assert.equal(rig.bridgePower(), "full");

  rig.bridge.length = 0;
  finishRuns(rig, 2);
  assert.ok(rig.light.includes("reduced"));
  assert.ok(!rig.bridge.includes("reduced"));
  assert.equal(rig.lightPower(LIGHT), "full");

  const old = setup().rig;
  old.canSetPower = false;
  finishRuns(old, 2);
  assert.ok(old.logs.every((line) => !line.includes("(lights)")), "no run on lights that can't take part");
});

test("a run started from reduced returns the bridge to reduced, whether it finishes or is stopped", () => {
  const { rig } = setup({ home: "reduced", order: [0.9] });
  finishRuns(rig, 1);
  assert.ok(rig.bridge.includes("full"));
  assert.equal(rig.bridgePower(), "reduced");

  const stopped = setup({ home: "reduced" });
  stopped.rig.run(10);
  assert.equal(stopped.rig.bridgePower(), "full");
  stopped.test.stop("turned off");
  assert.equal(stopped.rig.bridgePower(), "reduced");
});

test("stopping a test of the lights returns them to full", () => {
  const { test, rig } = setup();
  finishRuns(rig, 1);
  untilReduced(rig, () => rig.lightPower(LIGHT));
  test.stop("turned off");
  assert.equal(rig.lightPower(LIGHT), "full");
});

test("reduced power that is clearly hurting is cut short, and a run that keeps cutting ends at full", () => {
  const { rig } = setup();
  rig.loss = () => (rig.bridgePower() === "reduced" ? 0.95 : 0.4);
  finishRuns(rig, 1);
  const reduced = rig.bridge.filter((power) => power === "reduced").length;
  assert.ok(reduced > 0 && reduced < 20, `${reduced} s at reduced power across the whole run`);
  assert.equal(rig.bridgePower(), "full");
});

test("reduced power ends at once when a healthy light turns weak under it, or a light loses the bridge", () => {
  const healthy = setup().rig;
  untilReduced(healthy, healthy.bridgePower);
  healthy.weak.add(OTHER);
  healthy.run(1);
  assert.equal(healthy.bridgePower(), "full");

  const { test, rig } = setup();
  test.droppedOut(LIGHT); // nothing running: nothing to end
  untilReduced(rig, rig.bridgePower);
  test.droppedOut(LIGHT);
  assert.equal(rig.bridgePower(), "full");
});

test("a consistent difference is claimed only once enough pairs agree, more than one run holds", () => {
  const { rig } = setup();
  rig.loss = () => (rig.bridgePower() === "reduced" ? 0.25 : 0.5);
  finishRuns(rig, 1);
  assert.match(rig.finished()[0]!, /no clear difference/);
  finishRuns(rig, 3); // the bridge's second run
  assert.match(rig.finished()[2]!, /reduced power is better/);
  assert.match(rig.finished()[1]!, /no clear difference/, "the lights' power made none");
});

test("no difference is claimed when the settings lose the same, or when the pairs disagree", () => {
  const same = setup().rig;
  finishRuns(same, 7);
  for (const line of same.finished()) assert.match(line, /no clear difference/);

  // Loss drifting up through every pair, whichever setting comes second.
  const drifting = setup({ order: [0, 0.9] }).rig;
  let second = 0;
  drifting.loss = () => (second++ % 40 < 20 ? 0.3 : 0.6);
  finishRuns(drifting, 7);
  for (const line of drifting.finished()) assert.match(line, /no clear difference/);
});

test("a block cut before anything was measured in it isn't evidence for the setting it cut", () => {
  const { test, rig } = setup();
  for (let s = 0; s < 5_000 && rig.finished().length < 15; s++) {
    const before = rig.bridgePower();
    rig.run(1);
    // Every time the bridge goes to reduced, the light promptly loses the bridge.
    if (before === "full" && rig.bridgePower() === "reduced") test.droppedOut(LIGHT);
  }
  assert.equal(rig.finished().length, 15);
  for (const line of rig.finished()) assert.doesNotMatch(line, /reduced power is better/);
});
