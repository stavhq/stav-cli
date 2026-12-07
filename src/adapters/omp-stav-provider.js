// The Stav provider for Oh My Pi (omp), given to `omp --extension` by the
// oh-my-pi adapter in index.ts. Shipped with the CLI and never written at run
// time: every value comes from the environment the CLI sets for the child, so
// the key is never in this file or in an argument (R-20).
//
// omp reads a custom provider's base URL only from models.yml. A provider an
// extension registers at startup needs no file, and ~/.omp/agent is not
// changed. Checked with omp 19.4.5 against api.stav.ai.

// STAV_OMP_MODELS is the list for omp's model picker (/model): every chat
// model, Router and auto the key may use, the launch's model first, each as
// {id, contextWindow}. Without it, or when it does not read, only
// STAV_OMP_MODEL is offered.
function pickerModels(env) {
  const one = [{ id: env.STAV_OMP_MODEL, contextWindow: Number(env.STAV_OMP_CONTEXT_WINDOW) }];
  let list;
  try {
    list = JSON.parse(env.STAV_OMP_MODELS ?? "");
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
    baseUrl: env.STAV_OMP_BASE_URL,
    // The name of the variable, never the key (omp's documented form).
    apiKey: "STAV_OMP_API_KEY",
    api: "openai-completions",
    models: pickerModels(env).map((m) => ({
      id: m.id,
      name: m.id,
      // omp then sends the thinking level it is set to; Stav takes it as the caller's.
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: m.contextWindow,
      // At most a quarter of the window, so the prompt fits (outputCap in index.ts).
      maxTokens: Math.min(Number(env.STAV_OMP_MAX_TOKENS), Math.floor(m.contextWindow / 4)),
    })),
  });
  // omp resolves a --model value with a colon (auto:eea) before extensions
  // load, so it cannot find this provider's model. The launch's model is set
  // here instead, once, when the first session starts (omp 19.4.5, main.ts).
  pi.on("session_start", async (_event, ctx) => {
    if (globalThis.__stavOmpModelSet) return;
    globalThis.__stavOmpModelSet = true;
    const model = ctx.modelRegistry.find("stav-cli", env.STAV_OMP_MODEL);
    if (model) await pi.setModel(model);
  });
}
