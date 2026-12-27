/**
 * An unattended test of whether reduced transmit power helps a weak ESP-NOW link (docs/architecture.md,
 * "Power test"). Off unless the state file enables it.
 *
 * It waits for a link to turn weak, then alternates full and reduced power in short blocks for as
 * long as the spell lasts, and logs the loss under each. Alternating is the point: a bad spell ends
 * by itself, so switching once and measuring after would credit the switch with the recovery. Each
 * pair of blocks holds one of each, in random order, and only blocks of the same pair are compared.
 *
 * Loss comes in bursts, so one run says little: replaying recorded shows with no real difference
 * between the settings, single runs often seemed to find one. Each run therefore adds its pairs to a
 * tally for the session, and only the tally is judged (a sign test over all its pairs).
 *
 * One end is tested at a time, the bridge's power in one run and the weak lights' in the next, so
 * the log says which end matters. It only records: power is always back to the operator's setting
 * (full, for a light) when a run ends.
 *
 * Driven once a second by the bridge's send tally, so it stops by itself when the bridge does; a
 * light then returns to full when its lease runs out (`TX_POWER_LEASE_MS`), and a bridge when it
 * leaves bridge mode.
 */

import { WEAK_FROM, lossOf, percent } from "./link-monitor.ts";
import type { BridgeTxPower } from "./ipc.ts";
import type { LightTally } from "./protocol.ts";

export type PowerTestEnd = "bridge" | "lights";

/** One tally is one second, so these count in seconds. */
const BLOCK_S = 20;
/** Left out at the start of each block: frames sent around the switch belong to neither setting. */
const SETTLE_S = 2;
const PAIRS_PER_RUN = 6;
/** Judge a block early only once it has this much to go on: 10 s of one light's sends. */
const MIN_SENDS_TO_CUT = 40;
/** A light losing this much isn't on a weak link: it is off, or out of range at any power. */
const GONE_FROM = 0.98;
/** A block losing this much more than the operator's setting did is cut short. */
const CUT_MARGIN = 0.4;
/** A run ends once this many of its blocks were cut: safety first, whatever the cause. */
const MAX_CUTS = 2;
/** The least average difference in loss worth calling a result. */
const CLEAR_MARGIN = 0.05;
/**
 * And the likelihood of pairs agreeing this well by chance that it must be under. Strict because the
 * tally is judged after every run, and each look is another chance to be fooled.
 */
const CLEAR_CHANCE = 0.01;

export interface PowerTestDeps {
  /** Lights whose link is weak now, and each one's loss over the last half minute. */
  weakLights: () => string[];
  recentLoss: (mac: string) => number;
  /** True for a light whose firmware takes a power setting. */
  canSetPower: (mac: string) => boolean;
  /** The operator's own setting for the bridge, which a run starts from and returns to. */
  bridgePower: () => BridgeTxPower;
  setBridgePower: (power: BridgeTxPower) => void;
  /** Must be repeated every second to hold (the light's lease). */
  setLightPower: (mac: string, power: BridgeTxPower) => void;
  log: (line: string) => void;
  /** In [0, 1); orders the two blocks of a pair. */
  random?: () => number;
}

type Loss = Record<BridgeTxPower, number>;

interface Run {
  end: PowerTestEnd;
  /** The lights being measured: those weak when the run began. */
  lights: string[];
  /** Every light that was weak when it began; another turning weak on trial power is the test's doing. */
  weakBefore: ReadonlySet<string>;
  /** The setting to return to. */
  home: BridgeTxPower;
  /** Loss under `home` so far, seeded from before the run; a block is cut against it. */
  homeLoss: number;
  order: [BridgeTxPower, BridgeTxPower];
  block: 0 | 1;
  second: number;
  tallies: Map<string, { acked: number; failed: number }>;
  /** The first block of the pair in progress; null until it ends, or if it measured nothing. */
  first: number | null;
  /** Pairs completed in this run. */
  pairs: number;
  cuts: number;
}

