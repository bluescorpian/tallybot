/**
 * Looks for the ATEM elsewhere on the network while its saved address doesn't answer, because a
 * DHCP lease can move it. It only finds: the orchestrator (`app.ts`) tells the operator, who decides
 * whether to switch.
 *
 * Driven by the orchestrator's watch tick, so elapsed time is counted in ticks and tests step it.
 */

import { describeError } from "./faults.ts";
import type { SourceScanHit } from "./ipc.ts";

/** How long the saved address may go unanswered before the first sweep: past an ordinary reconnect. */
const FIRST_SWEEP_MS = 15_000;
/** The waits between sweeps, counted from the end of one to the start of the next; the last repeats. */
const SWEEP_BACKOFF_MS = [60_000, 120_000, 240_000, 300_000] as const;

/** One stretch of the saved address not answering. */
interface Outage {
  ip: string;
  waitedMs: number;
  /** Sweeps started so far. */
  sweeps: number;
  sweeping: boolean;
}

export interface AtemFinderDeps {
  /** Sweep the network, joining a sweep already in flight. */
  sweep: () => Promise<SourceScanHit[]>;
  /** A sweep ended with `savedIp` still unanswered: the ATEM to offer, or null when there is none. */
  onResult: (savedIp: string, hit: SourceScanHit | null) => void;
  log: (message: string) => void;
}

export class AtemFinder {
  readonly #deps: AtemFinderDeps;
  #outage: Outage | null = null;

  constructor(deps: AtemFinderDeps) {
    this.#deps = deps;
  }

  /** The saved address that isn't answering, or null when there is nothing to look for. */
  setUnanswered(ip: string | null): void {
    if (ip === (this.#outage?.ip ?? null)) return;
    this.#outage = ip === null ? null : { ip, waitedMs: 0, sweeps: 0, sweeping: false };
  }

  tick(elapsedMs: number): void {
    const outage = this.#outage;
    if (outage === null || outage.sweeping) return;
    outage.waitedMs += elapsedMs;
    const wait =
      outage.sweeps === 0
        ? FIRST_SWEEP_MS
        : SWEEP_BACKOFF_MS[Math.min(outage.sweeps, SWEEP_BACKOFF_MS.length) - 1]!;
    if (outage.waitedMs >= wait) void this.#sweep(outage);
  }

  async #sweep(outage: Outage): Promise<void> {
    outage.sweeping = true;
    outage.sweeps++;
    this.#deps.log(`ATEM at ${outage.ip} isn't answering; looking for it on the network`);
    let hits: SourceScanHit[] = [];
    try {
      hits = await this.#deps.sweep();
    } catch (err) {
      this.#deps.log(`looking for the ATEM failed: ${describeError(err)}`);
    }
    outage.sweeping = false;
    outage.waitedMs = 0;
    // It connected, or the operator changed the address, while the sweep ran.
    if (this.#outage !== outage) return;
    this.#deps.onResult(outage.ip, chooseAtem(hits, outage.ip));
  }
}

/**
 * The switcher to offer in place of the one at `savedIp`: one on the same /24 if any, since a DHCP
 * move stays on the network it was on. Null when none answered, or when the saved address itself
 * did: then the ATEM hasn't moved and the ordinary reconnect will reach it.
 */
export function chooseAtem(hits: readonly SourceScanHit[], savedIp: string): SourceScanHit | null {
  if (hits.some((hit) => hit.ip === savedIp)) return null;
  const network = savedIp.slice(0, savedIp.lastIndexOf(".") + 1);
  return hits.find((hit) => hit.ip.startsWith(network)) ?? hits[0] ?? null;
}
