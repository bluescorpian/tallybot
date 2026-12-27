// TallyBot binary wire protocol — the device (firmware) side.
//
// This file is the C++ mirror of `app/sidecar/src/protocol.ts` (the source of truth;
// see `docs/architecture.md` "Binary Message Protocol"), which lists the other mirrors.
// Keep them in lockstep: `node scripts/check-protocol-mirrors.mjs` (CI) compiles this header on the
// host and checks it against `app/sidecar/src/protocol-vectors.json`.
//
// Frames are exact-length: the decoder below rejects a message whose length doesn't match
// its type, and so do the hosts. A protocol change adds a new message type (old parsers skip
// an unknown one), not a field on an existing message. SET_BRIDGE's v4 txPower byte is the
// exception: the host sends it only to a device whose HELLO says v4.
//
// Framing is **transport-specific; payloads are shared**. The `[type][fields…]`
// payloads ride unchanged over both transports; only the wrapper differs:
//   • TCP — length-prefixed: a single leading byte gives the number of payload bytes
//     that follow. One uniform loop frames any message regardless of length, so a parser
//     can step over a whole message it doesn't recognise.
//       [len][payload …]      len = count of payload bytes that follow (1 byte, 0–255)
//   • USB-CDC — COBS (via PacketSerial), self-synchronising on a lone 0x00 delimiter.
//     PacketSerial applies the COBS wrapper; the encoders below build only the payload.
//
// Wire reference (exact TCP bytes; over USB the same payloads ride inside a COBS frame):
//   HELLO      08 01 04 <mac0..mac5>      (device → server)   [version is now 4]
//   HEARTBEAT  01 02                      (device → server)
//   FIRMWARE   <n> 07 <utf8 version…>     (device → server)   [sent after every HELLO]
//   SET_COLOR  05 01 <R> <G> <B> <bri>    (server → device)
//   STATUS/LOG and SET_WIFI/SET_TRANSPORT/GET_STATUS are USB-only — see below.

#pragma once

#include <stdint.h>
#include <string.h>

// ── Protocol versioning ──────────────────────────────────────────────────────
// HELLO carries the version this device speaks. Backward-compat lives in the
// server (easy to update), not the firmware (flashed onto devices), so the device
// only ever announces CURRENT. MIN_SUPPORTED is informational here — the server
// enforces it and surfaces an "update firmware" notice below it.
// Bumped 1 → 2 for USB provisioning (a v2 HELLO tells the app this firmware understands
// SET_WIFI/SET_TRANSPORT), then 2 → 3 for ESP-NOW: a v3 HELLO means the firmware understands
// SET_TRANSPORT(ESPNOW), SET_BRIDGE, RELAY (both directions), and emits the STATUS trailing bytes,
// then 3 → 4 for channel selection: a v4 HELLO means an ESP-NOW light hunts channels for its
// bridge, the device answers SCAN_WIFI, and a bridge honours SET_BRIDGE's txPower byte, then 4 → 5
// for link measurement: a v5 bridge sends BRIDGE_STATS, a v5 ESP-NOW light sends LINK_STATS and
// honours SET_TX_POWER. The app only sends each generation's frames to devices reporting at least
// that version.
#define PROTOCOL_VERSION_CURRENT 5
#define PROTOCOL_VERSION_MIN_SUPPORTED 1

// ── Network ports ────────────────────────────────────────────────────────────
#define SERVER_PORT 7000     // default TCP port; the real one comes from discovery
#define DISCOVERY_PORT 7001  // UDP broadcast discovery, both directions

// ── Message types (the first payload byte) ───────────────────────────────────
// Device→server and server→device type spaces are independent; both start at 0x01.
// HELLO/HEARTBEAT/SET_COLOR travel over both transports; the rest are USB-only
// provisioning/diagnostics frames.
#define MSG_HELLO 0x01      // device → server (both transports)
#define MSG_HEARTBEAT 0x02  // device → server (TCP; unused over USB — port close is liveness)
#define MSG_STATUS 0x03     // device → host  (USB): transport/WiFi status snapshot
#define MSG_LOG 0x04        // device → host  (USB): framed log line (release builds)
#define MSG_SCAN_RESULT 0x05  // device → host (USB): [type][index][total][channel][rssi][ssidLen][ssid…] —
                              // one access point per frame in reply to SCAN_WIFI; none found ⇒ one
                              // frame with total = index = 0
