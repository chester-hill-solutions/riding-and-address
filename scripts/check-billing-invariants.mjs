#!/usr/bin/env node
/**
 * Billing / auth invariants gate (strictness-ratchet).
 *
 * Grounded in findings from the 2026-07-16 ratchet cycle:
 * - void reportStripeMeter lost meter events on isolate exit
 * - lookup vs search remapped the same KeyDenialReason to different HTTP statuses
 * - free-allowance / unit-price literals drifted across Worker + portal
 *
 *   node scripts/check-billing-invariants.mjs
 *
 * Hard-fails (baseline 0) on regressions. Wired into `npm run validate`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FILE_RE = /\.(tsx?|jsx?|mjs|cjs|md)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  // Generated output. The portal's build lands in `portal/build`, and a bundle is not
  // source: the minifier bakes the interpolated constants in, so a rule written for the
  // source trips on the built file instead. `dist` is skipped for the same reason.
  'build',
  '.git',
  '.wrangler',
  '.cloudflare',
  'coverage',
  '.claude',
  '.agent',
  'data',
]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (FILE_RE.test(entry)) out.push(full);
  }
  return out;
}

function rel(file) {
  return path.relative(ROOT, file);
}

const violations = [];

function fail(rule, file, line, detail) {
  violations.push({ rule, file: rel(file), line, detail });
}

const files = walk(ROOT);

// ── Rule: never fire-and-forget Stripe meter with void ───────────────────────
for (const file of files) {
  if (!rel(file).startsWith('src/')) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (/\bvoid\s+reportStripeMeter\b/.test(line)) {
      fail(
        'void-stripe-meter',
        file,
        i + 1,
        'Use waitUntil(reportStripeMeter(...)) or await — void drops events on isolate exit'
      );
    }
  });
}

// ── Rule: no ad-hoc KeyDenialReason → status maps outside api-keys.ts ────────
const AD_HOC_STATUS = [
  /auth\.reason\s*===\s*'KEY_REQUIRED'\s*\?\s*401/,
  /reason\s*===\s*'ORIGIN_NOT_ALLOWED'\s*\|\|/,
  /auth\.reason\s*===\s*'WRONG_KEY_KIND'/,
];
for (const file of files) {
  const r = rel(file);
  if (r === 'src/api-keys.ts') continue;
  if (!r.startsWith('src/') && !r.startsWith('test/')) continue;
  // The canonical helper + its unit test are allowed to mention reasons.
  if (r === 'test/api-keys.test.ts') continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    for (const re of AD_HOC_STATUS) {
      if (re.test(line) && !line.includes('httpStatusForKeyDenial')) {
        fail(
          'ad-hoc-key-status',
          file,
          i + 1,
          'Map KeyDenialReason via httpStatusForKeyDenial() in src/api-keys.ts only'
        );
      }
    }
  });
}

// ── Rule: unit-price display literal only in pricing.ts + docs ───────────────
const PRICE_RE = /\$0\.005\b/;
const PRICE_ALLOW = [
  /^portal\/app\/lib\/pricing\.ts$/,
  // A test may state the price it is asserting on. The root's own tests may too, for the
  // same reason: the rule is about source that *charges*, not about source that *checks*.
  /^portal\/test\//,
  /^test\//,
  /^docs\//,
  /^scripts\/check-billing-invariants\.mjs$/,
  /^docs\/reviews\//,
  /^docs\/adr\//,
];
for (const file of files) {
  const r = rel(file);
  if (PRICE_ALLOW.some((re) => re.test(r))) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (PRICE_RE.test(line)) {
      fail(
        'unit-price-literal',
        file,
        i + 1,
        'Use formatMeteredUnitPrice() / METERED_UNIT_PRICE_USD from portal/app/lib/pricing.ts'
      );
    }
  });
}

// ── Rule: free-allowance constant values must match across Worker + portal ────
function extractAllowance(file, name) {
  const src = readFileSync(file, 'utf8');
  const m = src.match(new RegExp(`export const ${name}\\s*=\\s*(\\d+)`));
  return m ? Number(m[1]) : null;
}

const workerAllowance = extractAllowance(
  path.join(ROOT, 'src/customer.ts'),
  'DEFAULT_FREE_MONTHLY_ALLOWANCE'
);
const portalAllowance = extractAllowance(
  path.join(ROOT, 'portal/app/lib/pricing.ts'),
  'DEFAULT_FREE_MONTHLY_ALLOWANCE'
);
if (workerAllowance == null || portalAllowance == null) {
  fail(
    'allowance-constant-missing',
    path.join(ROOT, 'src/customer.ts'),
    1,
    'DEFAULT_FREE_MONTHLY_ALLOWANCE must exist in src/customer.ts and portal/app/lib/pricing.ts'
  );
} else if (workerAllowance !== portalAllowance) {
  fail(
    'allowance-constant-drift',
    path.join(ROOT, 'portal/app/lib/pricing.ts'),
    1,
    `Worker=${workerAllowance} portal=${portalAllowance} — keep DEFAULT_FREE_MONTHLY_ALLOWANCE identical`
  );
}

// ── Rule: bare fuseLimit: 1000 outside allowlisted definition sites ───────────
const FUSE_LITERAL_RE = /fuseLimit\s*:\s*1000\b/;
const FUSE_ALLOW = [
  /^src\/customer\.ts$/,
  /^portal\/app\/lib\/pricing\.ts$/,
  /^portal\/app\/db\/schema\.ts$/,
  /^test\//,
  /^scripts\/check-billing-invariants\.mjs$/,
  /^docs\//,
];
for (const file of files) {
  const r = rel(file);
  if (FUSE_ALLOW.some((re) => re.test(r))) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (FUSE_LITERAL_RE.test(line)) {
      fail(
        'fuse-limit-literal',
        file,
        i + 1,
        'Use DEFAULT_FREE_MONTHLY_ALLOWANCE instead of fuseLimit: 1000'
      );
    }
  });
}

// ── Rule: the demo-tier throttle has one definition (src/utils.ts) ───────────
// The keyless demo rate is quoted to agents in the MCP tool text, the OpenAPI demo note and the
// agent quickstart. A bare literal in any of those drifts from what the Worker actually enforces.
const DEMO_RATE_CONSTANT_RE = /export const DEFAULT_DEMO_RATE_LIMIT\s*=\s*\d+/;
if (!DEMO_RATE_CONSTANT_RE.test(readFileSync(path.join(ROOT, 'src/utils.ts'), 'utf8'))) {
  fail(
    'demo-rate-constant-missing',
    path.join(ROOT, 'src/utils.ts'),
    1,
    'DEFAULT_DEMO_RATE_LIMIT must be defined in src/utils.ts'
  );
}

const DEMO_DEFAULT_LITERAL_RE = /DEMO_RATE_LIMIT\s*\|\|\s*['"]?30['"]?/;
const DEMO_PROSE_LITERAL_RE = /\b30 requests per minute\b/;
const DEMO_RATE_ALLOW = [
  /^src\/utils\.ts$/,
  /^test\//,
  /^scripts\/check-billing-invariants\.mjs$/,
  /^docs\//,
];
for (const file of files) {
  const r = rel(file);
  if (DEMO_RATE_ALLOW.some((re) => re.test(r))) continue;
  const lines = readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (DEMO_DEFAULT_LITERAL_RE.test(line)) {
      fail(
        'demo-rate-literal',
        file,
        i + 1,
        'Use DEFAULT_DEMO_RATE_LIMIT from src/utils.ts instead of a bare 30 default'
      );
    }
    if (DEMO_PROSE_LITERAL_RE.test(line)) {
      fail(
        'demo-rate-prose-literal',
        file,
        i + 1,
        'Interpolate DEFAULT_DEMO_RATE_LIMIT instead of writing the demo throttle as a literal'
      );
    }
  });
}

// ── Rule: 200 lookup/search paths must record Billable units ─────────────────
// A Billable unit is one successful HTTP 200 lookup or search response. The realtime lookup
// handler and the search route must each call recordSuccessfulBillable, or 200s go unmetered.
const BILLABLE_CALLSITE_FILES = ['src/lookup-handler.ts', 'src/oda-handlers.ts'];
const BILLABLE_CALL_RE = /\brecordSuccessfulBillable\s*\(/;
for (const relPath of BILLABLE_CALLSITE_FILES) {
  const file = path.join(ROOT, relPath);
  let src;
  try {
    src = readFileSync(file, 'utf8');
  } catch {
    fail(
      'billable-callsite-missing',
      file,
      1,
      `${relPath} not found — Billable-unit call-site check expects it to exist`
    );
    continue;
  }
  if (!BILLABLE_CALL_RE.test(src)) {
    fail(
      'billable-callsite-missing',
      file,
      1,
      `${relPath} must call recordSuccessfulBillable — 200 lookup/search responses are Billable units`
    );
  }
}

// ── Rule: geocode routes stay unbilled ───────────────────────────────────────
// /api/geocode, /api/reverse and /api/normalize-address are intentionally NOT Billable units
// (open pricing decision). If billing appears inside those handlers, someone made that product
// call — move this rule, don't delete it silently.
//
// The rule followed the code when the handlers moved out of the Worker's legacy chain into
// src/oda-handlers.ts. It now reads the handler functions themselves rather than searching for a
// route branch, because there is no route branch left to search for — and a rule that looks for a
// string that no longer exists passes vacuously, which is worse than not having it.
{
  const handlersFile = path.join(ROOT, 'src/oda-handlers.ts');
  const handlersLines = readFileSync(handlersFile, 'utf8').split('\n');
  const GEOCODE_HANDLERS = ['handleGeocodeRoute', 'handleReverseRoute', 'handleNormalizeAddressRoute'];
  for (const handler of GEOCODE_HANDLERS) {
    const start = handlersLines.findIndex((line) => line.includes(`export async function ${handler}(`));
    if (start === -1) {
      fail(
        'geocode-handler-missing',
        handlersFile,
        1,
        `Expected ${handler} in src/oda-handlers.ts — the Billable-unit coverage check cannot verify it`
      );
      continue;
    }
    // The handler's body: from its declaration to the next top-level export.
    const rest = handlersLines.slice(start + 1);
    const nextExport = rest.findIndex((line) => /^export\s/.test(line));
    const end = nextExport === -1 ? handlersLines.length : start + 1 + nextExport;
    const block = handlersLines.slice(start, end);
    const hit = block.findIndex((line) => BILLABLE_CALL_RE.test(line));
    if (hit !== -1) {
      fail(
        'geocode-route-billed',
        handlersFile,
        start + hit + 1,
        `${handler} must not call recordSuccessfulBillable — geocode routes are unbilled pending a pricing decision`
      );
    }
  }
}

// ── Rule: utcMonth is defined exactly once, in src/time.ts ───────────────────
// Shared UTC calendar helper (issue #85). Duplicating it re-contaminates billing locality,
// and importing it from the Durable Object module drags storage into a pure date formatter.
{
  const UTCMONTH_DEF_RE = /export function utcMonth\b/;
  const definers = [];
  for (const file of files) {
    const r = rel(file);
    if (!r.startsWith('src/')) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (UTCMONTH_DEF_RE.test(line)) definers.push(`${r}:${i + 1}`);
    });
  }
  if (definers.length !== 1 || !definers[0].startsWith('src/time.ts:')) {
    fail(
      'utc-month-definition',
      path.join(ROOT, 'src/time.ts'),
      1,
      `utcMonth must be defined exactly once, in src/time.ts (found: ${definers.join(', ') || 'none'})`
    );
  }
}

// ── Rule: src/billing.ts must not import the Durable Object module ───────────
{
  const billingFile = path.join(ROOT, 'src/billing.ts');
  const billingSrc = readFileSync(billingFile, 'utf8');
  if (/from\s+['"]\.\/api-key-usage-do['"]/.test(billingSrc)) {
    fail(
      'billing-do-import',
      billingFile,
      1,
      "src/billing.ts must not import './api-key-usage-do' — take utcMonth from src/time.ts (issue #85)"
    );
  }
}

if (violations.length) {
  console.error(`billing-invariants: ${violations.length} violation(s)\n`);
  for (const v of violations) {
    console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.detail}`);
  }
  console.error('\nSee docs/adr/0005-billing-invariants-gate.md');
  process.exit(1);
}

console.log('billing-invariants: ok (void-stripe-meter, key-status, price/allowance literals, demo-rate literal, billable call sites, shared utc-month)');
