/**
 * How well each ESP-NOW light's radio link is doing, from the bridge's per-light send tally
 * (BRIDGE_STATS, once a second) and the light's own counters (LINK_STATS).
 *
 * The bridge's tally is the measure of loss: a send with no MAC ACK was lost on the way out, or its
 * ACK was on the way back. The light's counters say which, and count the times it lost the bridge
 * altogether, which the bridge can't see.
 *
 * Policy only: time comes in with each call, and the orchestrator (`app.ts`) logs and publishes.
 */

import type { LightTally, LinkStats } from "./protocol.ts";

/** Loss is judged over this much history. */
const WINDOW_MS = 30_000;
/** Fewer sends than this in the window say nothing (a light sees 4 a second). */
const MIN_SENDS = 20;
/**
 * A link is weak from this share of unacknowledged sends, and fine again below the lower one, so a
 * link near the line doesn't flicker. In show logs, healthy shows stayed under 5% for hours, and the
 * lights that lost their bridge ran at 30–80%.
 */
export const WEAK_FROM = 0.2;
const FINE_BELOW = 0.08;
/** A light that reports having lost the bridge counts as weak at least this long. */
const DROPOUT_HOLD_MS = 30_000;
/** How often each light's figures are logged. */
const SUMMARY_MS = 60_000;

interface Sample extends Omit<LightTally, "mac"> {
  at: number;
}

interface Link {
  window: Sample[];
  weak: boolean;
  /** When the current weak spell began, and what it cost so far. */
  weakSince: number;
  weakSends: number;
  weakFailed: number;
  weakDropouts: number;
  droppedAt: number;
  /** The light's own link-timeout count as last heard, from a relink report or LINK_STATS. */
  timeouts: number | null;
  stats: LinkStats | null;
  summary: { since: number; acked: number; failed: number; dropouts: number; stats: LinkStats | null };
}

export function lossOf(tally: { acked: number; failed: number }): number {
  const sends = tally.acked + tally.failed;
  return sends === 0 ? 0 : tally.failed / sends;
}

export function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

export class LinkMonitor {
  readonly #links = new Map<string, Link>();
  readonly #log: (mac: string, line: string) => void;

  constructor(log: (mac: string, line: string) => void) {
    this.#log = log;
  }

  /**
   * Whether the light's link is weak, or null for a light the bridge has sent no tally for: with a
   * bridge too old to send one, nothing could ever call the link fine again.
   */
  isWeak(mac: string): boolean | null {
    const link = this.#links.get(mac);
    return link && link.window.length > 0 ? link.weak : null;
  }

  weakLights(): string[] {
    return [...this.#links].filter(([, link]) => link.weak).map(([mac]) => mac);
  }

  /** The light's loss over the last {@link WINDOW_MS}. */
  recentLoss(mac: string): number {
    return lossOf(total(this.#links.get(mac)?.window ?? []));
  }

  /** The light went offline or left ESP-NOW: what was measured no longer describes it. */
  forget(mac: string): void {
    this.#links.delete(mac);
  }

  /** One BRIDGE_STATS entry. Returns true when the light turned weak or fine. */
  sent(tally: LightTally, now: number): boolean {
    const link = this.#link(tally.mac, now);
    const { acked, failed } = tally;
    link.window.push({ at: now, acked, failed });
    while (link.window[0]!.at <= now - WINDOW_MS) link.window.shift();
    link.summary.acked += acked;
    link.summary.failed += failed;
    if (link.weak) {
      link.weakSends += acked + failed;
      link.weakFailed += failed;
    }
    if (now - link.summary.since >= SUMMARY_MS) this.#summarise(tally.mac, link, now);
    return this.#judge(tally.mac, link, now);
  }

  /** The light's own counters. Returns true when they show it lost the bridge since it last said. */
  reported(mac: string, stats: LinkStats, now: number): boolean {
    const link = this.#link(mac, now);
    link.stats = stats;
    link.summary.stats ??= stats;
    return this.timedOut(mac, stats.linkTimeouts, now);
  }

  /**
   * The light has lost the bridge `count` times since it booted (its relink report says so too).
   * Returns true when that is news. The first count heard is only a baseline: after an app restart
   * every light reports the gap the restart itself made.
   */
  timedOut(mac: string, count: number, now: number): boolean {
    const link = this.#link(mac, now);
    const before = link.timeouts ?? count;
    link.timeouts = count;
    // A lower count is a reboot: every one of them is new.
    const dropouts = count >= before ? count - before : count;
    if (dropouts === 0) return false;
    link.droppedAt = now;
    link.summary.dropouts += dropouts;
    this.#judge(mac, link, now);
    link.weakDropouts += dropouts;
    return true;
  }

  #judge(mac: string, link: Link, now: number): boolean {
    const recent = total(link.window);
    const loss = lossOf(recent);
    const enough = recent.acked + recent.failed >= MIN_SENDS;
    const dropped = now - link.droppedAt < DROPOUT_HOLD_MS;
    if (!link.weak && (dropped || (enough && loss >= WEAK_FROM))) {
      Object.assign(link, { weak: true, weakSince: now, weakSends: 0, weakFailed: 0, weakDropouts: 0 });
      this.#log(mac, `link weak: ${dropped ? "it lost the bridge" : `${percent(loss)} of sends unacknowledged`} over the last 30 s`);
      return true;
    }
    if (link.weak && !dropped && loss < FINE_BELOW) {
      link.weak = false;
      const lost = percent(link.weakSends === 0 ? 0 : link.weakFailed / link.weakSends);
      const minutes = ((now - link.weakSince) / 60_000).toFixed(1);
      this.#log(mac, `link fine again after ${minutes} min: ${lost} of sends unacknowledged, lost the bridge ${link.weakDropouts} time(s)`);
      return true;
    }
    return false;
  }

  #summarise(mac: string, link: Link, now: number): void {
    const { acked, failed, dropouts, stats: from } = link.summary;
    let line = `link 60s: acked=${acked} failed=${failed} (${percent(lossOf({ acked, failed }))}) dropouts=${dropouts}`;
    const to = link.stats;
    // Counters that went down are a reboot, with nothing to subtract from.
    if (from && to && to.colorsReceived >= from.colorsReceived && to !== from) {
      line +=
        `; light: received=${to.colorsReceived - from.colorsReceived} up_acked=${to.acked - from.acked}` +
        ` up_failed=${to.failed - from.failed} tx_power=${to.txPower}`;
    }
    this.#log(mac, line);
    link.summary = { since: now, acked: 0, failed: 0, dropouts: 0, stats: to };
  }

  #link(mac: string, now: number): Link {
    let link = this.#links.get(mac);
    if (!link) {
      link = {
        window: [],
        weak: false,
        weakSince: 0,
        weakSends: 0,
        weakFailed: 0,
        weakDropouts: 0,
        droppedAt: -Infinity,
        timeouts: null,
        stats: null,
        summary: { since: now, acked: 0, failed: 0, dropouts: 0, stats: null },
      };
      this.#links.set(mac, link);
    }
    return link;
  }
}

function total(samples: readonly { acked: number; failed: number }[]): { acked: number; failed: number } {
  let acked = 0;
  let failed = 0;
  for (const s of samples) {
    acked += s.acked;
    failed += s.failed;
  }
  return { acked, failed };
}
