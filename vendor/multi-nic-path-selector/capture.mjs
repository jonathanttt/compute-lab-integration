import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { lab } from "./loopback.mjs";
import { run } from "./run.mjs";
import { localIP } from "./transport.mjs";

const ids = ["ethernet", "wifi", "relay"];
const roundsOK = n => Number.isInteger(n) && n >= 18 && n <= 200;
const privateIP = ip => localIP(ip) && !ip.startsWith("127.");

// Build an allowlist projection. Never pass through configuration or raw rows.
export function project(rows, source) {
  if (!["lan", "loopback"].includes(source) || !Array.isArray(rows) || !roundsOK(rows.length))
    throw Error("Invalid capture");
  const probes = rows.map(row => Object.fromEntries(ids.map(id => {
    const ms = Object.hasOwn(row.probes, id) ? row.probes[id] : null;
    if (ms !== null && (!Number.isFinite(ms) || ms < 0 || ms > 160))
      throw Error("Missing path or invalid probe");
    return [id, ms];
  })));
  return { schema: "compute-lab.probes.v1", source, probes };
}

export function checkLAN({ paths, rounds = 24 }) {
  if (!Array.isArray(paths) || !roundsOK(rounds) ||
      !paths.some(p => ["ethernet", "wifi"].includes(p?.id)) ||
      new Set(paths.map(p => p.id)).size !== paths.length ||
      !paths.every(p => ids.includes(p.id)) ||
      !paths.every(p => privateIP(p.source) && privateIP(p.peer)))
    throw Error("Expected private LAN paths and 18..200 rounds");
}

async function capture(config) {
  if (config) {
    const data = JSON.parse(await readFile(config, "utf8"));
    checkLAN(data);
    return project(await run(data), "lan");
  }
  const network = await lab();
  try {
    const rows = await run({ paths: network.paths, rounds: 24 }, n => {
      network.delays.ethernet = n >= 11 && n < 19 ? null : n >= 6 && n < 11 ? 68 : 2;
      network.delays.wifi = n >= 11 && n < 19 ? null : 19;
      network.delays.relay = n >= 16 && n < 19 ? null : 39;
    });
    return project(rows, "loopback");
  } finally { network.close(); }
}

export async function save(output, data) {
  await writeFile(output, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, flag, file, ...extra] = process.argv.slice(2);
  if (!output?.endsWith(".json") || extra.length || (flag !== undefined && (flag !== "--lan" || !file))) {
    console.error("Usage: node capture.mjs probes.json [--lan local.json]");
    process.exitCode = 1;
  } else {
    try {
      const data = await capture(file);
      await save(output, data);
      console.log("Saved", data.probes.length, data.source, "rounds.");
    } catch (error) {
      console.error(error.code === "EEXIST" ? "Output exists. Choose a new file." :
        "Capture failed. Check paths, rounds and output permissions.");
      process.exitCode = 1;
    }
  }
}
