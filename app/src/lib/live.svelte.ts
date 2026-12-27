// The live backend (under Tauri): the sidecar connection ($lib/ipc.svelte), the shell's health,
// espflash in the shell and the Tauri updater plugin. The mock is $lib/mock/board.svelte.ts.
import type { AppState, BridgeTxPower, TransportMode } from "$ipc";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ESPNOW_CHANNEL } from "$protocol";
import type { Backend, EngineControls } from "$lib/backend";
import { autostart, sidecar } from "$lib/ipc.svelte";
import { TauriFlasher } from "$lib/flasher/tauri.svelte";
import { TauriUpdater } from "$lib/updater/tauri.svelte";

// What the board shows before the first snapshot lands: an unconfigured source.
const EMPTY_STATE: AppState = {
	source: { kind: "atem", ip: null, connection: "disconnected", mixEffectCount: 0 },
	inputs: [],
	devices: [],
	programGate: { active: false, source: null },
	faults: [],
	espnow: { channel: ESPNOW_CHANNEL, bridgeTxPower: "full", legacyLights: [], unseenLights: [], scanner: null, powerTest: null },
	diagnostics: null,
};

export class LiveBackend implements Backend {
	readonly flasher = new TauriFlasher();
	readonly updater = new TauriUpdater();

	get state(): AppState {
		return sidecar.state ?? EMPTY_STATE;
	}
	get health() {
		return sidecar.health;
	}
	get unflashedPorts() {
		return sidecar.health.unflashedPorts;
	}
	get blankLights() {
		return sidecar.health.blankLights;
	}
	get engineDown() {
		return sidecar.stale;
	}
	get notices() {
		return sidecar.notices;
	}
	get wifiScan() {
		return sidecar.wifiScan;
	}
	dismissNotice(id: number) {
		sidecar.dismissNotice(id);
	}
	readonly engine: EngineControls = {
		get source() {
			return sidecar.state?.source ?? EMPTY_STATE.source;
		},
		get scan() {
			return sidecar.scan;
		},
		restart: () => sidecar.restart(),
		scanSources: () => sidecar.scanSources(),
		autostart,
	};

	start(): () => void {
		void sidecar.start();
		void this.updater.init();
		void this.flasher.init();
		return () => sidecar.stop();
	}

	portOf(mac: string): string | null {
		return sidecar.health.lightPorts.find((l) => l.mac === mac)?.port ?? null;
	}
	assign(mac: string, inputId: number) {
		sidecar.assignDevice(mac, inputId);
	}
	unassign(mac: string) {
		sidecar.unassignDevice(mac);
	}
	identify(mac: string) {
		sidecar.identifyDevice(mac);
	}
	setBrightness(mac: string, brightness: number) {
		sidecar.setBrightness(mac, brightness);
	}
	setMixEffects(mac: string, mixEffects: number[]) {
		sidecar.setMixEffects(mac, mixEffects);
	}
	provisionWifi(mac: string, ssid: string, password: string) {
		sidecar.provisionWifi(mac, ssid, password);
	}
	setTransport(mac: string, mode: TransportMode) {
		sidecar.setTransport(mac, mode);
	}
	setBridge(mac: string | null) {
		sidecar.setBridge(mac);
	}
	setSource(ip: string) {
		sidecar.setSource(ip);
	}
	setEspNowChannel(channel: number) {
		sidecar.setEspNowChannel(channel);
	}
	setBridgeTxPower(txPower: BridgeTxPower) {
		sidecar.setBridgeTxPower(txPower);
	}
	setPowerTest(enabled: boolean) {
		sidecar.setPowerTest(enabled);
	}
	setDiagnostics(enabled: boolean) {
		sidecar.setDiagnostics(enabled);
	}
	sendDiagnostics() {
		sidecar.sendDiagnostics();
	}
	scanWifi() {
		sidecar.scanWifi();
	}
	setProgram(inputId: number) {
		sidecar.setProgram(inputId);
	}
	openExternal(url: string) {
		void openUrl(url);
	}
}
