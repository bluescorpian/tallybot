import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ConfigStore } from "./store.ts";
import { DEFAULT_BRIGHTNESS, Transport } from "./protocol.ts";

/** Run `body` with a fresh state-file path in a throwaway directory. */
async function withTempFile(body: (filePath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "tallybot-store-"));
  try {
    await body(join(dir, "state.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a missing file loads as empty defaults", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    assert.equal(store.sourceIp, null);
    assert.deepEqual(store.devices(), []);
    assert.equal(store.damaged, null, "a first launch isn't damage");
  });
});

test("assignments and the source IP round-trip across a reload", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.setSourceIp("10.0.0.5");
    await store.assign("aa:bb:cc:dd:ee:ff", 2);
    await store.setBrightness("aa:bb:cc:dd:ee:ff", 200);

    const reloaded = await ConfigStore.load(path);
    assert.equal(reloaded.sourceIp, "10.0.0.5");
    assert.deepEqual(reloaded.device("aa:bb:cc:dd:ee:ff"), { inputId: 2, brightness: 200 });
  });
});

test("a provisioned SSID round-trips, and an SSID-only device survives the prune", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    // No input, default brightness — only the SSID keeps this entry alive through the prune.
    await store.setSsid("aa:bb:cc:dd:ee:ff", "GreenRoom-5G");

    const reloaded = await ConfigStore.load(path);
    assert.deepEqual(reloaded.device("aa:bb:cc:dd:ee:ff"), {
      inputId: null,
      brightness: DEFAULT_BRIGHTNESS,
      ssid: "GreenRoom-5G",
    });
  });
});

test("clearing the SSID drops the key (and prunes an otherwise-empty device)", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.setSsid("aa:bb:cc:dd:ee:ff", "GreenRoom-5G");
    await store.setSsid("aa:bb:cc:dd:ee:ff", null);

    const reloaded = await ConfigStore.load(path);
    assert.equal(reloaded.device("aa:bb:cc:dd:ee:ff"), undefined); // pruned: nothing left to keep
  });
});

test("a device keeps both its input and its SSID across a reload", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.assign("aa:bb:cc:dd:ee:ff", 2);
    await store.setSsid("aa:bb:cc:dd:ee:ff", "GreenRoom-5G");

    const reloaded = await ConfigStore.load(path);
    assert.deepEqual(reloaded.device("aa:bb:cc:dd:ee:ff"), {
      inputId: 2,
      brightness: DEFAULT_BRIGHTNESS,
      ssid: "GreenRoom-5G",
    });
  });
});

test("unassigning keeps the device's brightness but clears the input", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.assign("aa:bb:cc:dd:ee:ff", 3);
    await store.setBrightness("aa:bb:cc:dd:ee:ff", 64);
    await store.unassign("aa:bb:cc:dd:ee:ff");

    const reloaded = await ConfigStore.load(path);
    assert.deepEqual(reloaded.device("aa:bb:cc:dd:ee:ff"), { inputId: null, brightness: 64 });
  });
});

test("brightness is clamped to a 0–255 byte", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.setBrightness("aa:bb:cc:dd:ee:ff", 999);
    assert.equal(store.device("aa:bb:cc:dd:ee:ff")!.brightness, 255);
    await store.setBrightness("aa:bb:cc:dd:ee:ff", -10);
    assert.equal(store.device("aa:bb:cc:dd:ee:ff")!.brightness, 0);
  });
});

test("fully-default device entries are pruned from the file", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    // Touch a device then return it to defaults: it should not be persisted.
    await store.assign("aa:bb:cc:dd:ee:ff", 1);
    await store.unassign("aa:bb:cc:dd:ee:ff"); // inputId null, brightness still default
    await store.flush();

    const onDisk = JSON.parse(await readFile(path, "utf8")) as { devices: Record<string, unknown> };
    assert.deepEqual(onDisk.devices, {}, "a device with no assignment and default brightness isn't stored");
  });
});

test("a corrupt file falls back to defaults instead of throwing, and is kept as .corrupt", async () => {
  await withTempFile(async (path) => {
    await writeFile(path, "{ this is not json", "utf8");
    const store = await ConfigStore.load(path);
    assert.equal(store.sourceIp, null);
    assert.deepEqual(store.devices(), []);
    assert.deepEqual(store.damaged, { keptAs: `${path}.corrupt` });

    await store.setSourceIp("10.0.0.5"); // the save that overwrites the original
    assert.equal(await readFile(`${path}.corrupt`, "utf8"), "{ this is not json");
  });
});

test("a corrupt file that can't be copied still loads as defaults, and says no copy was kept", async () => {
  await withTempFile(async (path) => {
    await writeFile(path, "{ this is not json", "utf8");
    await mkdir(`${path}.corrupt`); // a directory where the copy should go
    const store = await ConfigStore.load(path);
    assert.deepEqual(store.devices(), []);
    assert.deepEqual(store.damaged, { keptAs: null });
  });
});

