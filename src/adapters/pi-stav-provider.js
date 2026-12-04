// The Stav provider for pi, given to `pi --extension` by the pi adapter in
// index.ts. Shipped with the CLI and never written at run time: every value
// comes from the environment the CLI sets for the child, so the key is never
// in this file or in an argument (R-20).
//
// pi reads a custom provider from models.json, where only apiKey and headers
// take environment variables; the base URL does not. A provider extension
// registered at startup is ready for --provider/--model on the same run, and
// ~/.pi/agent is not changed. Checked with pi 1.7.0.

// STAV_PI_MODELS is the list for pi's model picker (/model): every chat
// model, Router and auto the key may use, the launch's model first, each as
// {id, contextWindow}. Without it, or when it does not read, only
// STAV_PI_MODEL is offered.
function pickerModels(env) {
  const one = [{ id: env.STAV_PI_MODEL, contextWindow: Number(env.STAV_PI_CONTEXT_WINDOW) }];
  let list;
  try {
    list = JSON.parse(env.STAV_PI_MODELS ?? "");
  } catch {
    return one;
  }
  if (!Array.isArray(list)) return one;
  const ok = list.filter(
    (m) => m && typeof m.id === "string" && m.id && Number.isInteger(m.contextWindow) && m.contextWindow > 0,
  );
  return ok.length ? ok : one;
}

export default function stavProvider(pi) {
  const env = process.env;
  pi.registerProvider("stav-cli", {
    name: "Stav",
    baseUrl: env.STAV_PI_BASE_URL,
    apiKey: "$STAV_PI_API_KEY",
    api: "openai-completions",
    models: pickerModels(env).map((m) => ({
      type: "chat",
      id: m.id,
      name: m.id,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: m.contextWindow,
      // At most a quarter of the window, so the prompt fits (outputCap in index.ts).
      maxTokens: Math.min(Number(env.STAV_PI_MAX_TOKENS), Math.floor(m.contextWindow / 4)),
    })),
  });
}
