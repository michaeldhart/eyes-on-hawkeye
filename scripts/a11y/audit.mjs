// The audit itself: exceptions, page discovery and the axe run. No side effects on import, so the
// command line (check-a11y.mjs) and the self-test (self-test.mjs) both use it.

import AxeBuilder from '@axe-core/playwright';

// ---------------------------------------------------------------- exceptions

const RULE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const KNOWN_KEYS = new Set(['path', 'rule', 'selector', 'html', 'reason', 'added', 'review_by']);
const LIMITS = { reasonMin: 20, htmlMin: 12, maxDays: 90 };
export const DAY_MS = 86400000;

// A real calendar date written YYYY-MM-DD, or null.
function realDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
}

// Check the raw contents of exceptions.json. Returns the entries (with a `used` flag the audit
// sets) and a list of problems; any problem fails the check. An exception names one page, one
// axe rule and the elements matching one selector and/or HTML snippet (when both are given,
// both must match), says why, was added today or earlier, and must be reviewed again within
// 90 days of being added.
export function validateExceptions(raw, today) {
  const problems = [];
  const entries = raw?.exceptions ?? [];
  if (!Array.isArray(entries)) return { list: [], problems: ['exceptions.json: "exceptions" must be a list'] };
  const list = [];
  entries.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push(`exceptions.json entry ${i + 1}: must be an object`);
      return;
    }
    const e = { ...entry, used: false, i };
    list.push(e);
    const where = `exceptions.json entry ${i + 1} (${entry.rule ?? '?'} on ${entry.path ?? '?'})`;
    const bad = (msg) => problems.push(`${where}: ${msg}`);

    for (const k of Object.keys(entry)) if (!KNOWN_KEYS.has(k)) bad(`unknown key "${k}"`);

    if (typeof e.path !== 'string' || !e.path.startsWith('/')) bad('path must be one page such as /about/ (site-wide "*" is not allowed)');
    if (typeof e.rule !== 'string' || !RULE_ID.test(e.rule)) bad(`rule ${JSON.stringify(e.rule)} is not an axe rule id`);
    if (e.selector == null && e.html == null) bad('needs "selector" (an exact axe target) or "html" (part of the element\'s HTML); blanket exceptions are not allowed');
    if (e.selector != null && (typeof e.selector !== 'string' || !e.selector.trim())) bad('"selector" must be a non-empty string');
    if (e.html != null && (typeof e.html !== 'string' || e.html.trim().length < LIMITS.htmlMin)) bad(`"html" must be at least ${LIMITS.htmlMin} characters (not counting surrounding spaces)`);
    if (typeof e.reason !== 'string' || e.reason.trim().length < LIMITS.reasonMin) bad(`reason must be at least ${LIMITS.reasonMin} characters`);

    const added = realDate(e.added);
    const review = realDate(e.review_by);
    if (!added) bad(`added ${JSON.stringify(e.added)} is not a real YYYY-MM-DD date`);
    if (!review) bad(`review_by ${JSON.stringify(e.review_by)} is not a real YYYY-MM-DD date`);
    if (added && e.added > today) bad(`added ${e.added} is in the future`);
    if (added && review) {
      if (review <= added) bad('review_by must be after added');
      else if ((review - added) / DAY_MS > LIMITS.maxDays) bad(`review_by must be at most ${LIMITS.maxDays} days after added`);
    }
    if (review && e.review_by < today) bad(`review_by ${e.review_by} has passed; fix it or review the exception`);
  });
  return { list, problems };
}

// Remove the nodes covered by an exception; return the violation, or null if nothing is left.
function applyExceptions(violation, path, exceptions) {
  const nodes = violation.nodes.filter((node) => {
    const targets = node.target.flat();
    const hit = exceptions.find(
      (e) =>
        e.rule === violation.id &&
        e.path === path &&
        (!e.selector || targets.includes(e.selector)) &&
        (!e.html || (node.html ?? '').includes(e.html)),
    );
    if (hit) hit.used = true;
    return !hit;
  });
  return nodes.length ? { ...violation, nodes } : null;
}

// ---------------------------------------------------------------- discovery

async function getText(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.text();
}

