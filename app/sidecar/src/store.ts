/**
 * Persisted configuration — the device-to-input assignments (and the ATEM IP) that
 * must survive an app restart (docs/architecture.md "Device Identity").
 *
 * State is a small JSON file: the source IP plus, keyed by device MAC, the input a
 * device is assigned to, the MEs it follows and its brightness. The in-memory copy is the
 * working set; every mutation writes the file back **atomically** (temp file, fsync,
 * rename) so neither a crash nor a power cut mid-write can corrupt it, and writes are
 * serialised so they can't interleave. Loading a missing file yields empty defaults; a
 * partially-recognised file is salvaged field-by-field rather than thrown away, so a bad
 * entry never costs the user their whole configuration. A file that isn't JSON at all is
 * kept as `.corrupt` and reported in {@link ConfigStore.damaged}.
 *
 * The store owns *persistence only* — it has no opinion about tally or sockets. The
 * orchestrator (`src/app.ts`) merges this with live connection state for the engine.
 */

import { copyFile, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

import { DEFAULT_MIX_EFFECTS, normalizeMixEffects } from "./engine.ts";
import { DEFAULT_BRIGHTNESS, ESPNOW_CHANNEL, Transport, isEspnowChannel, isMac } from "./protocol.ts";

/** One device's persisted configuration. */
export interface DeviceConfig {
  /** The input this device is assigned to, or null when unassigned. */
  inputId: number | null;
  /** Per-device LED brightness, 0–255. */
  brightness: number;
  /**
   * The MEs (0-based) the device's tally follows, in canonical form ({@link normalizeMixEffects}).
   * Omitted for the default, ME 1 only, so a single-ME rig's file never carries it.
   */
  mixEffects?: number[];
  /**
   * SSID the device was provisioned to join. Set when the app provisions it, and adopted from
   * the SSID the device's STATUS reports while cabled (its NVS value, the source of truth), so
   * the board can show "On <network>" for a light that isn't plugged in. Omitted when unset (so
   * a device with no WiFi config keeps the minimal `{ inputId, brightness }` shape).
   */
  ssid?: string;
  /**
   * The protocol version the device last reported (its HELLO), and its provisioned transport (the
   * wire {@link Transport} value its STATUS reports, or ESP-NOW when it was heard over the radio).
   * Recorded so the sidecar knows which ESP-NOW lights can't follow a channel change while they
   * aren't connected. Omitted until known.
   */
  protocolVersion?: number;
  transport?: number;
}

/** What {@link ConfigStore.noteReported} records about a device; an absent field is left as it is. */
export interface DeviceReport {
  protocolVersion?: number;
  transport?: number;
}

/** Current on-disk schema version, so a future format change can migrate. */
const SCHEMA_VERSION = 1;

interface PersistedShape {
  version: number;
  sourceIp: string | null;
  /**
   * MAC of the device designated as *the* ESP-NOW bridge, or null. Session-level (like
   * `sourceIp`), not per-device — there is one bridge at a time, and the designation must
   * survive restarts so a replugged bridge re-asserts automatically (v1.3 spec).
   */
  bridgeMac: string | null;
  /** The rig's ESP-NOW channel (1–13), session-level like `bridgeMac`. */
  espnowChannel: number;
  /**
   * The transmit power test (`power-test.ts`). Absent, and so invisible in the UI, unless someone
   * adds it to the file by hand; once there, the operator can turn it off and on in settings.
   */
  powerTest?: boolean;
  devices: Record<string, DeviceConfig>;
}

/**
 * The session-level settings, as loaded and held in memory. Everything here is persisted, so a
 * runtime-only setting (the bridge's transmit power) lives in the orchestrator instead.
 */
interface Session {
  sourceIp: string | null;
  bridgeMac: string | null;
  espnowChannel: number;
  powerTest?: boolean;
}

const DEFAULT_SESSION: Session = {
  sourceIp: null,
  bridgeMac: null,
  espnowChannel: ESPNOW_CHANNEL,
};

function isByte(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255;
}

function isDefaultMixEffects(list: readonly number[]): boolean {
  return list.length === DEFAULT_MIX_EFFECTS.length && list.every((i, n) => i === DEFAULT_MIX_EFFECTS[n]);
}

/** Coerce one parsed device entry, or null if it has nothing usable. */
function coerceDevice(value: unknown): DeviceConfig | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as {
    inputId?: unknown;
    brightness?: unknown;
    mixEffects?: unknown;
    ssid?: unknown;
    protocolVersion?: unknown;
    transport?: unknown;
  };
  const inputId =
    typeof raw.inputId === "number" && Number.isInteger(raw.inputId) ? raw.inputId : null;
  const brightness = isByte(raw.brightness) ? raw.brightness : DEFAULT_BRIGHTNESS;
  const device: DeviceConfig = { inputId, brightness };
  // An unreadable list falls back to the default (ME 1) rather than costing the device its entry.
  const mixEffects = normalizeMixEffects(raw.mixEffects);
  if (mixEffects && !isDefaultMixEffects(mixEffects)) device.mixEffects = mixEffects;
  // Keep the key absent when there's no SSID, so a non-WiFi device stays `{ inputId, brightness }`.
  if (typeof raw.ssid === "string" && raw.ssid !== "") device.ssid = raw.ssid;
  if (isByte(raw.protocolVersion)) device.protocolVersion = raw.protocolVersion;
  if (isByte(raw.transport)) device.transport = raw.transport;
  return device;
}