test("a file saved with a byte-order mark loads normally", async () => {
  await withTempFile(async (path) => {
    await writeFile(path, `\uFEFF${JSON.stringify({ version: 1, sourceIp: "10.0.0.9", devices: {} })}`, "utf8");
    const store = await ConfigStore.load(path);
    assert.equal(store.sourceIp, "10.0.0.9");
    assert.equal(store.damaged, null);
  });
});

test("the power test can't be switched on unless the file already has it as a boolean", async () => {
  await withTempFile(async (path) => {
    for (const extra of [{}, { powerTest: "yes" }]) {
      await writeFile(path, JSON.stringify({ version: 1, devices: {}, ...extra }), "utf8");
      const store = await ConfigStore.load(path);
      await store.setPowerTest(true);
      assert.equal(store.powerTest, null);

      await store.setSourceIp("10.0.0.5");
      assert.ok(!("powerTest" in JSON.parse(await readFile(path, "utf8"))), "a save doesn't reveal it");
    }
  });
});

test("a power test in the file can be turned off and on, and off survives a reload", async () => {
  await withTempFile(async (path) => {
    await writeFile(path, JSON.stringify({ version: 1, powerTest: true, devices: {} }), "utf8");
    const store = await ConfigStore.load(path);
    assert.equal(store.powerTest, true);

    await store.setPowerTest(false);
    const reloaded = await ConfigStore.load(path);
    assert.equal(reloaded.powerTest, false, "off, not forgotten: it can still be turned back on");
    await reloaded.setPowerTest(true);
    assert.equal((await ConfigStore.load(path)).powerTest, true);
  });
});

test("a partially-valid file salvages its good entries", async () => {
  await withTempFile(async (path) => {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        sourceIp: "10.0.0.9",
        devices: {
          "aa:bb:cc:dd:ee:ff": { inputId: 4, brightness: 100 }, // good
          "11:22:33:44:55:66": "garbage", // bad — dropped
          "77:88:99:aa:bb:cc": { inputId: "nope" }, // partial — brightness defaults
        },
      }),
      "utf8",
    );
    const store = await ConfigStore.load(path);
    assert.equal(store.sourceIp, "10.0.0.9");
    assert.deepEqual(store.device("aa:bb:cc:dd:ee:ff"), { inputId: 4, brightness: 100 });
    assert.equal(store.device("11:22:33:44:55:66"), undefined);
    assert.deepEqual(store.device("77:88:99:aa:bb:cc"), { inputId: null, brightness: DEFAULT_BRIGHTNESS });
  });
});

// ── v1.3 ESP-NOW bridge designation ───────────────────────────────────────────

test("the designated bridge MAC round-trips across a reload", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    assert.equal(store.bridgeMac, null); // none by default
    await store.setBridgeMac("aa:bb:cc:dd:ee:ff");

    const reloaded = await ConfigStore.load(path);
    assert.equal(reloaded.bridgeMac, "aa:bb:cc:dd:ee:ff");
  });
});

test("clearing the bridge designation persists as null", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.setBridgeMac("aa:bb:cc:dd:ee:ff");
    await store.setBridgeMac(null);

    const reloaded = await ConfigStore.load(path);
    assert.equal(reloaded.bridgeMac, null);
  });
});

test("a non-MAC bridgeMac in the file is coerced away (don't re-assert onto junk)", async () => {
  await withTempFile(async (path) => {
    await writeFile(
      path,
      JSON.stringify({ version: 1, sourceIp: null, bridgeMac: "not-a-mac", devices: {} }),
      "utf8",
    );
    const store = await ConfigStore.load(path);
    assert.equal(store.bridgeMac, null);
  });
});

// ── ESP-NOW session channel ─────────────────────────────────────────────────

test("the ESP-NOW channel defaults to 1 and a set channel round-trips across a reload", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    assert.equal(store.espnowChannel, 1);
    await store.setEspnowChannel(6);

    const reloaded = await ConfigStore.load(path);
    assert.equal(reloaded.espnowChannel, 6);
  });
});

test("a channel outside 1–13 is refused and the stored channel is kept", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.setEspnowChannel(6);
    for (const channel of [0, 14, -1, 2.5]) {
      assert.throws(() => store.setEspnowChannel(channel), RangeError, `channel ${channel}`);
    }
    assert.equal(store.espnowChannel, 6);
  });
});

test("a junk ESP-NOW channel in the file falls back to 1", async () => {
  for (const espnowChannel of [0, 14, "6", null]) {
    await withTempFile(async (path) => {
      await writeFile(
        path,
        JSON.stringify({ version: 1, sourceIp: null, bridgeMac: null, espnowChannel, devices: {} }),
        "utf8",
      );
      const store = await ConfigStore.load(path);
      assert.equal(store.espnowChannel, 1, `espnowChannel ${JSON.stringify(espnowChannel)}`);
    });
  }
});

test("a device's reported protocol version and transport survive a reload, even with no other config", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    // An unassigned ESP-NOW light: nothing but what it reported, yet it must still be known.
    await store.noteReported("aa:bb:cc:dd:ee:ff", { protocolVersion: 3, transport: Transport.ESPNOW });

    const reloaded = await ConfigStore.load(path);
    const device = reloaded.device("aa:bb:cc:dd:ee:ff");
    assert.equal(device?.protocolVersion, 3);
    assert.equal(device?.transport, Transport.ESPNOW);
  });
});