export async function discoverPages(base) {
  const sitemap = await getText(`${base}/sitemap.xml`);
  const paths = new Set([...sitemap.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => new URL(m[1]).pathname));
  const english = [...paths].filter((p) => !p.startsWith('/es/')).sort();

  const fixed = ['/', '/about/', '/contact/', '/documents/', '/people/', '/search/', '/timeline/'];
  for (const p of fixed) {
    if (!paths.has(p) || !paths.has(p === '/' ? '/es/' : `/es${p}`)) throw new Error(`sitemap is missing ${p} or its Spanish twin`);
  }

  // Document pages by rule, not by name: the shortest and the longest page.
  const docs = english.filter((p) => /^\/documents\/[^/]+\/$/.test(p));
  if (docs.length < 2) throw new Error('sitemap lists fewer than two document pages (a short and a long one are audited)');
  const sizes = [];
  for (const p of docs) sizes.push([p, (await getText(`${base}${p}`)).length]);
  sizes.sort((a, b) => a[1] - b[1]);

  const people = english.filter((p) => /^\/people\/[^/]+\/$/.test(p));
  if (!people.length) throw new Error('sitemap lists no person pages');

  return [...new Set([...fixed, sizes[0][0], sizes.at(-1)[0], people[0]])];
}

// ---------------------------------------------------------------- audit

const SCHEMES = ['light', 'dark'];
export const LANGS = [
  { code: 'en', prefix: '' },
  { code: 'es', prefix: '/es' },
];
const DESKTOP = { width: 1280, height: 800 };
const MOBILE = { width: 375, height: 812 };

// The audit is hermetic: only the site itself is reachable, plus the exact URLs below. The site
// loads its search library (Lunr) from this CDN, so the search page cannot work without it.
// Everything else (for example the analytics script in a production build) is blocked and
// counted. If the site changes this URL, the search-results state fails and the message names
// what was blocked; update the URL here (a gate change, reviewed by the owner).
export const ALLOWED_URLS = new Set(['https://cdnjs.cloudflare.com/ajax/libs/lunr.js/2.3.9/lunr.min.js']);

// Hosts a production build loads on purpose (the analytics script) and this audit always blocks.
// They are never why a page failed, so the failure hint does not name them.
export const KNOWN_BLOCKED_HOSTS = new Set(['gc.zgo.at']);

// Loading a page may take this long however short the wait for a state is.
const NAVIGATION_TIMEOUT_MS = 30000;
const RETRY_PAUSE_MS = 500;

const withPrefix = (prefix, path) => (path === '/' ? `${prefix}/` : `${prefix}${path}`);

async function open(page, url) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await page.goto(url, { waitUntil: 'networkidle' });
      if (!res) throw new Error(`no response for ${url}`);
      if (!res.ok()) {
        const err = new Error(`HTTP ${res.status()} for ${url}`);
        err.noRetry = true; // a bad status is a finding, not a flaky load
        throw err;
      }
      return;
    } catch (e) {
      if (e.noRetry || attempt >= 1) throw e; // one retry on navigation errors only, never on violations or bad statuses
      // Let the browser finish showing its error page first: a retry started at once is interrupted by it and fails too.
      await page.waitForTimeout(RETRY_PAUSE_MS);
    }
  }
}

// Each state returns true if it really reached the state it is meant to audit.
export const STATES = [
  {
    name: 'timeline-selected',
    path: '/timeline/',
    viewport: DESKTOP,
    async enter(page) {
      const dot = page.locator('ol button[aria-pressed]').first();
      await dot.waitFor();
      await dot.click();
      await page.locator('#preview-title').waitFor();
      return true;
    },
  },
  {
    name: 'search-results',
    path: '/search/',
    viewport: DESKTOP,
    async enter(page) {
      await page.fill('#q', 'annexation');
      await page.press('#q', 'Enter');
      await page.waitForFunction(() => document.getElementById('results')?.children.length > 0);
      return true;
    },
  },
  {
    name: 'mobile-menu-open',
    path: '/',
    viewport: MOBILE,
    async enter(page) {
      await page.locator('#nav-trigger').check({ force: true });
      return page.locator('.site-nav .trigger').isVisible();
    },
  },
];

