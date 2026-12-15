// Proves the checker can fail: serves fixture pages from a tiny local server and runs the real audit
// code and the real command line on them. Loaded by `node check-a11y.mjs --self-test`.

import { chromium } from 'playwright';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_URLS, DAY_MS, KNOWN_BLOCKED_HOSTS, LANGS, discoverPages, exitCodeFor, runAudit, validateExceptions } from './audit.mjs';

const SELF = join(dirname(fileURLToPath(import.meta.url)), 'check-a11y.mjs');

// A hung child must not eat the CI job (15 minutes): each command-line case gets at most CLI_TIMEOUT_MS,
// and once the whole self-test has used its budget the remaining cases fail at once instead of waiting.
const CLI_TIMEOUT_MS = 60000;
const BUDGET_MS = 300000;

// How long a command-line case may still run: the usual cap, less if the budget is nearly spent, 0 if spent.
export const timeLeft = (deadline, now = Date.now(), cap = CLI_TIMEOUT_MS) => Math.max(0, Math.min(cap, deadline - now));

const BAD_PAGE = `<!doctype html><html><head><title>Bad page</title></head><body>
<img src="x.png">
<button></button>
<p style="color:#bbb;background:#fff">Low contrast text</p>
</body></html>`;

const GOOD_PAGE = `<!doctype html><html lang="en"><head><title>Good page</title></head><body><main>
<h1>Hello</h1>
<img src="x.png" alt="A grey square">
<button type="button">Go</button>
<p style="color:#111;background:#fff">Readable text</p>
</main></body></html>`;

// Exactly one violation: an image without alt text.
const ONE_PAGE = `<!doctype html><html lang="en"><head><title>One</title></head><body><main>
<h1>One</h1>
<img src="x.png">
</main></body></html>`;

// Two violations of the same rule, on two different elements.
const TWO_PAGE = `<!doctype html><html lang="en"><head><title>Two</title></head><body><main>
<h1>Two</h1>
<img src="a.png">
<img src="b.png">
</main></body></html>`;

// Passes in a light colour scheme and fails colour contrast only in a dark one.
const DARK_ONLY_PAGE = `<!doctype html><html lang="en"><head><title>Dark only</title>
<style>@media (prefers-color-scheme: dark) { body { background: #888; color: #777; } }</style></head><body><main>
<h1>Dark only</h1>
<p>Low contrast only in the dark scheme</p>
</main></body></html>`;

// Tries to register a service worker; the audit must not let one register.
const SW_PAGE = `<!doctype html><html lang="en"><head><title>Service worker</title></head><body><main>
<h1>Service worker</h1>
</main></body></html>`;

const externalPage = (url) => `<!doctype html><html lang="en"><head><title>External</title></head><body><main>
<h1>External</h1>
<img src="${url}" alt="An external image">
</main></body></html>`;

const scriptPage = (url) => `<!doctype html><html lang="en"><head><title>Script</title></head><body><main>
<h1>Script</h1>
<script src="${url}"></script>
</main></body></html>`;

// Rules the bad page must trigger. If axe stops reporting these, the self-test fails.
const EXPECTED_BAD_RULES = ['image-alt', 'button-name', 'color-contrast', 'html-has-lang'];

const VALID_EXCEPTION = {
  path: '/one/',
  rule: 'image-alt',
  selector: 'img',
  reason: 'Self-test: covers the only image on this page',
  added: '2026-11-01',
  review_by: '2026-12-15',
};
const TODAY = '2026-11-20';

const FIXED_PAGES = ['/', '/about/', '/contact/', '/documents/', '/people/', '/search/', '/timeline/'];
const sitemapXml = (variant) => {
  const docs = variant === 'ok1' ? ['/documents/a/'] : ['/documents/a/', '/documents/a-much-longer-document-slug/'];
  let paths = [...FIXED_PAGES, ...FIXED_PAGES.map((p) => (p === '/' ? '/es/' : `/es${p}`)), ...docs, '/people/p/'];
  if (variant === 'ok2') paths = paths.filter((p) => p !== '/es/about/');
  return `<urlset>${paths.map((p) => `<url><loc>http://example.test${p}</loc></url>`).join('')}</urlset>`;
};

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

