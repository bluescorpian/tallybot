<script lang="ts">
	// Settings content (docs/design.md → "Settings"). Standard shadcn (Luma) surface —
	// flat; the moulded look belongs to the board only.
	// Single scrolling pane, five groups: Source / ESP-NOW / General / Diagnostics /
	// About, over a shared dirty-gated SAVE footer.
	//
	// This is the re-hostable PANEL: scrolling cards + footer, no title bar — the
	// host supplies the chrome (SettingsSheet hosts it in the slide-out drawer with
	// its own header).
	//
	// Commit model: one shared, dirty-gated SAVE (not per-field) — so it scales as
	// more savable settings arrive (e.g. OBS) without each growing its own button.
	// Setting *values* (IP, ESP-NOW channel and bridge power, launch-on-startup, future OBS)
	// are pending until Save; Cancel reverts them. Actions stay immediate (Scan-pick fills the
	// field, Restart, links).
	//
	// Behaviour:
	//   • Save starts the connection — no connect/disconnect/forget buttons. Reconnect
	//     lives on the board's SourceChip, not here. A committed IP change goes to the
	//     host via `onsave(ip)`; the connecting → connected feedback under the field
	//     then follows the live `source` the host passes back.
	//   • Scan fills the IP field (a pending change), it does NOT connect; Save connects.
	//   • Scan states: idle · scanning (~20s) · results · none/failed.
	//   • Every host hook is optional: without one (a plain browser under `pnpm dev`)
	//     the panel mocks that behaviour locally.
	import Search from "@lucide/svelte/icons/search";
	import LoaderCircle from "@lucide/svelte/icons/loader-circle";
	import RotateCw from "@lucide/svelte/icons/rotate-cw";
	import Scale from "@lucide/svelte/icons/scale";
	import ExternalLink from "@lucide/svelte/icons/external-link";
	import Info from "@lucide/svelte/icons/info";
	import Heart from "@lucide/svelte/icons/heart";
	import CircleCheck from "@lucide/svelte/icons/circle-check";
	import TriangleAlert from "@lucide/svelte/icons/triangle-alert";

	import { onMount, untrack } from "svelte";
	import type { BridgeTxPower, Source, SourceScanEvent } from "$ipc";
	import { PROTOCOL_VERSION, isIPv4 } from "$protocol";
	import { version as APP_VERSION } from "../../../../package.json";
	import { Button } from "$lib/components/ui/button";
	import { Input } from "$lib/components/ui/input";
	import { Switch } from "$lib/components/ui/switch";
	import { Badge } from "$lib/components/ui/badge";
	import { downloadProgress, type Updater } from "$lib/updater/updater";
	import { formatClockTime } from "$lib/format/time";
	import { LICENSE_URL, REPO_URL } from "$lib/links";
	import DiagnosticsGroup, { type DiagnosticsHost } from "./DiagnosticsGroup.svelte";
	import EspNowGroup, { type EspNowHost } from "./EspNowGroup.svelte";

	// Host hooks:
	//  • onsave  — fired after Save commits a *changed* IP, so a host can mirror the
	//    connection start (the board mock; real IPC in Phase 5).
	//  • onclose — Cancel is "discard & close": it reverts pending edits and asks the
	//    host to dismiss. It's the explicit, always-safe exit while there are unsaved
	//    changes (the drawer blocks click-outside / Escape when dirty so edits aren't
	//    lost by accident).
	//  • dirty   — bindable mirror of the unsaved-changes state, so the host (drawer)
	//    can guard dismissal on it.
	//  • source    — the live source: seeds the IP field and drives the post-Save
	//    connection feedback.
	//  • onrestart — restart the engine; resolves once it's back.
	//  • autostart — read / set the OS login item behind "Launch on system startup".
	//  • updater   — the app updater, for the About card's Updates row (check inline;
	//    anything past "available" opens the update dialog via `onviewupdate`).
	//  • espnow    — the ESP-NOW group's live settings and scan, and the hooks Save commits to;
	//    without it the group isn't shown.
	//  • diagnostics — the Diagnostics group's live state and its commands (applied at once); without
	//    it, or while its state is null, the group isn't shown.
	let {
		source = null,
		onsave,
		onclose,
		onrestart,
		autostart,
		onscan,
		scanResult = null,
		updater,
		onviewupdate,
		restartBlocked = null,
		espnow,
		diagnostics,
		dirty = $bindable(false),
	}: {
		source?: Source | null;
		onsave?: (ip: string) => void;
		onclose?: () => void;
		onrestart?: () => Promise<void>;
		autostart?: {
			isEnabled: () => Promise<boolean>;
			set: (enabled: boolean) => Promise<void>;
		};
		// Real scan hookup (Tauri). When `onscan` is set, the Scan button asks the
		// sidecar to sweep the subnet and results arrive via `scanResult`; when it's
		// absent (a plain browser under `pnpm dev`) the mock sweep below runs instead.
		onscan?: () => void;
		scanResult?: SourceScanEvent | null;
		updater?: Updater;
		onviewupdate?: () => void;
		/** Why the engine can't be restarted right now (a firmware install is running), or null. */
		restartBlocked?: string | null;
		espnow?: EspNowHost;
		diagnostics?: DiagnosticsHost;
		dirty?: boolean;
	} = $props();

	// ── Form state: draft (editing) vs committed (last saved) ────────────────────
	// The panel mounts each time the drawer opens, so it seeds from the live values then.
	let savedIp = $state(untrack(() => source?.ip ?? "")); // committed
	let ip = $state(untrack(() => savedIp)); // draft
	let launch = $state(false); // draft
	let savedLaunch = $state(false); // committed
	let launchError = $state<string | null>(null);

	onMount(() => {
		autostart?.isEnabled().then(
			(on) => (launch = savedLaunch = on),
			(e: unknown) => (launchError = String(e)),
		);
	});

	// ESP-NOW values: the committed one is the engine's, read live, since it can change under an
	// open drawer (the bridge power is back to Full after a restart, which this drawer offers). A
	// draft the operator hasn't touched follows it; one they've edited keeps their edit.
	const savedChannel = $derived(espnow?.settings.channel ?? 0);
	let channel = $state(untrack(() => savedChannel));
	const savedTxPower = $derived<BridgeTxPower>(espnow?.settings.bridgeTxPower ?? "full");
	let txPower = $state<BridgeTxPower>(untrack(() => savedTxPower));
	let lastChannel = untrack(() => savedChannel);
	let lastTxPower = untrack(() => savedTxPower);
	$effect(() => {
		const live = savedChannel;
		untrack(() => {
			if (channel === lastChannel) channel = live;
			lastChannel = live;
		});
	});
	$effect(() => {
		const live = savedTxPower;
		untrack(() => {
			if (txPower === lastTxPower) txPower = live;
			lastTxPower = live;
		});
	});

	const ipTrim = $derived(ip.trim());
	const ipChanged = $derived(ipTrim !== savedIp);
	const launchChanged = $derived(launch !== savedLaunch);
	const channelChanged = $derived(channel !== savedChannel);
	const txPowerChanged = $derived(txPower !== savedTxPower);
	const isDirty = $derived(ipChanged || launchChanged || channelChanged || txPowerChanged);
	// keep the bindable `dirty` prop in sync so the host can guard dismissal on it
	$effect(() => {
		dirty = isDirty;
	});
	// only flag a bad IP once something's typed; empty isn't "invalid", just not savable
	const ipValid = $derived(ipTrim === "" || isIPv4(ipTrim));
	const ipError = $derived(ipChanged && ipTrim !== "" && !ipValid);
	// savable only if there's a change AND any IP change is a valid, non-empty IP
	const canSave = $derived(
		isDirty && (ipChanged ? ipValid && ipTrim !== "" : true),
	);

	// Connection feedback after a Save that changed the IP: the live source's state
	// once it reports the saved IP (the engine starts connecting on commit). Mocked
	// with a timer when there's no host source.
	let savedThisSession = $state(false);
	let mockConnection = $state<"connecting" | "connected">("connecting");
	let connectTimer: ReturnType<typeof setTimeout> | undefined;
	const connection = $derived(
		!savedThisSession
			? "idle"
			: !source
				? mockConnection
				: source.ip === savedIp && source.connection === "connected"
					? "connected"
					: "connecting",
	);

	async function save() {
		if (!canSave) return;
		const ipWasChanged = ipChanged;
		savedIp = ipTrim;
		ip = ipTrim; // normalise the field to the committed value
		if (ipWasChanged) {
			savedThisSession = true;
			onsave?.(savedIp);
			if (!source) {
				mockConnection = "connecting";
				clearTimeout(connectTimer);
				connectTimer = setTimeout(() => (mockConnection = "connected"), 1600);
			}
		}
		// The committed values move when the engine's snapshot confirms them.
		if (channelChanged) espnow?.setChannel(channel);
		if (txPowerChanged) espnow?.setTxPower(txPower);
		if (launchChanged) {
			const want = launch;
			launchError = null;
			try {
				await autostart?.set(want);
				savedLaunch = want;
			} catch (e) {
				launch = savedLaunch; // the OS refused: show what's actually set
				launchError = String(e);
			}
		}
	}

	function cancel() {
		// Discard & close: the drafts go with the panel, which the sheet unmounts once its exit
		// animation ends. Reverting them here would swap the fields back while it slides out.
		onclose?.();
	}

	// ── Scan (assistive secondary path) ──────────────────────────────────────────
	type Hit = { ip: string; product: string | null };
	let scan = $state<"idle" | "scanning" | "results" | "none" | "error">("idle");
	let hits = $state<Hit[]>([]);
	let picked = $state<string | null>(null);
	let scanTimer: ReturnType<typeof setTimeout> | undefined;
	// A result is shown only for a scan this panel saw run (clicked here, or already running when
	// the drawer opened), so a result from an earlier visit or engine doesn't reappear. `before` is
	// the event stored when Scan was clicked: until a different one arrives, the click is still in
	// flight. The same rule as EspNowGroup's scan.
	let watching = $state(false);
	let before = $state<SourceScanEvent | null>(null);

	function runScan() {
		picked = null;
		scan = "scanning";
		if (onscan) {
			// real sweep: the sidecar probes every host on each local /24 (~20s);
			// results land in `scanResult`, handled by the effect below.
			before = scanResult;
			watching = true;
			onscan();
			return;
		}
		// mock sweep (no sidecar — a plain browser under `pnpm dev`)
		clearTimeout(scanTimer);
		scanTimer = setTimeout(() => {
			hits = [
				{ ip: "192.168.10.240", product: "ATEM Mini Pro" },
				{ ip: "192.168.10.12", product: "ATEM Mini" },
			];
			scan = hits.length ? "results" : "none";
		}, 1800);
	}

	// Drive the scan state machine from the sidecar's events (real mode only), adopting only a
	// result for a scan this panel watched (see `watching`).
	$effect(() => {
		if (!onscan || !scanResult) return;
		if (scanResult.status === "scanning") {
			watching = true;
			scan = "scanning";
			return;
		}
		if (!watching || scanResult === before) return;
		// Built in a local: reading `hits` back after writing it would make it a dependency, and the
		// effect would re-run on its own write until Svelte gives up (effect_update_depth_exceeded).
		const found = scanResult.found.map((h) => ({ ip: h.ip, product: h.product }));
		hits = found;
		// a sweep that couldn't run says why; "none found" is only for one that ran
		scan = scanResult.error ? "error" : found.length ? "results" : "none";
	});

	function pick(hit: Hit) {
		// fills the field only — a pending change; Save still connects
		picked = hit.ip;
		ip = hit.ip;
	}

	// "checked 14:05" for the Updates row
	const checkedAt = $derived(updater?.lastChecked ? formatClockTime(updater.lastChecked) : null);

	// ── Restart (an action, not a saved value) ───────────────────────────────────
	let restarting = $state(false);
	async function restartEngine() {
		if (restarting) return;
		restarting = true;
		try {
			await (onrestart?.() ?? new Promise((r) => setTimeout(r, 1700)));
		} finally {
			restarting = false;
		}
	}