function describeViolation(v) {
  const targets = v.nodes.slice(0, 3).map((n) => n.target.flat().join(' | ')).join(' | ');
  const more = v.nodes.length > 3 ? ` (+${v.nodes.length - 3} more)` : '';
  return `${v.id} [${v.impact}]: ${v.help}; ${v.nodes.length} element(s): ${targets}${more}\n      ${v.helpUrl}`;
}

// Run the audit over pages x languages x schemes, plus the states. Returns the counts and the
// failures; the caller decides the exit code (see exitCodeFor).
export async function runAudit({ browser, base, pages, states, langs = LANGS, schemes = SCHEMES, exceptions, expectAudits, axeRules, allowUrls = ALLOWED_URLS, knownBlocked = KNOWN_BLOCKED_HOSTS, timeoutMs = 30000, log = console.log }) {
  const failures = [];
  const blocked = new Map();
  const allowed = new Map();
  let audits = 0;
  const baseOrigin = new URL(base).origin;

  async function check(label, path, scheme, viewport, enter) {
    const context = await browser.newContext({ colorScheme: scheme, viewport, serviceWorkers: 'block' });
    const pageBlocked = new Set();
    const failedAllowed = new Set();
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
      const { origin, host } = new URL(url);
      if (origin === baseOrigin) return route.continue();
      if (allowUrls.has(url)) {
        allowed.set(host, (allowed.get(host) ?? 0) + 1);
        return route.continue();
      }
      blocked.set(host, (blocked.get(host) ?? 0) + 1);
      pageBlocked.add(host);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
    page.on('requestfailed', (req) => allowUrls.has(req.url()) && failedAllowed.add(req.url()));
    page.on('response', (res) => allowUrls.has(res.url()) && res.status() >= 400 && failedAllowed.add(res.url()));
    // Say what probably went wrong when a page or state fails to load.
    const hint = () => {
      const unexpected = [...pageBlocked].filter((h) => !knownBlocked.has(h));
      return failedAllowed.size
        ? ` (a required third-party request failed: ${[...failedAllowed].join(', ')}; a network problem, not an accessibility finding)`
        : unexpected.length
          ? ` (requests blocked on this page: ${unexpected.join(', ')})`
          : '';
    };
    try {
      await open(page, `${base}${path}`);
      if (enter && !(await enter(page))) {
        failures.push(`${label}: could not reach the state to audit${hint()}`);
        log(`FAIL ${label} (state not reached)`);
        return;
      }
      let builder = new AxeBuilder({ page });
      if (axeRules) builder = builder.withRules(axeRules); // self-test hook only
      const violations = (await builder.analyze()).violations
        .map((v) => applyExceptions(v, path, exceptions))
        .filter(Boolean);
      audits++;
      log(`${violations.length ? 'FAIL' : 'ok  '} ${label}${violations.length ? ` (${violations.length} violations)` : ''}`);
      for (const v of violations) {
        log(`    ${describeViolation(v)}`);
        failures.push(`${label}: ${v.id}`);
      }
    } catch (e) {
      const message = `${e.message.split('\n')[0]}${e.noRetry ? '' : hint()}`; // a bad status is not a loading problem
      failures.push(`${label}: ${message}`);
      log(`FAIL ${label} (${message})`);
    } finally {
      await context.close();
    }
  }

  for (const lang of langs) {
    for (const scheme of schemes) {
      for (const p of pages) {
        const path = withPrefix(lang.prefix, p);
        await check(`${lang.code} ${scheme} page ${path}`, path, scheme, DESKTOP);
      }
      for (const s of states) {
        const path = withPrefix(lang.prefix, s.path);
        await check(`${lang.code} ${scheme} state ${s.name} ${path}`, path, scheme, s.viewport, s.enter);
      }
    }
  }

  for (const e of exceptions) {
    if (!e.used) failures.push(`exceptions.json entry ${e.i + 1} (${e.rule} on ${e.path}) matched nothing; remove it`);
  }
  if (expectAudits !== undefined && audits !== expectAudits) failures.push(`expected ${expectAudits} audits but ran ${audits}`);
  return { audits, failures, blocked, allowed };
}

export const exitCodeFor = (problems, result) => (problems.length || result.failures.length ? 1 : 0);
