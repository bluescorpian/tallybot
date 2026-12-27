import { test } from "node:test";
import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";

import { sweepCandidates } from "./scanner.ts";

function ipv4(address: string, netmask: string, internal = false): NetworkInterfaceInfo {
  return { family: "IPv4", address, netmask, internal, mac: "00:00:00:00:00:00", cidr: null };
}

test("an ATEM on a USB /30 is probed once: not its broadcast address, nor outside the subnet", () => {
  const { candidates } = sweepCandidates({ usb: [ipv4("192.168.50.2", "255.255.255.252")] });
  assert.deepEqual(candidates, ["192.168.50.1"]);
});

test("a wide network is swept only across our own /24, less our own address", () => {
  const { candidates } = sweepCandidates({ eth: [ipv4("172.16.200.7", "255.255.0.0")] });
  assert.equal(candidates.length, 253);
  assert.ok(candidates.every((ip) => ip.startsWith("172.16.200.")));
  for (const skipped of ["172.16.200.0", "172.16.200.7", "172.16.200.255"]) assert.ok(!candidates.includes(skipped), skipped);
});

test("two adapters on one network probe each host once, and neither adapter; loopback isn't swept", () => {
  const { candidates } = sweepCandidates({
    lo: [ipv4("127.0.0.1", "255.0.0.0", true)],
    eth: [ipv4("10.0.0.1", "255.255.255.248")],
    wifi: [ipv4("10.0.0.2", "255.255.255.248")],
  });
  assert.deepEqual(candidates, ["10.0.0.3", "10.0.0.4", "10.0.0.5", "10.0.0.6"]);
});