#define MSG_RELAY_UP 0x06   // device → host  (USB, bridge): [type][srcMAC×6][inner…] — the device→host
                            // RELAY envelope (protocol.ts DeviceMessageType.RELAY). An ESP-NOW frame
                            // a bridge received from a light, wrapped + forwarded up the USB pipe.
                            // The two directions' type spaces are independent, so 0x06 here and
                            // 0x07 below are both "RELAY"; the suffix only disambiguates the macro.
#define MSG_FIRMWARE 0x07   // device → server (every transport): [type][utf8 version…] — the firmware's
                            // own semver (FIRMWARE_VERSION), sent right after every HELLO. A new type
                            // rather than a longer HELLO: hosts that predate it skip an unknown type
                            // but reject a HELLO that isn't exactly 8 bytes.
#define MSG_LINK_STATS 0x08  // light → bridge (ESP-NOW, v5): the light's own view of its link, see
                             // encodeLinkStatsPayload. Relayed up like any peer frame.
#define MSG_BRIDGE_STATS 0x09  // device → host (USB, bridge, v5): [type][count] then count ×
                               // [mac×6][acked:u16][failed:u16] — unicast sends per light since the
                               // last one, once a second
#ifndef FIRMWARE_VERSION      // stamped from firmware/VERSION by inject_build_info.py; this
#define FIRMWARE_VERSION "0.0.0"  // fallback only covers builds without that script (native tests)
#endif

#define MSG_SET_COLOR 0x01     // server → device (both transports)
// 0x02 retired (was IDENTIFY): flashing is now driven server-side over SET_COLOR.
#define MSG_SET_WIFI 0x03      // host → device  (USB): persist creds; save-only, join runs in background
// SET_WIFI limits in bytes (802.11 SSID, WPA2 passphrase); a longer one is dropped. Mirrors
// WIFI_SSID_MAX_BYTES / WIFI_PASSWORD_MAX_BYTES in protocol.ts, which refuses them first.
#define WIFI_SSID_MAX_BYTES 32
#define WIFI_PASSWORD_MAX_BYTES 63
#define MSG_SET_TRANSPORT 0x04  // host → device (USB): persist transport mode
#define MSG_GET_STATUS 0x05    // host → device  (USB): request a STATUS frame
#define MSG_SCAN_WIFI 0x06     // host → device  (USB): [type] — scan channels 1–13, reply with SCAN_RESULTs
#define MSG_RELAY 0x07         // host → device  (USB, bridge): [type][targetMAC×6][inner…] — the host→device
                               // RELAY envelope (protocol.ts ServerMessageType.RELAY). The bridge strips
                               // the header and sends inner verbatim to targetMAC over ESP-NOW.
#define MSG_SET_BRIDGE 0x08    // host → device  (USB): [type][enabled][channel] or [type][enabled][channel]
                               // [txPower] — enter/leave bridge mode on the given channel (runtime-only;
                               // channel ignored when enabled=0); txPower absent ⇒ full power

#define MSG_SET_TX_POWER 0x09  // server → ESP-NOW light (inside a RELAY, v5): [type][txPower] —
                               // transmit at txPower quarter-dBm for the next TX_POWER_LEASE_MS

// ── Shared payload field enums ───────────────────────────────────────────────
// Transport is an OPEN enum: stored as an int (NVS), a wire byte, and the IPC type —
// never a bool — so v1.3 can add ESP-NOW (2) without a migration.
#define TRANSPORT_NOTX 0
#define TRANSPORT_WIFI 1
#define TRANSPORT_ESPNOW 2  // receives tally over ESP-NOW from a USB-connected bridge; joins no network
// WiFi join progress, streamed in STATUS so the wizard confirms a join before unplug.
#define WIFI_STATE_IDLE 0
#define WIFI_STATE_JOINING 1
#define WIFI_STATE_CONNECTED 2
#define WIFI_STATE_FAILED 3
// LOG severity.
#define LOG_LEVEL_INFO 0
#define LOG_LEVEL_WARN 1
#define LOG_LEVEL_ERROR 2

