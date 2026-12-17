// Exact JSON output schema for Mesh-LLM v0.81.0 --split-topology-lock.
export const exampleSplit = {
  model: "hf://example/demo-layers@" + "a".repeat(40),
  manifest_sha256: "01".repeat(32),
  layer_count: 32,
  nodes: ["11".repeat(32), "22".repeat(32)],
  cuts: [12],
};

const isDigest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export function makeLock(input) {
  const { model, manifest_sha256, layer_count, nodes, cuts } = input ?? {};
  if (
    typeof model !== "string" ||
    !model ||
    model.trim() !== model ||
    /[\x00-\x1f]/.test(model)
  )
    throw Error("INVALID_MODEL_REFERENCE");
  if (!isDigest(manifest_sha256)) throw Error("INVALID_MANIFEST_DIGEST");
  if (!Number.isInteger(layer_count) || layer_count < 2 || layer_count > 0xffffffff)
    throw Error("INVALID_LAYER_COUNT");
  if (
    !Array.isArray(nodes) ||
    nodes.length < 2 ||
    new Set(nodes).size !== nodes.length ||
    !Array.from(nodes).every(isDigest)
  )
    throw Error("INVALID_OR_DUPLICATE_NODE");
  if (!Array.isArray(cuts) || cuts.length !== nodes.length - 1)
    throw Error("CUT_COUNT_MISMATCH");
  // Derive both ends from one boundary vector so gaps and overlaps are impossible.
  const edges = [0, ...cuts, layer_count];
  const stages = nodes.map((node, i) => {
    const layer_start = edges[i],
      layer_end = edges[i + 1];
    if (!Number.isInteger(layer_end) || layer_start >= layer_end || layer_end > layer_count)
      throw Error("INVALID_LAYER_BOUNDARY");
    return { node, layer_start, layer_end };
  });
  return { version: 1, model, manifest_sha256, stages };
}

// Render the same checked lock for the separate TOML config interface.
export function configToml(lock) {
  const { model, manifest_sha256, stages } = lock;
  const revision = model.slice(model.lastIndexOf("@") + 1).split(/[:/]/)[0];
  if (!model.includes("@") || !revision.trim() ||
      /^(main|master|latest|dev|develop|development)$/i.test(revision.trim()))
    throw Error("NEED_IMMUTABLE_REVISION");
  if (lock.version !== 1 || !stages?.length) throw Error("INVALID_LOCK");
  const checked = makeLock({
    model, manifest_sha256, nodes: stages.map(s => s.node),
    cuts: stages.slice(1).map(s => s.layer_start), layer_count: stages.at(-1).layer_end
  });
  if (stages.some((s,i) => s.layer_start !== checked.stages[i].layer_start ||
                           s.layer_end !== checked.stages[i].layer_end)) throw Error("INVALID_LOCK");
  const lines = ["[[models]]", "model = " + JSON.stringify(model).replaceAll("\x7f", "\\u007f"),
    "", "[models.topology]", 'mode = "locked"', "manifest_sha256 = " + JSON.stringify(manifest_sha256)];
  for (const s of checked.stages) {
    lines.push("", "[[models.topology.stages]]", "node = { endpoint_id = " + JSON.stringify(s.node) + " }",
      "layer_start = " + s.layer_start, "layer_end = " + s.layer_end);
  }
  return lines.join("\n") + "\n";
}
