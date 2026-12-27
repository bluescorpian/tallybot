<script lang="ts" module>
	// The program-output gate's visual modes:
	//   rest  — connected, nothing live: closed contact, grey
	//   hot   — live signal passing through: closed contact, signal blue
	//   cut   — override active: the contact is open, red
	//   inert — source disconnected: dimmed (no signal to gate)
	export type GateMode = "hot" | "rest" | "cut" | "inert";
</script>

<script lang="ts">
	// Program-output gate (docs/design.md → "Program-output gate"): the one node every trace
	// passes through between the inputs and the lights. Drawn as a schematic switch contact, so
	// the shape itself says whether signal gets through: closed (a straight wire) or open.
	// Size is container-driven: set the parent's width.
	interface Props {
		mode?: GateMode;
		ariaLabel?: string;
	}
	let { mode = "rest", ariaLabel }: Props = $props();
</script>

<svg
	class="gate {mode}"
	viewBox="0 0 36 36"
	role={ariaLabel ? "img" : undefined}
	aria-label={ariaLabel}
>
	<circle class="body" cx="18" cy="18" r="16.5" />
	<path class="wire" d="M18 0V11M18 25V36" />
	<path class="wire" d={mode === "cut" ? "M18 25L27 13" : "M18 25V11"} />
	<circle class="terminal" cx="18" cy="11" r="2.75" />
	<circle class="terminal" cx="18" cy="25" r="2.75" />
</svg>

<style>
	.gate {
		--ink: oklch(0.62 0.006 250);
		display: block;
		width: 100%;
	}
	.body {
		fill: var(--background);
		stroke: var(--ink);
		stroke-width: 2;
	}
	.wire {
		fill: none;
		stroke: var(--ink);
		stroke-width: 3;
	}
	.terminal {
		fill: var(--background);
		stroke: var(--ink);
		stroke-width: 2;
	}
	.hot {
		--ink: var(--signal);
	}
	.cut {
		--ink: var(--destructive);
	}
	.inert {
		--ink: oklch(0.78 0.004 250);
	}
</style>
