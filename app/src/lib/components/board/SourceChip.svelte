<script lang="ts" module>
	/**
	 * Source link lifecycle as the switcher panel shows it:
	 *   connected    — reachable; the IP in a readout.
	 *   connecting   — first attempt after a source was saved; a spinner.
	 *   disconnected — was reachable, now lost; the engine reconnects on its own, so this is a
	 *                  spinner too ("Reconnecting…").
	 *   unconfigured — no source set yet: a button into Settings.
	 */
	export type SourceStatus = "connected" | "connecting" | "disconnected" | "unconfigured";
</script>

<script lang="ts">
	// The top strip of the switcher panel: whose switcher it is, and whether we can hear it.
	// The panel body and the keys under it are drawn by the board.
	interface Props {
		status?: SourceStatus;
		/** Source IP, shown when connected. */
		ip?: string;
		/** Several mix effects: the keys below show ME 1 only, so the strip says so. */
		multiMe?: boolean;
		/** Invoked by "Set up your ATEM" (unconfigured); opens Settings. */
		onsetup?: () => void;
	}
	let { status = "connected", ip = "", multiMe = false, onsetup }: Props = $props();
</script>

<div class="strip">
	<img src="/bmd-logo.png" alt="Blackmagic Design" class="logo" />
	{#if multiMe}<span class="me">Keys show ME 1</span>{/if}
	{#if status === "unconfigured"}
		<button type="button" class="setup" onclick={() => onsetup?.()}>Set up your ATEM</button>
	{:else}
		<div class="status">
			{#if status === "connected"}
				<span class="word">Connected</span>
				{#if ip}<span class="ip select-text">{ip}</span>{/if}
			{:else}
				<span class="spinner" aria-hidden="true"></span>
				{status === "connecting" ? "Connecting…" : "Reconnecting…"}
			{/if}
		</div>
	{/if}
</div>

<style>
	.strip {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		height: 100%;
	}
	.logo {
		height: 38px;
		width: auto;
		flex: none;
		/* the file carries its own side padding; line the lettering up with the keys */
		margin-left: -4px;
	}
	.status {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.8125rem;
		color: var(--muted-foreground);
		white-space: nowrap;
	}
	.me {
		margin-right: auto;
		font-size: 0.8125rem;
		color: var(--muted-foreground);
		white-space: nowrap;
	}
	/* with the ME note, the narrowest window has no room for the word: the address says it */
	@media (max-width: 560px) {
		.me ~ .status .word {
			display: none;
		}
	}
	.spinner {
		box-sizing: border-box;
		width: 12px;
		height: 12px;
		border-radius: 50%;
		border: 2px solid oklch(0.45 0.006 250);
		border-top-color: var(--foreground);
		animation: source-spin 0.8s linear infinite;
	}
	@keyframes source-spin {
		to {
			transform: rotate(360deg);
		}
	}
	.ip {
		padding: 5px 10px;
		border-radius: 5px;
		background: oklch(0.15 0.003 260);
		box-shadow: inset 0 1px 2px oklch(0 0 0 / 0.6), 0 1px 0 oklch(0.42 0.004 260);
		font-family: var(--font-mono);
		color: var(--primary);
	}
	.setup {
		height: 30px;
		padding: 0 14px;
		border: none;
		border-radius: 6px;
		background: var(--primary);
		color: var(--primary-foreground);
		font-size: 0.8125rem;
		font-weight: 600;
		cursor: pointer;
	}
	.setup:hover {
		background: color-mix(in oklab, var(--primary), white 15%);
	}
	.setup:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 3px;
	}
</style>
