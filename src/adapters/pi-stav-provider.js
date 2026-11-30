// The Stav provider for pi, given to `pi --extension` by the pi adapter in
// index.ts. Shipped with the CLI and never written at run time: every value
// comes from the environment the CLI sets for the child, so the key is never
// in this file or in an argument (R-20).
//
// pi reads a custom provider from models.json, where only apiKey and headers
// take environment variables; the base URL does not. A provider extension
// registered at startup is ready for --provider/--model on the same run, and
// ~/.pi/agent is not changed. Checked with pi 1.7.0.

export default function stavProvider(pi) {
  const env = process.env;
  const model = env.STAV_PI_MODEL;
  pi.registerProvider("stav-cli", {
    name: "Stav",
    baseUrl: env.STAV_PI_BASE_URL,
    apiKey: "$STAV_PI_API_KEY",
    api: "openai-completions",
    models: [
      {
        type: "chat",
        id: model,
        name: model,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: Number(env.STAV_PI_CONTEXT_WINDOW),
        maxTokens: Number(env.STAV_PI_MAX_TOKENS),
      },
    ],
  });
}