export class PowerTest {
  readonly #deps: PowerTestDeps;
  readonly #random: () => number;
  #run: Run | null = null;
  #next: PowerTestEnd = "bridge";
  /** Every pair completed this session, by the end that was tested. */
  readonly #tally: Record<PowerTestEnd, Loss[]> = { bridge: [], lights: [] };

  constructor(deps: PowerTestDeps) {
    this.#deps = deps;
    this.#random = deps.random ?? Math.random;
  }

  /** The bridge's power while its end is under test, or null when the operator's setting stands. */
  get bridgeOverride(): BridgeTxPower | null {
    return this.#run?.end === "bridge" ? this.#power(this.#run) : null;
  }

  /** One second's tally for every light the bridge holds. */
  tick(tallies: readonly LightTally[]): void {
    const run = this.#run;
    if (!run) {
      this.#begin();
      return;
    }
    if (run.end === "lights") this.#applyLights(run, this.#power(run));
    run.second++;
    if (run.second > SETTLE_S) {
      for (const { mac, acked, failed } of tallies) {
        const sum = run.tallies.get(mac);
        if (!sum) continue;
        sum.acked += acked;
        sum.failed += failed;
      }
    }
    const pooled = this.#pooled(run);
    const worse = pooled.acked + pooled.failed >= MIN_SENDS_TO_CUT && lossOf(pooled) - run.homeLoss >= CUT_MARGIN;
    const harmed = this.#deps.weakLights().some((mac) => !run.weakBefore.has(mac));
    const cut = this.#power(run) !== run.home && (worse || harmed);
    if (cut) run.cuts++;
    if (cut || run.second >= BLOCK_S) this.#endBlock(run, cut);
  }

  /** A light lost the bridge: if that was under the setting on trial, end that block. */
  droppedOut(mac: string): void {
    const run = this.#run;
    if (!run || this.#power(run) === run.home || (run.end === "lights" && !run.lights.includes(mac))) return;
    this.#deps.log(`power test (${run.end}): ${mac} lost the bridge at ${this.#power(run)} power`);
    run.cuts++;
    this.#endBlock(run, true);
  }

  /** Give up the run in progress, putting the power back. */
  stop(why: string): void {
    const run = this.#run;
    if (!run) return;
    this.#run = null;
    this.#restore(run);
    this.#deps.log(`power test (${run.end}) stopped: ${why}; ${this.#verdict(run.end)}`);
  }

  #begin(): void {
    const weakBefore = new Set(this.#deps.weakLights());
    const weak = [...weakBefore].filter((mac) => {
      const loss = this.#deps.recentLoss(mac);
      return loss >= WEAK_FROM && loss < GONE_FROM;
    });
    if (weak.length === 0) return;
    const settable = weak.filter((mac) => this.#deps.canSetPower(mac));
    const end = this.#next === "lights" && settable.length === 0 ? "bridge" : this.#next;
    const lights = end === "lights" ? settable : weak;
    this.#next = end === "bridge" ? "lights" : "bridge";
    const run: Run = {
      end,
      lights,
      weakBefore,
      home: end === "bridge" ? this.#deps.bridgePower() : "full",
      homeLoss: lights.reduce((sum, mac) => sum + this.#deps.recentLoss(mac), 0) / lights.length,
      order: ["full", "reduced"],
      block: 0,
      second: 0,
      tallies: new Map(),
      first: null,
      pairs: 0,
      cuts: 0,
    };
    this.#run = run;
    this.#deps.log(
      `power test (${end}) started on ${lights.join(", ")}: ${percent(run.homeLoss)} loss at ${run.home} power beforehand`,
    );
    this.#startPair(run);
  }

  #startPair(run: Run): void {
    run.order = this.#random() < 0.5 ? ["full", "reduced"] : ["reduced", "full"];
    run.first = null;
    run.block = 0;
    this.#startBlock(run);
  }

  #startBlock(run: Run): void {
    run.second = 0;
    run.tallies = new Map(run.lights.map((mac) => [mac, { acked: 0, failed: 0 }]));
    const power = this.#power(run);
    if (run.end === "bridge") this.#deps.setBridgePower(power);
    else this.#applyLights(run, power);
  }

