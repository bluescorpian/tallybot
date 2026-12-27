// AppState → board view-model. The single home for the board's "all states"
// interpretation: it turns the sidecar snapshot (sidecar/src/ipc.ts, imported
// type-only via the $ipc alias so it's erased from the bundle) into the props
// the locked <Board> renders. The page feeds it the live snapshot under Tauri, or the
// mock board's ($lib/mock/board.svelte.ts) in a plain browser.
import type { AppState, Device, Input } from "$ipc";
import type {
	BoardInput,
	BoardLight,
	InputState,
	LightState,
} from "$lib/components/board/types";
import type { SourceStatus } from "$lib/components/board/SourceChip.svelte";

/**
 * Input key state. `unknown` (the source can't be trusted) maps to `idle`: an
 * input key is a physical ATEM button, and a powered-off ATEM just shows unlit
 * buttons — there's no separate "unknown" look on the key. (The *lights* still
 * fault — see `lightState` — because a connected light must not be told the
 * source is safely idle when it isn't.)
 */
function inputState(tally: Input["tally"]): InputState {
	return tally === "unknown" ? "idle" : tally;
}

/** Concise on-board label: the last two octets of the full MAC (e.g. `dc:6c`). */
export function shortMac(mac: string): string {
	return mac.split(":").slice(-2).join(":");
}

/**
 * Provisioning and firmware fields a light carries straight through from the device
 * snapshot (the wired indicator, the Configure pane and the firmware-update row read
 * these). `provisionedMode`/`ssid`
 * are optional on the wire (older sidecar builds omit them) → default to null.
 */
function provisioning(d: Device, rigChannel: number) {
	// STATUS's channel means something only for a light set up for ESP-NOW; the bridge's own channel
	// is the rig's (SET_BRIDGE retunes it), so it's never flagged.
	const espnowLight = d.provisionedMode === "espnow" && !d.bridge && d.espnowChannel != null;
	return {
		transport: d.transport,
		provisionedMode: d.provisionedMode ?? null,
		ssid: d.ssid ?? null,
		wifiState: d.wifiState,
		rssi: d.rssi,
		protocolVersion: d.protocolVersion,
		bridge: d.bridge ?? false,
		espnowChannel: espnowLight ? { stored: d.espnowChannel!, rig: rigChannel } : null,
		weakLink: d.link === "weak",
		// Whether that version is out of date depends on the firmware this app bundles, which the
		// page knows and this mapper doesn't: it applies `FlashSession.outdated` ($lib/flasher/session.svelte).
		firmwareOutdated: false,
		firmwareVersion: d.firmware.kind === "reported" ? d.firmware.version : null,
		firmwareAvailable: null,
	};
}

/**
 * The light's ME choice, or null when there's none to offer: a one-ME switcher (or none reported)
 * with the light on ME 1. A light still set to an ME the switcher lacks keeps the row, so it can
 * be moved back.
 */
function meChoice(d: Device, count: number): BoardLight["mixEffects"] {
	const onlyMe1 = d.mixEffects.length === 1 && d.mixEffects[0] === 0;
	if (count <= 1 && onlyMe1) return null;
	return { following: d.mixEffects, count };
}

export function inputToBoard(i: Input): BoardInput {
	return { id: String(i.id), n: i.id, label: i.label, state: inputState(i.tally) };
}

/**
 * No-source scaffold: before the first successful connection there are no real
 * inputs, so the board falls back to a default ATEM Mini (4 idle keys) rather
 * than collapsing. Keys are pure context — assignment is disabled (no real
 * source), so the labels are only cosmetic. Used only when `noSource` (below);
 * a *connected* source reporting zero inputs is a different case (it keeps its
 * empty input list, so the board shows an honest "no inputs" notice instead).
 */
const DEFAULT_INPUTS: BoardInput[] = [1, 2, 3, 4].map((n) => ({
	id: String(n),
	n,
	label: `Camera ${n}`,
	state: "idle",
}));

/**
 * A light with no source to assign against: it sits in the dock (unassigned),
 * viewable and — when online — flashable, but cannot be wired to an input.
 * Offline keeps its device-blue; everything else shows the setup colour.
 */
function dockLight(d: Device, rigChannel: number, meCount: number): BoardLight {
	return {
		mac: d.mac,
		label: shortMac(d.mac),
		inputId: null,
		state: d.state === "offline" ? "offline" : "setup",
		brightness: d.brightness,
		mixEffects: meChoice(d, meCount),
		...provisioning(d, rigChannel),
	};
}

