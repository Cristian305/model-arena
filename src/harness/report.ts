import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelSummary, SuiteReport } from './run.ts';

/* Renders a suite report as a terminal table, a Markdown file and a JSON file. */

const pct = (x: number | null) => (x == null ? '—' : `${Math.round(x * 100)}%`);
const num = (x: number | null) => (x == null ? '—' : x.toFixed(1));
const secs = (ms: number | null) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}s`);
const usd = (s: ModelSummary) => `$${s.costUSD.toFixed(4)}${s.costComplete ? '' : '+'}`;

/** Sorted best first: pass rate, then quality. */
function ranked(report: SuiteReport) {
  return [...report.summary].sort((a, b) => (b.passRate ?? -1) - (a.passRate ?? -1) || (b.avgOverall ?? -1) - (a.avgOverall ?? -1));
}

function summaryRows(report: SuiteReport): string[][] {
  return ranked(report).map((s) => [
    s.label,
    s.checks ? `${pct(s.passRate)} (${s.checksPassed}/${s.checks})` : '—',
    num(s.avgOverall),
    num(s.avgCorrectness),
    s.judged ? `${s.wins}/${s.judged}` : '—',
    secs(s.avgTotalMs),
    usd(s),
    ...(report.tools ? [String(s.toolCalls)] : []),
    s.errors ? String(s.errors) : '0',
  ]);
}

function summaryHeader(report: SuiteReport) {
  return ['Model', 'Checks passed', 'Quality', 'Correctness', 'Wins', 'Avg time', 'Cost', ...(report.tools ? ['Tool calls'] : []), 'Errors'];
}

/** A plain fixed-width table for the terminal. */
export function terminalTable(report: SuiteReport): string {
  const rows = [summaryHeader(report), ...summaryRows(report)];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const line = (r: string[]) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ');
  return [line(rows[0]), widths.map((w) => '─'.repeat(w)).join('  '), ...rows.slice(1).map(line)].join('\n');
}

const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n+/g, ' ');
const mdTable = (header: string[], rows: string[][]) =>
  [`| ${header.map(mdCell).join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(mdCell).join(' | ')} |`)].join('\n');

export function toMarkdown(report: SuiteReport): string {
  const labels = new Map(report.summary.map((s) => [s.key, s.label]));
  const out: string[] = [
    `# Eval: ${report.suite}`,
    '',
    ...(report.description ? [report.description, ''] : []),
    `Run ${report.startedAt} · ${report.cases} cases × ${report.models.length} models${report.repeat > 1 ? ` × ${report.repeat} repeats` : ''} · ${secs(report.durationMs)}`,
    `Judge: ${report.judge ?? 'none (automatic checks only)'} · Tools: ${report.tools ? 'MCP' : 'off'} · Judge cost: $${report.judgeCostUSD.toFixed(4)}`,
    '',
    '## Summary',
    '',
    mdTable(summaryHeader(report), summaryRows(report)),
    '',
    'Quality and correctness are the judge\'s 1–10 scores averaged over cases. A cost ending in + means some calls had no known price.',
    '',
    '## Cases',
    '',
  ];

  const caseIds = [...new Set(report.results.map((r) => r.caseId))];
  const rows = caseIds.map((id) => [
    id,
    ...report.models.map((key) => {
      const rs = report.results.filter((r) => r.caseId === id && r.key === key);
      return rs
        .map((r) => {
          if (r.error) return '⚠️ error';
          const mark = r.check ? (r.check.pass ? '✅' : '❌') : '';
          const score = r.overall != null ? ` ${r.overall.toFixed(1)}` : '';
          return `${mark}${score}${r.won ? ' 🏆' : ''}`.trim() || '·';
        })
        .join(' / ');
    }),
  ]);
  out.push(mdTable(['Case', ...report.models.map((k) => labels.get(k) ?? k)], rows), '');
  out.push('✅/❌ automatic check · number = judge\'s overall score · 🏆 = the judge\'s pick for that case', '');

  const failures = report.results.filter((r) => r.error || (r.check && !r.check.pass) || r.issues.length);
  if (failures.length) {
    out.push('## Failures and issues', '');
    for (const r of failures) {
      const what = [r.error ? `error: ${r.error}` : '', r.check && !r.check.pass ? `check failed: ${r.check.detail}` : '', ...r.issues].filter(Boolean);
      const snippet = r.text.trim().replace(/\s+/g, ' ').slice(0, 200);
      out.push(`- **${r.caseId}**${report.repeat > 1 ? ` (run ${r.run + 1})` : ''} · ${labels.get(r.key) ?? r.key}: ${what.join('; ')}${snippet ? `\n  > ${snippet}${r.text.length > 200 ? '…' : ''}` : ''}`);
    }
    out.push('');
  }
  return out.join('\n');
}

/** Writes <dir>/<suite>-<timestamp>.json and .md, returning their paths. */
export async function writeReports(report: SuiteReport, dir: string): Promise<{ json: string; markdown: string }> {
  await mkdir(dir, { recursive: true });
  const slug = report.suite.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'suite';
  const stamp = report.startedAt.replace(/[:.]/g, '-').replace(/Z$/, '');
  const base = path.join(dir, `${slug}-${stamp}`);
  await writeFile(`${base}.json`, JSON.stringify(report, null, 2) + '\n');
  await writeFile(`${base}.md`, toMarkdown(report));
  return { json: `${base}.json`, markdown: `${base}.md` };
}