test("the prune keeps an unassigned ESP-NOW light but drops WiFi and No-TX entries with nothing configured", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.noteReported("aa:bb:cc:dd:ee:01", { protocolVersion: 4, transport: Transport.ESPNOW });
    await store.noteReported("aa:bb:cc:dd:ee:02", { protocolVersion: 4, transport: Transport.WIFI });
    await store.noteReported("aa:bb:cc:dd:ee:03", { protocolVersion: 4, transport: Transport.NOTX });
    await store.flush();

    const onDisk = JSON.parse(await readFile(path, "utf8")) as { devices: Record<string, unknown> };
    assert.deepEqual(Object.keys(onDisk.devices), ["aa:bb:cc:dd:ee:01"]);
  });
});

test("bridge TX power is never persisted: an old file carrying it loads, and the next write drops it", async () => {
  await withTempFile(async (path) => {
    const bridgeMac = "aa:bb:cc:dd:ee:ff";
    await writeFile(
      path,
      JSON.stringify({ version: 1, sourceIp: null, bridgeMac, espnowChannel: 6, bridgeTxPower: "reduced", devices: {} }),
      "utf8",
    );
    const store = await ConfigStore.load(path);
    assert.equal(store.bridgeMac, bridgeMac, "the rest of the file loads");
    assert.equal(store.espnowChannel, 6);

    await store.setEspnowChannel(11);
    await store.flush();
    const onDisk = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    assert.equal(onDisk.espnowChannel, 11);
    assert.ok(!("bridgeTxPower" in onDisk), "bridgeTxPower is not written back");
  });
});

test("an atomic write leaves no stray temp file behind", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.assign("aa:bb:cc:dd:ee:ff", 1);
    await store.flush();
    await assert.rejects(readFile(`${path}.tmp`, "utf8"), /ENOENT/, "the temp file should be renamed away");
  });
});

test("a failed write rejects only that write: flush still settles and the next write saves everything", async () => {
  await withTempFile(async (path) => {
    // A regular file where the state file's directory should be: every write fails until it goes.
    const blocker = join(dirname(path), "sub");
    const filePath = join(blocker, "state.json");
    const store = await ConfigStore.load(filePath);
    await writeFile(blocker, "");

    await assert.rejects(store.assign("aa:bb:cc:dd:ee:ff", 2));
    await store.flush(); // never rejects

    await rm(blocker);
    await store.setBrightness("aa:bb:cc:dd:ee:ff", 200);

    // The write that landed carried the change the failed one lost.
    const reloaded = await ConfigStore.load(filePath);
    assert.deepEqual(reloaded.device("aa:bb:cc:dd:ee:ff"), { inputId: 2, brightness: 200 });
  });
});

// ── Multi-ME ──────────────────────────────────────────────────────────────────

test("a followed-ME list round-trips normalised, and the default [0] is not written", async () => {
  await withTempFile(async (path) => {
    const store = await ConfigStore.load(path);
    await store.assign("aa:bb:cc:dd:ee:ff", 2);
    await store.setMixEffects("aa:bb:cc:dd:ee:ff", [2, 0, 2]);
    await store.assign("11:22:33:44:55:66", 3);
    await store.setMixEffects("11:22:33:44:55:66", [0]);

    const reloaded = await ConfigStore.load(path);
    assert.deepEqual(reloaded.device("aa:bb:cc:dd:ee:ff")?.mixEffects, [0, 2]);
    const file = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(file.devices["aa:bb:cc:dd:ee:ff"].mixEffects, [0, 2]);
    assert.equal("mixEffects" in file.devices["11:22:33:44:55:66"], false, "the default list is not stored");
  });
});

test("a file from a release without multi-ME loads with no ME list, and a save writes it back unchanged", async () => {
  await withTempFile(async (path) => {
    const before = {
      version: 1,
      sourceIp: "10.0.0.9",
      bridgeMac: "aa:bb:cc:dd:ee:03",
      espnowChannel: 6,
      devices: {
        "aa:bb:cc:dd:ee:01": { inputId: 2, brightness: 200, ssid: "GreenRoom-5G", protocolVersion: 4, transport: 1 },
        "aa:bb:cc:dd:ee:02": { inputId: null, brightness: 128, protocolVersion: 4, transport: 2 },
      },
    };
    await writeFile(path, JSON.stringify(before), "utf8");
    const store = await ConfigStore.load(path);
    assert.deepEqual(Object.fromEntries(store.devices()), before.devices);

    await store.setSourceIp(before.sourceIp);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), before);
  });
});

test("an unreadable stored ME list falls back to the default and keeps the device's other fields", async () => {
  await withTempFile(async (path) => {
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        devices: { "aa:bb:cc:dd:ee:ff": { inputId: 4, brightness: 100, mixEffects: ["x", 99] } },
      }),
      "utf8",
    );
    const store = await ConfigStore.load(path);
    assert.deepEqual(store.device("aa:bb:cc:dd:ee:ff"), { inputId: 4, brightness: 100 });
  });
});