/** Salvage whatever is recognisable from a parsed file; unknown shapes → defaults. */
function coerceShape(value: unknown): { session: Session; devices: Map<string, DeviceConfig> } {
  const devices = new Map<string, DeviceConfig>();
  if (typeof value !== "object" || value === null) return { session: { ...DEFAULT_SESSION }, devices };
  const raw = value as {
    sourceIp?: unknown;
    bridgeMac?: unknown;
    espnowChannel?: unknown;
    powerTest?: unknown;
    devices?: unknown;
  };
  const sourceIp = typeof raw.sourceIp === "string" ? raw.sourceIp : null;
  // A stored bridge MAC must be a full MAC to be trusted (anything else is garbage from a hand-
  // edited or corrupt file); fall back to "no bridge" rather than re-asserting onto a bogus MAC.
  const bridgeMac = typeof raw.bridgeMac === "string" && isMac(raw.bridgeMac) ? raw.bridgeMac : null;
  // A channel the firmware would refuse falls back to the default rather than strand the bridge.
  const espnowChannel =
    typeof raw.espnowChannel === "number" && isEspnowChannel(raw.espnowChannel)
      ? raw.espnowChannel
      : ESPNOW_CHANNEL;
  if (typeof raw.devices === "object" && raw.devices !== null) {
    for (const [mac, entry] of Object.entries(raw.devices)) {
      // Drop keys that aren't a full MAC. Devices are keyed by their 6-octet MAC;
      // a short key (e.g. a 3-octet tail) is legacy garbage that would surface as a
      // phantom offline device, so it self-heals on load rather than persisting.
      if (!isMac(mac)) continue;
      const device = coerceDevice(entry);
      if (device) devices.set(mac, device);
    }
  }
  const session: Session = { sourceIp, bridgeMac, espnowChannel };
  if (typeof raw.powerTest === "boolean") session.powerTest = raw.powerTest;
  return { session, devices };
}

/** The loaded file wasn't readable JSON. `keptAs` is its copy, or null if copying failed too. */
export interface DamagedFile {
  keptAs: string | null;
}

export class ConfigStore {
  readonly #filePath: string;
  /** Set when the file on disk was unreadable, so the store started from defaults. */
  readonly damaged: DamagedFile | null;
  readonly #session: Session;
  readonly #devices: Map<string, DeviceConfig>;
  /** Serialises writes so two saves can't interleave on the temp file. */
  #writeChain: Promise<void> = Promise.resolve();

