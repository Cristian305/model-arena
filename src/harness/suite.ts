import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { CheckSchema } from '../scoring.ts';

/*
  An eval suite: a list of test cases run against a list of models. Each case can carry an
  automatic check (pass/fail with no model involved) and a reference answer for the judge.
*/

export const CaseSchema = z.object({
  id: z.string().regex(/^[\w.-]+$/, 'case ids are letters, digits, dots, dashes and underscores'),
  prompt: z.string().min(1),
  reference: z.string().optional(),
  check: CheckSchema.optional(),
  tags: z.array(z.string()).default([]),
});

export const SuiteSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  /** Contestants as "provider/model" or "provider/model#effort". */
  models: z.array(z.string()).min(1),
  /** Judge model as "provider/model", or null for checks only. Omit to use the config's default judge. */
  judge: z.string().nullable().optional(),
  /** Offer MCP tools from arena.config.json to every model. */
  tools: z.boolean().default(false),
  /** Run every case this many times, to see how consistent each model is. */
  repeat: z.number().int().min(1).max(20).default(1),
  /** How many cases run at the same time. Each case already runs all its models in parallel. */
  concurrency: z.number().int().min(1).max(16).default(2),
  cases: z.array(CaseSchema).min(1),
});

export type EvalCase = z.infer<typeof CaseSchema>;
export type Suite = z.infer<typeof SuiteSchema>;

export function parseSuite(raw: unknown, source = 'suite'): Suite {
  const res = SuiteSchema.safeParse(raw);
  if (!res.success) {
    const issues = res.error.issues.map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`).join('\n');
    throw new Error(`Invalid eval suite ${source}:\n${issues}`);
  }
  const ids = new Set<string>();
  for (const c of res.data.cases) {
    if (ids.has(c.id)) throw new Error(`Invalid eval suite ${source}: case id "${c.id}" is used twice`);
    ids.add(c.id);
  }
  return res.data;
}

export function loadSuite(file: string): Suite {
  return parseSuite(JSON.parse(readFileSync(file, 'utf8')), file);
}

/** Splits "provider/model#effort" into its model id and effort. */
export function splitContestant(key: string): { id: string; effort: string | null } {
  const i = key.lastIndexOf('#');
  return i < 0 ? { id: key, effort: null } : { id: key.slice(0, i), effort: key.slice(i + 1) || null };
}