export async function selfTest() {
  const deadline = Date.now() + Number(process.env.A11Y_SELFTEST_BUDGET_MS ?? BUDGET_MS);
  const results = [];
  const test = (name, ok, detail = '') => results.push({ name, ok, detail });

  // Fixture servers: the "site", and a separate origin that must not be contacted unless allowed.
  let externalHits = 0;
  const external = createServer((req, res) => {
    externalHits++;
    if (req.url === '/boom.js') {
      res.writeHead(500);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
  });
  await listen(external);
  // A port nothing listens on: a request to it fails outright, with no HTTP status.
  const refused = createServer();
  await listen(refused);
  const refusedBase = `http://127.0.0.1:${refused.address().port}`;
  await new Promise((resolve) => refused.close(resolve));
  const externalBase = `http://127.0.0.1:${external.address().port}`;
  const pagesByPath = {
    '/bad/': BAD_PAGE,
    '/clean/': GOOD_PAGE,
    '/es/clean/': GOOD_PAGE,
    '/one/': ONE_PAGE,
    '/es/one/': ONE_PAGE,
    '/two/': TWO_PAGE,
    '/ext/': externalPage(`${externalBase}/pic.svg`),
    '/boomy/': scriptPage(`${externalBase}/boom.js`),
    '/darkonly/': DARK_ONLY_PAGE,
    '/sw/': SW_PAGE,
    '/slow/': GOOD_PAGE,
    '/missing-ext/': externalPage(`${externalBase}/pic.svg`),
    '/refused/': scriptPage(`${refusedBase}/never.js`),
  };
  // How many times each path was requested, and paths that drop the connection (the first time, or every time).
  const hits = new Map();
  const site = createServer((req, res) => {
    hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
    if (req.url === '/dead/' || (req.url === '/flaky/' && hits.get(req.url) === 1)) return req.socket.destroy();
    if (req.url === '/flaky/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(GOOD_PAGE);
    }
    if (req.url === '/slow/') return setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(GOOD_PAGE); }, 2500);
    if (req.url === '/missing-ext/') { res.writeHead(404, { 'content-type': 'text/html' }); return res.end(pagesByPath[req.url]); }
    if (req.url === '/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end("self.addEventListener('fetch', () => {});");
    }
    const fixture = req.url.match(/^\/(ok[0-9]*)(\/.*)$/);
    let body = pagesByPath[req.url];
    if (fixture && fixture[2] === '/sitemap.xml') body = sitemapXml(fixture[1]);
    else if (fixture) {
      const doc = fixture[2].match(/^\/documents\/([^/]+)\/$/);
      if (doc) body = GOOD_PAGE + 'x'.repeat(doc[1].length * 50); // longer slug, longer page
    }
    res.writeHead(body ? 200 : 404, { 'content-type': fixture && fixture[2] === '/sitemap.xml' ? 'application/xml' : 'text/html' });
    res.end(body ?? '<!doctype html><html lang="en"><head><title>Not found</title></head><body><main><h1>Not found</h1></main></body></html>');
  });
  await listen(site);
  const base = `http://127.0.0.1:${site.address().port}`;

  const browser = await chromium.launch();
  const run = (pages, extra = {}) =>
    runAudit({ browser, base, pages, states: [], langs: [LANGS[0]], schemes: ['light'], exceptions: [], log: () => {}, ...extra });
  const withException = (patch) => validateExceptions({ exceptions: [{ ...VALID_EXCEPTION, ...patch }] }, TODAY);
  const imageAltFailures = (r) => r.failures.filter((f) => f.endsWith(': image-alt')).length;
  const dir = mkdtempSync(join(tmpdir(), 'a11y-selftest-'));
  // Command-line cases must never read the repository's real exceptions.json: an approved entry
  // there would "match nothing" on the fixture site and fail the self-test. Unless a case brings
  // its own file, it gets an empty one.
  const emptyFile = join(dir, 'empty.json');
  writeFileSync(emptyFile, JSON.stringify({ exceptions: [] }));
  // Not spawnSync: this process also serves the fixture site, so it must stay responsive.
  const cli = (...args) =>
    cliWith({}, ...args);
  const cliWith = (env, ...args) =>
    new Promise((resolve) => {
      const own = args.includes('--base-url') && !args.includes('--exceptions') ? ['--exceptions', emptyFile] : [];
      const timeout = timeLeft(deadline);
      if (!timeout) return resolve({ code: -1, out: 'the self-test used up its time budget' });
      execFile(process.execPath, [SELF, ...own, ...args], { timeout, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
        const code = !err ? 0 : err.killed ? -1 : typeof err.code === 'number' ? err.code : 1;
        resolve({ code, out: `${stdout}${stderr}` });
      });
    });

  try {
    const breakAxe = process.env.A11Y_SELFTEST_BREAK === '1' ? { axeRules: ['document-title'] } : {};
    if (process.env.A11Y_SELFTEST_THROW === '1') throw new Error('a case threw (A11Y_SELFTEST_THROW)'); // proves the results still print

    // --- the audit itself
    const bad = await run(['/bad/'], breakAxe);
    const missing = EXPECTED_BAD_RULES.filter((r) => !bad.failures.some((f) => f.endsWith(`: ${r}`)));
    test('bad page fails with the expected rules', missing.length === 0 && exitCodeFor([], bad) === 1, `not reported: ${missing.join(', ') || '(none)'}`);

    const clean = await run(['/clean/']);
    test('clean page passes (exit 0)', clean.failures.length === 0 && clean.audits === 1 && exitCodeFor([], clean) === 0, clean.failures.join('; '));

    // --- exceptions that must suppress
    const matching = withException({});
    const suppressed = await run(['/one/'], { exceptions: matching.list });
    test('exact selector exception suppresses (exit 0)', matching.problems.length === 0 && suppressed.failures.length === 0 && exitCodeFor(matching.problems, suppressed) === 0, [...matching.problems, ...suppressed.failures].join('; '));

    const htmlOnly = withException({ selector: undefined, html: '<img src="x.png">' });
    const htmlOnlyRun = await run(['/one/'], { exceptions: htmlOnly.list });
    test('html-only exception suppresses', htmlOnly.problems.length === 0 && htmlOnlyRun.failures.length === 0, [...htmlOnly.problems, ...htmlOnlyRun.failures].join('; '));

    // --- exceptions that must NOT suppress (each leaves the violation in place and is reported stale)
    const mustNotSuppress = [
      ['a partial-text selector', { selector: 'm' }],
      ['a different page', { path: '/other/' }],
      ['a different rule', { rule: 'button-name' }],
      ['html that does not match', { selector: undefined, html: '<img src="zzzz.png">' }],
      ['a selector plus html that does not match', { html: '<img src="zzzz.png">' }],
    ];
    for (const [name, patch] of mustNotSuppress) {
      const ex = withException(patch);
      const r = await run(['/one/'], { exceptions: ex.list });
      test(`exception with ${name} does not suppress`, ex.problems.length === 0 && imageAltFailures(r) === 1 && r.failures.some((f) => /matched nothing/.test(f)) && exitCodeFor(ex.problems, r) === 1, `${ex.problems.join('; ')} | ${r.failures.join('; ')}`);
    }

    // --- an exception covering one of two elements leaves the other reported
    const partial = withException({ path: '/two/', selector: undefined, html: '<img src="a.png">' });
    const partialRun = await run(['/two/'], { exceptions: partial.list });
    test('an exception for one of two elements leaves the other', partial.problems.length === 0 && imageAltFailures(partialRun) === 1 && !partialRun.failures.some((f) => /matched nothing/.test(f)), `${partial.problems.join('; ')} | ${partialRun.failures.join('; ')}`);

    // --- exception validation: each of these must be rejected
    const rejects = [
      ['review_by that is not a date', { review_by: 'never' }, /review_by/],
      ['review_by far in the future', { review_by: '9999-12-31' }, /review_by/],
      ['review_by 91 days after added', { added: '2026-11-01', review_by: '2027-01-31' }, /at most 90 days/],
      ['review_by equal to added', { added: '2026-11-10', review_by: '2026-11-10' }, /after added/],
      ['review_by before added', { added: '2026-12-01', review_by: '2026-11-25' }, /after added/],
      ['added in the future', { added: '2099-01-01', review_by: '2099-03-01' }, /in the future/],
      ['added that is not a real date', { added: '2026-02-30' }, /added/],
      ['review_by that has passed', { added: '2026-10-01', review_by: '2026-11-10' }, /has passed/],
      ['path "*"', { path: '*' }, /path/],
      ['too-short reason', { reason: 'ok' }, /reason/],
      ['no selector or html', { selector: undefined }, /selector/],
      ['empty selector', { selector: ' ' }, /selector/],
      ['selector that is not a string', { selector: 5 }, /selector/],
      ['too-short html match', { selector: undefined, html: '<img' }, /html/],
      ['html made only of spaces', { selector: undefined, html: ' '.repeat(14) }, /html/],
      ['unknown key', { reasn: 'typo' }, /reasn/],
      ['malformed rule id', { rule: 'Image Alt!' }, /rule/],
    ];
    for (const [name, patch, pattern] of rejects) {
      const { problems } = withException(patch);
      test(`rejects ${name}`, problems.some((p) => pattern.test(p)), problems.join('; ') || 'no problem reported');
    }
    // --- exception validation: boundaries that must be accepted
    for (const [name, patch] of [
      ['an entry exactly 90 days after added', { added: '2026-11-01', review_by: '2027-01-30' }],
      ['an entry reviewed today', { added: '2026-10-01', review_by: TODAY }],
      ['an entry added today', { added: TODAY, review_by: '2026-12-15' }],
      ['a plain valid entry', {}],
    ]) {
      const { problems } = withException(patch);
      test(`accepts ${name}`, problems.length === 0, problems.join('; '));
    }
    test('rejects an entry that is not an object', validateExceptions({ exceptions: ['nope'] }, TODAY).problems.some((p) => /must be an object/.test(p)));
    test('rejects "exceptions" that is not a list', validateExceptions({ exceptions: {} }, TODAY).problems.some((p) => /must be a list/.test(p)));

    // --- page loading and the third-party guard
    const expired = withException({ added: '2026-10-01', review_by: '2026-11-10' });
    test('expired exception fails (exit 1)', exitCodeFor(expired.problems, { failures: [] }) === 1);

    const missingPage = await run(['/missing/']);
    test('404 page fails with the status', missingPage.failures.some((f) => /HTTP 404/.test(f)), missingPage.failures.join('; ') || 'no failure reported');

    test('a 404 is requested once, not retried', hits.get('/missing/') === 1, `requests: ${hits.get('/missing/')}`);

    const flaky = await run(['/flaky/']);
    test('a dropped connection is retried once and then passes', flaky.failures.length === 0 && flaky.audits === 1 && hits.get('/flaky/') === 2, `${flaky.failures.join('; ')} | requests: ${hits.get('/flaky/')}`);
    const dead = await run(['/dead/']);
    test('a connection that always drops fails after exactly one retry (two requests)', dead.failures.length === 1 && hits.get('/dead/') === 2, `${dead.failures.join('; ')} | requests: ${hits.get('/dead/')}`);

    const slow = await run(['/slow/'], { timeoutMs: 1500 });
    test('a slow page load is not cut off by the short wait used for states', slow.failures.length === 0 && slow.audits === 1, slow.failures.join('; ') || `audits: ${slow.audits}`);

    const hermetic = await run(['/ext/']);
    test('external requests are blocked and counted', hermetic.blocked.size >= 1 && externalHits === 0 && hermetic.failures.length === 0, `blocked hosts: ${hermetic.blocked.size}, external hits: ${externalHits}`);

    const allowedRun = await run(['/ext/'], { allowUrls: new Set([`${externalBase}/pic.svg`]) });
    test('an allowlisted URL is allowed and counted', allowedRun.allowed.size === 1 && allowedRun.blocked.size === 0 && allowedRun.failures.length === 0, `allowed: ${allowedRun.allowed.size}, blocked: ${allowedRun.blocked.size}`);

    const sameHost = await run(['/ext/'], { allowUrls: new Set([`${externalBase}/other.svg`]) });
    test('an allowlisted URL does not allow other URLs on the same host', sameHost.blocked.size === 1 && sameHost.allowed.size === 0, `allowed: ${sameHost.allowed.size}, blocked: ${sameHost.blocked.size}`);

    test('the real allowlist is exactly the search library URL', ALLOWED_URLS.size === 1 && ALLOWED_URLS.has('https://cdnjs.cloudflare.com/ajax/libs/lunr.js/2.3.9/lunr.min.js'), [...ALLOWED_URLS].join(', '));

    const failing = await run(['/boomy/'], {
      allowUrls: new Set([`${externalBase}/boom.js`]),
      states: [{ name: 'never', path: '/boomy/', viewport: { width: 800, height: 600 }, enter: async (page) => (await page.locator('#never').waitFor(), true) }],
      timeoutMs: 1500,
    });
    test('a failing allowed request is named as a network problem', failing.failures.some((f) => /network problem, not an accessibility finding/.test(f) && /boom\.js/.test(f)), failing.failures.join('; ') || 'no failure reported');

    const refusedRun = await run(['/refused/'], {
      allowUrls: new Set([`${refusedBase}/never.js`]),
      states: [{ name: 'never', path: '/refused/', viewport: { width: 800, height: 600 }, enter: async (page) => (await page.locator('#never').waitFor(), true) }],
      timeoutMs: 1500,
    });
    test('an allowed request that cannot connect is named as a network problem', refusedRun.failures.some((f) => /network problem, not an accessibility finding/.test(f) && /never\.js/.test(f)), refusedRun.failures.join('; ') || 'no failure reported');

    const unreached = await run(['/clean/'], { states: [{ name: 'unreachable', path: '/clean/', viewport: { width: 800, height: 600 }, enter: async () => false }] });
    test('a state that is not reached fails the run', unreached.failures.some((f) => /state unreachable/.test(f) && /could not reach the state to audit/.test(f)) && unreached.audits === 1, `${unreached.failures.join('; ')} | audits: ${unreached.audits}`);

    const darkRun = await run(['/darkonly/'], { schemes: ['dark'] });
    const lightRun = await run(['/darkonly/'], { schemes: ['light'] });
    test('the dark colour scheme is really applied', darkRun.failures.some((f) => f.endsWith(': color-contrast')) && lightRun.failures.length === 0, `dark: ${darkRun.failures.join('; ') || 'none'} | light: ${lightRun.failures.join('; ') || 'none'}`);

    const noWorker = await run(['/sw/'], {
      // With workers blocked, register() still resolves but nothing is registered (checked by hand against Playwright 1.65).
      states: [{ name: 'no-worker', path: '/sw/', viewport: { width: 800, height: 600 }, enter: (page) => page.evaluate(async () => {
        await navigator.serviceWorker.register('/sw.js').catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 300));
        return (await navigator.serviceWorker.getRegistrations()).length === 0;
      }) }],
    });
    test('service workers cannot register during the audit', noWorker.failures.length === 0, noWorker.failures.join('; ') || 'no failure reported');

    const hintState = (path) => ({ name: 'unreachable', path, viewport: { width: 800, height: 600 }, enter: async () => false });
    const hinted = await run(['/clean/'], { states: [hintState('/clean/')] });
    const hintedExt = await run(['/clean/'], { states: [hintState('/ext/')] });
    test('a state that is not reached names the other-origin requests that were blocked', hintedExt.failures.some((f) => /state unreachable.*requests blocked on this page: 127\.0\.0\.1:\d+\)/.test(f)) && !hinted.failures.some((f) => /blocked on this page/.test(f)), `${hintedExt.failures.join('; ')} | ${hinted.failures.join('; ')}`);
    const expected = await run(['/clean/'], { states: [hintState('/ext/')], knownBlocked: new Set([new URL(externalBase).host]) });
    test('a host the site loads on purpose is left out of the blocked-requests hint', expected.failures.some((f) => /state unreachable/.test(f)) && !expected.failures.some((f) => /blocked on this page/.test(f)), expected.failures.join('; ') || 'no failure reported');
    const status = await run(['/missing-ext/']);
    test('a bad HTTP status does not get a blocked-requests hint', status.failures.some((f) => /HTTP 404/.test(f)) && !status.failures.some((f) => /blocked on this page/.test(f)), status.failures.join('; ') || 'no failure reported');
    test('the hosts known to be blocked are exactly the production analytics script host', KNOWN_BLOCKED_HOSTS.size === 1 && KNOWN_BLOCKED_HOSTS.has('gc.zgo.at'), [...KNOWN_BLOCKED_HOSTS].join(', '));

    const countGuard = await run(['/clean/'], { expectAudits: 2 });
    test('audit-count guard fails when fewer audits ran', countGuard.failures.some((f) => /expected 2 audits/.test(f)), countGuard.failures.join('; ') || 'no failure reported');

    // --- page discovery
    const found = await discoverPages(`${base}/ok`);
    test('discovery finds the 10-page matrix', found.length === 10 && found.includes('/documents/a/') && found.includes('/documents/a-much-longer-document-slug/') && found.includes('/people/p/'), found.join(', '));
    for (const [name, variant, pattern] of [['a single document page', 'ok1', /fewer than two document pages/], ['a missing Spanish twin', 'ok2', /Spanish twin/]]) {
      const message = await discoverPages(`${base}/${variant}`).then(() => 'no error', (e) => e.message);
      test(`discovery rejects ${name}`, pattern.test(message), message);
    }

    // --- the real command line (exit codes and argument handling)
    const noArgs = await cli();
    test('cli: no arguments is a usage error (exit 2)', noArgs.code === 2 && /Usage/.test(noArgs.out), `${noArgs.code}`);
    const noValue = await cli('--base-url', base, '--expect-audits');
    test('cli: --expect-audits without a value is a usage error (exit 2)', noValue.code === 2, `${noValue.code}: ${noValue.out.slice(0, 120)}`);
    const notNumber = await cli('--base-url', base, '--expect-audits', 'abc');
    test('cli: a non-numeric --expect-audits is a usage error (exit 2)', notNumber.code === 2 && /whole number/.test(notNumber.out), `${notNumber.code}: ${notNumber.out.slice(0, 120)}`);
    const cleanCli = await cli('--base-url', base, '--pages', '/clean/', '--no-states', '--expect-audits', '4');
    test('cli: a clean page passes with the right audit count (exit 0)', cleanCli.code === 0 && /Accessibility check OK: 4 audits/.test(cleanCli.out), `${cleanCli.code}: ${cleanCli.out.slice(-200)}`);
    const wrongCount = await cli('--base-url', base, '--pages', '/clean/', '--no-states', '--expect-audits', '5');
    test('cli: a wrong expected audit count fails (exit 1)', wrongCount.code === 1 && /expected 5 audits but ran 4/.test(wrongCount.out), `${wrongCount.code}`);
    const badFile = join(dir, 'bad.json');
    writeFileSync(badFile, JSON.stringify({ exceptions: [{ ...VALID_EXCEPTION, path: '*' }] }));
    const badExceptions = await cli('--base-url', base, '--pages', '/clean/', '--no-states', '--exceptions', badFile);
    test('cli: an invalid exceptions file fails the run (exit 1)', badExceptions.code === 1 && /site-wide/.test(badExceptions.out), `${badExceptions.code}: ${badExceptions.out.slice(-200)}`);
    const brokenFile = join(dir, 'broken.json');
    writeFileSync(brokenFile, '{ not json');
    const broken = await cli('--base-url', base, '--pages', '/clean/', '--no-states', '--exceptions', brokenFile);
    test('cli: malformed JSON in the exceptions file is a setup error (exit 2)', broken.code === 2, `${broken.code}`);
    const absent = await cli('--base-url', base, '--pages', '/clean/', '--no-states', '--exceptions', join(dir, 'nope.json'));
    test('cli: a missing exceptions file is a setup error (exit 2)', absent.code === 2 && /not found/.test(absent.out), `${absent.code}: ${absent.out.slice(0, 120)}`);
    const dangling = await cli('--base-url', base, '--exceptions', '--no-states');
    test('cli: --exceptions followed by a flag is a usage error (exit 2)', dangling.code === 2, `${dangling.code}`);
    // Exception problems alone must change the exit code: these entries match (so nothing else
    // fails) and differ only in whether they have expired.
    const entriesFile = (name, dates) => {
      const file = join(dir, name);
      writeFileSync(file, JSON.stringify({ exceptions: ['/one/', '/es/one/'].map((path) => ({ ...VALID_EXCEPTION, path, ...dates })) }));
      return file;
    };
    const day = (offset) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
    const onePage = ['--base-url', base, '--pages', '/one/', '--no-states', '--exceptions'];
    const current = await cli(...onePage, entriesFile('current.json', { added: day(0), review_by: day(30) }));
    test('cli: matching, current exceptions pass (exit 0)', current.code === 0 && /2 exceptions in use/.test(current.out), `${current.code}: ${current.out.slice(-300)}`);
    const lapsed = await cli(...onePage, entriesFile('lapsed.json', { added: '2020-01-01', review_by: '2020-02-01' }));
    test('cli: matching but expired exceptions fail (exit 1)', lapsed.code === 1 && /has passed/.test(lapsed.out) && !/matched nothing/.test(lapsed.out) && !/image-alt \[/.test(lapsed.out), `${lapsed.code}: ${lapsed.out.slice(-300)}`);

    // A typo must never silently switch a check off.
    for (const [name, extra] of [
      ['a misspelled flag', ['--expect-audit', '52']],
      ['--flag=value form', ['--expect-audits=52']],
      ['a stray argument', ['52']],
      ['a repeated flag', ['--expect-audits', '4', '--expect-audits', '0']],
    ]) {
      const r = await cli('--base-url', base, '--pages', '/clean/', '--no-states', ...extra);
      test(`cli: ${name} is a usage error (exit 2)`, r.code === 2 && /Usage/.test(r.out), `${r.code}: ${r.out.slice(0, 160)}`);
    }

    // --pages cannot produce an empty or padded pass, and a narrowed run says so.
    for (const [name, list] of [['an empty page list', ','], ['a repeated page', '/clean/,/clean/'], ['a page without a leading slash', 'clean/']]) {
      const r = await cli('--base-url', base, '--pages', list, '--no-states');
      test(`cli: ${name} is a usage error (exit 2)`, r.code === 2 && /Usage/.test(r.out), `${r.code}: ${r.out.slice(0, 160)}`);
    }
    test('cli: a narrowed run is labelled in its output', /NARROWED DEBUG RUN/.test(cleanCli.out), cleanCli.out.slice(-300));

    const oneDoc = await cli('--base-url', `${base}/ok1`, '--no-states');
    test('cli: a sitemap with one document page is a setup error (exit 2)', oneDoc.code === 2 && /fewer than two document pages/.test(oneDoc.out), `${oneDoc.code}: ${oneDoc.out.slice(0, 160)}`);

    // --- the self-test's own failure handling
    const noBrowser = await cliWith({ PLAYWRIGHT_BROWSERS_PATH: join(dir, 'no-browsers') }, '--self-test');
    test('self-test: a missing browser is a setup error (exit 2, no stack trace)', noBrowser.code === 2 && /Self-test could not run/.test(noBrowser.out) && !/\n\s+at /.test(noBrowser.out), `${noBrowser.code}: ${noBrowser.out.slice(0, 200)}`);
    const thrown = await cliWith({ A11Y_SELFTEST_THROW: '1' }, '--self-test');
    test('self-test: a case that throws fails the run and the results still print', thrown.code === 1 && /FAIL the self-test ran to the end: a case threw/.test(thrown.out) && /Self-test FAILED/.test(thrown.out), `${thrown.code}: ${thrown.out.slice(0, 200)}`);
    test('self-test: a command-line case waits at most the cap, less near the end, and not at all after it', timeLeft(1e9, 0) === 60000 && timeLeft(5000, 0) === 5000 && timeLeft(0, 5) === 0, `${timeLeft(1e9, 0)} ${timeLeft(5000, 0)} ${timeLeft(0, 5)}`);
  } catch (e) {
    test('the self-test ran to the end', false, e.message.split('\n')[0]);
  } finally {
    await browser.close();
    site.close();
    external.close();
    rmSync(dir, { recursive: true, force: true });
  }

  for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `: ${r.detail}`}`);
  const failed = results.filter((r) => !r.ok).length;
  if (failed) {
    console.log(`Self-test FAILED (${failed} of ${results.length} cases).`);
    return 1;
  }
  console.log(`Self-test OK (${results.length} cases): the checker fails when it should and passes when it should.`);
  return 0;
}