// ── Standard colours (docs/architecture.md "Standard Colours"), R, G, B ───────────
// These are what the *server* drives via SET_COLOR; the firmware renders whatever
// it's told. The two device-owned signals (DISCONNECTED, SETUP) are the only
// colours the firmware chooses on its own — see main.cpp's LED state machine.
#define COLOR_LIVE 255, 0, 0          // input is on Program output
#define COLOR_PREVIEW 0, 255, 0       // input is on Preview
#define COLOR_IDLE 30, 30, 30         // not selected, source trustworthy (dim white)
// Device-local steady blue. As of the docs/led.md palette its *local* meaning narrows to a single
// case: "WiFi is fine but we lost the TallyBot server" (docs/led.md state 10 — go check the PC).
// The other bring-up phases now use their own indicator colours (amber/cyan/white) defined in
// main.cpp, so blue no longer doubles for "connecting / discovering / WiFi-down".
#define COLOR_DISCONNECTED 0, 0, 255
#define COLOR_SETUP 255, 0, 255       // magenta: shown locally while provisioning (captive portal)

#define DEFAULT_BRIGHTNESS 128  // server's default; configurable per device in the UI
// Device-owned indicator drive level. A *raw* level, not a perceptual byte: only the server's
// SET_COLOR brightness is gamma-corrected (main.cpp); these indicators aren't. ~10% of full so
// the bring-up colours (and the boot self-test) don't blind the operator at close range.
#define LOCAL_BRIGHTNESS 26

// ── Discovery (UDP, text datagrams) ──────────────────────────────────────────
#define DISCOVERY_REQUEST "TALLY_FIND"            // device → broadcast
#define DISCOVERY_RESPONSE_PREFIX "TALLY_HERE:"   // server → "TALLY_HERE:<tcpPort>"
// ESP-NOW reuses the same discovery strings one layer down. A v4 bridge unicasts
// "TALLY_HERE:<port>:<channel>", naming the channel it is tuned to; a v3 bridge sends the UDP
// server's "TALLY_HERE:<port>" (the UDP reply has no channel). The channel is there because
// adjacent 2.4GHz channels overlap and the receive callback reports no RX channel, so a light
// listening on 5 can hear a bridge on 6: a v4 light tunes to the named channel before it links.
// A v4 bridge also broadcasts the same string: every DISCOVERY_INTERVAL_MS naming its channel (the
// beacon), and, when SET_BRIDGE moves it, a few times on the old channel naming the new one (the
// announcement). A linked light follows its own bridge's named channel.
// Lights ignore the port (meaningless over ESP-NOW); v3 lights prefix-match and ignore the rest.
// The strings' first byte is ASCII 'T' (0x54), outside the binary type-byte range, so they're
// never confused with a message payload.

// ── ESP-NOW transport (v1.3) ─────────────────────────────────────────────────
// The most lights a bridge can hold: ESP-NOW's 20 peers less the broadcast address.
#define ESPNOW_MAX_LIGHTS 19
#define ESPNOW_CHANNEL 1               // default 2.4GHz channel until a light stores another (cabled, or found by its hunt)
// The channels the radio accepts: country ZA (wifi.cpp kCountry). A channel outside them is refused
// on the wire (SET_TRANSPORT, SET_BRIDGE) and read from NVS as ESPNOW_CHANNEL.
#define ESPNOW_CHANNEL_MIN 1
#define ESPNOW_CHANNEL_MAX 13
inline bool isEspnowChannel(unsigned ch) { return ch >= ESPNOW_CHANNEL_MIN && ch <= ESPNOW_CHANNEL_MAX; }
// Bridge transmit power in esp_wifi's quarter-dBm units, as SET_BRIDGE's optional txPower byte
// carries it, and an ESP-NOW light's as SET_TX_POWER does. FULL (19.5 dBm) applies when the byte is
// absent, when bridge mode ends, and when a light's lease runs out.
#define BRIDGE_TX_POWER_FULL 78
#define BRIDGE_TX_POWER_REDUCED 34  // 8.5 dBm; the host's "Reduced" setting (protocol.ts BRIDGE_TX_POWER)
// A light keeps a SET_TX_POWER this long after the last one, then returns to full: the host repeats
// it every second, so a host that stops (or a light it can't reach) can't leave a light turned down.
#define TX_POWER_LEASE_MS 10000
#define LINK_STATS_INTERVAL_MS 2000  // how often a linked light reports its link