  private constructor(
    filePath: string,
    session: Session,
    devices: Map<string, DeviceConfig>,
    damaged: DamagedFile | null = null,
  ) {
    this.#filePath = filePath;
    this.damaged = damaged;
    this.#session = session;
    this.#devices = devices;
  }

  /**
   * Load the config at `filePath`. A missing file is not an error — it yields empty
   * defaults (the first save creates it). Other read errors propagate.
   */
  static async load(filePath: string): Promise<ConfigStore> {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return new ConfigStore(filePath, { ...DEFAULT_SESSION }, new Map());
      }
      throw err;
    }
    let parsed: unknown;
    let damaged: DamagedFile | null = null;
    try {
      parsed = JSON.parse(text.replace(/^\uFEFF/, "")); // a Windows editor may add a byte-order mark
    } catch {
      // Start from defaults rather than refuse to launch, but keep the file: the next save would
      // overwrite it, and a slip while editing by hand shouldn't cost every assignment.
      parsed = null;
      const copy = `${filePath}.corrupt`;
      damaged = await copyFile(filePath, copy).then(
        () => ({ keptAs: copy }),
        () => ({ keptAs: null }),
      );
    }
    const { session, devices } = coerceShape(parsed);
    return new ConfigStore(filePath, session, devices, damaged);
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  get sourceIp(): string | null {
    return this.#session.sourceIp;
  }

  /** MAC of the designated ESP-NOW bridge, or null when none is designated. */
  get bridgeMac(): string | null {
    return this.#session.bridgeMac;
  }

  /** The rig's ESP-NOW channel (1–13; {@link ESPNOW_CHANNEL} until one is set). */
  get espnowChannel(): number {
    return this.#session.espnowChannel;
  }

  /** Whether the transmit power test is on, or null when the file doesn't mention it. */
  get powerTest(): boolean | null {
    return this.#session.powerTest ?? null;
  }

  /** The persisted config for one device, if any. */
  device(mac: string): DeviceConfig | undefined {
    return this.#devices.get(mac);
  }

  /** Every persisted device entry, as `[mac, config]` pairs. */
  devices(): Array<[string, DeviceConfig]> {
    return [...this.#devices.entries()];
  }

  // ── Mutations (each persists) ────────────────────────────────────────────────

  setSourceIp(ip: string | null): Promise<void> {
    this.#session.sourceIp = ip;
    return this.#persist();
  }

  /** Designate (or clear, with null) the ESP-NOW bridge — one per session, survives restarts. */
  setBridgeMac(mac: string | null): Promise<void> {
    this.#session.bridgeMac = mac;
    return this.#persist();
  }

  /**
   * Set the rig's ESP-NOW channel. Throws a RangeError, changing nothing, outside 1–13: a caller
   * bug, not a failed save (the orchestrator refuses a bad channel before it gets here).
   */
  setEspnowChannel(channel: number): Promise<void> {
    if (!isEspnowChannel(channel)) throw new RangeError(`not an ESP-NOW channel (1–13): ${channel}`);
    this.#session.espnowChannel = channel;
    return this.#persist();
  }

  /** Turn the power test on or off. Ignored unless the file already mentions it. */
  setPowerTest(enabled: boolean): Promise<void> {
    if (this.#session.powerTest === undefined) return Promise.resolve();
    this.#session.powerTest = enabled;
    return this.#persist();
  }

  /** Bind a device to an input. */
  assign(mac: string, inputId: number): Promise<void> {
    this.#ensure(mac).inputId = inputId;
    return this.#persist();
  }

  /** Unbind a device — its brightness is kept for when it's reassigned. */
  unassign(mac: string): Promise<void> {
    const device = this.#devices.get(mac);
    if (device) device.inputId = null;
    return this.#persist();
  }

  setBrightness(mac: string, brightness: number): Promise<void> {
    this.#ensure(mac).brightness = Math.max(0, Math.min(255, Math.round(brightness)));
    return this.#persist();
  }

  /**
   * Set the MEs a device's tally follows. Throws a RangeError, changing nothing, on a list
   * {@link normalizeMixEffects} rejects: a caller bug (the orchestrator refuses one first).
   */
  setMixEffects(mac: string, mixEffects: readonly number[]): Promise<void> {
    const list = normalizeMixEffects(mixEffects);
    if (!list) throw new RangeError(`not a list of ME indices: ${JSON.stringify(mixEffects)}`);
    const device = this.#ensure(mac);
    if (isDefaultMixEffects(list)) delete device.mixEffects;
    else device.mixEffects = list;
    return this.#persist();
  }

  /** Remember (or clear) the SSID a device was provisioned to join over USB. */
  setSsid(mac: string, ssid: string | null): Promise<void> {
    const device = this.#ensure(mac);
    if (ssid === null || ssid === "") delete device.ssid;
    else device.ssid = ssid;
    return this.#persist();
  }

  /**
   * Record what a device reported (its protocol version, its provisioned transport). Writes only
   * when something changed, since STATUS streams; resolves at once otherwise.
   */
  noteReported(mac: string, report: DeviceReport): Promise<void> {
    const device = this.#ensure(mac);
    let changed = false;
    if (report.protocolVersion !== undefined && device.protocolVersion !== report.protocolVersion) {
      device.protocolVersion = report.protocolVersion;
      changed = true;
    }
    if (report.transport !== undefined && device.transport !== report.transport) {
      device.transport = report.transport;
      changed = true;
    }
    return changed ? this.#persist() : Promise.resolve();
  }

  #ensure(mac: string): DeviceConfig {
    let device = this.#devices.get(mac);
    if (!device) {
      device = { inputId: null, brightness: DEFAULT_BRIGHTNESS };
      this.#devices.set(mac, device);
    }
    return device;
  }

  // ── Persistence ──────────────────────────────────────────────────────────────

  /**
   * Wait for any in-flight and queued writes to finish (shutdown / tests). Never rejects: each
   * write's failure belongs to the mutation that queued it.
   */
  flush(): Promise<void> {
    return this.#writeChain;
  }

  /** Snapshot the working set and queue an atomic write of it. */
  #persist(): Promise<void> {
    // Prune entries that carry no real configuration so the file stays tidy. An ESP-NOW light is
    // kept regardless: the channel picker has to know about it while it's away.
    const devices: Record<string, DeviceConfig> = {};
    for (const [mac, config] of this.#devices) {
      if (
        config.inputId === null &&
        config.brightness === DEFAULT_BRIGHTNESS &&
        config.mixEffects === undefined &&
        config.ssid == null &&
        config.transport !== Transport.ESPNOW
      )
        continue;
      const entry: DeviceConfig = { inputId: config.inputId, brightness: config.brightness };
      // Optional keys are omitted when unset (keeps the file minimal).
      if (config.mixEffects !== undefined) entry.mixEffects = config.mixEffects;
      if (config.ssid != null) entry.ssid = config.ssid;
      if (config.protocolVersion !== undefined) entry.protocolVersion = config.protocolVersion;
      if (config.transport !== undefined) entry.transport = config.transport;
      devices[mac] = entry;
    }
    const payload: PersistedShape = { version: SCHEMA_VERSION, ...this.#session, devices };
    const json = `${JSON.stringify(payload, null, 2)}\n`;
    // This write's own result goes to its caller (it rejects if the write failed), but the chain
    // carries on past a failure: every write is the whole working set, so the next one retries
    // everything a failed one lost. A chain left rejected would skip every later write.
    const write = this.#writeChain.then(() => this.#writeAtomically(json));
    this.#writeChain = write.catch(() => {});
    return write;
  }

  async #writeAtomically(json: string): Promise<void> {
    await mkdir(dirname(this.#filePath), { recursive: true });
    const tmp = `${this.#filePath}.tmp`;
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(json, "utf8");
      // On disk before the rename makes it the file: otherwise a power cut can leave it empty.
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, this.#filePath); // atomic on the same filesystem
  }
}