</script>

<div class="panel">
	<div class="scroll">
		<div class="pane">
			<!-- ════════════════ SOURCE ════════════════ -->
			<section>
				<div class="sec-head">
					<h2>Source</h2>
				</div>

				<div>
					<!-- ATEM IP + Scan -->
					<div class="field">
						<div class="label-col">
							<span class="lbl">ATEM switcher</span>
							<span class="hint">
								The IP address of your ATEM Mini. Saving commits
								it and the engine starts connecting.
							</span>
						</div>

						<div class="field-controls">
							<Input
								bind:value={ip}
								placeholder="192.168.10.240"
								inputmode="decimal"
								spellcheck={false}
								autocomplete="off"
								aria-invalid={ipError}
								class="font-mono tracking-tight"
							/>
							<Button
								variant="outline"
								onclick={runScan}
								disabled={scan === "scanning"}
							>
								{#if scan === "scanning"}
									<LoaderCircle class="animate-spin" />
								{:else}
									<Search />
								{/if}
								Scan
							</Button>
						</div>

						{#if ipError}
							<div class="field-msg error">
								<TriangleAlert class="size-3.5" />
								<span>Enter a valid IPv4 address.</span>
							</div>
						{/if}

						<!-- scan states: scanning / results / none / error -->
						{#if scan === "scanning"}
							<div class="field-msg">
								<LoaderCircle class="size-3.5 animate-spin" />
								<span
									>Scanning the local subnet… <em>~20s</em
									></span
								>
							</div>
						{:else if scan === "results"}
							<div class="scan-results">
								<div class="field-msg">
									Found {hits.length} — select one to fill the
									field.
								</div>
								<ul>
									{#each hits as hit (hit.ip)}
										<li>
											<button
												type="button"
												class="hit"
												class:selected={picked ===
													hit.ip}
												onclick={() => pick(hit)}
											>
												<span
													class="radio"
													class:on={picked === hit.ip}
													aria-hidden="true"
												></span>
												<span class="hit-ip"
													>{hit.ip}</span
												>
												{#if hit.product}
													<span class="hit-sep">·</span>
													<span class="hit-product"
														>{hit.product}</span
													>
												{/if}
											</button>
										</li>
									{/each}
								</ul>
							</div>
						{:else if scan === "none"}
							<div class="field-msg muted">
								No switchers found on the local subnet.
							</div>
						{:else if scan === "error"}
							<div class="field-msg muted" role="alert">
								<span class="select-text">The scan didn't run: {scanResult?.error}</span>
							</div>
						{/if}

						<!-- post-save connection feedback (engine begins connecting) -->
						{#if !ipChanged && connection === "connecting" && savedIp}
							<div class="field-msg">
								<LoaderCircle class="size-3.5 animate-spin" />
								<span
									>Saved — engine connecting to <code
										>{savedIp}</code
									>…</span
								>
							</div>
						{:else if !ipChanged && connection === "connected" && savedIp}
							<div class="field-msg ok">
								<CircleCheck class="size-3.5" />
								<span
									>Engine connected to <code>{savedIp}</code
									>.</span
								>
							</div>
						{/if}
					</div>

					<!-- OBS override — designed-for, built-later -->
					<div class="row disabled">
						<div class="label-col">
							<span class="lbl">
								OBS override
								<Badge
									variant="secondary"
									class="ml-1.5 align-middle"
								>
									Coming soon
								</Badge>
							</span>
							<span class="hint">
								Block program output from a second source (e.g.
								an OBS scene off the ATEM).
							</span>
						</div>
						<Switch
							disabled
							aria-label="OBS override (coming soon)"
						/>
					</div>
				</div>
			</section>

			<!-- ════════════════ ESP-NOW ════════════════ -->
			{#if espnow}
				<EspNowGroup
					settings={espnow.settings}
					scan={espnow.scan}
					anyCabled={espnow.anyCabled}
					bridge={espnow.bridge}
					{savedChannel}
					bind:channel
					bind:txPower
					onpowertest={(enabled) => espnow.setPowerTest(enabled)}
					onscan={espnow.scanWifi}
				/>
			{/if}

			<!-- ════════════════ GENERAL ════════════════ -->
			<section>
				<div class="sec-head">
					<h2>General</h2>
				</div>

				<div>
					<div class="row">
						<div class="label-col">
							<span class="lbl">Launch on system startup</span>
							<span class="hint">
								Start TallyBot when you log in.
							</span>
						</div>
						<Switch
							bind:checked={launch}
							aria-label="Launch on system startup"
						/>
					</div>
					{#if launchError}
						<div class="row-msg error">
							<TriangleAlert class="size-3.5 shrink-0" />
							<span class="select-text"
								>Couldn't change the startup setting: {launchError}</span
							>
						</div>
					{/if}

					<div class="row">
						<div class="label-col">
							<span class="lbl">Restart TallyBot Engine</span>
							<span class="hint">
								{restartBlocked ??
									"Reconnect the switcher and all devices if something gets stuck."}
							</span>
						</div>
						<Button
							variant="outline"
							onclick={restartEngine}
							disabled={restarting || !!restartBlocked}
						>
							{#if restarting}
								<RotateCw class="animate-spin" />
								Restarting…
							{:else}
								<RotateCw />
								Restart
							{/if}
						</Button>
					</div>
				</div>
			</section>

			<!-- ════════════════ DIAGNOSTICS ════════════════ -->
			{#if diagnostics?.state}
				<DiagnosticsGroup
					diagnostics={diagnostics.state}
					onenabled={(enabled) => diagnostics.setEnabled(enabled)}
					onsend={() => diagnostics.sendNow()}
					onprivacy={() => diagnostics.openPrivacy()}
				/>
			{/if}

			<!-- ════════════════ ABOUT ════════════════ -->
			<section>
				<div class="sec-head">
					<h2>About</h2>
				</div>

				<div>
					<div class="row">
						<span class="lbl">Version</span>
						<!-- the device protocol is support detail, not something a user acts on,
						     so it rides on the version as a tooltip rather than its own row -->
						<span
							class="mono-val select-text"
							title="Device protocol v{PROTOCOL_VERSION.CURRENT} (supports v{PROTOCOL_VERSION.MIN_SUPPORTED} and up)"
							>{updater?.currentVersion ?? APP_VERSION}</span
						>
					</div>

					{#if updater}
						{@const us = updater.state}
						<!-- Updates: checking happens inline (a quiet result, no popup); once there's
						     something to act on, the button opens the update dialog. -->
						<div class="row">
							<div class="label-col">
								<span class="lbl">Updates</span>
								<span class="hint">
									{#if us.status === "checking"}
										Checking…
									{:else if us.status === "current"}
										You're on the latest version{checkedAt ? ` · checked ${checkedAt}` : ""}.
									{:else if us.status === "available"}
										<span class="text-primary font-medium">{us.update.version} is available</span>{checkedAt
											? ` · checked ${checkedAt}`
											: ""}
									{:else if us.status === "downloading"}
										Downloading {us.update.version}… {Math.round(downloadProgress(us.received, us.update) * 100)}%
									{:else if us.status === "ready"}
										{us.update.version} is downloaded, ready to install.
									{:else if us.status === "error"}
										<span class="text-destructive">The update didn't download.</span>
									{:else}
										Not checked yet.
									{/if}
								</span>
							</div>
							{#if us.status === "idle" || us.status === "current" || us.status === "checking"}
								<Button variant="outline" onclick={() => updater.check()} disabled={us.status === "checking"}>
									{#if us.status === "checking"}<LoaderCircle class="animate-spin" />{/if}
									Check now
								</Button>
							{:else if us.status === "ready"}
								<Button variant="outline" onclick={onviewupdate}><RotateCw /> Install &amp; restart…</Button>
							{:else if us.status === "available"}
								<Button onclick={onviewupdate}>View update</Button>
							{:else}
								<Button variant="outline" onclick={onviewupdate}>View</Button>
							{/if}
						</div>
					{/if}

					<!-- same-subnet limitation explainer -->
					<div class="note">
						<Info class="size-4 shrink-0 text-muted-foreground" />
						<p>
							TallyBot and your tally lights must be on the <strong
							>
								same network subnet
							</strong>.
						</p>
					</div>

					<!-- links (the README on GitHub is the user documentation) -->
					<a
						class="link-row"
						href={REPO_URL}
						target="_blank"
						rel="noreferrer"
					>
						<svg
							class="size-4 fill-muted-foreground"
							viewBox="0 0 16 16"
							aria-hidden="true"
						>
							<path
								d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"
							/>
						</svg>
						<span>GitHub</span>
						<ExternalLink
							class="ml-auto size-3.5 text-muted-foreground"
						/>
					</a>
					<a
						class="link-row"
						href={LICENSE_URL}
						target="_blank"
						rel="noreferrer"
					>
						<Scale class="size-4 text-muted-foreground" />
						<span
							>License <span class="mono-dim"
								>· PolyForm Noncommercial</span
							></span
						>
						<ExternalLink
							class="ml-auto size-3.5 text-muted-foreground"
						/>
					</a>
					<a class="link-row" href="https://hrry.sh" target="_blank" rel="noreferrer">
						<Heart class="size-4 text-muted-foreground" />
						<span>Made by Harry</span>
						<ExternalLink class="ml-auto size-3.5 text-muted-foreground" />
					</a>
				</div>
			</section>
		</div>
	</div>

	<!-- shared commit footer — scales as more savable settings arrive -->
	<footer class="footer" class:dirty={isDirty}>
		<span class="footer-status">
			{#if isDirty}
				<span class="dot" aria-hidden="true"></span>
				Unsaved changes
			{:else}
				All changes saved
			{/if}
		</span>
		<div class="footer-actions">
			<!-- always enabled: it's also the drawer's close affordance (no X) —
			     discard & close when dirty, just close when clean -->
			<Button variant="ghost" onclick={cancel}>Cancel</Button>
			<Button onclick={save} disabled={!canSave}>Save</Button>
		</div>
	</footer>
</div>

<style>
	/* The panel fills its host: one scrolling sheet of rows, grouped by heading and hairline,
	   over a pinned footer. */
	.panel {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		color: var(--foreground);
	}

	.scroll {
		overflow-y: auto;
		flex: 1;
		min-height: 0;
	}
	.pane {
		max-width: 560px;
		margin: 0 auto;
		padding: 16px 24px 32px;
		display: flex;
		flex-direction: column;
		gap: 32px;
	}

	/* The group vocabulary (section heading, card, rows, field, hints, inline messages) is shared
	   with the groups that live in their own component (EspNowGroup), hence global under .panel. */
	.panel :global {
		/* section heading */
		.sec-head h2 {
			padding-bottom: 8px;
			border-bottom: 1px solid color-mix(in oklab, var(--foreground), transparent 45%);
			font-size: 0.875rem;
			font-weight: 650;
		}

		.row,
		.field {
			padding: 14px 0;
		}
		.row + .row,
		.row-msg + .row,
		.field + .row {
			border-top: 1px solid var(--border);
		}

		.row {
			display: flex;
			align-items: center;
			justify-content: space-between;
			gap: 16px;
		}
		.row.disabled {
			opacity: 0.6;
		}

		.label-col {
			display: flex;
			flex-direction: column;
			gap: 3px;
			min-width: 0;
		}
		.lbl {
			font-size: 0.875rem;
			font-weight: 500;
			line-height: 1.3;
		}
		.hint {
			font-size: 0.8125rem;
			line-height: 1.45;
			color: var(--muted-foreground);
			max-width: 42ch;
		}

		/* a message attached to the row above it (no divider between them) */
		.row-msg {
			display: flex;
			align-items: center;
			gap: 7px;
			padding: 0 0 12px;
			margin-top: -4px;
			font-size: 0.8125rem;
		}
		.row-msg.error {
			color: var(--destructive);
		}

		/* ATEM field block */
		.field .label-col {
			margin-bottom: 10px;
		}
		.field-controls {
			display: flex;
			align-items: center;
			gap: 8px;
		}
		.field-controls input {
			flex: 1;
			min-width: 0;
		}

		/* inline messages under the field: validation / scan / save feedback */
		.field-msg {
			display: flex;
			align-items: center;
			gap: 7px;
			margin-top: 11px;
			font-size: 0.8125rem;
			color: var(--muted-foreground);
		}
		.field-msg em {
			font-style: normal;
			font-family: var(--font-mono);
			font-size: 0.75rem;
		}
		.field-msg code {
			font-family: var(--font-mono);
			font-size: 0.75rem;
			color: var(--foreground);
		}
		.field-msg.error {
			color: var(--destructive);
		}
		.field-msg.ok {
			color: oklch(0.76 0.15 150);
		}
	}

	/* scan results */
	.scan-results ul {
		list-style: none;
		margin: 8px 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.hit {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		padding: 9px 11px;
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		background: var(--background);
		cursor: pointer;
		text-align: left;
		transition:
			border-color 0.12s ease,
			background 0.12s ease;
	}
	.hit:hover {
		background: var(--muted);
	}
	.hit.selected {
		border-color: var(--primary);
		background: color-mix(in oklch, var(--primary), transparent 94%);
	}
	.radio {
		width: 14px;
		height: 14px;
		border-radius: 50%;
		border: 1.5px solid var(--border);
		flex-shrink: 0;
		transition: border-color 0.12s ease;
	}
	.radio.on {
		border-color: var(--primary);
		border-width: 4px;
	}
	.hit-ip {
		font-family: var(--font-mono);
		font-size: 0.8125rem;
		letter-spacing: -0.01em;
	}
	.hit-sep {
		color: var(--muted-foreground);
	}
	.hit-product {
		font-size: 0.8125rem;
		color: var(--muted-foreground);
	}

	/* About — mono values */
	.mono-val {
		font-family: var(--font-mono);
		font-size: 0.8125rem;
		color: var(--foreground);
		white-space: nowrap;
	}
	.mono-dim {
		color: var(--muted-foreground);
	}

	/* same-subnet note */
	.note {
		display: flex;
		gap: 9px;
		padding: 12px 0;
		border-top: 1px solid var(--border);
	}
	.note p {
		font-size: 0.8125rem;
		line-height: 1.5;
		color: var(--muted-foreground);
	}
	.note strong {
		color: var(--foreground);
		font-weight: 600;
	}

	/* link rows */
	.link-row {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 12px 0;
		border-top: 1px solid var(--border);
		font-size: 0.875rem;
		color: var(--foreground);
		text-decoration: none;
		transition: background 0.12s ease;
	}
	.link-row:hover span {
		text-decoration: underline;
		text-underline-offset: 3px;
	}

	/* shared commit footer */
	.footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding: 12px 24px;
		border-top: 1px solid var(--border);
		flex-shrink: 0;
	}
	.footer-status {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 0.8125rem;
		color: var(--muted-foreground);
	}
	.footer.dirty .footer-status {
		color: var(--foreground);
	}
	.dot {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: var(--primary);
	}
	.footer-actions {
		display: flex;
		align-items: center;
		gap: 8px;
	}
</style>
