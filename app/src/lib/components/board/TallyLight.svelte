<script lang="ts" module>
	export type LightState = "live" | "preview" | "idle" | "setup" | "offline" | "fault";
</script>

<script lang="ts">
	// A tally light, drawn as the lamp it is on the camera: a matte housing with a frosted lens lit
	// from inside. The lens is the same silicone as the switcher's keys (InputKey), so a live input
	// and its lights visibly match. It shows the DEVICE-TRUE colour (docs/led.md): white when
	// unassigned, steady blue offline, flashing blue on a fault.
	interface Props {
		mac: string;
		/** Short 2-octet form printed under the lens. */
		label: string;
		state?: LightState;
		/** Talking over USB (transport `"usb"`): a cable is seated in the port on top. */
		wired?: boolean;
		/**
		 * Printed on the lens, like the legend on a key: which mix effects it follows when that isn't
		 * plain ME 1, since its colour can then differ from the key above it.
		 */
		legend?: string | null;
		ariaLabel?: string;
	}
	let { mac, label, state = "idle", wired = false, legend = null, ariaLabel }: Props = $props();
</script>

<!-- .lamp is the bounding box; the housing leaves headroom for the USB plug above it -->
<div class="lamp {state}" role="img" aria-label={ariaLabel ?? `Light ${mac}`}>
	{#if wired}
		<span class="cable" aria-hidden="true"></span>
		<span class="plug" aria-hidden="true"></span>
	{/if}
	<span class="housing">
		{#if !wired}<span class="port" aria-hidden="true"></span>{/if}
		<span class="lens">{legend ?? ""}</span>
		<span class="mac">{label}</span>
	</span>
</div>

<style>
	.lamp {
		--lens: var(--silicone);
		--core: color-mix(in oklab, var(--lens), white 12%);
		--spill: transparent;
		position: relative;
		width: 100%;
		aspect-ratio: 138 / 185;
	}

	.housing {
		position: absolute;
		inset: 13% 0 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		padding: 11% 9% 0;
		box-sizing: border-box;
		border-radius: 11px;
		background: linear-gradient(180deg, oklch(0.36 0.004 260), oklch(0.29 0.004 260));
		box-shadow:
			inset 0 1px 0 oklch(0.5 0.004 260),
			inset 0 -1px 0 oklch(0.2 0.004 260),
			0 0 0 1px oklch(0.13 0.003 260),
			0 3px 6px oklch(0 0 0 / 0.45);
	}

	/* frosted silicone in a dark well: brightest over the LED, richer toward the rim */
	.lens {
		display: grid;
		place-items: center;
		width: 100%;
		height: 64%;
		border-radius: 7px;
		background: radial-gradient(90% 95% at 50% 45%, var(--core), var(--lens) 78%);
		box-shadow:
			inset 0 1px 1px oklch(1 0 0 / 0.28),
			inset 0 -2px 3px oklch(0 0 0 / 0.2),
			0 0 0 2px oklch(0.15 0.003 260),
			0 0 16px 1px var(--spill);
		font-size: 0.75rem;
		font-weight: 700;
		line-height: 1.1;
		text-align: center;
		color: oklch(0.2 0.004 260);
	}

	.mac {
		margin-top: auto;
		padding-bottom: 8%;
		font-family: var(--font-mono);
		font-size: 0.75rem;
		font-weight: 500;
		line-height: 1;
		color: oklch(0.86 0.004 260);
	}

	/* the USB-C port, empty on a wireless light */
	.port {
		position: absolute;
		top: 0;
		left: 50%;
		width: 26%;
		height: 4px;
		transform: translateX(-50%);
		border-radius: 0 0 3px 3px;
		background: oklch(0.13 0.003 260);
	}
	/* …and with a cable in it: the moulded grip, and the cable leaving upward */
	.plug {
		position: absolute;
		top: 3%;
		left: 50%;
		width: 32%;
		height: 11%;
		transform: translateX(-50%);
		border-radius: 4px 4px 1px 1px;
		background: linear-gradient(90deg, oklch(0.62 0.003 260), oklch(0.82 0.003 260) 35%, oklch(0.6 0.003 260));
		box-shadow: 0 1px 2px oklch(0 0 0 / 0.5);
	}
	.cable {
		position: absolute;
		top: -9px;
		left: 50%;
		width: 7px;
		height: 14px;
		transform: translateX(-50%);
		background: linear-gradient(90deg, oklch(0.5 0.003 260), oklch(0.7 0.003 260) 40%, oklch(0.46 0.003 260));
		mask-image: linear-gradient(transparent, black 60%);
	}

	.live {
		--lens: var(--live);
		--core: var(--live-core);
		--spill: color-mix(in oklab, var(--live), transparent 55%);
	}
	.preview {
		--lens: var(--preview);
		--core: var(--preview-core);
		--spill: color-mix(in oklab, var(--preview), transparent 75%);
	}
	.setup {
		--lens: oklch(0.74 0.006 90);
		--core: oklch(0.92 0.006 90);
	}
	.offline,
	.fault {
		--lens: oklch(0.47 0.15 262);
		--core: oklch(0.62 0.15 258);
	}
	.fault .lens {
		animation: lamp-flash 0.9s steps(1, end) infinite;
	}
	@keyframes lamp-flash {
		50%,
		100% {
			--lens: oklch(0.3 0.04 262);
			--core: oklch(0.34 0.04 262);
		}
	}
</style>
