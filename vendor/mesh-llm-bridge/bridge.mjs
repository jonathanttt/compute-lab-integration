// Pure request and response rules shared by the CLI and the browser simulator.
export function lookup(model, target) {
  if (typeof model !== "string" || !model.trim() || model !== model.trim())
    throw Error("INVALID_MODEL");
  if (typeof target !== "string" || !/^[0-9a-f]{64}$/i.test(target))
    throw Error("INVALID_TARGET");
  return "/mesh/v1/models/lookup?id=" + encodeURIComponent(model);
}

export function prepare(entry, model, target) {
  lookup(model, target);
  if (entry?.id !== model || !Array.isArray(entry.providers)) throw Error("MODEL_MISMATCH");
  if (!["llm", "model"].includes(entry.kind)) throw Error("UNSUPPORTED_KIND");
  const id = target.toLowerCase();
  const matches = entry.providers.filter(
    (p) => typeof p?.provider_id === "string" && p.provider_id.toLowerCase() === id,
  );
  if (matches.length !== 1) throw Error("AMBIGUOUS_OR_MISSING");
  const provider = matches[0];
  if (provider.workload_class !== "causal_generation") throw Error("UNSUPPORTED_WORKLOAD");
  if (provider.available !== true) throw Error("UNAVAILABLE");
  if (
    provider.requires !== undefined &&
    (!Array.isArray(provider.requires) || provider.requires.length > 0)
  )
    throw Error("GATED");
  return {
    path: "/v1/chat/completions",
    headers: { "content-type": "application/json", "x-mesh-target": id },
    body: {
      model,
      stream: false,
      max_tokens: 64,
      messages: [{ role: "user", content: "Reply with a short greeting." }],
    },
  };
}

export function verify(request, { status, servedBy, body }) {
  if (status !== 200) throw Error("HTTP_" + status);
  if (
    typeof servedBy !== "string" ||
    servedBy.toLowerCase() !== request.headers["x-mesh-target"]
  )
    throw Error("PROVIDER_MISMATCH");
  if (body?.error || !Array.isArray(body?.choices)) throw Error("INVALID_COMPLETION");
  const message = body.choices[0]?.message;
  if (
    message?.role !== "assistant" ||
    typeof message.content !== "string" ||
    !message.content.trim()
  )
    throw Error("INVALID_COMPLETION");
  return { provider: servedBy, text: message.content };
}
