#!/usr/bin/env node
/*
  A tiny MCP server that ships with the arena so tool use works out of the box, with no installs:
  a calculator, the current time and a word counter. Run over stdio by the arena (see arena.config.json).
  Other MCP servers are added the same way; this one exists only as a safe, offline default.
*/
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** Evaluates + - * / % ^ and parentheses over decimal numbers. No eval(), no names, no side effects. */
export function calculate(expression: string): number {
  const tokens = expression.match(/\d+(?:\.\d+)?(?:e[+-]?\d+)?|[-+*/%^()]|\S/gi) ?? [];
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (t?: string) => {
    const tok = tokens[pos++];
    if (t !== undefined && tok !== t) throw new Error(`expected "${t}" but found ${tok === undefined ? 'the end' : `"${tok}"`}`);
    return tok;
  };
  // expr := term (('+'|'-') term)* ; term := power (('*'|'/'|'%') power)* ; power := unary ('^' power)?
  const expr = (): number => {
    let v = term();
    while (peek() === '+' || peek() === '-') v = take() === '+' ? v + term() : v - term();
    return v;
  };
  const term = (): number => {
    let v = power();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = take();
      const r = power();
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const power = (): number => {
    const base = unary();
    return peek() === '^' ? (take(), base ** power()) : base;
  };
  const unary = (): number => {
    if (peek() === '-') return take(), -unary();
    if (peek() === '+') return take(), unary();
    if (peek() === '(') {
      take('(');
      const v = expr();
      take(')');
      return v;
    }
    const tok = take();
    const n = Number(tok);
    if (tok === undefined || !Number.isFinite(n)) throw new Error(`unexpected ${tok === undefined ? 'end of expression' : `"${tok}"`}`);
    return n;
  };
  const value = expr();
  if (pos < tokens.length) throw new Error(`unexpected "${tokens[pos]}"`);
  if (!Number.isFinite(value)) throw new Error('the result is not a finite number (division by zero?)');
  return value;
}

export function createDemoServer() {
  const server = new McpServer({ name: 'model-arena-demo', version: '1.0.0' });
  const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], isError });

  server.registerTool(
    'calculator',
    {
      description: 'Evaluate an arithmetic expression exactly. Supports + - * / % ^ and parentheses, e.g. "(17 * 23) ^ 2 / 4".',
      inputSchema: { expression: z.string().describe('The arithmetic expression') },
    },
    async ({ expression }) => {
      try {
        return text(String(calculate(expression)));
      } catch (err) {
        return text(`Error: ${(err as Error).message}`, true);
      }
    },
  );

  server.registerTool(
    'current_time',
    {
      description: 'The current date and time, optionally in an IANA time zone such as "America/New_York".',
      inputSchema: { timeZone: z.string().optional().describe('IANA time zone; defaults to UTC') },
    },
    async ({ timeZone }) => {
      try {
        const now = new Date();
        const local = now.toLocaleString('en-US', { timeZone: timeZone ?? 'UTC', dateStyle: 'full', timeStyle: 'long' });
        return text(`${local} (ISO ${now.toISOString()})`);
      } catch {
        return text(`Error: unknown time zone "${timeZone}"`, true);
      }
    },
  );

  server.registerTool(
    'word_count',
    {
      description: 'Count the words, characters and sentences in a piece of text. Useful for checking length limits.',
      inputSchema: { text: z.string() },
    },
    async ({ text: t }) => {
      const words = t.trim() ? t.trim().split(/\s+/).length : 0;
      const sentences = (t.match(/[^.!?]+[.!?]+/g) ?? []).length;
      return text(JSON.stringify({ words, characters: t.length, sentences }));
    },
  );

  return server;
}

// Run as a stdio server when executed directly (not when imported by tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await createDemoServer().connect(new StdioServerTransport());
}
