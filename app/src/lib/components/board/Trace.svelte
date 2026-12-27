<script lang="ts">
	// A signal trace: one stroked path, grey at rest, `--signal` blue when active. Renders a bare
	// <path>, so it must sit inside a parent <svg> (the board draws every trace in one overlay).
	interface Props {
		/** SVG path data (vertical, horizontal and 45° runs only). */
		d: string;
		/** Signal is reaching the lights along this path. */
		active?: boolean;
	}
	let { d, active = false }: Props = $props();
</script>

<path class="trace" class:active {d} />

<style>
	.trace {
		fill: none;
		stroke: var(--trace-rest);
		stroke-width: 3;
		stroke-linejoin: round;
	}
	.trace.active {
		stroke: var(--signal);
		stroke-width: 4;
	}
</style>