// ── Timers ───────────────────────────────────────────────────────────────────
#define HEARTBEAT_INTERVAL_MS 10000  // device heartbeats every 10s (docs/architecture.md)
#define DISCOVERY_INTERVAL_MS 2000   // re-broadcast TALLY_FIND every 2s until found
// No frame from the host this long, on any transport (USB, TCP, the ESP-NOW bridge), means the
// link is dead: release tally and show steady blue. The server re-sends every colour each 250 ms,
// so this is 20 lost keyframes.
#define HOST_SILENCE_TIMEOUT_MS 5000
// An ESP-NOW light unlinked this long hunts channels 1–13 for its bridge, listening this long on
// each; before it, the light stays on its stored channel, leaving it only for a channel a bridge it
// hears names (a reply or beacon heard through an overlapping neighbour). Long enough that an
// ordinary dropout never hunts: a linked light follows a channel move on its bridge's announcement
// or beacon, so the hunt only covers a light that was off or out of range when the rig moved.
#define CHANNEL_HUNT_AFTER_MS 30000
#define CHANNEL_DWELL_MS 150
// Server-side, for reference only (the firmware doesn't enforce these):
//   HEARTBEAT_TIMEOUT_MS 30000 — server drops a device silent this long
//   ANNOUNCE_INTERVAL_MS  5000 — server broadcasts its presence this often

// ── Framing ──────────────────────────────────────────────────────────────────
#define MAX_PAYLOAD_BYTES 255  // largest payload a single length byte can frame

// A decoded server → device message. SET_COLOR arrives over both transports;
// SET_WIFI/SET_TRANSPORT/GET_STATUS/SET_BRIDGE/RELAY/SCAN_WIFI are USB-only provisioning/bridge frames.
struct ServerMessage {
  enum Kind { SET_COLOR, SET_WIFI, SET_TRANSPORT, GET_STATUS, SET_BRIDGE, RELAY, SCAN_WIFI, SET_TX_POWER, UNKNOWN } kind;
  uint8_t r, g, b, brightness;  // valid only when kind == SET_COLOR
  char ssid[WIFI_SSID_MAX_BYTES + 1];      // valid only when kind == SET_WIFI (+ NUL)
  char pass[WIFI_PASSWORD_MAX_BYTES + 1];  // valid only when kind == SET_WIFI (+ NUL)
  uint8_t transportMode;        // valid only when kind == SET_TRANSPORT
  bool hasChannel;              // SET_TRANSPORT: true iff the optional channel byte was present
  uint8_t channel;              // SET_TRANSPORT (if hasChannel) / SET_BRIDGE (when enabled) channel
  bool bridgeEnabled;           // valid only when kind == SET_BRIDGE
  bool hasTxPower;              // SET_BRIDGE: true iff the optional txPower byte was present
  uint8_t txPower;              // SET_BRIDGE (if hasTxPower) / SET_TX_POWER: quarter-dBm (BRIDGE_TX_POWER_*)
  // RELAY: the bridge forwards `inner` verbatim to `targetMac` and never decodes it. `inner`
  // points into the caller's payload buffer (no copy) — the bridge sends it before the buffer
  // is reused, so a borrow is safe and keeps ServerMessage small.
  uint8_t targetMac[6];         // valid only when kind == RELAY
  const uint8_t* inner;         // valid only when kind == RELAY — points into the source payload
  size_t innerLen;              // valid only when kind == RELAY
};

// Reassembles length-prefixed frames from a TCP byte stream. TCP has no message
// boundaries, so reads may split a frame or coalesce several; feed every chunk
// through `push` and act on the complete payloads via the callback. This mirrors
// the TypeScript `FrameDecoder.push`, but over a fixed buffer (no heap on the MCU)
// — an oversized or malformed length resets the buffer rather than indexing out of
// bounds, the hardening the dynamic TS array gets for free.
class FrameDecoder {
 public:
  // Largest inbound frame is SET_COLOR (6 bytes on the wire). 64 leaves generous
  // slack for several coalesced commands in one read while staying tiny.
  static const size_t CAPACITY = 64;

