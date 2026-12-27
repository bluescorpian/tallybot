<script lang="ts">
	// Dock (docs/design.md → "Layout", the Dock): the tray of unassigned lights along the
	// bottom of the board. Unassigned devices sit here
	// until wired into a column; clicking one opens the same picker as a seated
	// light. Presentational — Board owns the data and the flash blink, and places
	// this tray (the tray just fills its positioned wrapper).
	import LightPicker from "$lib/components/board/LightPicker.svelte";
	import type { BoardLight, LightActions } from "$lib/components/board/types";
	import type { PickerInput } from "$lib/components/board/LightPicker.svelte";

	interface Props {
		/** Unassigned lights, with display state already resolved by Board. */
		lights: BoardLight[];
		/** Inputs to offer in the picker (so a dock light can be assigned). */
		pickerInputs: PickerInput[];
		/** Light width in px — keeps dock pucks sized to the column pucks. */
		lightWidth: number;
		actions?: LightActions;
		/** The light to bring into view (see LightPicker's `reveal`). */
		reveal?: { mac: string; pick: boolean; seq: number } | null;
	}
	let { lights, pickerInputs, lightWidth, actions, reveal = null }: Props = $props();
</script>

<div class="dock">
	<div class="dock-head">
		<span class="title">Unassigned</span>
		<span class="count">{lights.length} {lights.length === 1 ? "light" : "lights"}</span>
	</div>
	<div class="dock-row">
		{#each lights as light (light.mac)}
			<div class="dock-slot" style="width:{lightWidth}px">
				<LightPicker {light} inputs={pickerInputs} {actions} reveal={reveal?.mac === light.mac ? reveal : null} />
			</div>
		{/each}
	</div>
</div>

<style>
	/* the same tray as an input's column, laid on its side */
	.dock {
		display: flex;
		width: 100%;
		height: 100%;
		box-sizing: border-box;
		border-radius: 8px;
		background: var(--tray);
		box-shadow: var(--tray-edge);
	}
	.dock-head {
		display: flex;
		flex-direction: column;
		justify-content: center;
		flex: none;
		width: 104px;
		padding-left: 16px;
	}
	.title {
		font-size: 0.875rem;
		font-weight: 600;
	}
	.count {
		font-size: 0.8125rem;
		color: var(--muted-foreground);
	}
	/* With no source every light lands here, so the row can outrun the tray: it scrolls. */
	.dock-row {
		display: flex;
		align-items: center;
		gap: 14px;
		flex: 1;
		min-width: 0;
		overflow-x: auto;
		padding: 0 14px 0 8px;
	}
	.dock-slot {
		flex: none;
	}
</style>
