import { nodeDefaults } from "./net-controls.mjs";
import { newEdge } from "./topology.mjs";

// Four sites on a 940 × 650 canvas. A–Q are hosts, never forwarding nodes.
// Each corner has a switch, a wireless AP and a gateway. R5 is the hub
// inside the ring of four gateways, providing alternative WAN paths.
export const campusPositions = {
  A: [60, 54], B: [60, 160], C: [60, 266], D: [210, 54], E: [344, 54],
  F: [660, 54], G: [880, 54], H: [880, 160], I: [880, 266],
  J: [60, 384], K: [60, 490], L: [60, 596], M: [280, 596],
  N: [660, 596], O: [880, 596], P: [880, 490], Q: [880, 384],
  S1: [216, 160], P1: [216, 266], R1: [366, 210],
  S2: [724, 160], P2: [724, 266], R2: [574, 210],
  S3: [216, 490], P3: [216, 384], R3: [366, 440],
  S4: [724, 490], P4: [724, 384], R4: [574, 440],
  R5: [470, 325],
};

// Illustrative service factors, memory and cold starts. These are scenario
// settings, independent of the real two-process CPU benchmark.
const profiles = [
  // Host, access device, service factor, available GiB, cold ms, loan conditions.
  ["A", "S1", 1.40,  8,   0],
  ["B", "S1", 0.60, 16,   0],
  ["C", "P1", 0.85,  8,   0, { plugged: false }],
  ["D", "S1", 0.45, 24, 230],
  ["E", "S1", 0.30, 32, 450],
  ["F", "S2", 0.13, 80,   0],
  ["G", "S2", 0.21, 48,  65],
  ["H", "S2", 0.42, 24,   0, { untilMs: 450, guardMs: 50 }],
  ["I", "P2", 0.98,  6,   0],
  ["J", "P3", 0.60, 16,  85],
  ["K", "S3", 0.50, 16,  80],
  ["L", "S3", 0.30, 32,  30],
  ["M", "S3", 0.22, 48,   0],
  ["N", "S4", 0.36, 24,  90],
  ["O", "S4", 0.32, 24,  80],
  ["P", "S4", 0.40, 16,   0],
  ["Q", "P4", 0.55, 16,   0, { startHour: 18, endHour: 5 }],
];

export function campus() {
  const edges = [];
  function link(from, to, kind, overrides) {
    const edge = newEdge("L" + (edges.length + 1), from, to, kind);
    edges.push({ ...edge, ...overrides });
  }
  const nodes = profiles.map(([id, access, factor, gib, coldMs, loan]) => {
    link(id, access, access.startsWith("P") ? "wifi" : "eth");
    return { ...nodeDefaults(id), factor, gib, coldMs, ...loan };
  });
  // Four dual-homed desktops and independent AP uplinks.
  ["B", "H", "K", "P"].forEach((id, i) => link(id, "P" + (i + 1), "wifi"));
  for (let i = 1; i <= 4; i++) link("P" + i, "S" + i, "eth");
  for (let i = 1; i <= 4; i++) link("S" + i, "R" + i, "eth", { mbps: 2500 });

  // L30 is the fast path to the 80 GiB host. Congestion or a cut can
  // send the same job through R5 without changing the destination.
  link("R1", "R2", "wan", { rtt: 10, jitter: 1, loss: 0, mbps: 1200 });
  link("R1", "R3", "wan", { rtt: 19, jitter: 2, mbps: 650 });
  link("R3", "R4", "wan", { rtt: 12, jitter: 2, mbps: 800 });
  link("R4", "R2", "wan", { rtt: 16, jitter: 2, mbps: 700 });
  for (let i = 1; i <= 4; i++) {
    link("R" + i, "R5", "wan", { rtt: 12, jitter: 1, loss: 0, mbps: 900 });
  }
  return {
    nodes, edges, disabled: new Set(), next: edges.length + 1,
    requirements: { gib: 8, wh: 0.2, writeMiB: 16, utcHour: 6 },
    origin: "A", seed: 42, count: 12, interval: 6, mb: 1, replyMb: 0.04, work: "mixed",
  };
}
