<script lang="ts" module>
	export type InputState = "live" | "preview" | "idle";
</script>

<script lang="ts">
	// A single ATEM-style input key: center-lit, always-backlit, moulded number.
	// Fills its parent, which sets both dimensions. The live key spills the most light: on a
	// wall of inputs the one on air has to win at a glance.
	interface Props {
		/** Number shown centered on the key face. */
		n: number | string;
		/** Tally state — drives the backlight colour and strength. */
		state?: InputState;
		/** When provided, the key renders as a clickable button. */
		onclick?: (event: MouseEvent) => void;
		class?: string;
		ariaLabel?: string;
	}

	let {
		n,
		state = "idle",
		onclick,
		class: className = "",
		ariaLabel,
	}: Props = $props();
</script>

{#if onclick}
	<button
		type="button"
		class="key {state} {className}"
		{onclick}
		aria-label={ariaLabel}
	>
		<span class="key-num">{n}</span>
	</button>
{:else}
	<div
		class="key {state} {className}"
		role={ariaLabel ? "img" : undefined}
		aria-label={ariaLabel}
	>
		<span class="key-num">{n}</span>
	</div>
{/if}

<style>
	/* A frosted silicone key standing in a cut-out, as on an ATEM Mini: lit from underneath, so
	   it's hottest in the middle and the light catches the walls of the well. */
	.key {
		--lens: var(--silicone);
		--core: color-mix(in oklab, var(--lens), white 10%);
		--spill: transparent;
		width: 100%;
		height: 100%;
		border: none;
		border-radius: 12px;
		display: flex;
		align-items: center;
		justify-content: center;
		font: inherit;
		color: oklch(0.2 0.004 260);
		background: radial-gradient(85% 100% at 50% 45%, var(--core), var(--lens) 80%);
		box-shadow:
			inset 0 1px 1px oklch(1 0 0 / 0.35),
			inset 0 -3px 4px oklch(0 0 0 / 0.22),
			0 0 0 3px oklch(0.17 0.003 260),
			0 1px 0 3px oklch(0.4 0.004 260),
			0 0 26px 3px var(--spill);
	}
	button.key {
		cursor: pointer;
	}
	button.key:active {
		transform: translateY(1px);
	}
	button.key:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 5px;
	}
	.key.live {
		--lens: var(--live);
		--core: var(--live-core);
		--spill: color-mix(in oklab, var(--live), transparent 55%);
	}
	.key.preview {
		--lens: var(--preview);
		--core: var(--preview-core);
		--spill: color-mix(in oklab, var(--preview), transparent 75%);
	}

	.key-num {
		font-size: 1.625rem;
		font-weight: 700;
		line-height: 1;
	}
</style>
