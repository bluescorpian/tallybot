/**
 * Decides when to ask the designated bridge how it is, and when to put it back into bridge mode.
 *
 * Bridge mode is runtime-only on the device, which leaves it after 5 s without a host frame (the PC
 * slept). Its serial port can stay open through that, so no reconnect marks it, and the STATUS it
 * sends on the change is best-effort: a full USB buffer cuts it short and the firmware doesn't
 * repeat it. So the host polls, and acts on what each STATUS says.
 *
 * Policy only: the orchestrator (`app.ts`) sends the frames, and drives this from its watch tick.
 */

/** How often the bridge is asked for a STATUS. */
const POLL_MS = 5_000;
/**
 * The least time between a SET_BRIDGE and another one. A STATUS already on its way when the last one
 * was sent still says "not bridging", as does a v3 bridge's mid-retune one. Doubles with each one
 * the bridge doesn't confirm, up to {@link REASSERT_MAX_MS}, so one that can't bridge isn't hammered.
 */
const REASSERT_MIN_MS = 5_000;
const REASSERT_MAX_MS = 60_000;

export class BridgeWatch {
  #sincePollMs = 0;
  #sinceAssertMs = Infinity;
  /** SET_BRIDGEs sent since the bridge last confirmed it was bridging. */
  #unconfirmed = 0;

  /** A different bridge, or the same one freshly connected. */
  reset(): void {
    this.#sincePollMs = 0;
    this.#sinceAssertMs = Infinity;
    this.#unconfirmed = 0;
  }

  /** Advance time. Returns true when the bridge is due a GET_STATUS. */
  tick(elapsedMs: number): boolean {
    this.#sincePollMs += elapsedMs;
    this.#sinceAssertMs += elapsedMs;
    if (this.#sincePollMs < POLL_MS) return false;
    this.#sincePollMs = 0;
    return true;
  }

  /** The bridge was told to enter bridge mode. */
  asserted(): void {
    this.#sinceAssertMs = 0;
    this.#unconfirmed++;
  }

  /** The bridge reported whether it is bridging. Returns true when it should be told to again. */
  reported(bridging: boolean): boolean {
    if (bridging) {
      this.#unconfirmed = 0;
      return false;
    }
    const wait = Math.min(REASSERT_MIN_MS * 2 ** Math.max(0, this.#unconfirmed - 1), REASSERT_MAX_MS);
    return this.#sinceAssertMs >= wait;
  }
}
