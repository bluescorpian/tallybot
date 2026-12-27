import { test } from "node:test";
import assert from "node:assert/strict";

import { LinkMonitor } from "./link-monitor.ts";

const MAC = "aa:bb:cc:dd:ee:01";

/** A monitor fed one tally a second, as a bridge sends them. */
function setup() {
  const monitor = new LinkMonitor(() => {});
  let second = 0;
  return {
    monitor,
    now: () => second * 1000,
    run(seconds: number, acked: number, failed: number): void {
      for (let s = 0; s < seconds; s++) monitor.sent({ mac: MAC, acked, failed }, ++second * 1000);
    },
  };
}

test("a link is weak from 20% of recent sends unacknowledged, and ok again only once well clear of that", () => {
  const { monitor, run } = setup();
  run(60, 81, 19);
  assert.equal(monitor.isWeak(MAC), false);
  run(60, 80, 20);
  assert.equal(monitor.isWeak(MAC), true);
  run(60, 85, 15); // just under the line isn't clear of it
  assert.equal(monitor.isWeak(MAC), true);
  run(60, 100, 0);
  assert.equal(monitor.isWeak(MAC), false);
});

test("a handful of lost sends is too little to call a link weak", () => {
  const { monitor, run } = setup();
  run(2, 0, 4);
  assert.equal(monitor.isWeak(MAC), false);
});

test("a light that lost the bridge is weak though its sends are fine, then ok again when that is past", () => {
  const { monitor, now, run } = setup();
  run(60, 4, 0);
  monitor.timedOut(MAC, 7, now());
  assert.equal(monitor.isWeak(MAC), false, "the first count is a baseline: an app restart makes a gap itself");
  monitor.timedOut(MAC, 8, now());
  assert.equal(monitor.isWeak(MAC), true);
  run(5, 4, 0);
  assert.equal(monitor.isWeak(MAC), true, "not cleared by a few good seconds");
  run(60, 4, 0);
  assert.equal(monitor.isWeak(MAC), false);
});
