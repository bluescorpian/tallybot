/**
 * ATEM discovery — a best-effort local-subnet sweep, for the settings "Scan" and for finding an
 * ATEM that no longer answers at its saved address (`atem-finder.ts`).
 *
 * There's no lightweight ATEM broadcast we can rely on, so we probe each host on the
 * local subnet(s) with the real `atem-connection` handshake and keep the ones that
 * actually complete it. It's the *secondary* path — typing the IP by hand is the
 * recommended one — so it's bounded (capped concurrency, short per-host timeout) and
 * unreachable hosts fail quietly rather than spamming or stalling.
 *
 * This is the same logic field-proven in `tools/atem-probe` (it found a real Mini Pro
 * in ~16s across a /24); it lives here so the production sidecar can run it directly.
 * Each probe uses `disableMultithreaded: true` so the candidate sockets stay in this
 * process instead of spawning a worker thread per host.
 */

import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";

import { Atem } from "atem-connection";

import type { SourceScanHit } from "./ipc.ts";

/** Run up to this many candidate handshakes at once. */
const CONCURRENCY = 24;
/** Give each candidate this long to complete the handshake before giving up. */
const TIMEOUT_MS = 1500;

/** Sweep at most the /24 around our own address: a /16 would be 65,000 probes. */
const WIDEST_SWEEP_MASK = 0xffffff00;

function toNumber(ip: string): number {
  return ip.split(".").reduce((value, octet) => value * 256 + Number(octet), 0);
}

function toDotted(value: number): string {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 0xff).join(".");
}

/**
 * Every address worth probing: the hosts of each non-internal IPv4 interface's subnet, narrowed to
 * {@link WIDEST_SWEEP_MASK}, less our own. The first and last address are skipped as the network and
 * broadcast addresses: an ATEM answers its broadcast address too, so probing it lists the switcher
 * twice (an ATEM on USB is a /30).
 */
export function sweepCandidates(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): {
  candidates: string[];
  subnets: number;
} {
  const candidates = new Set<string>();
  const subnets = new Set<string>();
  const selfIps = new Set<string>();
  for (const { family, internal, address, netmask } of Object.values(interfaces).flatMap((list) => list ?? [])) {
    if (family !== "IPv4" || internal) continue;
    selfIps.add(address);
    const mask = (toNumber(netmask) | WIDEST_SWEEP_MASK) >>> 0;
    const network = (toNumber(address) & mask) >>> 0;
    const broadcast = (network | ~mask) >>> 0;
    subnets.add(`${network}/${mask}`);
    for (let host = network + 1; host < broadcast; host++) candidates.add(toDotted(host));
  }
  for (const ip of selfIps) candidates.delete(ip);
  return { candidates: [...candidates], subnets: subnets.size };
}

/** Attempt the ATEM handshake against one host; resolve a hit or null (never throws). */
function probe(ip: string, timeoutMs: number): Promise<SourceScanHit | null> {
  return new Promise((resolve) => {
    const candidate = new Atem({ disableMultithreaded: true }) as unknown as {
      on(e: string, l: (...a: unknown[]) => void): unknown;
      removeAllListeners?: () => void;
      connect(ip: string): Promise<void>;
      destroy?: () => Promise<void>;
      state?: { info?: { productIdentifier?: string } };
    };
    let settled = false;
    const finish = (result: SourceScanHit | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      candidate.removeAllListeners?.();
      Promise.resolve(candidate.destroy?.()).catch(() => undefined);
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    candidate.on("error", () => undefined); // unreachable hosts are expected; stay quiet
    candidate.on("connected", () => finish({ ip, product: candidate.state?.info?.productIdentifier ?? null }));
    Promise.resolve(candidate.connect(ip)).catch(() => finish(null));
  });
}

/**
 * Sweep every host on the local subnet(s) and return the ATEMs that answered, sorted
 * numerically by IP. `log` (defaults to stderr) traces progress for troubleshooting;
 * it never writes to stdout, which is reserved for the NDJSON protocol. Throws, with a reason
 * for the operator, when there is nothing to sweep: that isn't "no switchers found".
 */
export async function scanNetwork(
  log: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
): Promise<SourceScanHit[]> {
  const { candidates, subnets } = sweepCandidates(networkInterfaces());
  if (!candidates.length) {
    log("scan: no non-internal IPv4 interface found to scan");
    throw new Error("This PC isn't connected to a network, so there's nothing to scan. Connect it to the switcher's network and try again.");
  }
  log(`scan: probing ${candidates.length} address(es) across ${subnets} subnet(s) …`);

  const found: SourceScanHit[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < candidates.length) {
      const ip = candidates[next++]!;
      const hit = await probe(ip, TIMEOUT_MS);
      if (hit) {
        found.push(hit);
        log(`scan: found ATEM at ${hit.ip}${hit.product ? ` — ${hit.product}` : ""}`);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  found.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));
  log(`scan: complete — ${found.length} switcher(s) found`);
  return found;
}
