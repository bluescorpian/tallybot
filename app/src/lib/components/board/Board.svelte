<script lang="ts">
	// Board (docs/design.md → "Concept", "Layout") — the whole rig: switcher, wiring, lights.
	//
	// Layout (top → bottom):
	//   the switcher panel: SourceChip strip, then a key per input with the camera's name under it
	//   traces from every key, meeting at the ProgramGate and fanning back out
	//   a tray per input holding its lights (TallyLight), directly below its key
	//   BoardDock: unassigned lights, along the bottom
	//
	// It is purely presentational and driven by an already-resolved view-model (see
	// $lib/components/board/types.ts + the $lib/boardState.ts mapper, which is where the "all
	// states" interpretation lives).
	//
	// The rig fills the window: columns share the width, and on a bigger window the whole drawing
	// scales up, so it reads from further away. The geometry below is in unscaled units.
	import SourceChip from "$lib/components/board/SourceChip.svelte";
	import type { SourceStatus } from "$lib/components/board/SourceChip.svelte";
	import InputKey from "$lib/components/board/InputKey.svelte";
	import LightPicker from "$lib/components/board/LightPicker.svelte";
	import Trace from "$lib/components/board/Trace.svelte";
	import ProgramGate from "$lib/components/board/ProgramGate.svelte";
	import BoardDock from "$lib/components/board/BoardDock.svelte";
	import type {
		BoardInput,
		BoardLight,
		LightActions,
		LightState,
	} from "$lib/components/board/types";
	import type { PickerInput } from "$lib/components/board/LightPicker.svelte";

	interface Props {
		inputs: BoardInput[];
		lights: BoardLight[];
		/** Source lifecycle for the chip (connected / connecting / reconnecting / setup). */
		sourceStatus?: SourceStatus;
		/** Source (ATEM) reachable — drives gate-inert + trace dimming. */
		sourceConnected?: boolean;
		sourceIp?: string | null;
		/** The switcher has several mix effects: say that the keys and wiring show ME 1. */
		multiMe?: boolean;
		/** Whether lights can be wired to inputs; false hides the picker's assign list. */
		assignable?: boolean;
		/** "Set up your ATEM →" link target (opens Settings). */
		onsetup?: () => void;
		/** Program-output override (OBS) active — gate cuts, lights idle. */
		override?: boolean;
		/** Override-source label; null in v1 (the source element stays hidden). */
		overrideSource?: string | null;
		/** What a light's menu does (assign, flash, configure, …), keyed by MAC. */
		actions?: LightActions;
		/** Bring a light into view with a highlight; `pick` also opens its menu. Bump `seq` to replay. */
		reveal?: { mac: string; pick: boolean; seq: number } | null;
		/**
		 * Dev mode only: clicking an input key takes it to program on the fake ATEM.
		 * When omitted (production / real ATEM) the keys stay non-interactive.
		 */
		oninputclick?: (inputId: string) => void;
	}
	let {
		inputs,
		lights,
		sourceStatus = "connected",
		sourceConnected = true,
		sourceIp = null,
		multiMe = false,
		assignable = true,
		override = false,
		overrideSource = null,
		actions = {},
		onsetup,
		oninputclick,
		reveal = null,
	}: Props = $props();

	// Partition lights so the union of columns + dock covers EVERY light — none can
	// fall through. A light seats in its column when its inputId matches a real
	// input; otherwise (unassigned, or an orphan assigned to a now-missing input) it
	// drops to the dock. (The mapper already nulls orphans; this is the structural
	// guarantee for the locked primitive, including props built by hand rather than by the mapper.)
	const inputIds = $derived(new Set(inputs.map((i) => i.id)));
	const lightsFor = (id: string) => lights.filter((l) => l.inputId === id);
	const unassigned = $derived(
		lights.filter((l) => l.inputId === null || !inputIds.has(l.inputId)),
	);

	const pickerInputs = $derived<PickerInput[]>(
		inputs.map((i) => ({ id: i.id, label: i.label, state: i.state })),
	);
	// What the pickers offer as assign targets — empty when assignment is off
	// (no real source), which flips LightPicker into its flash-only mode.
	const offerInputs = $derived<PickerInput[]>(assignable ? pickerInputs : []);
	// No inputs at all → a connected source reporting none (anomaly): Board shows
	// an honest notice instead of the schematic. (The no-source case is scaffolded
	// upstream in boardState.ts, so it arrives here with 4 keys, not zero.)
	const hasInputs = $derived(inputs.length > 0);

	// ── Geometry ──────────────────────────────────────────────────────────────
	// The size the drawing is laid out for: the default window's content area.
	const BASE_W = 800,
		BASE_H = 560;
	const MAX_SCALE = 1.7;
	const SCROLLBAR = 10; // always reserved, so a scrollbar appearing never changes the layout
	const MARGIN = 20;
	const STRIP_H = 50;
	const KEY_H = 58,
		KEY_MAX_W = 128,
		COL_GAP = 12;
	const NAME_H = 34; // the camera name under a key
	const PANEL_H = STRIP_H + KEY_H + NAME_H;
	const MIN_PITCH = 92,
		MAX_PITCH = 220; // column width
	const BUS = 24; // panel (or tray) to the bus
	const TRUNK = 10; // bus to the gate
	const GATE = 36;
	const CHAMFER = 12;
	const LT_W = 74,
		LT_H = Math.round((LT_W * 185) / 138);
	const LIGHT_GAP = 10;
	const TRAY_PAD = 9;
	const DOCK_GAP = 18;
	const DOCK_H = LT_H + 26;
	const HINT_H = 64;

	let viewW = $state(BASE_W);
	let viewH = $state(BASE_H);
	const scale = $derived(
		Math.min(MAX_SCALE, Math.max(1, Math.min((viewW - SCROLLBAR) / (BASE_W - SCROLLBAR), viewH / BASE_H))),
	);
	// the window in unscaled units
	const roomW = $derived((viewW - SCROLLBAR) / scale);
	const roomH = $derived(viewH / scale);

	const pitch = $derived(
		Math.min(
			MAX_PITCH,
			Math.max(MIN_PITCH, (roomW - 2 * MARGIN + COL_GAP) / Math.max(1, inputs.length)),
		),
	);
	// Few or no inputs still leave room for the panel's strip.
	const panelW = $derived(
		Math.max(inputs.length * pitch - COL_GAP, Math.min(440, roomW - 2 * MARGIN)),
	);
	// A rig that fits is centred in the window, and only a wider one scrolls sideways.
	const fits = $derived(panelW + 2 * MARGIN <= roomW + 0.5);
	const boardW = $derived(fits ? viewW / scale : panelW + 2 * MARGIN);
	const panelX = $derived((boardW - panelW) / 2);
	const cx = $derived(boardW / 2);
	const colX = (i: number) => cx + (i - (inputs.length - 1) / 2) * pitch;
	const keyW = $derived(Math.min(KEY_MAX_W, pitch - 2 * COL_GAP));
	const trayW = $derived(pitch - COL_GAP);

	const panelBottom = MARGIN + PANEL_H;
	const convBus = panelBottom + BUS;
	const gateTop = convBus + TRUNK;
	const gateBottom = gateTop + GATE;
	const divBus = gateBottom + TRUNK;
	const trayY = divBus + BUS;

	// Lights sit side by side while the column has room, then wrap.
	const perRow = $derived(
		Math.max(1, Math.floor((trayW - 2 * TRAY_PAD + LIGHT_GAP) / (LT_W + LIGHT_GAP))),
	);
	const rows = $derived(
		Math.max(1, ...inputs.map((i) => Math.ceil(lightsFor(i.id).length / perRow))),
	);
	// The dock is shown only when it holds lights. With no lights at all (first run) a hint takes
	// its place: otherwise nothing on the board says how lights get here.
	const hasDock = $derived(unassigned.length > 0);
	const noLights = $derived(lights.length === 0);
	const footH = $derived(hasDock ? DOCK_H : noLights ? HINT_H : 0);
	const trayMinH = $derived(rows * LT_H + (rows - 1) * LIGHT_GAP + 2 * TRAY_PAD);
	const bodyBottom = $derived(hasInputs ? trayY + trayMinH : panelBottom);
	const footGap = $derived(footH ? DOCK_GAP + footH : 0);
	const boardH = $derived(Math.max(roomH, bodyBottom + footGap + MARGIN));
	// The dock rests on the window's bottom edge and the trays reach down to it.
	const footY = $derived(boardH - MARGIN - footH);
	const trayH = $derived(boardH - MARGIN - footGap - trayY);

	// ── Traces: vertical, horizontal and 45° runs only ────────────────────────
	// One path per column, from its panel edge or tray (`yCol`) along the bus to the gate.
	function wire(i: number, yCol: number, yBus: number, yGate: number) {
		const x = colX(i);
		if (Math.abs(x - cx) < CHAMFER) return `M ${cx} ${yCol} V ${yGate}`;
		const side = Math.sign(cx - x);
		const back = Math.sign(yCol - yBus);
		return `M ${x} ${yCol} V ${yBus + back * CHAMFER} L ${x + side * CHAMFER} ${yBus} H ${cx} V ${yGate}`;
	}
	const converge = (i: number) => wire(i, panelBottom, convBus, gateTop);
	const diverge = (i: number) => wire(i, trayY, divBus, gateBottom);
	const gateY = gateTop + GATE / 2;
	// Override (OBS) comes in from the right; drawn only while it's active.
	const overrideWire = $derived(`M ${boardW} ${gateY} H ${cx + GATE / 2}`);

	const anyLive = $derived(inputs.some((i) => i.state === "live"));
	const gateMode = $derived(
		!sourceConnected ? "inert" : override ? "cut" : anyLive ? "hot" : "rest",
	);

	// ── Flash-to-identify: a local blink that echoes the IDENTIFY command ─────
	let flashingMac = $state<string | null>(null);
	let flashOn = $state(true);
	const displayState = (l: BoardLight): LightState =>
		flashingMac === l.mac && !flashOn ? "idle" : l.state;

	function flash(mac: string) {
		// Guard against spamming: ignore while a flash is already in flight.
		if (flashingMac !== null) return;
		actions.flash?.(mac);
		flashingMac = mac;
		flashOn = true;
		let n = 0;
		const t = setInterval(() => {
			flashOn = !flashOn;
			if (++n >= 8) {
				clearInterval(t);
				flashingMac = null;
				flashOn = true;
			}
		}, 180);
	}

	// Every picker gets the same actions; flash goes through the local blink above.
	const lightActions = $derived<LightActions>({ ...actions, flash });
	// What a picker shows: the blink applied, and a dock light never "current" on an input (an
	// orphan's inputId names an input this board doesn't have).
	const dockLights = $derived(
		unassigned.map((l) => ({ ...l, state: displayState(l), inputId: null })),
	);