  // Drop any buffered partial frame. Call on every new TCP connection.
  void reset() { len_ = 0; }

  // Feed a chunk; `onPayload(payload, payloadLen)` fires once per complete frame,
  // with the length byte stripped (payload starts at its type byte).
  template <typename OnPayload>
  void push(const uint8_t* data, size_t n, OnPayload onPayload) {
    for (size_t i = 0; i < n; i++) {
      if (len_ >= CAPACITY) {
        // Buffer full without a complete frame: a corrupt/oversized length byte is
        // stalling us. Drop everything and resync on the next bytes.
        len_ = 0;
      }
      buf_[len_++] = data[i];

      // Drain every complete frame currently buffered.
      size_t offset = 0;
      while (offset < len_) {
        uint8_t frameLen = buf_[offset];
        if (offset + 1 + frameLen > len_) break;  // frame not fully arrived yet
        onPayload(&buf_[offset + 1], frameLen);
        offset += 1 + frameLen;
      }
      // Shift any unconsumed tail down to the front.
      if (offset > 0) {
        memmove(buf_, buf_ + offset, len_ - offset);
        len_ -= offset;
      }
    }
  }

 private:
  uint8_t buf_[CAPACITY];
  size_t len_ = 0;
};

// ── Device → server encoders ─────────────────────────────────────────────────

// ── Shared payload builders (the unframed [type][fields…] body) ──────────────
// These build only the payload — the unit shared across transports. TCP callers
// prepend a length byte (the encode* helpers below); the USB path hands the same
// payload to PacketSerial, which applies the COBS wrapper. Identity is the STA MAC
// (WiFi.macAddress()): v1.3 ESP-NOW addresses peers by this exact MAC, so it must
// not change to e.g. the SoftAP MAC.

// HELLO payload: [type][version][MAC×6] — 8 bytes. `out` must hold ≥ 8.
inline size_t encodeHelloPayload(uint8_t* out, const uint8_t mac[6]) {
  out[0] = MSG_HELLO;
  out[1] = PROTOCOL_VERSION_CURRENT;
  memcpy(&out[2], mac, 6);
  return 8;
}

// STATUS payload: [type][transport][wifiState][rssi][ssidLen][ssid…][channel][bridging]. The SSID
// (the device's stored network, read from NVS) replaces the old credsPresent bool — the host derives
// "has creds" from ssidLen > 0, and keeps the name accurate even for a device it never
// provisioned. `ssidLen` is capped at 32 (802.11 max). The two trailing bytes are a v3 addition
// (the sidecar's STATUS decoder reads them only when present). `channel` is the device's
// stored ESP-NOW channel (default 1); `bridging` is 1 while bridge mode is active, else 0.
// `out` must hold ≥ 7 + min(ssidLen, 32).
inline size_t encodeStatusPayload(uint8_t* out, uint8_t transport, uint8_t wifiState, int8_t rssi,
                                  const char* ssid, uint8_t ssidLen, uint8_t channel,
                                  uint8_t bridging) {
  if (ssidLen > 32) ssidLen = 32;  // clamp; SSIDs are ≤ 32 bytes
  out[0] = MSG_STATUS;
  out[1] = transport;
  out[2] = wifiState;
  out[3] = (uint8_t)rssi;  // signed byte on the wire; host sign-extends
  out[4] = ssidLen;
  for (uint8_t i = 0; i < ssidLen; i++) out[5 + i] = (uint8_t)ssid[i];
  out[5 + ssidLen] = channel;
  out[6 + ssidLen] = bridging ? 1 : 0;
  return 7 + ssidLen;
}

// SCAN_RESULT payload: [type][index][total][channel][rssi][ssidLen][ssid…] — one access point.
// A scan that found none replies with a single encodeEmptyScanResultPayload frame instead.
// `ssidLen` is capped at 32 (802.11 max). `out` must hold ≥ 6 + min(ssidLen, 32).
inline size_t encodeScanResultPayload(uint8_t* out, uint8_t index, uint8_t total, uint8_t channel,
                                      int8_t rssi, const char* ssid, uint8_t ssidLen) {
  if (ssidLen > 32) ssidLen = 32;  // clamp; SSIDs are ≤ 32 bytes
  out[0] = MSG_SCAN_RESULT;
  out[1] = index;
  out[2] = total;
  out[3] = channel;
  out[4] = (uint8_t)rssi;  // signed byte on the wire; host sign-extends
  out[5] = ssidLen;
  memcpy(&out[6], ssid, ssidLen);
  return 6 + ssidLen;
}

