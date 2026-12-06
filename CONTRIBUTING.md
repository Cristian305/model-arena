# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Setup

```bash
npm install
npm run demo        # UI with a fake provider, no keys needed
npm test && npm run typecheck
```

Pull requests should keep both of those passing and add a test for new behaviour.

`main` is protected: changes go in through a pull request, the tests must pass, and the maintainer reviews and approves every pull request before it's merged. Force-pushes to `main` aren't allowed.

## Adding a provider

**If it speaks the OpenAI Chat Completions API** (most do), no code is needed: add an entry to `arena.config.json` with `"type": "openai"`, its `baseURL` and `apiKeyEnv`. If you add it to the shipped config, add its key to `.env.example` too.

**If it needs its own API style**, implement the `Provider` interface in `src/providers/types.ts`:

- `stream(req, onText)` sends the prompt, calls `onText` with each piece of answer text (not reasoning or thinking text), and returns token usage, the stop reason, and a `refusal` message if the model declined.
  - For tool use, it sends `req.tools` in the provider's format and replays `req.turns` (earlier assistant tool calls and their results). When the model asks for tools, it returns `toolCalls` plus the `assistant` turn to append. Put anything the provider needs back unchanged (such as thinking blocks) in `assistant.raw`. The arena runs the loop; adapters only translate.
- `judge(req)` returns a value matching `req.schema` (a zod schema). Use the provider's structured-output feature if it has one; otherwise ask for JSON and validate it, as `openai.ts` does.
- `listModels()` (optional) returns the models the account can use, for `"discover": true`.

Throw `ProviderError` with a short message saying what went wrong and what to do about it (which env variable to check, whether a local server is running). That message is shown in the UI.

Then add the new `type` to `ProviderSchema` in `src/config.ts` and to `Registry.client()` in `src/providers/index.ts`, and add tests next to the adapter (see `src/providers/openai.test.ts`, which runs against a local fake server).

## Guidelines

- No API keys in code, config or tests. Keys come from environment variables only.
- Never fall back to a different model silently. If a model fails or refuses, show that.
- Keep dependencies to a minimum. The OpenAI-compatible adapter uses plain `fetch` on purpose.