</script>

<!-- .board measures the window; .scroller scrolls when the rig outgrows it. -->
<div class="board" bind:clientWidth={viewW} bind:clientHeight={viewH}>
	<div class="scroller">
		<div class="sizer" style="width:{fits ? '100%' : `${boardW * scale}px`}; height:{boardH * scale}px;">
			<div class="drawing" style="width:{boardW}px; height:{boardH}px; transform:scale({scale});">
				{#if hasInputs}
					<!-- every wire at rest first, then the energised ones on top -->
					<svg class="traces" class:dead={!sourceConnected} width={boardW} height={boardH} aria-hidden="true">
						{#each inputs as inp, i (inp.id)}
							<Trace d={converge(i)} />
							<Trace d={diverge(i)} />
						{/each}
						{#each inputs as inp, i (inp.id)}
							{#if inp.state === "live"}
								<Trace d={converge(i)} active />
								{#if !override}<Trace d={diverge(i)} active />{/if}
							{/if}
						{/each}
						{#if override}<Trace d={overrideWire} active />{/if}
					</svg>
				{/if}

				<!-- The switcher -->
				<div
					class="panel"
					style="left:{panelX}px; top:{MARGIN}px; width:{panelW}px; height:{PANEL_H}px;"
				>
					<div class="strip" style="height:{STRIP_H}px;">
						<SourceChip status={sourceStatus} ip={sourceIp ?? ""} {multiMe} {onsetup} />
					</div>
					{#if hasInputs}
						<div class="keys" class:unlit={!sourceConnected}>
							{#each inputs as inp (inp.id)}
								<div class="input" style="width:{pitch}px;">
									<div style="width:{keyW}px; height:{KEY_H}px;">
										<InputKey
											n={inp.n}
											state={inp.state}
											ariaLabel={`Input ${inp.n}: ${inp.label}`}
											onclick={oninputclick ? () => oninputclick(inp.id) : undefined}
										/>
									</div>
									<span class="name" class:live={inp.state === "live"} title={inp.label}>{inp.label}</span>
								</div>
							{/each}
						</div>
					{:else}
						<!-- a connected source reporting no inputs: fake keys would lie -->
						<div class="no-inputs">
							<strong>No inputs detected</strong>
							The switcher is connected but reported no inputs.
						</div>
					{/if}
				</div>

				{#if hasInputs}
					<div class="abs" style="left:{cx - GATE / 2}px; top:{gateTop}px; width:{GATE}px;">
						<ProgramGate mode={gateMode} ariaLabel="Program output gate" />
					</div>

					{#each inputs as inp, i (inp.id)}
						<div
							class="tray"
							style="left:{colX(i) - trayW / 2}px; top:{trayY}px; width:{trayW}px; height:{trayH}px; padding:{TRAY_PAD}px; gap:{LIGHT_GAP}px;"
						>
							{#each lightsFor(inp.id) as light (light.mac)}
								<div style="width:{LT_W}px;">
									<LightPicker
										light={{ ...light, state: displayState(light) }}
										inputs={offerInputs}
										actions={lightActions}
										reveal={reveal?.mac === light.mac ? reveal : null}
									/>
								</div>
							{/each}
						</div>
					{/each}
				{/if}

				{#if hasDock}
					<div class="abs" style="left:{panelX}px; top:{footY}px; width:{panelW}px; height:{footH}px;">
						<BoardDock
							lights={dockLights}
							pickerInputs={offerInputs}
							lightWidth={LT_W}
							actions={lightActions}
							{reveal}
						/>
					</div>
				{:else if noLights}
					<div
						class="abs no-lights"
						style="left:{panelX}px; top:{footY}px; width:{panelW}px; height:{footH}px;"
					>
						<strong>No lights yet</strong>
						<span>Plug a light into this PC by USB to add it.</span>
					</div>
				{/if}
			</div>
		</div>
	</div>
</div>

<style>
	.board {
		/* shared by the columns and the dock: one recessed tray */
		--tray: var(--well);
		--tray-edge: inset 0 1px 3px oklch(0 0 0 / 0.5), 0 1px 0 oklch(0.34 0.004 260);
		flex: 1 1 auto;
		min-width: 0;
		overflow: hidden;
		background: var(--grain), var(--board);
	}
	.scroller {
		width: 100%;
		height: 100%;
		overflow: auto;
	}
	.sizer {
		position: relative;
		overflow: hidden;
	}
	.drawing {
		position: absolute;
		top: 0;
		left: 0;
		transform-origin: 0 0;
	}
	.abs,
	.traces {
		position: absolute;
	}
	.traces {
		inset: 0;
		pointer-events: none;
	}
	.traces.dead {
		opacity: 0.5;
	}

	/* the switcher's body: a powder-coated slab standing on the bench */
	.panel {
		position: absolute;
		box-sizing: border-box;
		border-radius: 16px;
		background: var(--grain), linear-gradient(180deg, oklch(0.335 0.004 260), var(--panel));
		box-shadow:
			inset 0 1px 0 oklch(0.46 0.004 260),
			inset 0 -1px 0 oklch(0.2 0.003 260),
			0 0 0 1px oklch(0.17 0.003 260),
			0 6px 14px oklch(0 0 0 / 0.35);
	}
	.strip {
		padding: 0 20px;
	}
	.keys {
		display: flex;
		justify-content: center;
	}
	.keys.unlit {
		opacity: 0.55;
	}
	.input {
		/* never shrunk: the columns are a touch wider than the panel, and the keys must stay on their traces */
		flex: none;
		display: flex;
		flex-direction: column;
		align-items: center;
		min-width: 0;
	}
	.name {
		box-sizing: border-box;
		width: 100%;
		padding: 8px 12px 0;
		text-align: center;
		font-size: 0.8125rem;
		font-weight: 500;
		line-height: 1.3;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.name.live {
		font-weight: 600;
	}
	.no-inputs {
		display: flex;
		flex-direction: column;
		gap: 2px;
		padding: 14px 20px;
		font-size: 0.8125rem;
		color: var(--muted-foreground);
	}
	.no-inputs strong {
		font-size: 0.875rem;
		font-weight: 600;
		color: var(--foreground);
	}

	.tray {
		position: absolute;
		box-sizing: border-box;
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		align-content: flex-start;
		border-radius: 8px;
		background: var(--tray);
		box-shadow: var(--tray-edge);
	}

	/* first run: the dock's place, dashed because it's waiting to be filled */
	.no-lights {
		display: flex;
		flex-direction: column;
		justify-content: center;
		gap: 2px;
		box-sizing: border-box;
		padding: 0 18px;
		border-radius: 8px;
		border: 1.5px dashed oklch(0.46 0.004 260);
		font-size: 0.8125rem;
		color: var(--muted-foreground);
	}
	.no-lights strong {
		font-size: 0.875rem;
		font-weight: 600;
		color: var(--foreground);
	}
</style>
