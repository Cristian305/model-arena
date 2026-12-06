# Model Arena

[![Tests](https://github.com/Cristian305/model-arena/actions/workflows/test.yml/badge.svg)](https://github.com/Cristian305/model-arena/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

![Model Arena running a round: three models answer side by side with timing, token and cost stats, the blind judge's scores, and the leaderboard](docs/screenshot.png)

Send one prompt to up to four models at once, from any mix of providers, and compare them side by side. Answers stream in live with time to first token, total time, tokens, speed and cost. A blind judge (any model you pick) then scores the answers without knowing which model wrote which, and a leaderboard tracks wins across rounds.

Works with **Anthropic, OpenAI, Google Gemini, xAI, Mistral, DeepSeek, Groq, OpenRouter, Ollama, LM Studio**, and anything else that speaks the OpenAI Chat Completions API (vLLM, llama.cpp server, Together, Fireworks, LiteLLM…). You can also pit the same model against itself at different reasoning-effort levels.

Open source under the MIT license. No accounts, no database, no telemetry: it runs on your machine with your own API keys.

## Quick start

Needs Node 23.6 or later (TypeScript runs directly, no build step).

```bash
git clone https://github.com/Cristian305/model-arena.git && cd model-arena
npm install
npm run demo          # try the UI with no keys and no spend: http://localhost:5180
```

Then add keys for the providers you want:

```bash
cp .env.example .env  # fill in any keys you have; leave the rest blank
npm start             # http://localhost:5180
```

The terminal lists each provider as ready, missing a key, or not running. Providers without a key are hidden. Local servers (Ollama, LM Studio) show up as soon as they're running: press **refresh** in the UI.

## Adding providers and models

Everything lives in [`arena.config.json`](arena.config.json). A provider looks like this:

```jsonc
{
  "id": "groq",                                  // lowercase, used in model ids: "groq/<model>"
  "label": "Groq",
  "type": "openai",                              // "openai" (any compatible API, the default) or "anthropic"
  "baseURL": "https://api.groq.com/openai/v1",
  "apiKeyEnv": "GROQ_API_KEY",                   // the env variable holding the key; omit for local servers
  "discover": true,                              // list models from the provider's /models endpoint
  "exclude": "whisper|tts|guard",                // regexes that filter discovered models
  "models": [                                    // optional: pin models with prices and effort levels
    { "model": "some-model", "label": "Some Model", "input": 0.5, "output": 1.5, "efforts": ["low", "high"] }
  ]
}
```

- **Prices** are USD per million tokens. Leave them out if you don't know them: the arena shows the cost as unknown rather than guessing. OpenRouter publishes prices, so its discovered models are priced automatically. Local providers use `"defaultPrice": { "input": 0, "output": 0 }`.
- **Efforts** are sent as `output_config.effort` to Anthropic and as `reasoning_effort` to OpenAI-compatible APIs. Only list them for models that accept them.
- **`judge`** at the top of the file is the default judge, as `"provider/model"`. You can change it in the UI per round.
- Point `ARENA_CONFIG` at another file to keep a personal config outside the repo.

## How it works

```
src/
  server.ts            node:http server: serves the page, streams rounds as server-sent events, appends results to data/runs.jsonl
  arena.ts             runs contestants in parallel, times the first token, blinds the answers and asks the judge
  config.ts            config schema (zod), pricing maths
  providers/
    types.ts           the Provider interface: stream(), judge(), listModels()
    anthropic.ts       Anthropic SDK; the judge uses structured outputs
    openai.ts          fetch + SSE for any OpenAI-compatible API; the judge's JSON is validated against the schema
    index.ts           builds providers from config, checks keys, merges pinned and discovered models
  mock.ts              demo provider used by `npm run demo`
public/index.html      the whole UI, no framework
```

The judge sees the answers shuffled under anonymous labels (A, B, C…) and returns scores, reasons and a winner. Keep in mind that a model judging its own family's answers may favour them; using a judge from a provider that isn't competing gives fairer results.

Refusals are shown as that model's result, never silently replaced by another model, so a comparison never mixes models without telling you.

## Security

There's no login. Anyone who can reach the server can spend your API credit, so it listens on `127.0.0.1` only. If you expose it (`HOST=0.0.0.0`), put it behind your own authentication. API keys stay on the server; the browser never sees them, and the browser can't choose which URLs the server calls.

## Development

```bash
npm test             # unit tests, including the OpenAI-compatible adapter against a local fake server
npm run typecheck
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for how to add a new kind of provider.

## License

[MIT](LICENSE)