/**
 * Device LED state, resolving every case the primitive can show:
 *   offline               → offline (steady blue, device-local)
 *   unassigned / orphan   → setup   (white, sits in the dock)
 *   assigned + override   → idle    (the gate blocks program — every light idles)
 *   assigned + tally      → the device's own tally, with `unknown` → fault (flashing
 *                           blue: the sidecar drives connected lights to fault when it
 *                           can't trust the source — never a confident idle). The
 *                           device's tally, not its input's: a light follows its own
 *                           MEs, while the input key shows ME 1.
 *
 * A device is only *seated* when its `inputId` is actually present in the current
 * input list. An assignment to a now-missing input (e.g. a bigger switcher's input
 * this source doesn't report) is an *orphan*: assignments are global and survive
 * source changes (docs/design.md / store.ts), so we don't drop it — we route it to the
 * dock (inputId null → setup) so it stays visible and re-seats if the input
 * returns. A disconnect that *retains* its inputs keeps them in the list, so those
 * lights stay seated and fault (per docs/design.md) — this only catches absent inputs.
 */
export function deviceToBoard(
	d: Device,
	inputs: Input[],
	override: boolean,
	rigChannel: number,
	meCount: number,
): BoardLight {
	const seated = d.inputId !== null && inputs.some((i) => i.id === d.inputId);
	const inputId = seated ? String(d.inputId) : null;
	let state: LightState;
	if (d.state === "offline") state = "offline";
	else if (d.state === "unassigned" || !seated) state = "setup";
	else if (override) state = "idle";
	else {
		const tally = d.tally ?? "unknown";
		state = tally === "unknown" ? "fault" : tally;
	}
	return {
		mac: d.mac,
		label: shortMac(d.mac),
		inputId,
		state,
		brightness: d.brightness,
		mixEffects: meChoice(d, meCount),
		...provisioning(d, rigChannel),
	};
}

/**
 * Source lifecycle for the chip. The schema carries more than a boolean:
 * `connection` is three-valued and `ip === null` means *never configured*. We
 * keep all four apart so the chip can spin while reconnecting and prompt setup
 * when there's nothing to connect to yet:
 *   connected               → connected
 *   connecting              → connecting
 *   disconnected + ip set   → disconnected (lost a known source; auto-reconnect)
 *   disconnected + ip null  → unconfigured (first run — go set one up)
 */
function sourceStatus(source: AppState["source"]): SourceStatus {
	if (source.connection === "connected") return "connected";
	if (source.connection === "connecting") return "connecting";
	return source.ip === null ? "unconfigured" : "disconnected";
}

export interface BoardProps {
	inputs: BoardInput[];
	lights: BoardLight[];
	/** Full source lifecycle for the chip (spinner / IP / setup link). */
	sourceStatus: SourceStatus;
	/** True only when reachable — drives gate-inert + trace dimming. */
	sourceConnected: boolean;
	sourceIp: string | null;
	/** The switcher has several mix effects, and the keys show only the first one's buses. */
	multiMe: boolean;
	/** Whether lights can be wired to inputs (false when there are no real inputs). */
	assignable: boolean;
	override: boolean;
	overrideSource: string | null;
}

export function toBoardProps(state: AppState): BoardProps {
	const override = state.programGate.active;
	const connected = state.source.connection === "connected";
	const real = state.inputs;

	// No real inputs and no live source → scaffold a default ATEM Mini so the
	// board keeps its shape (the chip says why). A *connected* source with zero
	// inputs is the anomaly case: keep its empty list so Board shows the notice.
	const noSource = !connected && real.length === 0;
	// Assignment needs a real input list to target — true even while a known
	// source is briefly disconnected (its inputs are retained), false for the
	// scaffold and the zero-inputs anomaly.
	const assignable = real.length > 0;

	return {
		inputs: noSource ? DEFAULT_INPUTS : real.map(inputToBoard),
		lights: state.devices.map((d) =>
			assignable
				? deviceToBoard(d, real, override, state.espnow.channel, state.source.mixEffectCount)
				: dockLight(d, state.espnow.channel, state.source.mixEffectCount),
		),
		sourceStatus: sourceStatus(state.source),
		sourceConnected: connected,
		sourceIp: state.source.ip,
		multiMe: state.source.mixEffectCount > 1,
		assignable,
		override,
		overrideSource: state.programGate.source,
	};
}

/**
 * The snapshot as the board should show it while the sidecar is down (crashed and being
 * restarted). The last snapshot is the dead process's word, so nothing in it can be
 * presented as live — but the rig stays visible. It reuses the states that already mean
 * this: every light is **offline** (literally true — each has lost the sidecar, and the
 * physical LEDs are going device-local blue), and the source reads as **connecting**
 * (chip spinner, gate inert, keys idle), since the engine reconnects once it's back.
 * The page's error banner carries the reason.
 */
export function sidecarLost(state: AppState): AppState {
	return {
		...state,
		source: { ...state.source, connection: "connecting" },
		inputs: state.inputs.map((i) => ({ ...i, tally: "unknown" })),
		devices: state.devices.map((d) => ({ ...d, state: "offline" })),
	};
}