  #endBlock(run: Run, cut: boolean): void {
    const power = this.#power(run);
    const pooled = this.#pooled(run);
    // Cut while settling: nothing was measured, which is not the same as nothing lost.
    const loss = pooled.acked + pooled.failed === 0 ? null : lossOf(pooled);
    const each = [...run.tallies].map(([mac, t]) => `${mac} ${t.failed}/${t.acked + t.failed}`).join(", ");
    this.#deps.log(
      `power test (${run.end}) pair ${run.pairs + 1} at ${power}: ${loss === null ? "nothing measured" : `${percent(loss)} lost`} in ${run.second} s` +
        ` (${each})${cut ? ", cut short" : ""}`,
    );
    // The lights went away mid-block: nothing to compare.
    if (loss === null && !cut) {
      this.stop("nothing was sent to the lights under test");
      return;
    }
    if (power === run.home && loss !== null) run.homeLoss = loss;
    if (run.block === 0) {
      run.first = loss;
      // Whichever setting was cut, the next block is the other one.
      run.block = 1;
      this.#startBlock(run);
      return;
    }
    const first = run.first;
    run.pairs++;
    if (first !== null && loss !== null) {
      this.#tally[run.end].push(run.order[0] === "full" ? { full: first, reduced: loss } : { full: loss, reduced: first });
    }
    const over = this.#deps.weakLights().every((mac) => !run.lights.includes(mac));
    if (run.cuts >= MAX_CUTS || run.pairs >= PAIRS_PER_RUN || over) {
      this.#run = null;
      this.#restore(run);
      const why = over ? "the link is fine again" : run.cuts >= MAX_CUTS ? "too many blocks cut short" : "all pairs done";
      this.#deps.log(`power test (${run.end}) finished, ${why}; ${this.#verdict(run.end)}`);
      return;
    }
    this.#startPair(run);
  }

  /** What the session's pairs say so far about one end's power. */
  #verdict(end: PowerTestEnd): string {
    const pairs = this.#tally[end];
    if (pairs.length === 0) return "no pair completed this session";
    const average = (of: (pair: Loss) => number): number => pairs.reduce((sum, pair) => sum + of(pair), 0) / pairs.length;
    const reducedWins = pairs.filter((pair) => pair.reduced < pair.full).length;
    const fullWins = pairs.filter((pair) => pair.full < pair.reduced).length;
    const gain = average((pair) => pair.full - pair.reduced);
    const clear =
      Math.abs(gain) >= CLEAR_MARGIN &&
      Math.sign(gain) === Math.sign(reducedWins - fullWins) &&
      chanceOf(reducedWins, fullWins) < CLEAR_CHANCE;
    const result = !clear ? "no clear difference" : `${gain > 0 ? "reduced" : "full"} power is better`;
    return (
      `this session: ${result} (full lost ${percent(average((pair) => pair.full))}, reduced lost` +
      ` ${percent(average((pair) => pair.reduced))}; of ${pairs.length} pair(s), full won ${fullWins}, reduced won ${reducedWins})`
    );
  }

  #restore(run: Run): void {
    if (run.end === "bridge") this.#deps.setBridgePower(run.home);
    else this.#applyLights(run, run.home);
  }

  #applyLights(run: Run, power: BridgeTxPower): void {
    for (const mac of run.lights) this.#deps.setLightPower(mac, power);
  }

  #power(run: Run): BridgeTxPower {
    return run.order[run.block];
  }

  #pooled(run: Run): { acked: number; failed: number } {
    let acked = 0;
    let failed = 0;
    for (const t of run.tallies.values()) {
      acked += t.acked;
      failed += t.failed;
    }
    return { acked, failed };
  }
}

/** Two-sided sign test: how likely wins this lopsided are if the settings are equally good. */
export function chanceOf(wins: number, losses: number): number {
  const n = wins + losses;
  let ways = 1; // n choose k, from k = 0
  let tail = 0;
  for (let k = 0; k <= Math.min(wins, losses); k++) {
    tail += ways;
    ways = (ways * (n - k)) / (k + 1);
  }
  return Math.min(1, (2 * tail) / 2 ** n);
}
