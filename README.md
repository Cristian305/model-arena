# Model Arena

Send one prompt to several Claude models at once and compare them side by side: the answers stream in live, with time to first token, total time, tokens, speed and cost for each. A blind judge (Claude Opus 5.5) then scores the answers without knowing which model wrote which, and a leaderboard tracks wins across rounds.

It also compares **effort levels**: run the same model at `low` and `high` effort and see whether the extra thinking is worth the time and money.

## Run it

Needs Node 23.6 or later (TypeScript runs directly, no build step).

```bash
npm install
ant auth login        # or set ANTHROPIC_API_KEY
npm start             # http://localhost:5180
```

`npm run demo` starts it in demo mode: no API calls and no spend, with placeholder answers, so you can try the UI without signing in.

## How it works

- `src/arena.ts` streams every contestant in parallel with the Anthropic TypeScript SDK (`messages.stream`), timing the first answer token. When all are done, answers are shuffled under anonymous labels (A, B, C) and the judge returns a typed verdict through structured outputs (`messages.parse` with a Zod schema).
- `src/server.ts` is a small `node:http` server on 127.0.0.1. It sends progress to the page as server-sent events and appends each round to `data/runs.jsonl` for the leaderboard. Your API credentials stay on the server; the browser never sees them.
- `src/models.ts` has the model list and list prices, used to compute each answer's cost (cache reads and writes included).

Refusals are shown as that model's result instead of falling back to a different model, so a comparison never mixes models without telling you.

## Tests

```bash
npm test          # blind labelling and cost maths
npm run typecheck
```
