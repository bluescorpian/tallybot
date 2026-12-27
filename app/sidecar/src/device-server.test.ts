import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { type AddressInfo, type Socket, createConnection, createServer } from "node:net";
import { Socket as UdpSocket, createSocket } from "node:dgram";

import { DeviceServer } from "./device-server.ts";
import {
  type Color,
  COLORS,
  DeviceMessageType,
  FrameDecoder,
  ServerMessageType,
  DISCOVERY_REQUEST,
  frame,
  parseDiscoveryResponse,
} from "./protocol.ts";

// ── Test helpers (the device half of the wire, kept sidecar-local) ───────────────

const LOCAL = "127.0.0.1";

/** Start a server on ephemeral ports, bound to loopback, with a captured error log. */
async function startServer(options: Parameters<typeof makeServer>[0] = {}): Promise<{
  server: DeviceServer;
  errors: Error[];
}> {
  const { server, errors } = makeServer(options);
  await server.start();
  return { server, errors };
}

function makeServer(options: { heartbeatTimeoutMs?: number } = {}): { server: DeviceServer; errors: Error[] } {
  const server = new DeviceServer({
    tcpPort: 0,
    discoveryPort: 0,
    host: LOCAL,
    heartbeatTimeoutMs: options.heartbeatTimeoutMs,
  });
  const errors: Error[] = [];
  server.on("error", (err) => errors.push(err));
  return { server, errors };
}

function macToBytes(mac: string): number[] {
  return mac.split(":").map((octet) => Number.parseInt(octet, 16));
}

/** A HELLO frame as a device would send: [type][version][MAC×6]. */
function helloFrame(mac: string, version = 1): Uint8Array {
  return frame(Uint8Array.of(DeviceMessageType.HELLO, version, ...macToBytes(mac)));
}

const heartbeatFrame = (): Uint8Array => frame(Uint8Array.of(DeviceMessageType.HEARTBEAT));

interface ServerFrame {
  type: number;
  color?: Color;
  brightness?: number;
}

/** Decode the next server→device frame off a raw client socket. */
function nextServerFrame(socket: Socket): Promise<ServerFrame> {
  const decoder = new FrameDecoder();
  return new Promise((resolve) => {
    const onData = (chunk: Uint8Array): void => {
      for (const payload of decoder.push(chunk)) {
        socket.off("data", onData);
        if (payload[0] === ServerMessageType.SET_COLOR) {
          resolve({
            type: payload[0]!,
            color: { r: payload[1]!, g: payload[2]!, b: payload[3]! },
            brightness: payload[4]!,
          });
        } else {
          resolve({ type: payload[0]! });
        }
        return;
      }
    };
    socket.on("data", onData);
  });
}

/** Open a raw TCP client to the server. */
function connect(server: DeviceServer): Socket {
  return createConnection({ host: LOCAL, port: server.tcpPort });
}

// ── HELLO / identity ─────────────────────────────────────────────────────────

test("a HELLO registers the device by MAC, with its version", async () => {
  const { server } = await startServer();
  const socket = connect(server);
  try {
    const connected = once(server, "deviceConnected");
    socket.write(helloFrame("aa:bb:cc:dd:ee:ff", 1));
    const [info] = (await connected) as [{ mac: string; version: number }];
    assert.deepEqual(info, { mac: "aa:bb:cc:dd:ee:ff", version: 1 });
    assert.equal(server.sendColor("aa:bb:cc:dd:ee:ff", COLORS.idle, 128), true, "addressable by its MAC");
  } finally {
    socket.destroy();
    await server.stop();
  }
});

test("a HELLO below the minimum version also fires deviceUnsupported", async () => {
  const { server } = await startServer();
  const socket = connect(server);
  try {
    const unsupported = once(server, "deviceUnsupported");
    socket.write(helloFrame("aa:bb:cc:dd:ee:ff", 0)); // below MIN_SUPPORTED (1)
    const [info] = (await unsupported) as [{ mac: string; version: number; reason: string }];
    assert.deepEqual(info, { mac: "aa:bb:cc:dd:ee:ff", version: 0, reason: "device-too-old" });
    assert.equal(server.sendColor("aa:bb:cc:dd:ee:ff", COLORS.idle, 128), true, "it's still reachable, just flagged");
  } finally {
    socket.destroy();
    await server.stop();
  }
});

