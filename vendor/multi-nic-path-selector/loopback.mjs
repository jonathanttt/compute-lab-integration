import { once } from "node:events";
import { bind, echo, validPacket } from "./transport.mjs";

// A real second UDP hop. Only loopback, only this demo's fixed peer.
// The nonce identifies the waiting downstream socket. Drop unsolicited replies.
async function forwarder(port) {
  const front = await bind("127.0.0.1");
  let back;
  const waiting = new Map();
  try {
    back = await bind("127.0.0.4");
    back.connect(port, "127.0.0.1");
    await once(back, "connect");
  } catch (e) {
    front.close();
    back?.close();
    throw e;
  }
  for (const s of [front, back])
    s.on("error", (e) => console.error("Relay UDP error", e.code));
  front.on("message", (buf, from) => {
    if (from.address !== "127.0.0.1" || !validPacket(buf) || waiting.size >= 128) return;
    const key = buf.toString();
    if (waiting.has(key)) return;
    waiting.set(key, { from, timer: setTimeout(() => waiting.delete(key), 1000) });
    back.send(buf);
  });
  back.on("message", (buf) => {
    const key = buf.toString("latin1");
    const item = waiting.get(key);
    if (!item) return;
    clearTimeout(item.timer);
    waiting.delete(key);
    front.send(buf, item.from.port, item.from.address);
  });
  return {
    port: front.address().port,
    close() {
      for (const { timer } of waiting.values()) clearTimeout(timer);
      front.close();
      back.close();
    },
  };
}

export async function lab() {
  const names = { "127.0.0.2": "ethernet", "127.0.0.3": "wifi", "127.0.0.4": "relay" };
  const delays = { ethernet: 2, wifi: 17, relay: 33 };
  const received = { ethernet: 0, wifi: 0, relay: 0 };
  const host = await echo("127.0.0.1", 0, (from, kind) => {
    const name = names[from.address];
    if (!name) return null;
    if (kind === "work") received[name]++;
    return delays[name];
  });
  const port = host.address.port;
  let via;
  try {
    via = await forwarder(port);
  } catch (e) {
    host.close();
    throw e;
  }
  const path = (id, source, port) => ({ id, source, peer: "127.0.0.1", port });
  return {
    paths: [
      path("ethernet", "127.0.0.2", port),
      path("wifi", "127.0.0.3", port),
      path("relay", "127.0.0.1", via.port),
    ],
    received,
    delays,
    close() {
      via.close();
      host.close();
    },
  };
}
