#!/usr/bin/env node
// Accessibility check: runs axe-core in a real browser against a running copy of the site.
// CI and development only; nothing in this folder is published (scripts/ is excluded from Jekyll).
// Files: check-a11y.mjs (this command line), audit.mjs (exceptions, discovery, the axe run) and
// self-test.mjs (the checks on the checker).
//
//   node check-a11y.mjs --self-test
//   node check-a11y.mjs --base-url http://127.0.0.1:4000 [--expect-audits 52] [--exceptions FILE]
//
// --self-test proves the checker can fail. It serves fixture pages from a tiny local server and
// runs the real audit code and the real command line on them, asserting failures and exit codes
// for bad and clean pages, exceptions (matching, non-matching, stale, expired, malformed and
// boundary cases), a 404 page, blocked third-party requests, the audit-count guard, page
// discovery, and argument handling.
//
// The audit covers (see docs/conventions.md):
//   pages    home, about, contact, documents index, a short and a long document page,
//            people index, one person page, search, timeline
//   x lang   English and Spanish (/es/)
//   x scheme light and dark (prefers-color-scheme)
//   states   timeline with a record selected, search with results, and the home page at
//            375 px wide with the mobile menu open (each in both languages and schemes)
// axe runs with its default rules, the same as the manual audit this replaces.
//
// Known violations can be listed in exceptions.json (rules are enforced by validateExceptions).
// An expired exception, or one that no longer matches anything, fails the check, so the list
// can only shrink. Agents must not add exceptions without the owner's approval.
//
// Debugging aids (CI does not use them): --pages /a/,/b/ audits only those English paths and
// --no-states skips the states.
//
// Exit codes: 0 pass, 1 violations or exception problems, 2 usage or setup error.

import { chromium } from 'playwright';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATES, discoverPages, exitCodeFor, runAudit, validateExceptions } from './audit.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- cli

const USAGE = 'Usage: node check-a11y.mjs --self-test | --base-url URL [--expect-audits N] [--exceptions FILE] [--pages /a/,/b/] [--no-states]';

function usageError(message) {
  console.log(message ? `${message}\n${USAGE}` : USAGE);
  process.exit(2);
}

async function audit(base, exceptionsFile, { expectAudits, pages: onlyPages, noStates }) {
  if (!existsSync(exceptionsFile)) throw new Error(`exceptions file not found: ${exceptionsFile}`);
  const raw = JSON.parse(readFileSync(exceptionsFile, 'utf8'));
  const { list, problems } = validateExceptions(raw, new Date().toISOString().slice(0, 10));
  const pages = onlyPages ?? (await discoverPages(base));
  const browser = await chromium.launch();
  let result;
  try {
    result = await runAudit({ browser, base, pages, states: noStates ? [] : STATES, exceptions: list, expectAudits });
  } finally {
    await browser.close();
  }
  const all = [...problems, ...result.failures];
  console.log('');
  if (onlyPages || noStates) console.log('NARROWED DEBUG RUN (--pages or --no-states): this is not the full accessibility check.');
  const summary = (map) => `${[...map.values()].reduce((a, b) => a + b, 0)} request(s)${map.size ? ` (${[...map].map(([h, n]) => `${h} x${n}`).join(', ')})` : ''}`;
  console.log(`Blocked ${summary(result.blocked)} to other origins; allowed ${summary(result.allowed)} to the site's own CDN.`);
  if (all.length) {
    console.log(`Accessibility check FAILED (${result.audits} audits run, ${all.length} problems):`);
    for (const f of all) console.log(`  - ${f}`);
  } else {
    console.log(`Accessibility check OK: ${result.audits} audits, zero violations (${list.length} exceptions in use).`);
  }
  return exitCodeFor(problems, result);
}

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--base-url', '--expect-audits', '--exceptions', '--pages']);
const SWITCHES = new Set(['--self-test', '--no-states']);

// Every argument must be a known flag (given once) or the value of one, so a typo such as
// --expect-audit cannot silently switch a guard off.
function parseArgs(argv) {
  const out = new Map();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!VALUE_FLAGS.has(flag) && !SWITCHES.has(flag)) usageError(`unknown argument ${flag}`);
    if (out.has(flag)) usageError(`${flag} is given twice`);
    if (SWITCHES.has(flag)) {
      out.set(flag, true);
      continue;
    }
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) usageError(`${flag} needs a value`);
    out.set(flag, v);
  }
  return out;
}

const opts = parseArgs(args);
if (opts.has('--self-test')) {
  let code;
  try {
    code = await (await import('./self-test.mjs')).selfTest();
  } catch (e) {
    console.log(`Self-test could not run: ${e.message.split('\n')[0]}`);
    code = 2;
  }
  process.exit(code);
}
const baseArg = opts.get('--base-url');
if (!baseArg) usageError();
const expectRaw = opts.get('--expect-audits');
if (expectRaw !== undefined && !/^\d+$/.test(expectRaw)) usageError('--expect-audits needs a whole number');
const pagesRaw = opts.get('--pages');
const onlyPages = pagesRaw === undefined ? undefined : pagesRaw.split(',').filter(Boolean);
if (onlyPages) {
  if (!onlyPages.length || onlyPages.some((p) => !p.startsWith('/'))) usageError('--pages needs one or more paths that start with /');
  if (new Set(onlyPages).size !== onlyPages.length) usageError('--pages lists a page twice');
}
try {
  process.exit(
    await audit(baseArg.replace(/\/$/, ''), opts.get('--exceptions') ?? join(HERE, 'exceptions.json'), {
      expectAudits: expectRaw === undefined ? undefined : Number(expectRaw),
      pages: onlyPages,
      noStates: opts.has('--no-states'),
    }),
  );
} catch (e) {
  console.log(`Accessibility check could not run: ${e.message}`);
  process.exit(2);
}

