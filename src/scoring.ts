import { z } from 'zod';

/*
  Two kinds of scoring:
  - Quality: the blind judge rates each answer on a rubric. The overall score is a weighted mean,
    computed here rather than by the judge so the weights are fixed and visible.
  - Correctness: an optional automatic check (contains, exact, regex or number) that marks each
    answer pass or fail without relying on a model, plus an optional reference answer the judge
    compares against.
*/

export const CRITERIA = [
  { key: 'correctness', label: 'Correctness', weight: 0.4, describe: 'Facts, reasoning, code and maths are right. Any error lowers this sharply.' },
  { key: 'completeness', label: 'Completeness', weight: 0.25, describe: 'Covers everything the prompt asked for, without gaps.' },
  { key: 'instructions', label: 'Instructions', weight: 0.2, describe: 'Follows the constraints in the prompt: format, length, audience, language.' },
  { key: 'clarity', label: 'Clarity', weight: 0.15, describe: 'Easy to follow and well organised. Length is not a virtue.' },
] as const;

export type CriterionKey = (typeof CRITERIA)[number]['key'];

const score = (describe: string) => z.number().min(1).max(10).describe(`1 to 10. ${describe}`);

export const VerdictSchema = z.object({
  scores: z.array(
    z.object({
      label: z.string().describe('The anonymous label of the answer, e.g. "A"'),
      correctness: score(CRITERIA[0].describe),
      completeness: score(CRITERIA[1].describe),
      instructions: score(CRITERIA[2].describe),
      clarity: score(CRITERIA[3].describe),
      issues: z.array(z.string()).describe('Specific factual errors, bugs or missed requirements. Empty if none.'),
      reason: z.string().describe('One or two sentences on what made this answer better or worse'),
    }),
  ),
  winner: z.string().describe('Label of the best answer overall'),
  summary: z.string().describe('One sentence comparing the answers'),
});

export type JudgeVerdict = z.infer<typeof VerdictSchema>;
export type ScoredAnswer = JudgeVerdict['scores'][number] & { overall: number };

/** Weighted mean of the rubric, rounded to one decimal. */
export function overall(s: Record<CriterionKey, number>): number {
  const total = CRITERIA.reduce((sum, c) => sum + s[c.key] * c.weight, 0);
  return Math.round(total * 10) / 10;
}

export function judgeSystemPrompt(hasReference: boolean): string {
  return [
    'You judge answers to the same prompt written by different AI models. The answers are anonymous.',
    'Score every answer on each criterion from 1 to 10:',
    ...CRITERIA.map((c) => `- ${c.key}: ${c.describe}`),
    'Use the whole scale: 10 is flawless, 7 is good with minor problems, 4 has a serious problem, 1 is wrong or unusable.',
    'Check correctness yourself before scoring: verify facts, work through any maths, and read code for bugs. List each concrete problem in issues.',
    hasReference
      ? 'A reference answer is provided. Treat it as correct, and score correctness by agreement with it. Different wording or extra correct detail is fine.'
      : '',
    'Pick the winner on overall quality, with correctness counting most.',
  ]
    .filter(Boolean)
    .join('\n');
}

export const CheckSchema = z.object({
  type: z.enum(['contains', 'exact', 'regex', 'number']),
  value: z.string().min(1),
  /** For "number": allowed absolute difference. */
  tolerance: z.number().nonnegative().optional(),
});
export type Check = z.infer<typeof CheckSchema>;

export interface CheckResult {
  pass: boolean;
  detail: string;
}

const normalise = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?\s]+$/, '').trim();

/** The last number in the text, ignoring thousands separators, e.g. "The answer is 1,234.5." → 1234.5 */
export function lastNumber(text: string): number | null {
  const matches = text.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi);
  return matches ? Number(matches.at(-1)) : null;
}

/** Runs an automatic correctness check against an answer. Never throws: a bad check fails with a reason. */
export function runCheck(check: Check, text: string): CheckResult {
  switch (check.type) {
    case 'contains': {
      const pass = normalise(text).includes(normalise(check.value));
      return { pass, detail: pass ? `contains "${check.value}"` : `does not contain "${check.value}"` };
    }
    case 'exact': {
      const pass = normalise(text) === normalise(check.value);
      return { pass, detail: pass ? 'matches exactly' : 'does not match exactly' };
    }
    case 'regex': {
      let re: RegExp;
      try {
        re = new RegExp(check.value, 'i');
      } catch (err) {
        return { pass: false, detail: `invalid regex: ${(err as Error).message}` };
      }
      const pass = re.test(text);
      return { pass, detail: pass ? `matches /${check.value}/` : `does not match /${check.value}/` };
    }
    case 'number': {
      const want = Number(check.value);
      if (!Number.isFinite(want)) return { pass: false, detail: `"${check.value}" is not a number` };
      const got = lastNumber(text);
      if (got === null) return { pass: false, detail: 'no number in the answer' };
      const pass = Math.abs(got - want) <= (check.tolerance ?? 1e-9);
      return { pass, detail: `final number ${got}${pass ? '' : `, expected ${want}`}` };
    }
  }
}

/** Per-contestant results saved with each round. */
export interface ContestantResult {
  key: string;
  overall: number | null;
  correctness: number | null;
  check: boolean | null;
  /** Tool calls the contestant made, when the round gave it tools. */
  toolCalls?: number;
}

export interface Round {
  winner: string | null;
  results?: ContestantResult[];
  contestants: string[];
}

export interface LeaderboardRow {
  key: string;
  rounds: number;
  judged: number;
  wins: number;
  avgOverall: number | null;
  avgCorrectness: number | null;
  checks: number;
  checksPassed: number;
}

const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

/** Aggregates saved rounds per contestant: win rate, average rubric scores and check pass rate. */
export function leaderboard(rounds: Round[]): LeaderboardRow[] {
  const acc = new Map<string, { rounds: number; judged: number; wins: number; overall: number[]; correctness: number[]; checks: number; passed: number }>();
  for (const r of rounds) {
    const byKey = new Map((r.results ?? []).map((x) => [x.key, x]));
    for (const key of new Set(r.contestants)) {
      const a = acc.get(key) ?? { rounds: 0, judged: 0, wins: 0, overall: [], correctness: [], checks: 0, passed: 0 };
      a.rounds++;
      if (r.winner) {
        a.judged++;
        if (r.winner === key) a.wins++;
      }
      const res = byKey.get(key);
      if (res?.overall != null) a.overall.push(res.overall);
      if (res?.correctness != null) a.correctness.push(res.correctness);
      if (res?.check != null) {
        a.checks++;
        if (res.check) a.passed++;
      }
      acc.set(key, a);
    }
  }
  return [...acc]
    .map(([key, a]) => ({
      key,
      rounds: a.rounds,
      judged: a.judged,
      wins: a.wins,
      avgOverall: mean(a.overall),
      avgCorrectness: mean(a.correctness),
      checks: a.checks,
      checksPassed: a.passed,
    }))
    .filter((r) => r.judged > 0 || r.checks > 0)
    .sort((a, b) => (b.avgOverall ?? -1) - (a.avgOverall ?? -1) || b.wins / (b.judged || 1) - a.wins / (a.judged || 1) || b.rounds - a.rounds);
}
