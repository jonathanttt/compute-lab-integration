import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Selector } from "./selector.mjs";
import { checkPeer, localIP, openPath } from "./transport.mjs";

const timeoutMs = 160;

function validate({ paths, rounds }) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 200)
    throw Error("Expected 1..200 rounds");
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 6)
    throw Error("Expected 1..6 paths");
  const ids = new Set();
  for (const path of paths) {
    const { id, source, peer, port } = path ?? {};
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}$/.test(id) ||
      Object.hasOwn(Object.prototype, id) ||
      ids.has(id)
    )
      throw Error(
        "Expected unique alphanumeric path IDs (up to 24 characters, internal - or _ allowed)",
      );
    ids.add(id);
    if (!localIP(source)) throw Error("Expected a loopback or private IPv4 source");
    checkPeer(peer, port);
  }
  return [...ids];
}

export async function run({ paths, rounds = 24 } = {}, beforeRound = () => {}) {
  const ids = validate({ paths, rounds });
  const selector = new Selector(ids, { timeoutMs });
  const sockets = new Map();
  const rows = [];
  try {
    for (const path of paths) sockets.set(path.id, await openPath(path));
    const widths = ids.map((id) => Math.max(id.length, 7));
    const show = (round, values, active, reason, work) =>
      console.log(
        [
          String(round).padStart(5),
          ...values.map((v, i) => v.padStart(widths[i])),
          active.padEnd(Math.max(...widths)),
          reason.padEnd(11),
          work,
        ].join("  "),
      );
    console.log(
      "UDP round trips in ms (deadline " + timeoutMs + " ms, miss = no valid reply)",
    );
    show("Round", ids, "Route", "Decision", "Work");
    for (let round = 1; round <= rounds; round++) {
      if (round > 1) await sleep(25);
      beforeRound(round);
      const values = await Promise.all(
        ids.map((id) => sockets.get(id).exchange("probe", timeoutMs)),
      );
      const probes = Object.fromEntries(ids.map((id, i) => [id, values[i]]));
      const { active, reason } = selector.step(performance.now(), probes);
      const work =
        active === null ? null : await sockets.get(active).exchange("work", timeoutMs);
      rows.push({ round, probes, active, reason, work });
      const format = (ms) => (ms === null ? "miss" : ms.toFixed(1));
      show(
        round,
        values.map(format),
        active ?? "-",
        reason,
        active === null ? "not sent" : format(work),
      );
    }
  } finally {
    for (const socket of sockets.values()) socket.close();
  }
  const delivered = rows.filter((row) => row.work !== null).length;
  const skipped = rows.filter((row) => row.active === null).length;
  console.log(
    "\nWork echoes confirmed: " +
      delivered +
      "/" +
      rounds +
      " | Unconfirmed: " +
      (rounds - delivered) +
      " (" +
      skipped +
      " not sent, " +
      (rounds - delivered - skipped) +
      " missing replies)",
  );
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error("Usage: node run.mjs config.json");
    await run(JSON.parse(await readFile(process.argv[2], "utf8")));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
