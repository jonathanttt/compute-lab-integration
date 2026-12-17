import dgram from "node:dgram";
import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { once } from "node:events";

const frame = /^MNP1:[0-9a-f]{32}:(probe|work)$/;
export const validPacket = (bytes) =>
  bytes.length <= 43 && frame.test(bytes.toString("latin1"));
export function localIP(ip) {
  return isIPv4(ip) && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}
export function checkPeer(ip, port) {
  if (!localIP(ip) || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error("Expected a loopback or private IPv4 address and port 1024..65535");
}
export async function bind(ip, port = 0) {
  if (!localIP(ip)) throw Error("Expected an explicit local IPv4 address");
  const socket = dgram.createSocket("udp4");
  try {
    socket.bind(port, ip);
    await once(socket, "listening");
    return socket;
  } catch (err) {
    socket.close();
    throw err;
  }
}

// One persistent socket for the probes AND the subsequent work echoes.
// Only the currently outstanding nonce may complete this exchange.
export async function openPath({ source, peer, port }) {
  checkPeer(peer, port);
  const socket = await bind(source);
  try {
    socket.connect(port, peer);
    await once(socket, "connect");
  } catch (error) {
    socket.close();
    throw error;
  }
  let pending = null,
    closed = false;
  socket.on("error", () => pending?.finish(null));
  socket.on("message", (buf) => {
    const request = pending;
    if (!request || !buf.equals(request.bytes)) return;
    const rtt = performance.now() - request.start;
    request.finish(rtt <= request.timeout ? rtt : null);
  });
  return {
    address: socket.address(),
    exchange(kind, timeout) {
      if (closed || pending) throw Error("Closed or busy path");
      if (
        !["probe", "work"].includes(kind) ||
        !Number.isInteger(timeout) ||
        timeout < 1 ||
        timeout > 10000
      )
        throw Error("Invalid exchange");
      const bytes = Buffer.from("MNP1:" + randomBytes(16).toString("hex") + ":" + kind);
      return new Promise((resolve) => {
        function finish(value) {
          if (pending?.bytes !== bytes) return;
          clearTimeout(timer);
          pending = null;
          resolve(value);
        }
        const timer = setTimeout(() => finish(null), timeout);
        pending = { bytes, timeout, start: performance.now(), finish };
        try {
          socket.send(bytes, (err) => {
            if (err) finish(null);
          });
        } catch {
          finish(null);
        }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      pending?.finish(null);
      socket.close();
    },
  };
}

// No wildcard listener. Echo only the small, fixed-format frames used in this lab.
export async function echo(ip, port = 0, delay = () => 0) {
  const socket = await bind(ip, port);
  const timers = new Set();
  const counts = { probe: 0, work: 0 };
  socket.on("error", (err) => console.error("Echo UDP error", err.code));
  socket.on("message", (buf, remote) => {
    if (!localIP(remote.address) || !validPacket(buf)) return;
    const kind = buf.toString().split(":")[2];
    counts[kind]++;
    const wait = delay(remote, kind);
    if (wait === null) return;
    const respond = () => socket.send(buf, remote.port, remote.address);
    if (!wait) return respond();
    const timer = setTimeout(() => {
      timers.delete(timer);
      respond();
    }, wait);
    timers.add(timer);
  });
  return {
    address: socket.address(),
    counts,
    close() {
      for (const t of timers) clearTimeout(t);
      socket.close();
    },
  };
}
