<script lang="ts" module>
	export type InputState = "live" | "preview" | "idle";
</script>

<script lang="ts">
	// A single ATEM-style input key: center-lit, always-backlit, moulded number.
	// Fills its parent, which sets both dimensions. Only a live key glows: on a wall of inputs the
	// one on air has to win at a glance.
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
	.key {
		--state: var(--idle);
		width: 100%;
		height: 100%;
		border: none;
		border-radius: 9px;
		display: flex;
		align-items: center;
		justify-content: center;
		font: inherit;
		color: oklch(0.16 0.005 250);
		/* a backlit moulded cap: lit evenly, falling off slightly toward the lower edge */
		background: linear-gradient(
			180deg,
			color-mix(in oklab, var(--state), white 14%),
			color-mix(in oklab, var(--state), black 8%)
		);
		box-shadow:
			inset 0 1px 0 color-mix(in oklab, var(--state), white 45%),
			inset 0 -3px 0 color-mix(in oklab, var(--state), black 22%),
			0 0 0 2px oklch(0.17 0.006 250),
			0 3px 4px oklch(0 0 0 / 0.35);
		transition: background 0.15s ease;
	}
	button.key {
		cursor: pointer;
	}
	button.key:active {
		transform: translateY(1px);
	}
	button.key:focus-visible {
		outline: 2px solid var(--panel-foreground);
		outline-offset: 4px;
	}

	.key.live {
		--state: var(--live);
		color: white;
		box-shadow:
			inset 0 1px 0 color-mix(in oklab, var(--state), white 45%),
			inset 0 -3px 0 color-mix(in oklab, var(--state), black 22%),
			0 0 0 2px oklch(0.17 0.006 250),
			0 0 22px 2px color-mix(in oklab, var(--state), transparent 35%);
	}
	.key.preview {
		--state: var(--preview);
	}

	.key-num {
		font-size: 1.625rem;
		font-weight: 650;
		line-height: 1;
		font-variant-numeric: tabular-nums;
	}
</style>
