<script lang="ts" module>
	import type { DiagnosticsState } from "$ipc";

	/** What the panel needs from the engine for this group: its live state and the commands. */
	export interface DiagnosticsHost {
		/** The snapshot's `diagnostics`; null hides the group (an engine with nowhere to send). */
		readonly state: DiagnosticsState | null;
		setEnabled(enabled: boolean): void;
		sendNow(): void;
		/** Open the page that says what a report holds. */
		openPrivacy(): void;
	}
</script>

<script lang="ts">
	// Settings → Diagnostics: sending the logs to the developer. Everything here acts at once, not
	// on the panel's Save: turning it off has to stop an upload there and then. The engine decides
	// when something is sent (`app/sidecar/src/diagnostics-sender.ts`); this only shows its state.
	//
	// Rendered inside SettingsPanel, whose group styles (.row, .label-col, .hint, …) it shares.
	import LoaderCircle from "@lucide/svelte/icons/loader-circle";
	import Send from "@lucide/svelte/icons/send";

	import { Button } from "$lib/components/ui/button";
	import { Switch } from "$lib/components/ui/switch";
	import { formatClockTime, formatDayAndTime } from "$lib/format/time";

	let {
		diagnostics,
		onenabled,
		onsend,
		onprivacy,
	}: {
		diagnostics: DiagnosticsState;
		onenabled: (enabled: boolean) => void;
		onsend: () => void;
		onprivacy: () => void;
	} = $props();

	const activity = $derived(diagnostics.activity);
	const busy = $derived(activity.kind === "sending" || activity.kind === "queued");
</script>

<section>
	<div class="sec-head">
		<h2>Diagnostics</h2>
	</div>

	<div>
		<div class="row">
			<div class="label-col">
				<span class="lbl">Send diagnostics to the developer</span>
				<span class="hint">
					Sends TallyBot's logs and settings, never Wi-Fi passwords, and nothing while the switcher
					is connected.
				</span>
				<Button variant="link" class="h-auto self-start p-0 text-[0.8125rem]" onclick={onprivacy}
					>What's sent</Button
				>
			</div>
			<Switch
				bind:checked={() => diagnostics.enabled, (on) => onenabled(on)}
				aria-label="Send diagnostics to the developer"
			/>
		</div>

		<div class="row">
			<div class="label-col">
				<span class="lbl">Send once</span>
				<span class="hint" role="status">
					{#if activity.kind === "sending"}
						Sending…
					{:else if activity.kind === "queued"}
						Waiting for the switcher: goes out a minute after it disconnects, if TallyBot is still
						open.
					{:else if activity.kind === "failed"}
						<span class="text-destructive select-text">{activity.reason}</span>
						{#if activity.retryAt}
							Trying again at {formatClockTime(new Date(activity.retryAt))}.
						{/if}
					{:else if diagnostics.lastSentAt}
						Last sent {formatDayAndTime(new Date(diagnostics.lastSentAt))}.
					{:else}
						Nothing sent yet.
					{/if}
				</span>
			</div>
			<Button variant="outline" onclick={onsend} disabled={busy}>
				{#if activity.kind === "sending"}
					<LoaderCircle class="animate-spin" />
				{:else}
					<Send />
				{/if}
				Send now
			</Button>
		</div>

		{#if diagnostics.installId}
			<div class="row">
				<div class="label-col">
					<span class="lbl">Installation ID</span>
					<span class="hint">A random ID your reports carry. Quote it when you ask for help.</span>
					<span class="install-id select-text">{diagnostics.installId}</span>
				</div>
			</div>
		{/if}
	</div>
</section>

<style>
	.install-id {
		margin-top: 3px;
		font-family: var(--font-mono);
		font-size: 0.8125rem;
		overflow-wrap: anywhere;
	}
</style>
