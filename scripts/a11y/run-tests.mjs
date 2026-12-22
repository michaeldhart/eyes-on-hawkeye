#!/usr/bin/env node
// Runs the browser tests in tests/*.test.mjs against a running copy of the site.
// It lives here so that Playwright resolves from this folder's node_modules, and so that the
// runner is a gate (R3) while the tests themselves are ordinary files a change can add.
//
//   node scripts/a11y/run-tests.mjs --base-url http://127.0.0.1:4000
//
// A test file exports a default async function({ page, baseURL }) and throws to fail (use node:assert).
// Each test gets a fresh page; requests to other origins are blocked, except the search library's CDN.
import { chromium } from 'playwright';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const i = process.argv.indexOf('--base-url');
const baseURL = i > -1 ? process.argv[i + 1] : '';
if (!baseURL) { console.log('Usage: node run-tests.mjs --base-url URL'); process.exit(2); }

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests');
const files = readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort();
if (!files.length) { console.log('FAILED: no tests found in tests/'); process.exit(1); }

const allowed = [new URL(baseURL).origin, 'https://cdnjs.cloudflare.com'];
const browser = await chromium.launch();
let failed = 0;
for (const file of files) {
  const context = await browser.newContext({ baseURL });
  await context.route('**/*', (route) => (allowed.includes(new URL(route.request().url()).origin) ? route.continue() : route.abort()));
  try {
    const test = (await import(pathToFileURL(join(dir, file)))).default;
    if (typeof test !== 'function') throw new Error('no default export function');
    await test({ page: await context.newPage(), baseURL });
    console.log(`ok   ${file}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${file}: ${error.message}`);
  } finally {
    await context.close();
  }
}
await browser.close();
console.log(`${files.length - failed} of ${files.length} test files passed.`);
process.exit(failed ? 1 : 0);