test("FIRMWARE is reported against the MAC its socket's HELLO identified, and ignored before one", async () => {
  const { server } = await startServer();
  const socket = connect(server);
  const firmwareFrame = frame(Uint8Array.of(0x07, ...new TextEncoder().encode("1.1.0")));
  try {
    const reported: Array<{ mac: string; version: string }> = [];
    server.on("firmware", (info) => reported.push(info));
    const connected = once(server, "deviceConnected");
    socket.write(firmwareFrame); // no HELLO yet: no MAC to attribute it to
    socket.write(helloFrame("aa:bb:cc:dd:ee:ff", 3));
    await connected;
    const firmware = once(server, "firmware");
    socket.write(firmwareFrame);
    await firmware;
    assert.deepEqual(reported, [{ mac: "aa:bb:cc:dd:ee:ff", version: "1.1.0" }]);
  } finally {
    socket.destroy();
    await server.stop();
  }
});

// ── Routing outgoing commands ────────────────────────────────────────────────

test("sendColor delivers a SET_COLOR to the addressed device", async () => {
  const { server } = await startServer();
  const socket = connect(server);
  try {
    const connected = once(server, "deviceConnected");
    socket.write(helloFrame("aa:bb:cc:dd:ee:ff"));
    await connected;

    const incoming = nextServerFrame(socket);
    assert.equal(server.sendColor("aa:bb:cc:dd:ee:ff", COLORS.live, 200), true);
    const received = await incoming;
    assert.equal(received.type, ServerMessageType.SET_COLOR);
    assert.deepEqual(received.color, COLORS.live);
    assert.equal(received.brightness, 200);
  } finally {
    socket.destroy();
    await server.stop();
  }
});

test("sending to an unknown device returns false", async () => {
  const { server } = await startServer();
  try {
    assert.equal(server.sendColor("00:00:00:00:00:99", COLORS.idle, 128), false);
  } finally {
    await server.stop();
  }
});

// ── Heartbeat timeout ──────────────────────────────────────────────────────────

test("a device that goes silent past the timeout is dropped, with a warn line in its device log", async () => {
  const { server } = await startServer({ heartbeatTimeoutMs: 60 });
  const socket = connect(server);
  const logs: Array<{ mac: string; level: string; text: string }> = [];
  server.on("log", (entry) => logs.push(entry));
  try {
    const connected = once(server, "deviceConnected");
    socket.write(helloFrame("aa:bb:cc:dd:ee:ff"));
    await connected;

    const disconnected = once(server, "deviceDisconnected");
    // Send nothing further: the per-device timer should fire and close the socket.
    const [info] = (await disconnected) as [{ mac: string }];
    assert.deepEqual(info, { mac: "aa:bb:cc:dd:ee:ff" });
    assert.equal(server.sendColor("aa:bb:cc:dd:ee:ff", COLORS.idle, 128), false, "no longer addressable");
    assert.deepEqual(
      logs.map(({ mac, level }) => ({ mac, level })),
      [{ mac: "aa:bb:cc:dd:ee:ff", level: "warn" }],
    );
    assert.ok(logs[0]!.text.length > 0);
  } finally {
    socket.destroy();
    await server.stop();
  }
});

test("heartbeats keep a device alive past the timeout", async () => {
  const { server } = await startServer({ heartbeatTimeoutMs: 80 });
  const socket = connect(server);
  let disconnected = false;
  server.on("deviceDisconnected", () => {
    disconnected = true;
  });
  try {
    const connected = once(server, "deviceConnected");
    socket.write(helloFrame("aa:bb:cc:dd:ee:ff"));
    await connected;

    const beat = setInterval(() => socket.write(heartbeatFrame()), 30);
    await new Promise((resolve) => setTimeout(resolve, 250)); // ~3 timeouts' worth
    clearInterval(beat);
    assert.equal(disconnected, false, "regular heartbeats should keep the connection alive");
    assert.equal(server.sendColor("aa:bb:cc:dd:ee:ff", COLORS.idle, 128), true);
  } finally {
    socket.destroy();
    await server.stop();
  }
});

