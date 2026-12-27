<script lang="ts">
	// A signal trace: a groove cut in the bench, with light running along it when active. Renders a bare
	// <path>, so it must sit inside a parent <svg> (the board draws every trace in one overlay).
	interface Props {
		/** SVG path data (vertical, horizontal and 45° runs only). */
		d: string;
		/** Signal is reaching the lights along this path. */
		active?: boolean;
	}
	let { d, active = false }: Props = $props();
</script>

{#if active}
	<path class="light" {d} />
{:else}
	<path class="lip" {d} />
	<path class="groove" {d} />
{/if}

<style>
	path {
		fill: none;
		stroke-linejoin: round;
	}
	.groove {
		stroke: oklch(0.17 0.003 260);
		stroke-width: 5;
	}
	/* the groove's lower edge catching the light */
	.lip {
		stroke: oklch(0.37 0.004 260);
		stroke-width: 5;
		transform: translateY(1px);
	}
	.light {
		stroke: var(--signal);
		stroke-width: 2.5;
	}
</style>