// The SCAN_RESULT that ends a scan which found no access points: total = index = 0, no SSID.
// `out` must hold ≥ 6.
inline size_t encodeEmptyScanResultPayload(uint8_t* out) {
  return encodeScanResultPayload(out, 0, 0, 0, 0, "", 0);
}

// FIRMWARE payload: [type][utf8 version…]. Copies up to `maxOut-1` version bytes; returns the
// payload length written. `out` must hold ≥ 1 byte.
inline size_t encodeFirmwarePayload(uint8_t* out, size_t maxOut, const char* version) {
  out[0] = MSG_FIRMWARE;
  size_t len = strlen(version);
  size_t room = maxOut >= 1 ? maxOut - 1 : 0;
  if (len > room) len = room;
  memcpy(&out[1], version, len);
  return 1 + len;
}

inline size_t putU16(uint8_t* out, uint32_t v) {  // big-endian, saturating
  if (v > 0xFFFF) v = 0xFFFF;
  out[0] = (uint8_t)(v >> 8);
  out[1] = (uint8_t)v;
  return 2;
}
inline size_t putU32(uint8_t* out, uint32_t v) {  // big-endian
  for (int i = 0; i < 4; i++) out[i] = (uint8_t)(v >> (24 - 8 * i));
  return 4;
}

// What an ESP-NOW light knows about its link. The counters run from boot and are never reset, so a
// report lost on a bad link costs nothing: the next one covers it. A count that went down is a reboot.
struct LinkStats {
  uint32_t colorsReceived;  // SET_COLORs from the bridge
  uint32_t acked;           // sends to the bridge it MAC-ACKed
  uint32_t failed;          // sends to the bridge it didn't
  uint32_t linkTimeouts;    // times the link went HOST_SILENCE_TIMEOUT_MS without a frame
  uint8_t txPower;          // quarter-dBm the light is transmitting at
};

// LINK_STATS payload: [type][colorsReceived:u32][acked:u32][failed:u32][linkTimeouts:u16][txPower]
// — 16 bytes. `out` must hold ≥ 16.
inline size_t encodeLinkStatsPayload(uint8_t* out, const LinkStats& s) {
  size_t n = 0;
  out[n++] = MSG_LINK_STATS;
  n += putU32(&out[n], s.colorsReceived);
  n += putU32(&out[n], s.acked);
  n += putU32(&out[n], s.failed);
  n += putU16(&out[n], s.linkTimeouts);
  out[n++] = s.txPower;
  return n;
}

// LOG payload: [type][level][utf8…]. Copies up to `maxOut-2` message bytes. Returns the
// payload length written. `out` must hold ≥ 2 bytes.
inline size_t encodeLogPayload(uint8_t* out, size_t maxOut, uint8_t level, const char* msg,
                               size_t msgLen) {
  out[0] = MSG_LOG;
  out[1] = level;
  size_t room = maxOut >= 2 ? maxOut - 2 : 0;
  if (msgLen > room) msgLen = room;
  memcpy(&out[2], msg, msgLen);
  return 2 + msgLen;
}

// ── Device → server encoders (TCP frames: payload + leading length byte) ──────

// HELLO — sent immediately on every (re)connect: [len][type][version][MAC×6].
// `out` must hold at least 9 bytes; returns the frame length (9).
inline size_t encodeHello(uint8_t* out, const uint8_t mac[6]) {
  out[0] = 8;  // payload length: type + version + 6 MAC bytes
  encodeHelloPayload(&out[1], mac);
  return 9;
}

// FIRMWARE — sent right after HELLO: [len][type][utf8 version…]. Returns the frame length.
// `out` must hold at least 2 bytes.
inline size_t encodeFirmware(uint8_t* out, size_t maxOut, const char* version) {
  size_t len = encodeFirmwarePayload(&out[1], maxOut >= 1 ? maxOut - 1 : 0, version);
  out[0] = (uint8_t)len;
  return 1 + len;
}