// ── Reconnect replaces the stale socket ──────────────────────────────────────────

test("a reconnect for a known MAC replaces the old socket without a spurious disconnect", async () => {
  const { server } = await startServer();
  const first = connect(server);
  let disconnects = 0;
  server.on("deviceDisconnected", () => {
    disconnects++;
  });
  try {
    const firstConnected = once(server, "deviceConnected");
    first.write(helloFrame("aa:bb:cc:dd:ee:ff"));
    await firstConnected;

    // A second socket for the same MAC: the server should retire the first.
    const second = connect(server);
    const secondConnected = once(server, "deviceConnected");
    second.write(helloFrame("aa:bb:cc:dd:ee:ff"));
    await secondConnected;
    await once(first, "close"); // the old socket is destroyed by the server

    assert.equal(disconnects, 0, "replacing a stale socket is not a disconnect");

    // Commands now reach the live (second) socket.
    const incoming = nextServerFrame(second);
    assert.equal(server.sendColor("aa:bb:cc:dd:ee:ff", COLORS.preview, 128), true);
    assert.deepEqual((await incoming).color, COLORS.preview);
    second.destroy();
  } finally {
    first.destroy();
    await server.stop();
  }
});

test("start rejects with EADDRINUSE when the TCP port is already taken, instead of hanging", async () => {
  // Another engine (a second TallyBot) already owns the port.
  const rival = createServer();
  rival.listen(0, LOCAL);
  await once(rival, "listening");
  const server = new DeviceServer({
    tcpPort: (rival.address() as AddressInfo).port,
    discoveryPort: 0,
    host: LOCAL,
  });
  server.on("error", () => {});
  try {
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("start() never settled")), 1000);
    });
    await assert.rejects(Promise.race([server.start(), hung]), { code: "EADDRINUSE" });
    clearTimeout(timer);
  } finally {
    await server.stop();
    rival.close();
  }
});

// ── UDP discovery ──────────────────────────────────────────────────────────────

test("the server answers a TALLY_FIND with its TCP port", async () => {
  const { server } = await startServer();
  const client = createSocket("udp4");
  try {
    client.bind(0, LOCAL);
    await once(client, "listening");

    const reply = once(client, "message");
    client.send(DISCOVERY_REQUEST, server.discoveryPort, LOCAL);
    const [data] = (await reply) as [Buffer];
    assert.deepEqual(parseDiscoveryResponse(data.toString("utf8")), { port: server.tcpPort });
  } finally {
    client.close();
    await server.stop();
  }
});

test("a failing discovery broadcast is logged when it starts and when it recovers, and is never an error", { timeout: 5000 }, async () => {
  const free = createSocket("udp4");
  free.bind(0, LOCAL);
  await once(free, "listening");
  const discoveryPort = free.address().port;
  await new Promise<void>((resolve) => free.close(() => resolve()));

  let failure: Error | null = new Error("send ENETUNREACH");
  let sends = 0;
  const send = mock.method(UdpSocket.prototype, "send", (...args: unknown[]) => {
    sends++;
    (args.at(-1) as (err: Error | null) => void)(failure);
  });
  const logs: string[] = [];
  const errors: Error[] = [];
  const server = new DeviceServer({ tcpPort: 0, discoveryPort, host: LOCAL, announceIntervalMs: 2, log: (m) => logs.push(m) });
  server.on("error", (err) => errors.push(err));
  /** Wait until at least three more broadcasts have gone out. */
  const broadcasts = async (): Promise<void> => {
    const until = sends + 3;
    while (sends < until) await new Promise((resolve) => setTimeout(resolve, 2));
  };
  try {
    await server.start();
    await broadcasts();
    assert.equal(logs.length, 1, "logged once, not on every attempt");
    assert.match(logs[0]!, /ENETUNREACH/);

    failure = null;
    await broadcasts();
    assert.equal(logs.length, 2, "and once when it works again");
    assert.deepEqual(errors, []);
  } finally {
    send.mock.restore();
    await server.stop();
  }
});
