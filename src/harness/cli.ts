import path from 'node:path';
import { parseArgs } from 'node:util';
import { ROOT, loadConfig } from '../config.ts';
import { McpHub } from '../mcp/hub.ts';
import { mockProvider } from '../mock.ts';
import { Registry } from '../providers/index.ts';
import { terminalTable, writeReports } from './report.ts';
import { belowThreshold, runSuite, type CaseResult } from './run.ts';
import { loadSuite } from './suite.ts';

const USAGE = `Usage: npm run eval -- <suite.json> [options]

Runs every case in an eval suite against its models, scores them with the automatic checks and the
blind judge, prints a summary and writes JSON + Markdown reports.

Options:
  --models <a,b>       Override the suite's models ("provider/model" or "provider/model#effort")
  --judge <id|none>    Override the judge, or "none" for checks only
  --tools / --no-tools Turn MCP tools on or off
  --repeat <n>         Run each case n times
  --concurrency <n>    Cases run at the same time
  --out <dir>          Where reports go (default: reports/)
  --min-pass <0-1>     Exit with code 1 if any model's check pass rate is below this (for CI)
  -h, --help           Show this help

Set MOCK=1 to run against the demo provider with no API calls (npm run eval:demo).`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      models: { type: 'string' },
      judge: { type: 'string' },
      tools: { type: 'boolean' },
      'no-tools': { type: 'boolean' },
      repeat: { type: 'string' },
      concurrency: { type: 'string' },
      out: { type: 'string' },
      'min-pass': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log(USAGE);
    return values.help ? 0 : 2;
  }

  const suite = loadSuite(positionals[0]);
  if (values.models) suite.models = values.models.split(',').map((s) => s.trim()).filter(Boolean);
  if (values.judge) suite.judge = values.judge === 'none' ? null : values.judge;
  if (values.tools) suite.tools = true;
  if (values['no-tools']) suite.tools = false;
  const int = (v: string | undefined, name: string, min: number) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${name} must be a whole number of at least ${min}`);
    return n;
  };
  suite.repeat = int(values.repeat, 'repeat', 1) ?? suite.repeat;
  suite.concurrency = int(values.concurrency, 'concurrency', 1) ?? suite.concurrency;
  const minPass = values['min-pass'] === undefined ? undefined : Number(values['min-pass']);
  if (minPass !== undefined && !(minPass >= 0 && minPass <= 1)) throw new Error('--min-pass must be between 0 and 1, e.g. 0.8');

  const mock = process.env.MOCK === '1';
  const config = loadConfig();
  const registry = new Registry(config, mock ? mockProvider : null);
  const mcp = suite.tools ? new McpHub(config.mcpServers, { cwd: ROOT }) : null;
  const abort = new AbortController();
  process.once('SIGINT', () => {
    console.log('\nStopping…');
    abort.abort();
  });

  try {
    if (mcp) {
      await mcp.start();
      for (const s of mcp.status()) if (s.status === 'error') console.warn(`MCP ${s.label} failed to start: ${s.error}`);
    }
    const total = suite.cases.length * suite.repeat;
    console.log(`${suite.name}: ${suite.cases.length} cases × ${suite.models.length} models${suite.repeat > 1 ? ` × ${suite.repeat}` : ''}${mock ? ' (demo mode: no API calls)' : ''}`);

    const report = await runSuite(
      suite,
      {
        find: (id) => registry.find(id),
        clientFor: (id) => registry.client(id),
        defaultJudge: config.judge,
        tools: mcp ? { tools: mcp.tools(), callTool: (name, args, signal) => mcp.call(name, args, signal) } : undefined,
      },
      (p) => {
        const marks = p.results.map((r: CaseResult) => (r.error ? '⚠' : r.check ? (r.check.pass ? '✓' : '✗') : r.overall != null ? r.overall.toFixed(0) : '·')).join(' ');
        console.log(`  [${String(p.done).padStart(String(total).length)}/${total}] ${p.caseId}${suite.repeat > 1 ? ` #${p.run + 1}` : ''}  ${marks}`);
      },
      abort.signal,
    );

    console.log(`\n${terminalTable(report)}\n`);
    const files = await writeReports(report, path.resolve(values.out ?? path.join(ROOT, 'reports')));
    console.log(`Reports: ${path.relative(process.cwd(), files.markdown)}\n         ${path.relative(process.cwd(), files.json)}`);

    if (minPass !== undefined) {
      const failing = belowThreshold(report, minPass);
      if (failing.length) {
        console.error(`\nBelow --min-pass ${minPass}: ${failing.map((s) => `${s.label} (${Math.round((s.passRate ?? 0) * 100)}%)`).join(', ')}`);
        return 1;
      }
      console.log(`\nEvery model passed at least ${Math.round(minPass * 100)}% of checks.`);
    }
    return abort.signal.aborted ? 130 : 0;
  } finally {
    await mcp?.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error((err as Error).message);
    process.exit(2);
  },
);
