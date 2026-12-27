<script lang="ts" module>
	/**
	 * Source link lifecycle as the switcher panel shows it:
	 *   connected    — reachable; a steady lamp and the IP.
	 *   connecting   — first attempt after a source was saved; the lamp is a spinner.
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
		/** Invoked by "Set up your ATEM" (unconfigured); opens Settings. */
		onsetup?: () => void;
	}
	let { status = "connected", ip = "", onsetup }: Props = $props();
</script>

<div class="strip">
	<img src="/bmd-logo.png" alt="Blackmagic Design" class="logo" />
	{#if status === "unconfigured"}
		<button type="button" class="setup" onclick={() => onsetup?.()}>Set up your ATEM</button>
	{:else}
		<div class="status">
			{#if status === "connected"}
				<span class="lamp" aria-hidden="true"></span>
				Connected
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
		color: var(--panel-muted);
		white-space: nowrap;
	}
	.lamp {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: oklch(0.72 0.13 235);
	}
	.spinner {
		box-sizing: border-box;
		width: 12px;
		height: 12px;
		border-radius: 50%;
		border: 2px solid oklch(0.45 0.006 250);
		border-top-color: var(--panel-foreground);
		animation: source-spin 0.8s linear infinite;
	}
	@keyframes source-spin {
		to {
			transform: rotate(360deg);
		}
	}
	.ip {
		font-family: var(--font-mono);
		color: var(--panel-foreground);
	}
	.setup {
		height: 30px;
		padding: 0 14px;
		border: none;
		border-radius: 6px;
		background: var(--panel-foreground);
		color: var(--panel);
		font-size: 0.8125rem;
		font-weight: 600;
		cursor: pointer;
	}
	.setup:hover {
		background: white;
	}
	.setup:focus-visible {
		outline: 2px solid var(--panel-foreground);
		outline-offset: 3px;
	}
</style>
