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
- Set `"enabled": false` to leave a provider out of the arena even when its key is in your environment. Providers are enabled by default.

### Comparing GPT-4.1 mini through Cheaper Inference

Set `"enabled": true` on the `cheaper-inference` entry, put `CHEAPER_INFERENCE_API_KEY` in `.env` and restart the arena. This is a paid API. The pinned model needs no discovery request. For a checks-only run with the sample suite:

```bash
npm run eval -- evals/sample.json --models cheaper-inference/gpt-4.1-mini --judge none
```

Check the contestants and judge before running a round. The UI can preselect an enabled provider. Contestants receive the prompt and any tool results. The judge receives the prompt, answers and any reference answer.

The preset requests [model lock and disables optional techniques](https://www.cheaperinference.com/api-reference) for both roles so the model under test stays fixed. Cost estimates use the [listed input and output rates](https://api.cheaperinference.com/public/models/gpt-4.1-mini). Cache discounts and rate changes can affect the actual charge.

## Scoring quality and correctness

Every judged answer is scored from 1 to 10 on four criteria. The overall score is a weighted mean computed by the arena, not the judge, so the weights are fixed:

| Criterion | Weight | What it measures |
| --- | --- | --- |
| Correctness | 40% | Facts, reasoning, code and maths are right. The judge is told to verify them, not take them on trust. |
| Completeness | 25% | Covers everything the prompt asked for. |
| Instructions | 20% | Follows the prompt's constraints: format, length, audience, language. |
| Clarity | 15% | Easy to follow. Length is not rewarded. |

The judge also lists each concrete problem it found (a wrong fact, a bug, a missed requirement), shown under the answer.

Open **Correctness** in the UI to go further:

- **Reference answer**: a known-good answer. The judge treats it as correct and scores correctness by agreement with it. With a reference, even a single model can be judged.
- **Automatic check**: a pass/fail test that runs on every answer without asking a model. It can check that the answer *contains* a string, *is exactly* a string, *matches a regex*, or ends with a *final number* equal to a value (separators like `1,234` are handled). Case, extra spaces and trailing punctuation are ignored.

The leaderboard ranks models by average quality, and also shows average correctness, wins out of judged rounds, and checks passed. The weights and judge instructions live in `src/scoring.ts`.

## Tools through MCP

Models can use tools from any [Model Context Protocol](https://modelcontextprotocol.io) server. Tick **Give models MCP tools** and every contestant gets the same tools. Each tool call shows up live in that model's column, with its arguments, result and timing, and the stats show how many calls each model made. This shows not only which model answers best, but which one uses tools well: whether it calls the right tool, with the right arguments, without wasting calls.

A small demo server ships with the arena and is on by default, so this works right after cloning. It has `calculator`, `current_time` and `word_count`, runs offline and touches nothing on your machine. Try *"What is (17 × 23)² / 4?"* with and without tools.

Add servers under `mcpServers` in `arena.config.json`:

```jsonc
"mcpServers": [
  // A local server started as a command (stdio). It runs from the repo folder.
  { "id": "demo", "label": "Demo tools", "command": "node", "args": ["src/mcp/demo-server.ts"] },
  { "id": "files", "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "./sandbox"] },

  // A remote server (streamable HTTP). ${VAR} reads from your environment, so tokens stay out of the file.
  { "id": "remote", "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${REMOTE_MCP_TOKEN}" } }
]
```

How it works:

- At startup the arena connects to each server and lists its tools. The terminal and the UI show which servers are ready, or why one failed.
- Tool names are prefixed with the server id (`demo__calculator`), so two servers can't clash.
- Each provider gets the tools in its own format: Anthropic `tools` with `tool_use` / `tool_result` blocks, or OpenAI-style `function` tools with `tool_calls` for everything else. The arena runs the loop: the model asks for tools, the arena calls them through MCP, sends the results back, and the model continues. Calls made in the same step run in parallel.
- A model gets at most 8 rounds of tool calls before it has to answer, so a looping model can't run up a bill.
- Token usage and cost add up across all steps. The judge scores the final answer.

**Be careful what you connect.** Local MCP servers run with your permissions, and the models decide which tools to call and with what arguments. Only connect servers whose tools you'd be happy for any of these models to use. A local server gets only a minimal environment (PATH, HOME and so on) plus anything you list in its `env`. Your model API keys aren't passed to it.

## Eval harness

The UI is for one prompt at a time. The harness runs a whole suite of test cases against a set of models from the command line, scores them the same way the UI does (automatic checks, blind rubric judge, optional MCP tools), and writes a report.

```bash
npm run eval:demo                                   # the sample suite in demo mode: no keys, no spend
npm run eval -- evals/sample.json                   # for real
npm run eval -- evals/tools.json                    # tool use through MCP
npm run eval -- evals/sample.json --models openai/gpt-x,anthropic/claude-sonnet-5-5#high --judge none --repeat 3
```

A suite is a JSON file:

```jsonc
{
  "name": "Sample",
  "models": ["anthropic/claude-haiku-5-5#medium", "openai/some-model"],  // "provider/model" or "provider/model#effort"
  "judge": "anthropic/claude-opus-5-5",   // or null for checks only; omit to use the config's default
  "tools": false,                          // offer MCP tools to every model
  "repeat": 1,                             // run each case n times, to see how consistent models are
  "concurrency": 2,                        // cases at once (each case runs its models in parallel)
  "cases": [
    {
      "id": "arithmetic",
      "prompt": "... End with the number only.",
      "check": { "type": "number", "value": "27.65", "tolerance": 0.001 },  // contains | exact | regex | number
      "reference": "optional known-good answer for the judge"
    }
  ]
}
```

Output:

- A progress line per case (✓/✗ per model), then a summary table: check pass rate, average quality and correctness, judge wins, average time, cost, tool calls and errors.
- `reports/<suite>-<time>.md` (summary, a case-by-model grid, and every failure with the judge's issues and a snippet of the answer) and a `.json` file with every result for your own analysis.

Options: `--models`, `--judge <id|none>`, `--tools` / `--no-tools`, `--repeat`, `--concurrency`, `--out <dir>`, and `--min-pass <0–1>`. With `--min-pass 0.9` the command exits with code 1 if any model passes fewer than 90% of its checks, so a suite can guard a prompt or model change in CI. Exit code 2 means a bad suite, config or model id.

## How it works

```
src/
  server.ts            node:http server: serves the page, streams rounds as server-sent events, appends results to data/runs.jsonl
  arena.ts             runs contestants in parallel (with the tool loop), times the first token, blinds the answers and asks the judge
  config.ts            config schema (zod), pricing maths
  scoring.ts           judge rubric and weights, automatic checks, leaderboard maths
  mcp/
    hub.ts             connects to MCP servers, lists their tools, calls them
    demo-server.ts     the bundled offline demo server (calculator, time, word count)
  harness/
    suite.ts           eval suite format (zod)
    run.ts             runs a suite through runRound() and summarises per model
    report.ts          terminal table, Markdown and JSON reports
    cli.ts             `npm run eval`
evals/                 sample suites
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