// HEARTBEAT — the periodic keep-alive. Carries no MAC; the socket is the identity.
// `out` must hold at least 2 bytes; returns the frame length (2).
inline size_t encodeHeartbeat(uint8_t* out) {
  out[0] = 1;  // payload length: just the type byte
  out[1] = MSG_HEARTBEAT;
  return 2;
}

// ── Server → device decoder ──────────────────────────────────────────────────

// Decode one unframed server→device payload (as produced by FrameDecoder). The
// first byte is the message type. Returns false (kind UNKNOWN) on an unknown type
// or a payload whose length doesn't match its type — the caller skips it and the
// framing resyncs on the next frame. Mirrors the TS `decodeServerMessage`.
inline bool decodeServerMessage(const uint8_t* payload, size_t len, ServerMessage* out) {
  if (len == 0) {
    out->kind = ServerMessage::UNKNOWN;
    return false;
  }
  switch (payload[0]) {
    case MSG_SET_COLOR:  // [type][R][G][B][brightness] — 5 payload bytes
      if (len != 5) break;
      out->kind = ServerMessage::SET_COLOR;
      out->r = payload[1];
      out->g = payload[2];
      out->b = payload[3];
      out->brightness = payload[4];
      return true;
    case MSG_SET_WIFI: {  // [type][ssidLen][ssid…][passLen][pass…] — USB only
      if (len < 3) break;  // need at least type + ssidLen + passLen
      uint8_t ssidLen = payload[1];
      if (ssidLen >= sizeof(out->ssid)) break;          // would overflow the field
      if ((size_t)(2 + ssidLen) >= len) break;          // passLen byte must be present
      uint8_t passLen = payload[2 + ssidLen];
      if (passLen >= sizeof(out->pass)) break;
      if ((size_t)(3 + ssidLen + passLen) != len) break;  // exact-length check
      memcpy(out->ssid, &payload[2], ssidLen);
      out->ssid[ssidLen] = '\0';
      memcpy(out->pass, &payload[3 + ssidLen], passLen);
      out->pass[passLen] = '\0';
      out->kind = ServerMessage::SET_WIFI;
      return true;
    }
    case MSG_SET_TRANSPORT:  // [type][mode] (2) or [type][mode][channel] (3, ESP-NOW)
      if (len != 2 && len != 3) break;
      out->kind = ServerMessage::SET_TRANSPORT;
      out->transportMode = payload[1];
      out->hasChannel = (len == 3);  // channel absent ⇒ keep the stored/default channel
      out->channel = (len == 3) ? payload[2] : 0;
      return true;
    case MSG_GET_STATUS:  // [type] — 1 payload byte
      if (len != 1) break;
      out->kind = ServerMessage::GET_STATUS;
      return true;
    case MSG_SET_BRIDGE:  // [type][enabled][channel] (3) or + [txPower] (4); channel ignored when enabled=0
      if (len != 3 && len != 4) break;
      out->kind = ServerMessage::SET_BRIDGE;
      out->bridgeEnabled = payload[1] != 0;
      out->channel = payload[2];
      out->hasTxPower = (len == 4);  // absent ⇒ full power
      out->txPower = (len == 4) ? payload[3] : BRIDGE_TX_POWER_FULL;
      return true;
    case MSG_SCAN_WIFI:  // [type] — 1 payload byte
      if (len != 1) break;
      out->kind = ServerMessage::SCAN_WIFI;
      return true;
    case MSG_SET_TX_POWER:  // [type][txPower] — 2 payload bytes
      if (len != 2) break;
      out->kind = ServerMessage::SET_TX_POWER;
      out->txPower = payload[1];
      return true;
    case MSG_RELAY:  // [type][targetMAC×6][inner…] — ≥ 7 payload bytes; inner is borrowed, not copied
      if (len < 8) break;  // 7-byte header + at least the inner type byte
      out->kind = ServerMessage::RELAY;
      memcpy(out->targetMac, &payload[1], 6);
      out->inner = &payload[7];
      out->innerLen = len - 7;
      return true;
  }
  out->kind = ServerMessage::UNKNOWN;
  return false;
}
