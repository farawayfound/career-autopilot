#!/usr/bin/env node

/**
 * scripts/scan/scan-ats-full.mjs — Reverse ATS discovery scanner. Part of #230.
 *
 * Where scripts/scan/scan.mjs scans the companies you track in portals.yml, this script
 * inverts the direction: it walks public directories of companies per ATS
 * (Greenhouse, Lever, Ashby, Workday, iCIMS) and surfaces fresh postings that match
 * your portals.yml `title_filter` / `location_filter` — no manual company
 * curation needed.
 *
 * Optional `title_filter_full` in portals.yml overrides `title_filter` for
 * THIS scanner only, so the keywords tuned for scripts/scan/scan.mjs's curated company
 * list do not have to double as the filter for every public board. Absent,
 * `title_filter` is used exactly as before.
 *
 * Company directories come from the public job-board-aggregator dataset
 * (github.com/Feashliaa/job-board-aggregator), cached in data/cache/ for 24h.
 *
 * OPT-IN sources (never part of the default --ats set, so a long sweep does not
 * grow by itself) come from a second public dataset, stapply-ai/ats-scrapers
 * (MIT; CSV files of `name,slug,url`): workable, smartrecruiters, recruitee,
 * teamtailor, personio, bamboohr, breezy, rippling, gem, pinpoint and join.
 * `greenhouse_extra`, `lever_extra` and `ashby_extra` are the stapply slugs the
 * Feashliaa lists lack, so `--ats greenhouse,greenhouse_extra` is the union of
 * the two datasets with no board scanned twice. To opt in, name the sources:
 *   node scripts/scan/scan-ats-full.mjs --ats greenhouse,lever,ashby,workable,recruitee
 * On a discovery node, set `jobs.ats_full.ats` to that comma list. Six of the
 * eleven (smartrecruiters, recruitee, bamboohr, rippling, pinpoint, join) have
 * providers that emit no posting date, so they need --include-undated to
 * return anything; the run says so up front.
 *
 * Zero LLM tokens — pure HTTP + JSON, same providers/ modules as scripts/scan/scan.mjs.
 * Postings without a usable publish date are skipped: a reverse scan is only
 * useful for fresh postings, and stale results would flood the pipeline.
 *
 * Usage:
 *   node scripts/scan/scan-ats-full.mjs                      # scan all ATS directories, last 3 days
 *   node scripts/scan/scan-ats-full.mjs --since 7            # postings from the last 7 days
 *   node scripts/scan/scan-ats-full.mjs --ats greenhouse,workday  # subset of sources
 *   node scripts/scan/scan-ats-full.mjs --limit 200          # max companies per ATS (default: all)
 *   node scripts/scan/scan-ats-full.mjs --dry-run            # preview without writing files
 *   node scripts/scan/scan-ats-full.mjs --liveness           # Playwright-verify matches before writing
 *   node scripts/scan/scan-ats-full.mjs --include-blacklisted # audit: let data/blacklist.md matches through, annotated
 *   node scripts/scan/scan-ats-full.mjs --verbose            # log per-board fetch failures
 *   node scripts/scan/scan-ats-full.mjs --md-out <dir>       # also write a dated markdown digest to <dir>
 *   node scripts/scan/scan-ats-full.mjs --resume             # continue an interrupted sweep from its checkpoint
 *   node scripts/scan/scan-ats-full.mjs --pace greenhouse=0.5  # at most 0.5 requests a second to that source
 *   node scripts/scan/scan-ats-full.mjs --max-minutes 120    # stop starting boards after 120 minutes
 *   node scripts/scan/scan-ats-full.mjs --help               # print this usage block and exit
 *
 * PACING (opt-in). `--pace source=rps[,source=rps]` spaces the start of every
 * request to a source (detail and office requests too). A rate-limit answer
 * (429, or Greenhouse's 406) pauses that source for 60 s, doubling to 10 min,
 * and puts the board back at the end of the queue (twice at most). After six
 * pauses with no success between them the source is given up as "blocked".
 * A pace for `greenhouse` also covers `greenhouse_extra` (same host; likewise
 * lever and ashby). Sources are still walked one after another: to walk a slow
 * paced source beside the others, start one process per source.
 * A run with --pace or --max-minutes writes no checkpoint.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, unlinkSync } from 'fs';
import { createHash } from 'crypto';
import path from 'path';
import * as yaml from 'js-yaml';
import { renameSyncWithRetry } from '../../lib/tracker-utils.mjs';

import { makeHttpCtx, fetchJson, fetchText } from '../../providers/_http.mjs';
import { isResolverFailure, dnsPacingStats } from '../../providers/_dns-cache.mjs';
import greenhouse from '../../providers/greenhouse.mjs';
import lever from '../../providers/lever.mjs';
import ashby from '../../providers/ashby.mjs';
import workday from '../../providers/workday.mjs';
import icims from '../../providers/icims.mjs';
import workable from '../../providers/workable.mjs';
import smartrecruiters from '../../providers/smartrecruiters.mjs';
import recruitee from '../../providers/recruitee.mjs';
import teamtailor from '../../providers/teamtailor.mjs';
import personio from '../../providers/personio.mjs';
import bamboohr from '../../providers/bamboohr.mjs';
import breezy from '../../providers/breezy.mjs';
import rippling from '../../providers/rippling.mjs';
import gem from '../../providers/gem.mjs';
import pinpoint from '../../providers/pinpoint.mjs';
import joinCom from '../../providers/join.mjs';
import { buildTitleFilter, buildLocationFilter, buildContentFilter, matchedTitleKeywords, loadSeenUrls, normalizeUrlForDedup, appendToPipeline, appendToScanHistory, loadBlacklist, parseSinceDays } from './scan.mjs';
import { localToday } from '../../lib/local-today.mjs';
import { SEED_SOURCES, toPortalEntry } from '../../seeds/vc-portfolios.mjs';
import { normalizeCompany } from '../../lib/tracker-utils.mjs';
import { validateFlags } from '../../lib/cli-flags.mjs';
import { isMainModule } from '../../lib/is-main-module.mjs';
import { isRateLimitStatus } from '../../autopilot/lib/fetch-pacing.mjs';

// ── Config ──────────────────────────────────────────────────────────

const PORTALS_PATH = process.env.CAREER_OPS_PORTALS || 'portals.yml';
const PIPELINE_PATH = 'data/pipeline.md';
const CACHE_DIR = 'data/cache/ats-companies';
const CACHE_TTL_HOURS = 24;
// Tracks `main` deliberately: the dataset's value is freshness (new boards
// appear weekly), so pinning a commit would defeat the purpose. Integrity rests
// on two layers instead: SLUG_RE validates every entry against a safe charset
// before interpolation, and entryOnHost (below) re-parses each finished
// careers_url and drops anything that doesn't resolve to the ATS's own host —
// so a tampered dataset can at worst name boards that don't exist.
const DATASET_BASE = 'https://raw.githubusercontent.com/Feashliaa/job-board-aggregator/main/data';

// Default fan-out. Correct for sources whose boards each live on their OWN
// host — workday is {tenant}.{instance}.myworkdayjobs.com, so 20 in flight is
// 20 different servers and the resolver, not any one vendor, is the limit.
const CONCURRENCY = 20;

// Greenhouse, Lever and Ashby each serve their ENTIRE directory from a single
// hostname (boards-api.greenhouse.io, api.lever.co, api.ashbyhq.com), so the
// default is 20 sustained connections to ONE API across thousands of boards.
// That earns an HTTP throttle, and a throttled sweep loses live boards rather
// than failing loudly: two full sweeps an hour apart saw lever's unreachable
// count go 2,436 -> 4,100 and ashby's 683 -> 1,675, then recover to 2,525 / 684
// after a cooldown with no change to the dataset. The boards were never dead —
// they were refused, and the matches on them were silently missed.
const SINGLE_HOST_CONCURRENCY = 6;
// A refusing resolver fails every lookup in milliseconds, so a sweep that
// keeps going just feeds it (#2229). Stop after this many consecutive
// resolver-level failures — high enough that a handful of unlucky boards
// can't trip it, low enough to stop within seconds of a real outage.
const RESOLVER_FAILURE_LIMIT = 50;

// Crash insurance for multi-hour directory sweeps: progress + matches are
// checkpointed every CHECKPOINT_EVERY companies so --resume can continue a
// dead run (with its ORIGINAL date window) instead of restarting from zero.
const CHECKPOINT_PATH = 'data/cache/ats-full-checkpoint.json';
const CHECKPOINT_EVERY = 500;

export function loadCheckpoint(file = CHECKPOINT_PATH) {
  if (!existsSync(file)) return null;
  try {
    const cp = JSON.parse(readFileSync(file, 'utf-8'));
    if (cp?.version !== 1) return null;
    // A version tag alone isn't enough: `current` is consumed unchecked below
    // (`entriesAll.slice(resumeAt)`), so a truncated or hand-edited record with
    // a missing/non-numeric resumeAt would silently rescan from zero and then
    // persist `startAt + resumeAt === NaN` into every later checkpoint — a state
    // no subsequent resume can recover from. Reject the malformed record instead.
    if (cp.current !== null && cp.current !== undefined && !validCheckpointCurrent(cp.current)) return null;
    return cp;
  } catch {
    return null;
  }
}

function validCheckpointCurrent(cur) {
  return typeof cur === 'object'
    && typeof cur.name === 'string'
    && Number.isInteger(cur.resumeAt) && cur.resumeAt >= 0
    && Number.isInteger(cur.datasetLen) && cur.datasetLen >= 0;
}

// A checkpoint written under different scan settings must not be resumed —
// silently mixing sources, caps, or undated policy would corrupt the run's
// semantics. --shuffle is never resumable: the sampled order isn't reproducible.
export function checkpointCompatible(cp, opts) {
  return Boolean(cp)
    && !opts.shuffle
    && JSON.stringify(cp.ats) === JSON.stringify(opts.ats)
    && (cp.limit ?? null) === (opts.limit === Infinity ? null : opts.limit)
    && cp.includeUndated === opts.includeUndated;
}

// Never throws: this runs from parallelEach's `finally`, so an escaping error
// (ENOSPC, EACCES, read-only volume) would reject the whole sweep and discard
// every in-memory match from a multi-hour run — the checkpoint killing the work
// it exists to protect. A failed write costs resumability, not the results.
function writeCheckpoint(cp) {
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    const tmp = `${CHECKPOINT_PATH}.tmp`;
    writeFileSync(tmp, JSON.stringify(cp), 'utf-8');
    renameSyncWithRetry(tmp, CHECKPOINT_PATH); // atomic: a crash mid-write can't corrupt the checkpoint; retries Windows contention
    return true;
  } catch (err) {
    console.error(`\n⚠ checkpoint write failed (${err.message}) — sweep continues, --resume unavailable`);
    return false;
  }
}

// Cheap content fingerprint of a source's company list. --resume relies on the
// dataset order being byte-for-byte reproducible; a same-length regeneration
// with different members would pass a bare length check and silently resume at
// the wrong offset (companies skipped or re-scanned). Hashing the list detects
// that drift so we can fail loudly instead.
export function datasetFingerprint(list) {
  return createHash('sha1').update(JSON.stringify(list)).digest('hex').slice(0, 16);
}

// Dataset entries are external input destined for URL interpolation — reject
// anything outside a conservative slug charset.
const SLUG_RE = /^[A-Za-z0-9._-]+$/;

// SSRF guard / defense in depth: confirm a constructed careers_url actually
// resolves to the expected ATS host before it reaches provider.fetch. Returns
// the synthetic entry, or null if the URL won't parse or the host isn't canonical.
export function entryOnHost(name, careersUrl, isCanonicalHost) {
  let hostname;
  try {
    ({ hostname } = new URL(careersUrl));
  } catch {
    return null;
  }
  return isCanonicalHost(hostname) ? { name, careers_url: careersUrl } : null;
}

// ── stapply CSV datasets (opt-in sources) ───────────────────────────
//
// github.com/stapply-ai/ats-scrapers (MIT) publishes one CSV per ATS under
// ats-companies/, header `name,slug,url`. Like DATASET_BASE it tracks `main` on
// purpose, and integrity rests on the same two layers: entryOnHost drops any
// URL that is not on the ATS's own host, and the provider's own detect() must
// still claim what is left, so a tampered file can at worst name boards that do
// not exist. The `url` column is used rather than rebuilding a URL from `slug`
// because the two disagree where it matters (ashby lower-cases the slug while
// the URL keeps the board's real case).
const STAPPLY_BASE = 'https://raw.githubusercontent.com/stapply-ai/ats-scrapers/main/ats-companies';
// The CSVs are 20 KB - 1.8 MB; this only stops a runaway response.
const MAX_CSV_CHARS = 30_000_000;
const MAX_CSV_FIELD_CHARS = 2048;

/**
 * RFC 4180 CSV → rows of fields. Handles quoted fields (a name such as
 * `"HX5, LLC"` carries a comma), doubled quotes, CRLF or LF, newlines inside
 * quotes, and a UTF-8 BOM. A quote in the middle of an unquoted field is
 * literal. Blank lines are skipped. Exported for unit tests.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const src = typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : String(text ?? '');
  /** @type {string[][]} */
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); if (row.length > 1 || row[0] !== '') rows.push(row); row = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      quoted = true;
    } else if (c === ',') {
      endField();
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      endRow();
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length > 0) endRow();
  return rows;
}

/**
 * A stapply company CSV → `{name, slug, url}` items. Columns are found by
 * header name, so the legacy files with no `slug` column (keka: `name,url`)
 * still load; a file with neither `slug` nor `url` is not a company list and
 * throws (an HTML error page parses as one-column "rows"). Rows with no slug and
 * no url, with an oversized field, or repeating an earlier url/slug are skipped.
 * Exported for unit tests.
 * @param {string} text
 * @returns {Array<{name: string, slug: string, url: string}>}
 */
export function parseCompanyCsv(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0].map(h => h.trim().toLowerCase());
  const col = { name: header.indexOf('name'), slug: header.indexOf('slug'), url: header.indexOf('url') };
  if (col.slug === -1 && col.url === -1) {
    throw new Error(`company CSV has no "slug" or "url" column (header: ${header.slice(0, 6).join(',').slice(0, 120)})`);
  }
  const seen = new Set();
  const items = [];
  for (const r of rows.slice(1)) {
    const get = (k) => (col[k] >= 0 && typeof r[col[k]] === 'string' ? r[col[k]].trim() : '');
    const item = { name: get('name'), slug: get('slug'), url: get('url') };
    if (!item.slug && !item.url) continue;
    if ([item.name, item.slug, item.url].some(v => v.length > MAX_CSV_FIELD_CHARS)) continue;
    const key = (item.url || item.slug).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

// The dataset's company name becomes the synthetic entry's `name`, which some
// providers use as the posting's company — so it is text from an external
// file, trimmed of control characters and the `|` the pipeline grammar uses.
function cleanCompanyName(s) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\|/g, '/').replace(/\s+/g, ' ').trim().slice(0, 100);
}

/**
 * A CSV item → the synthetic PortalEntry its ATS provider can fetch, or null.
 * The URL must be https, on the ATS's own host (`isCanonicalHost`), and still
 * claimed by the provider's own detect(): the same test a hand-written
 * `tracked_companies` entry would face. Exported for unit tests.
 * @param {{name?: string, slug?: string, url?: string}} item
 * @param {{detect?: (entry: any) => unknown}} provider
 * @param {(hostname: string) => boolean} isCanonicalHost
 */
export function csvToEntry(item, provider, isCanonicalHost) {
  if (!item || typeof item.url !== 'string') return null;
  let parsed;
  try { parsed = new URL(item.url); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  const name = cleanCompanyName(item.name) || cleanCompanyName(item.slug) || cleanCompanyName(parsed.hostname);
  const entry = entryOnHost(name, item.url, isCanonicalHost);
  if (!entry) return null;
  try { return provider.detect?.(entry) ? entry : null; } catch { return null; }
}

// SOURCES entry for one stapply CSV. `single` = the whole directory sits behind
// one API host (see SINGLE_HOST_CONCURRENCY); `undated` = the provider emits no
// posting date, which the reverse scan drops unless --include-undated.
function csvSource({ provider, file, isHost, single = false, undated = false }) {
  return {
    provider,
    ...(single ? { concurrency: SINGLE_HOST_CONCURRENCY } : {}),
    ...(undated ? { undatedPostings: true } : {}),
    dataset: `${STAPPLY_BASE}/${file}`,
    toEntry: (item) => csvToEntry(item, provider, isHost),
  };
}

// The slug a CSV item is known by, lower-cased — the key the "_extra" sources
// use to tell which boards the Feashliaa list already has.
function companyKey(item) {
  if (typeof item === 'string') return item.toLowerCase();
  if (item?.slug) return String(item.slug).toLowerCase();
  try {
    return (new URL(item?.url).pathname.split('/').filter(Boolean)[0] ?? '').toLowerCase();
  } catch {
    return '';
  }
}

/**
 * `list` minus every company `baseList` already has (matched on lower-cased
 * slug), order preserved. Pure; exported for unit tests.
 * @param {Array<string|{slug?: string, url?: string}>} list
 * @param {Array<string|{slug?: string, url?: string}>} baseList
 */
export function subtractCompanies(list, baseList) {
  const known = new Set(baseList.map(companyKey));
  return list.filter(item => {
    const key = companyKey(item);
    return key !== '' && !known.has(key);
  });
}

// Each source: the provider module that does the fetching, plus how to turn a
// dataset entry into a synthetic PortalEntry the provider can detect/fetch.
export const SOURCES = {
  greenhouse: {
    provider: greenhouse,
    // Whole directory behind one host — see SINGLE_HOST_CONCURRENCY.
    concurrency: SINGLE_HOST_CONCURRENCY,
    dataset: `${DATASET_BASE}/greenhouse_companies.json`,
    toEntry: (slug) => SLUG_RE.test(String(slug))
      ? entryOnHost(String(slug), `https://job-boards.greenhouse.io/${slug}`, h => h === 'job-boards.greenhouse.io')
      : null,
  },
  lever: {
    provider: lever,
    // Whole directory behind one host — see SINGLE_HOST_CONCURRENCY.
    concurrency: SINGLE_HOST_CONCURRENCY,
    dataset: `${DATASET_BASE}/lever_companies.json`,
    toEntry: (slug) => SLUG_RE.test(String(slug))
      ? entryOnHost(String(slug), `https://jobs.lever.co/${slug}`, h => h === 'jobs.lever.co')
      : null,
  },
  ashby: {
    provider: ashby,
    // Whole directory behind one host — see SINGLE_HOST_CONCURRENCY.
    concurrency: SINGLE_HOST_CONCURRENCY,
    dataset: `${DATASET_BASE}/ashby_companies.json`,
    toEntry: (slug) => SLUG_RE.test(String(slug))
      ? entryOnHost(String(slug), `https://jobs.ashbyhq.com/${slug}`, h => h === 'jobs.ashbyhq.com')
      : null,
  },
  workday: {
    provider: workday,
    dataset: `${DATASET_BASE}/workday_companies.json`,
    // Dataset entries are "tenant|instance|site" triples.
    toEntry: (line) => {
      const [tenant, instance, site] = String(line).split('|');
      if (![tenant, instance, site].every(p => p && SLUG_RE.test(p))) return null;
      return entryOnHost(
        tenant,
        `https://${tenant}.${instance}.myworkdayjobs.com/${site}`,
        h => h === `${tenant}.${instance}.myworkdayjobs.com` && h.endsWith('.myworkdayjobs.com'),
      );
    },
  },
  icims: {
    provider: icims,
    dataset: `${DATASET_BASE}/icims_companies.json`,
    toEntry: (slug) => SLUG_RE.test(String(slug))
      ? entryOnHost(String(slug), `https://careers-${slug}.icims.com/jobs/search?ss=1&in_iframe=1`, h => h === `careers-${String(slug).toLowerCase()}.icims.com`)
      : null,
  },

  // ── OPT-IN sources: stapply CSV datasets (see DEFAULT_ATS below) ─────
  // workable / smartrecruiters / rippling / gem / join serve every tenant from
  // one API host, so they share SINGLE_HOST_CONCURRENCY; the rest are one host
  // per tenant (<slug>.recruitee.com, …) and use the default fan-out.
  workable: csvSource({ provider: workable, file: 'workable.csv', single: true, isHost: h => h === 'apply.workable.com' }),
  smartrecruiters: csvSource({ provider: smartrecruiters, file: 'smartrecruiters.csv', single: true, undated: true, isHost: h => h === 'careers.smartrecruiters.com' || h === 'jobs.smartrecruiters.com' }),
  recruitee: csvSource({ provider: recruitee, file: 'recruitee.csv', undated: true, isHost: h => /^[a-z0-9][a-z0-9-]*\.recruitee\.com$/.test(h) }),
  teamtailor: csvSource({ provider: teamtailor, file: 'teamtailor.csv', isHost: h => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.teamtailor\.com$/.test(h) }),
  personio: csvSource({ provider: personio, file: 'personio.csv', isHost: h => /^[a-z0-9][a-z0-9-]*\.jobs\.personio\.(?:de|com)$/.test(h) }),
  bamboohr: csvSource({ provider: bamboohr, file: 'bamboohr.csv', undated: true, isHost: h => /^[a-z0-9][a-z0-9-]*\.bamboohr\.com$/.test(h) }),
  breezy: csvSource({ provider: breezy, file: 'breezy.csv', isHost: h => /^[a-z0-9][a-z0-9-]*\.breezy\.hr$/.test(h) }),
  rippling: csvSource({ provider: rippling, file: 'rippling.csv', single: true, undated: true, isHost: h => h === 'ats.rippling.com' }),
  gem: csvSource({ provider: gem, file: 'gem.csv', single: true, isHost: h => h === 'jobs.gem.com' }),
  pinpoint: csvSource({ provider: pinpoint, file: 'pinpoint.csv', undated: true, isHost: h => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.pinpointhq\.com$/.test(h) }),
  // The dataset file is join_com.csv; the provider and the --ats name are `join`.
  join: csvSource({ provider: joinCom, file: 'join_com.csv', single: true, undated: true, isHost: h => h === 'join.com' }),
};

// The union with the Feashliaa lists: for greenhouse, lever and ashby, stapply
// names boards that list lacks (measured 2026-10-15: 1,535 / 463 / 1,157). Each
// `<ats>_extra` holds ONLY those, so `--ats greenhouse,greenhouse_extra` covers
// both datasets and scans no board twice. They are opt-in like the rest, and
// `exclude` names the source whose list is subtracted (its dataset is loaded
// through the same cache, so selecting both costs one download).
const EXTRA_HOSTS = {
  greenhouse: h => h === 'job-boards.greenhouse.io',
  lever: h => h === 'jobs.lever.co',
  ashby: h => h === 'jobs.ashbyhq.com',
};
for (const [base, isHost] of Object.entries(EXTRA_HOSTS)) {
  const csv = csvSource({ provider: SOURCES[base].provider, file: `${base}.csv`, single: true, isHost });
  SOURCES[`${base}_extra`] = {
    ...csv,
    // The base sources only ever interpolate a slug-charset board id; a CSV row
    // whose board id has a space or `%20` (a display name scraped as a slug)
    // gets the same rule rather than being sent to the vendor's API.
    toEntry: (item) => {
      let board = '';
      try { board = new URL(item?.url).pathname.split('/').filter(Boolean)[0] ?? ''; } catch { /* not a URL */ }
      return SLUG_RE.test(board) ? csv.toEntry(item) : null;
    },
    exclude: base,
  };
}

// What --ats means when it is not given: the original five Feashliaa-backed
// sources. Every other key in SOURCES is opt-in, so adding a dataset never
// makes an existing multi-hour sweep longer without anyone asking.
export const DEFAULT_ATS = ['greenhouse', 'lever', 'ashby', 'workday', 'icims'];

// ── CLI args ────────────────────────────────────────────────────────

const KNOWN_FLAGS = [
  '--since', '--limit', '--ats', '--seeds', '--dry-run', '--liveness',
  '--verbose', '--md-out', '--json', '--include-undated', '--include-blacklisted',
  '--shuffle', '--resume', '--pace', '--max-minutes', '--help', '-h',
];

// Flags that consume the next argv token as a value (space-separated form —
// the `--flag=value` form is self-contained and never needs this).
const VALUE_FLAGS = ['--since', '--limit', '--ats', '--seeds', '--md-out', '--pace', '--max-minutes'];

const USAGE = `Usage:
  node scripts/scan/scan-ats-full.mjs                      # scan all ATS directories, last 3 days
  node scripts/scan/scan-ats-full.mjs --since 7            # postings from the last 7 days
  node scripts/scan/scan-ats-full.mjs --ats greenhouse,workday  # subset of sources
  node scripts/scan/scan-ats-full.mjs --ats greenhouse,greenhouse_extra,workable  # add opt-in sources
  node scripts/scan/scan-ats-full.mjs --limit 200          # max companies per ATS (default: all)
  node scripts/scan/scan-ats-full.mjs --dry-run            # preview without writing files
  node scripts/scan/scan-ats-full.mjs --liveness           # Playwright-verify matches before writing
  node scripts/scan/scan-ats-full.mjs --include-blacklisted # audit: let data/blacklist.md matches through, annotated
  node scripts/scan/scan-ats-full.mjs --verbose            # log per-board fetch failures
  node scripts/scan/scan-ats-full.mjs --md-out <dir>       # also write a dated markdown digest to <dir>
  node scripts/scan/scan-ats-full.mjs --resume             # continue an interrupted sweep from its checkpoint
  node scripts/scan/scan-ats-full.mjs --pace greenhouse=0.5  # at most 0.5 requests a second to that source
  node scripts/scan/scan-ats-full.mjs --max-minutes 120    # stop starting boards after 120 minutes
  node scripts/scan/scan-ats-full.mjs --help               # print this usage block and exit

Default --ats: ${DEFAULT_ATS.join(',')}
Opt-in via --ats: ${Object.keys(SOURCES).filter(k => !DEFAULT_ATS.includes(k)).join(',')}`;

function parseArgs(argv) {
  const args = argv.slice(2);

  // Shared with scripts/insights/reply-watch.mjs/dedup-tracker.mjs/scan.mjs via
  // lib/cli-flags.mjs (#2775). This also fixes a latent ordering bug this
  // script had before the pattern was consolidated: the unrecognized-flag
  // check now runs BEFORE --help, so `--help --bogus` still errors instead
  // of exiting 0 having never looked at `--bogus` (the same ordering
  // CodeRabbit flagged on #2745/#2746).
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS });

  const valueOf = (flag) => {
    const idx = args.indexOf(flag);
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) return args[idx + 1];
    const kv = args.find(a => a.startsWith(flag + '='));
    return kv ? kv.split('=').slice(1).join('=') : null;
  };
  // Validated by the SAME parser scripts/scan/scan.mjs uses, so one flag name cannot mean
  // two different things (#2498). `Number(...) || 3` silently swallowed every
  // malformed operand: `--since abc` and `--since 0` became 3 while the user
  // believed they had scanned the window they typed; `--since -5` put the
  // cutoff in the FUTURE so nothing was ever eligible, which reads exactly like
  // "no new postings"; `--since 1e400` became Infinity → an -Infinity cutoff,
  // i.e. no window at all. Only the DEFAULT stays local: absent --since means
  // 3 days here, where scripts/scan/scan.mjs means no bound.
  const sinceArg = parseSinceDays(args);
  if (sinceArg.error) {
    console.error(`Error: ${sinceArg.error}`);
    process.exit(1);
  }
  const sinceDays = sinceArg.days ?? 3;
  const limit = Number(valueOf('--limit')) || Infinity;
  const atsArg = valueOf('--ats');
  // --seeds: optional comma-separated VC portfolio sources (e.g. yc,a16z).
  // When set, the seed companies are fetched and probed via the ATS providers
  // instead of (or in addition to) the regular ATS directory walk.
  const seedsArg = valueOf('--seeds');
  const seeds = seedsArg
    ? seedsArg.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const unknownSeeds = seeds.filter(s => !SEED_SOURCES[s]);
  if (unknownSeeds.length) {
    console.error(`Error: unknown seed source(s): ${unknownSeeds.join(', ')}. Valid: ${Object.keys(SEED_SOURCES).join(', ')}`);
    process.exit(1);
  }
  // When --seeds is the only discovery flag (no --ats), default --ats to none
  // so we don't also walk the full ATS directories unintentionally.
  const ats = atsArg
    ? atsArg.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    : (seeds.length > 0 ? [] : DEFAULT_ATS);
  const unknown = ats.filter(a => !Object.hasOwn(SOURCES, a));
  if (unknown.length) {
    console.error(`Error: unknown ATS source(s): ${unknown.join(', ')}. Valid: ${Object.keys(SOURCES).join(', ')}`);
    process.exit(1);
  }
  const paceArg = parsePaceSpec(valueOf('--pace') ?? (args.some(a => a === '--pace' || a.startsWith('--pace=')) ? '' : null));
  if (paceArg.error) {
    console.error(`Error: ${paceArg.error}`);
    process.exit(1);
  }
  const maxArg = valueOf('--max-minutes');
  const maxMinutes = maxArg === null ? null : Number(maxArg);
  if (args.some(a => a === '--max-minutes' || a.startsWith('--max-minutes=')) && !(maxMinutes > 0 && Number.isFinite(maxMinutes))) {
    console.error('Error: --max-minutes needs a number of minutes above 0');
    process.exit(1);
  }
  if (args.includes('--resume') && (paceArg.pace.size || maxMinutes)) {
    console.error('Error: --resume cannot be used with --pace or --max-minutes (those runs write no checkpoint)');
    process.exit(1);
  }
  return {
    sinceDays,
    limit,
    ats,
    pace: paceArg.pace,
    maxMinutes,
    seeds,
    dryRun: args.includes('--dry-run'),
    liveness: args.includes('--liveness'),
    verbose: args.includes('--verbose'),
    mdOut: valueOf('--md-out'),
    json: args.includes('--json'),
    includeUndated: args.includes('--include-undated'),
    includeBlacklisted: args.includes('--include-blacklisted'),
    shuffle: args.includes('--shuffle'),
    resume: args.includes('--resume'),
  };
}

// ── Company list cache (24h TTL) ────────────────────────────────────

// A dataset is a JSON array (the Feashliaa lists) or a company CSV (stapply).
// A CSV is fetched as text with redirects refused and parsed into the shape the
// cache stores; one that yields no rows is a failed download, not an empty
// company list, so it is never cached over a good one.
export async function fetchDataset(url) {
  if (!/\.csv(?:$|\?)/i.test(url)) return fetchJson(url, { timeoutMs: 30_000 });
  const text = await fetchText(url, { timeoutMs: 60_000, redirect: 'error' });
  if (typeof text !== 'string' || text.length > MAX_CSV_CHARS) throw new Error('company CSV is empty or oversized');
  const items = parseCompanyCsv(text);
  if (items.length === 0) throw new Error('company CSV had no usable rows');
  return items;
}

// Returns { list, status } where status is:
//   'ok'    — fresh fetch, or a cache entry still within TTL
//   'stale' — network fetch failed; falling back to an expired cache
//   'empty' — no data at all (no cache, fetch failed/non-array)
// The status lets callers (and --json) distinguish a degraded scan from an empty one.
// `cacheDir` exists so a test can point the cache at a throwaway directory.
export async function loadCompanyList(name, url, { cacheDir = CACHE_DIR } = {}) {
  mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, `${name}.json`);
  if (existsSync(cacheFile)) {
    const ageHours = (Date.now() - statSync(cacheFile).mtimeMs) / 3_600_000;
    if (ageHours < CACHE_TTL_HOURS) {
      try { return { list: JSON.parse(readFileSync(cacheFile, 'utf-8')), status: 'ok' }; } catch { /* refetch below */ }
    }
  }
  try {
    const data = await fetchDataset(url);
    if (Array.isArray(data)) {
      writeFileSync(cacheFile, JSON.stringify(data), 'utf-8');
      return { list: data, status: 'ok' };
    }
  } catch (err) {
    console.error(`⚠️  ${name}: could not download company list — ${err.message}`);
  }
  // Stale cache beats nothing.
  if (existsSync(cacheFile)) {
    try { return { list: JSON.parse(readFileSync(cacheFile, 'utf-8')), status: 'stale' }; } catch { /* fall through */ }
  }
  return { list: [], status: 'empty' };
}

// Date gate for one posting in a reverse (fresh-first) scan:
//   'stale'   — dated, but older than the cutoff → always dropped
//   'undated' — no usable publish date → dropped by default, kept with --include-undated
//   'keep'    — dated and within the window
export function classifyPostingDate(job, cutoff) {
  if (job.postedAt && job.postedAt < cutoff) return 'stale';
  if (!job.postedAt) return 'undated';
  return 'keep';
}

// Apply the same user-owned do-not-apply gate as scripts/scan/scan.mjs to reverse-scan
// results. Absent/empty blacklist is a no-op. Default skips are counted and
// never silent; --include-blacklisted keeps matches but marks them for audit.
export function filterBlacklistedOffers(offers, blacklist, { includeBlacklisted = false } = {}) {
  if (!blacklist || blacklist.size === 0) {
    return { offers, filteredBlacklist: 0, annotatedBlacklisted: 0 };
  }

  const kept = [];
  let filteredBlacklist = 0;
  let annotatedBlacklisted = 0;

  for (const offer of offers) {
    const entry = blacklist.get(normalizeCompany(offer.company || ''));
    if (!entry) {
      kept.push(offer);
      continue;
    }

    if (!includeBlacklisted) {
      filteredBlacklist++;
      continue;
    }

    annotatedBlacklisted++;
    const label = `blacklisted${entry.reason ? `: ${entry.reason}` : ''}`;
    kept.push({
      ...offer,
      blacklisted: true,
      note: typeof offer.note === 'string' && offer.note.trim()
        ? `${label} — ${offer.note}`
        : label,
    });
  }

  return { offers: kept, filteredBlacklist, annotatedBlacklisted };
}

// `title_filter` is written for scripts/scan/scan.mjs, whose corpus is the curated
// tracked_companies list. That corpus is what makes a broad keyword safe:
// "Backend" at a company you already vetted is a real lead, and dropping it
// costs real roles — so tightening the shared key to protect this sweep is a
// regression for the scanner that actually produces applications.
//
// This sweep removes the corpus and leaves the same keywords carrying the
// whole burden against every public board. Broad keywords then match on a
// scale they were never chosen for, and ordinary English words land as
// unrelated product names: one 38,854-board sweep wrote 426 postings, of
// which 142 passed on "Backend" alone and the rest on Fuel Associate,
// Traffic Anchor, ICP Mass Spec, Principal Mechanical Canister Eng. Across
// 194 distinct companies, one matched a crypto name — a gas-station chain.
//
// Optional `title_filter_full` lets one portals.yml carry a strict profile
// for this sweep and a broad one for scripts/scan/scan.mjs. Absent — the default — this
// returns `title_filter` and behaviour is byte-identical to before.
export function resolveTitleFilterConfig(config) {
  return config?.title_filter_full ?? config?.title_filter;
}

// Title/location/content filter chain for one posting, used by runSeedScan().
// The main ATS-directory loop below inlines the same three checks (it tracks
// a droppedContent counter per stage for the run summary), but this shared,
// pure, exported helper keeps the content_filter.by_title_keyword wiring
// (#1846) unit-testable without mocking providers or duplicating the rule
// order in two places for the caller that doesn't need per-stage counts.
export function passesFilters(job, { titleFilter, locationFilter, contentFilter, titleFilterConfig }) {
  if (!titleFilter(job.title)) return false;
  // job.url is passed so the location filter can fall back to the URL's own
  // location segment when the provider reports a rolled-up "N Locations" string;
  // job.title so a title-stated remote role survives a city-only location.
  if (!locationFilter(job.location, job.url, job.title)) return false;
  if (contentFilter && !contentFilter(job.description, matchedTitleKeywords(job.title, titleFilterConfig))) return false;
  return true;
}

// Cap-aware company sampling. Default: the dataset's natural (alphabetical)
// prefix. With --shuffle: a random sample of `limit` companies, so a capped
// scan isn't always biased to the same alphabetical-first slice. Pure; returns
// a new array and never mutates `list`.
export function sampleCompanies(list, limit, shuffle = false) {
  if (!shuffle || limit >= list.length) return list.slice(0, limit);
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, limit);
}

// ── VC portfolio seed scan ──────────────────────────────────────────

// ATS providers that can auto-detect from a careers_url, in probe order.
// Workday is excluded: its URL format requires a tenant|instance|site triple
// that can't be derived from a portfolio slug alone.
const SEED_PROVIDERS = [greenhouse, lever, ashby];

/**
 * Scan a VC portfolio seed source and return matching job offers.
 * Companies are converted to PortalEntry shape, then each ATS provider's
 * detect() is tried in order (greenhouse → lever → ashby). The first hit
 * wins and its fetch() is called — identical to how portals.yml tracked
 * companies flow through scripts/scan/scan.mjs.
 *
 * @param {string}   seedId      Key from SEED_SOURCES (e.g. 'yc').
 * @param {object}   opts        Parsed CLI options.
 * @param {object}   ctx         HTTP context from makeHttpCtx().
 * @param {Set}      seenUrls    Shared dedup set (mutated in place).
 * @param {string}   label       Human-readable source label for logs.
 * @returns {Promise<object[]>}  New job offers (same shape as ATS scan offers).
 */
export async function runSeedScan(seedId, opts, ctx, seenUrls, label) {
  const source = SEED_SOURCES[seedId];
  if (!source) throw new Error(`runSeedScan: unknown seed "${seedId}"`);

  let companies;
  try {
    companies = await source.fetch();
  } catch (err) {
    console.error(`⚠️  ${seedId}: could not fetch portfolio — ${err.message}`);
    return [];
  }

  // Apply the --limit cap here too (by slug, consistent with sampleCompanies).
  const capped = opts.limit < companies.length
    ? (opts.shuffle
      ? (() => { const c = companies.slice(); for (let i = c.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [c[i], c[j]] = [c[j], c[i]]; } return c.slice(0, opts.limit); })()
      : companies.slice(0, opts.limit))
    : companies;

  const cutoff = Date.now() - opts.sinceDays * 86_400_000;
  const offers = [];
  let errors = 0;

  await parallelEach(capped, CONCURRENCY, async (company) => {
    const entry = toPortalEntry(company);
    if (!entry.careers_url) return;

    // Try each ATS provider's detect() — first hit wins.
    let provider = null;
    for (const p of SEED_PROVIDERS) {
      try {
        if (p.detect?.(entry)) { provider = p; break; }
      } catch { /* no-op */ }
    }
    if (!provider) return; // No ATS detected — skip silently (or log in --verbose).

    let jobs;
    try {
      jobs = await provider.fetch(entry, ctx);
    } catch (err) {
      errors++;
      if (opts.verbose) console.error(`  ✗ ${seedId}/${entry.name}: ${err.message}`);
      return;
    }

    const sourceName = `${seedId}-seed`;
    for (const job of jobs) {
      if (!job.url || !job.title) continue;
      const dateClass = classifyPostingDate(job, cutoff);
      if (dateClass === 'stale') continue;
      if (dateClass === 'undated' && !opts.includeUndated) continue;
      if (!passesFilters(job, {
        titleFilter: opts.titleFilter,
        locationFilter: opts.locationFilter,
        contentFilter: opts.contentFilter,
        titleFilterConfig: opts.titleFilterConfig,
      })) continue;
      const dedupUrl = normalizeUrlForDedup(job.url);
      if (seenUrls.has(dedupUrl)) continue;
      seenUrls.add(dedupUrl);
      offers.push({ ...job, source: sourceName, dateStatus: job.postedAt ? 'dated' : 'unknown' });
    }
  });

  return { offers, errors, total: capped.length };
}

// ── Parallel fetch with concurrency limit ───────────────────────────

// One company's whole fetch may not exceed this — even with per-request
// timeouts in _http.mjs, an unforeseen hang (DNS, a provider bug) must cost
// one company, not freeze a worker slot for the rest of a 12k-company sweep.
const COMPANY_TIMEOUT_MS = 5 * 60_000;

// `waited` (paced runs only) answers how long this work has sat in the pacer:
// that time is not the board's, so it extends the deadline instead of failing it.
export function withTimeout(promise, ms, label, waited = null) {
  let timer;
  let credited = 0;
  const timeout = new Promise((_, reject) => {
    const arm = (delay) => {
      timer = setTimeout(() => {
        const extra = waited ? waited() - credited : 0;
        if (extra > 0) { credited += extra; arm(extra); return; }
        reject(new Error(`${label}: timed out after ${Math.round(ms / 1000)}s`));
      }, delay);
    };
    arm(ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// ── Pacing (--pace) ─────────────────────────────────────────────────

export const PACE_PAUSE_MS = 60_000;
export const PACE_PAUSE_MAX_MS = 10 * 60_000;
export const PACE_MAX_PAUSES = 6;
export const PACE_MAX_REQUEUES = 2;

/** `source=rps[,source=rps]` → `{pace: Map}` or `{error}`. null/undefined = no pacing. */
export function parsePaceSpec(spec) {
  const pace = new Map();
  if (spec === null || spec === undefined) return { pace };
  for (const part of String(spec).split(',')) {
    const [name, value, ...rest] = part.split('=').map(s => s.trim());
    const rps = Number(value);
    if (rest.length || !Object.hasOwn(SOURCES, String(name).toLowerCase()) || !(rps > 0 && Number.isFinite(rps))) {
      return { pace: new Map(), error: `--pace needs source=requests_per_second[,source=...] with a known source, got "${String(spec).slice(0, 80)}"` };
    }
    pace.set(name.toLowerCase(), rps);
  }
  return { pace };
}

const stoppedError = () => Object.assign(new Error('scan stopped'), { code: 'SCAN_STOPPED' });

/**
 * One paced source. `wrap(ctx, board)` returns a ctx whose requests are spaced
 * by 1/rps and held through a pause. `expired` (the time limit) only ends a wait
 * that is a pause.
 */
export function createPacer({ rps, now = Date.now, sleep = (ms) => new Promise(r => setTimeout(r, ms)), expired = () => false }) {
  const gap = 1000 / rps;
  let nextAt = 0;
  let pauseUntil = 0;
  let pauses = 0;
  const pacer = {
    blocked: false,
    rateLimited: 0,
    // Wait out an open pause before a board is started (and its watchdog armed).
    async waitOpen() {
      for (let t = now(); t < pauseUntil && !pacer.blocked && !expired(); t = now()) {
        await sleep(Math.min(pauseUntil - t, 1000));
      }
    },
    wrap(ctx, board) {
      const paced = (fn) => (typeof fn !== 'function' ? fn : async (url, opts) => {
        for (;;) {
          if (pacer.blocked) throw stoppedError();
          const t = now();
          if (t < pauseUntil && expired()) throw stoppedError();
          const at = Math.max(pauseUntil, nextAt);
          if (at <= t) { nextAt = t + gap; break; }
          const step = Math.min(at - t, 1000);
          await sleep(step);
          board.waitedMs += step;
        }
        try {
          const res = await fn(url, opts);
          pauses = 0;
          return res;
        } catch (err) {
          if (isRateLimitStatus(String(url), err?.status)) {
            pacer.rateLimited++;
            board.limited = true;
            // Answers to requests sent before an open pause are the same pause.
            if (now() >= pauseUntil) {
              if (pauses >= PACE_MAX_PAUSES) pacer.blocked = true;
              else pauseUntil = now() + Math.min(PACE_PAUSE_MS * 2 ** pauses++, PACE_PAUSE_MAX_MS);
            }
          }
          throw err;
        }
      });
      return { ...ctx, fetchJson: paced(ctx.fetchJson), fetchText: paced(ctx.fetchText), fetchResponse: paced(ctx.fetchResponse) };
    },
  };
  return pacer;
}

/**
 * Walk one source's boards. Unpaced and with no `shouldStop` this is
 * parallelEach. A paced board that was rate limited goes back to the end of the
 * queue, at most PACE_MAX_REQUEUES times. Returns how many boards reached a
 * result (read, or failed for good).
 */
export async function walkBoards(entries, concurrency, run, { pacer = null, shouldStop = null, onError = () => {}, onItemDone = null } = {}) {
  const queue = pacer ? entries.slice() : entries;
  const requeued = new Map();
  let boards = 0;
  const stop = () => Boolean(shouldStop?.()) || Boolean(pacer?.blocked);
  await parallelEach(queue, concurrency, async (entry) => {
    const board = { limited: false, waitedMs: 0 };
    if (pacer) {
      await pacer.waitOpen();
      if (stop()) return;
    }
    try {
      await run(entry, board);
      boards++;
    } catch (err) {
      if (err?.code === 'SCAN_STOPPED') return;
      const times = requeued.get(entry) ?? 0;
      if (pacer && board.limited && times < PACE_MAX_REQUEUES && !pacer.blocked) {
        requeued.set(entry, times + 1);
        queue.push(entry);
        return;
      }
      boards++;
      onError(entry, err);
    }
  }, onItemDone, stop);
  return boards;
}

export async function parallelEach(items, limit, fn, onItemDone = null, shouldStop = null) {
  let next = 0;
  let done = 0;
  const inFlight = new Set();
  async function worker() {
    while (next < items.length) {
      // Checked before claiming an index, so a stopped run leaves `next` where
      // the unclaimed work starts and onItemDone's resumeAt stays truthful.
      if (shouldStop && shouldStop()) return;
      const idx = next++;
      inFlight.add(idx);
      try {
        await fn(items[idx], idx);
      } finally {
        inFlight.delete(idx);
        done++;
        // Lowest not-yet-finished index: everything below it is complete, so
        // a resumed run can restart exactly here without skipping work.
        const resumeAt = inFlight.size ? Math.min(...inFlight) : next;
        if (onItemDone) onItemDone({ done, resumeAt });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

// ── Liveness verification (reuses lib/liveness-browser.mjs) ────────────

async function filterLive(offers) {
  let chromium, checkUrlLiveness, newLivenessPage;
  try {
    ({ chromium } = await import('playwright'));
    ({ checkUrlLiveness, newLivenessPage } = await import('../../lib/liveness-browser.mjs'));
  } catch (err) {
    throw new Error(
      `--liveness requires Playwright with Chromium (run "npx playwright install chromium"): ${err.message}`,
      { cause: err },
    );
  }
  console.error(`\nVerifying liveness of ${offers.length} match(es) with Playwright (sequential)...`);
  const browser = await chromium.launch({ headless: true });
  const live = [];
  try {
    const page = await newLivenessPage(browser);
    // Sequential — project rule: never Playwright in parallel
    for (const offer of offers) {
      const { result, reason } = await checkUrlLiveness(page, offer.url);
      const icon = result === 'active' ? '✅' : result === 'expired' ? '❌' : '⚠️';
      console.error(`  ${icon} ${result.padEnd(9)} ${offer.company} | ${offer.title}${result === 'expired' ? ` (${reason})` : ''}`);
      if (result !== 'expired') live.push(offer); // keep 'uncertain' — transient errors retry next scan
    }
  } finally {
    await browser.close();
  }
  console.error(`  → ${live.length}/${offers.length} passed liveness`);
  return live;
}

// ── Main ────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv);
  let checkpoint = null;
  // A paced or time-boxed walk has no stable resume point, so it neither
  // writes a checkpoint nor removes one another run left.
  const useCheckpoint = !opts.dryRun && !opts.pace.size && !opts.maxMinutes;
  const deadline = opts.maxMinutes ? Date.now() + opts.maxMinutes * 60_000 : Infinity;
  const expired = () => Date.now() >= deadline;
  const pacers = new Map();
  const pacerFor = (name) => {
    const base = name.replace(/_extra$/, '');
    const key = opts.pace.has(name) ? name : base;
    if (!opts.pace.has(key)) return null;
    if (!pacers.has(key)) pacers.set(key, createPacer({ rps: opts.pace.get(key), expired }));
    return pacers.get(key);
  };
  const bySource = {};
  if (opts.resume) {
    const cp = loadCheckpoint();
    if (!cp) {
      console.error(`Error: --resume passed but no checkpoint found at ${CHECKPOINT_PATH}.`);
      process.exit(1);
    }
    if (!checkpointCompatible(cp, opts)) {
      console.error('Error: checkpoint was written with different settings (--ats/--limit/--include-undated, or --shuffle is set) — rerun with the original flags, or delete the checkpoint to start fresh.');
      process.exit(1);
    }
    checkpoint = cp;
  } else if (loadCheckpoint() && useCheckpoint) {
    console.error(`⚠️  Unfinished sweep checkpoint found at ${CHECKPOINT_PATH} — pass --resume to continue it; this fresh run will overwrite it.`);
  }
  // Resume reuses the ORIGINAL cutoff so the date window stays consistent
  // across the interruption instead of silently sliding forward.
  const cutoff = checkpoint ? checkpoint.cutoffMs : Date.now() - opts.sinceDays * 86_400_000;
  // In --json mode, stdout is reserved for the single machine-readable result,
  // so every human-facing line goes to stderr instead.
  const log = opts.json ? (...a) => console.error(...a) : (...a) => console.log(...a);
  const progress = (s) => { if (!opts.json) process.stdout.write(s); };

  if (!existsSync(PORTALS_PATH)) {
    console.error('Error: portals.yml not found. Run onboarding first — the reverse scan reuses its title_filter/location_filter.');
    process.exit(1);
  }
  const config = yaml.load(readFileSync(PORTALS_PATH, 'utf-8'));
  const fullTitleFilterConfig = resolveTitleFilterConfig(config);
  const titleFilter = buildTitleFilter(fullTitleFilterConfig);
  const locationFilter = buildLocationFilter(config?.location_filter);
  // Same content_filter (incl. by_title_keyword scoping) scripts/scan/scan.mjs applies —
  // see #1846. Built once here from the same portals.yml config.
  const contentFilter = buildContentFilter(config?.content_filter);
  if (!fullTitleFilterConfig?.positive?.length) {
    const key = config?.title_filter_full ? 'title_filter_full' : 'title_filter';
    console.error(`⚠️  portals.yml has no ${key}.positive — every fresh posting on every board will match. Consider adding keywords.`);
  }
  // Attach filters to opts so runSeedScan can use them without extra parameters.
  opts.titleFilter = titleFilter;
  opts.locationFilter = locationFilter;
  opts.contentFilter = contentFilter;
  // Raw title_filter config, needed by matchedTitleKeywords() to scope
  // content_filter.by_title_keyword the same way scripts/scan/scan.mjs does.
  opts.titleFilterConfig = fullTitleFilterConfig;

  const atsSummary = opts.ats.length ? `ats: ${opts.ats.join(', ')}` : '';
  const seedsSummary = opts.seeds.length ? `seeds: ${opts.seeds.join(', ')}` : '';
  const sourcesSummary = [atsSummary, seedsSummary].filter(Boolean).join(' | ');
  log(`Reverse ATS scan — ${sourcesSummary} | since ${opts.sinceDays}d${opts.limit < Infinity ? ` | limit ${opts.limit}/ats` : ''}${opts.shuffle ? ' | shuffled' : ''}${opts.includeUndated ? ' | +undated' : ''}${opts.liveness ? ' | liveness' : ''}${opts.dryRun ? ' | DRY RUN' : ''}`);

  const { seen: seenUrls } = loadSeenUrls();
  const blacklist = loadBlacklist();
  // sinceMs and includeUndated let providers (currently only workday.mjs)
  // stop paginating a tenant early instead of always walking to max_pages:
  // sinceMs once postings are confidently past the --since window, and
  // includeUndated (when false) for a tenant that exposes no postedOn at
  // all, since its postings would all be dropped as undated below anyway.
  //
  // syntheticEntries states what this scanner's entries ARE: built from the
  // external ATS dataset, not read from portals.yml tracked_companies.
  // workday.mjs picks its cap-hit warning from it — there is no portal entry
  // here for the user to edit, so "raise max_pages on this entry" would be
  // inactionable. It used to infer that from sinceMs being set, which stopped
  // being true once #2418 taught scripts/scan/scan.mjs --since to set it too (#2495).
  const ctx = { ...makeHttpCtx(), sinceMs: cutoff, includeUndated: opts.includeUndated, syntheticEntries: true };
  // The LOCAL calendar day, not the UTC one. This value lands in
  // scan-history.tsv's first_seen, which shouldDedupScanHistoryRow measures the
  // recheck window against using the local day (#3070). Stamping it in UTC put
  // the two sides of that comparison on different clocks.
  const date = localToday();

  // Same defensive default as completedSources/counters below: a version-1
  // checkpoint that lost its offers array would otherwise set this to undefined
  // and throw on the next line, instead of degrading to an empty resume.
  const newOffers = checkpoint?.offers || [];
  // Checkpointed matches were already deduped once — without re-seeding, a
  // resumed run re-scanning the in-flight overlap would duplicate them.
  for (const o of newOffers) seenUrls.add(normalizeUrlForDedup(o.url));
  const completedSources = new Set(checkpoint?.completedSources || []);
  const cc = checkpoint?.counters || {};
  let totalCompaniesScanned = cc.totalCompaniesScanned || 0;
  let totalCompaniesAvailable = 0;
  let totalErrors = cc.totalErrors || 0;
  let droppedNoDate = cc.droppedNoDate || 0;
  let droppedContent = cc.droppedContent || 0;
  let capHit = false;
  // Aggregated from providers/workday.mjs's jobs.workdayNoDateSkip tag — see
  // there for why this is a counter instead of a per-company console.error
  // (thousands of tenants hit this on a full directory scan; one line each
  // would just be the same message repeated thousands of times).
  let noDateSkipCompanies = cc.noDateSkipCompanies || 0;
  let noDateSkipJobs = cc.noDateSkipJobs || 0;
  // Boards that hit a provider's hard page cap (icims). Unlike a Workday
  // truncation this isn't a network hiccup, so a sequential retry would just
  // re-hit the cap — it's reported, not retried, so capped coverage is visible
  // instead of passing for a fully-walked board.
  let cappedBoards = cc.cappedBoards || 0;
  const datasetStatus = {};

  const snapshotCounters = () => ({
    totalCompaniesScanned, totalErrors, droppedNoDate, droppedContent,
    noDateSkipCompanies, noDateSkipJobs, cappedBoards,
  });
  const checkpointBase = () => ({
    version: 1,
    cutoffMs: cutoff,
    ats: opts.ats,
    limit: opts.limit === Infinity ? null : opts.limit,
    includeUndated: opts.includeUndated,
    completedSources: [...completedSources],
    offers: newOffers,
    savedAt: new Date().toISOString(),
  });

  // Per-job filter chain, shared by the parallel sweep, the truncation retry
  // pass (workday), and date enrichment (icims). Closure over the filters and
  // counters so both passes update the same run totals.
  const processJobs = async (jobs, sourceName, provider, boardCtx = ctx) => {
    for (const job of jobs) {
      if (!job.url || !job.title) continue;
      // Confirmed-stale postings are always dropped. Undated postings are
      // dropped by default (a reverse scan targets *fresh* roles) but
      // COUNTED so callers see the gap; --include-undated keeps them, marked.
      let dateClass = classifyPostingDate(job, cutoff);
      if (dateClass === 'stale') continue;
      // Providers whose list pages carry no date (icims) get one shot at dating
      // the posting from its detail page — but only after the cheap title and
      // location filters pass, so a 10k-tenant sweep never pays a detail-page
      // request for noise. The same (location, url) pair as the real filter
      // below: a stricter gate here would deny enrichment to jobs the final
      // check would have kept.
      //
      // Deliberately OUTSIDE the includeUndated branch. Gating enrichment on
      // !includeUndated meant --include-undated left every icims posting
      // undated, and since classifyPostingDate can never call an undated
      // posting stale, --since was silently ignored for the entire source.
      // Enrich first, then let the undated policy decide.
      if (dateClass === 'undated' && provider.enrichDate
          && titleFilter(job.title) && locationFilter(job.location, job.url, job.title)) {
        try { await provider.enrichDate(job, boardCtx); } catch { /* stays undated */ }
        dateClass = classifyPostingDate(job, cutoff);
      }
      if (dateClass === 'stale') continue;
      if (dateClass === 'undated' && !opts.includeUndated) { droppedNoDate++; continue; }
      if (!titleFilter(job.title)) continue;
      // job.url is passed so the location filter can fall back to the URL's own
      // location segment when the provider reports a rolled-up "N Locations" string;
      // job.title so a title-stated remote role survives a city-only location.
      if (!locationFilter(job.location, job.url, job.title)) continue;
      if (!contentFilter(job.description, matchedTitleKeywords(job.title, fullTitleFilterConfig))) { droppedContent++; continue; }
      const dedupUrl = normalizeUrlForDedup(job.url);
      if (seenUrls.has(dedupUrl)) continue;
      seenUrls.add(dedupUrl); // intra-scan dedup
      newOffers.push({ ...job, source: `${sourceName}-full`, dateStatus: job.postedAt ? 'dated' : 'unknown' });
    }
  };

  // Run-level, because resolverOutage below is per-source and long out of
  // scope by the time the checkpoint's fate is decided at the end of main().
  let stoppedByOutage = false;

  for (const name of opts.ats) {
    const source = SOURCES[name];
    // Stats are accumulated BEFORE the completed-source skip: on --resume a
    // source finished before the checkpoint was written still contributed its
    // companies to the sweep, so it must still count toward the availability /
    // cap figures the final report and --json output show.
    let { list, status } = await loadCompanyList(name, source.dataset);
    if (source.exclude) {
      // An "_extra" source: keep only what the base source's list does not have.
      // Same cache entry the base source uses, so selecting both downloads once.
      const base = await loadCompanyList(source.exclude, SOURCES[source.exclude].dataset);
      list = subtractCompanies(list, base.list);
      // A base list that could not be loaded means nothing was subtracted, so
      // boards the base source also scans may repeat: report the degraded run.
      if (status === 'ok' && base.status !== 'ok') status = 'stale';
    }
    datasetStatus[name] = status;
    if (source.undatedPostings && !opts.includeUndated) {
      log(`\n⚠️  ${name}: its provider emits no posting date, so every posting is dropped as undated — add --include-undated to keep them`);
    }
    totalCompaniesAvailable += list.length;
    if (opts.limit < list.length) capHit = true;
    if (completedSources.has(name)) {
      log(`\n⚙  ${name} — already complete in resumed checkpoint, skipping`);
      continue;
    }
    const datasetHash = datasetFingerprint(list);
    const entriesAll = sampleCompanies(list, opts.limit, opts.shuffle).map(source.toEntry).filter(Boolean);

    let startAt = 0;
    if (checkpoint && checkpoint.current?.name === name) {
      // datasetHash is absent in checkpoints written before this guard existed;
      // fall back to the length-only check for those rather than hard-failing.
      const hashMismatch = checkpoint.current.datasetHash != null
        && checkpoint.current.datasetHash !== datasetHash;
      if (checkpoint.current.datasetLen !== list.length || hashMismatch) {
        console.error(`Error: ${name} company dataset changed since the checkpoint — resume order is no longer valid. Delete ${CHECKPOINT_PATH} and rerun.`);
        process.exit(1);
      }
      startAt = checkpoint.current.resumeAt;
    }
    const entries = entriesAll.slice(startAt);
    totalCompaniesScanned += entries.length;
    const pacer = pacerFor(name);
    const stats = bySource[name] = { boards: 0, unreachable: 0, rateLimited: 0, blocked: false, matches: 0 };
    const matchesBefore = newOffers.length;
    const limitedBefore = pacer?.rateLimited ?? 0;
    log(`\n⚙  ${name} — ${entriesAll.length} companies${status !== 'ok' ? ` (dataset: ${status})` : ''}${startAt ? ` — resuming at ${startAt}` : ''}`);

    let errors = 0;
    let consecutiveResolverFailures = 0;
    let resolverOutage = false;
    // The board whose failure tripped the breaker. `name` is only the ATS
    // vendor, and the resume offset is only a position — neither tells the user
    // which board to try by hand once the resolver is back.
    let resolverOutageCompany = null;
    // Latest progress reported by parallelEach. It computes both on every item
    // but keeps neither, and a run stopped mid-source needs them after the
    // call returns to checkpoint where it actually stopped (#2283).
    let lastDone = 0;
    let lastResumeAt = 0;
    const truncated = [];
    const boards = await walkBoards(entries, source.concurrency ?? CONCURRENCY, async (entry, board) => {
        const boardCtx = pacer ? pacer.wrap(ctx, board) : ctx;
        // The whole per-company unit — fetch AND processJobs (which may issue
        // per-job detail-page requests via provider.enrichDate) — runs inside
        // one watchdog, so enrichment latency can't blow past COMPANY_TIMEOUT_MS.
        await withTimeout((async () => {
          const jobs = await source.provider.fetch(entry, boardCtx);
          consecutiveResolverFailures = 0;
          if (jobs.workdayTruncated) truncated.push(entry);
          if (jobs.icimsTruncated) {
            cappedBoards++;
            if (opts.verbose) console.error(`  ⚠ ${name}/${entry.name}: hit the page cap — later postings not scanned`);
          }
          if (jobs.workdayNoDateSkip) { noDateSkipCompanies++; noDateSkipJobs += jobs.length; }
          await processJobs(jobs, name, source.provider, boardCtx);
        })(), COMPANY_TIMEOUT_MS, `${name}/${entry.name}`, pacer ? () => board.waitedMs : null);
    }, {
      pacer,
      shouldStop: () => resolverOutage || expired(),
      onError: (entry, err) => {
        // Mostly defunct boards in the public dataset — expected noise, so the
        // default stays quiet; --verbose surfaces per-board failures.
        errors++;
        if (!pacer && isRateLimitStatus(String(entry.careers_url), err?.status)) stats.rateLimited++;
        // A dead board and a dead resolver look identical one at a time; only
        // the *consecutive* run tells them apart, so any non-resolver outcome
        // resets the count (#2229).
        if (isResolverFailure(err)) {
          // Record only the first board past the limit: in-flight boards keep
          // failing after the flag is set, and the last of them is not the one
          // that tripped it.
          if (++consecutiveResolverFailures >= RESOLVER_FAILURE_LIMIT && !resolverOutage) {
            resolverOutage = true;
            resolverOutageCompany = entry.name;
          }
        } else {
          consecutiveResolverFailures = 0;
        }
        if (opts.verbose) console.error(`  ✗ ${name}/${entry.name}: ${err.message}`);
      },
      onItemDone: ({ done, resumeAt }) => {
      lastDone = done;
      lastResumeAt = resumeAt;
      if (done % 200 === 0 || done === entries.length) {
        progress(`  ${done}/${entries.length} scanned, ${newOffers.length} total matches\r`);
      }
      if (done % CHECKPOINT_EVERY === 0 && useCheckpoint) {
        writeCheckpoint({
          ...checkpointBase(),
          current: { name, resumeAt: startAt + resumeAt, datasetLen: list.length, datasetHash },
          counters: {
            ...snapshotCounters(),
            // totalCompaniesScanned was bumped by the FULL entries.length up
            // front; a checkpoint must store only work actually attempted, or
            // a resumed run (which re-adds its own slice) double-counts the
            // completed portion in the final summary.
            totalCompaniesScanned: totalCompaniesScanned - (entries.length - done),
            totalErrors: totalErrors + errors,
          },
        });
      }
    },
    });
    // Second chance for boards the parallel sweep truncated: retry alone on a
    // quiet line. Re-processing the full board is safe — seenUrls already
    // holds every match from the partial first pass.
    // Skipped entirely under a resolver outage: retrying boards one by one is
    // more of exactly the traffic the breaker just stopped.
    if (truncated.length && !resolverOutage && !expired() && !pacer?.blocked) {
      log(`\n  ↻ retrying ${truncated.length} truncated board(s) sequentially...`);
      for (const entry of truncated) {
        try {
          const board = { limited: false, waitedMs: 0 };
          const boardCtx = pacer ? pacer.wrap(ctx, board) : ctx;
          await withTimeout((async () => {
            const jobs = await source.provider.fetch(entry, boardCtx);
            await processJobs(jobs, name, source.provider, boardCtx);
            if (jobs.workdayTruncated) {
              errors++; // still truncated on a quiet line — genuine board problem, move on
              if (opts.verbose) console.error(`  ✗ ${name}/${entry.name}: still truncated after sequential retry`);
            }
          })(), COMPANY_TIMEOUT_MS, `${name}/${entry.name} (retry)`, pacer ? () => board.waitedMs : null);
        } catch (err) {
          errors++;
          if (opts.verbose) console.error(`  ✗ ${name}/${entry.name} (retry): ${err.message}`);
        }
      }
    }
    totalErrors += errors;
    stats.boards = boards;
    stats.unreachable = errors;
    stats.rateLimited += (pacer?.rateLimited ?? 0) - limitedBefore;
    stats.blocked = Boolean(pacer?.blocked);
    stats.matches = newOffers.length - matchesBefore;
    if (!resolverOutage && (stats.blocked || expired()) && boards < entries.length) {
      // Cut short: count only the boards that were reached.
      totalCompaniesScanned -= entries.length - boards;
      log(`\n  ${stats.blocked ? `⛔ ${name}: blocked (still rate limited after ${PACE_MAX_PAUSES} pauses)` : `⏱  ${name}: stopped before the end`} — ${boards}/${entries.length} boards, ${errors} unreachable`);
      continue;
    }
    if (resolverOutage) {
      // Deliberately before completedSources/checkpoint: this source did NOT
      // finish, and marking it done would make --resume skip the rest of it.
      stoppedByOutage = true;
      // The counter was bumped by the FULL entries.length up front, but the
      // breaker left entries.length - lastDone boards unattempted. Correct the
      // live counter, not just the checkpoint payload: this run's own summary
      // and --json would otherwise report companies nobody ever contacted as
      // scanned. Correcting it here also gives the checkpoint the right figure
      // for free — a resumed run re-adds its own slice, so a checkpoint holding
      // the full slice makes the completed portion count twice.
      totalCompaniesScanned -= entries.length - lastDone;
      // Pin the resume point here rather than leaving the last periodic write
      // to stand for it. That one fires every CHECKPOINT_EVERY companies, so
      // it can be up to 500 boards behind where the breaker actually stopped —
      // and --resume would replay all of them against the resolver that just
      // refused.
      let checkpointWritten = false;
      if (useCheckpoint) {
        checkpointWritten = writeCheckpoint({
          ...checkpointBase(),
          current: { name, resumeAt: startAt + lastResumeAt, datasetLen: list.length, datasetHash },
          counters: snapshotCounters(),
        });
      }
      log(`\n  ⛔ stopped ${name}/${resolverOutageCompany}: ${RESOLVER_FAILURE_LIMIT} consecutive DNS failures.`);
      log(`     Your resolver is refusing queries — it may be rate-limiting this host.`);
      log(`     Lower CONCURRENCY, raise the resolver's per-client limit, or set`);
      log(`     CAREER_OPS_NO_DNS_CACHE=1 only if you know the cache is at fault.`);
      // Only claim resumability when a checkpoint actually exists: --dry-run
      // writes none, and a failed write (ENOSPC, read-only volume) leaves at
      // best the last periodic checkpoint — nothing at the offset named here.
      if (checkpointWritten) log(`     Rerun with --resume once the resolver recovers — checkpointed at company ${startAt + lastResumeAt} of ${name}.`);
      break;
    }
    completedSources.add(name);
    if (useCheckpoint) {
      writeCheckpoint({ ...checkpointBase(), current: null, counters: snapshotCounters() });
    }
    log(`\n  done (${errors} unreachable boards skipped)`);
  }

  // ── VC portfolio seed sources (--seeds flag) ───────────────────────
  for (const seedId of opts.seeds) {
    if (expired()) break;
    const seedSource = SEED_SOURCES[seedId];
    log(`\n🌱 ${seedSource.label} (${seedId}-seed) — fetching portfolio...`);
    const result = await runSeedScan(seedId, opts, ctx, seenUrls, seedSource.label);
    if (result && result.offers) {
      totalCompaniesScanned += result.total || 0;
      totalErrors += result.errors || 0;
      newOffers.push(...result.offers);
      log(`  done — ${result.total} companies probed, ${result.offers.length} matches (${result.errors} errors)`);
    }
  }

  const blacklistResult = filterBlacklistedOffers(newOffers, blacklist, { includeBlacklisted: opts.includeBlacklisted });
  let offers = blacklistResult.offers;
  if (offers.length && opts.liveness) offers = await filterLive(offers);
  offers.sort((a, b) => (b.postedAt || 0) - (a.postedAt || 0));

  log(`\n${'━'.repeat(45)}`);
  log(`Reverse ATS Scan — ${date}`);
  log(`${'━'.repeat(45)}`);
  log(`Companies scanned:  ${totalCompaniesScanned}${capHit ? ` of ${totalCompaniesAvailable} (capped)` : ''}`);
  log(`Unreachable boards: ${totalErrors}`);
  if (cappedBoards) log(`Page-capped boards: ${cappedBoards} (partial coverage — later postings not scanned)`);
  // A paced sweep is slower on purpose. Say so, or the operator reads the
  // wall-clock time as a hang (#2229).
  const pacing = dnsPacingStats();
  if (pacing.delayed > 0) {
    log(`DNS pacing:         ${pacing.delayed} lookup${pacing.delayed === 1 ? '' : 's'} delayed, ${Math.round(pacing.waitedMs / 1000)}s total wait (CAREER_OPS_DNS_LOOKUPS_PER_MIN to tune, 0 disables)`);
  }
  // noDateSkipJobs is a subset of droppedNoDate, not a separate pool: every
  // no-postedOn workday posting counted here also hits the per-job undated
  // filter in the scan loop above and gets dropped there too. Report it as
  // a breakdown, not a second count — the two aren't additive.
  if (droppedNoDate) {
    const breakdown = noDateSkipCompanies
      ? ` (incl. ${noDateSkipJobs} from ${noDateSkipCompanies} workday companies with no postedOn)`
      : '';
    log(`Undated dropped: ${droppedNoDate}${breakdown}${opts.includeUndated ? '' : '. Use --include-undated to keep'}`);
  }
  if (blacklist.size > 0) {
    if (opts.includeBlacklisted) {
      log(`Blacklisted:      ${blacklistResult.annotatedBlacklisted} let through annotated (--include-blacklisted)`);
    } else {
      log(`Blacklisted:      ${blacklistResult.filteredBlacklist} skipped (blacklist)`);
    }
  }
  if (droppedContent) log(`Content-filtered:   ${droppedContent}`);
  log(`New matches:        ${offers.length}`);

  if (offers.length) {
    log('\nNew offers:');
    for (const o of offers) {
      const posted = o.postedAt ? new Date(o.postedAt).toISOString().slice(0, 10) : 'n/a';
      const blacklistSuffix = o.blacklisted ? ' [BLACKLISTED — on your do-not-apply list]' : '';
      log(`  + [${o.source}] ${posted} | ${o.company} | ${o.title} | ${o.location || 'N/A'}${blacklistSuffix}\n    ${o.url}`);
    }
  }

  // Persist (unless dry-run, or nothing to save).
  let saved = false;
  if (offers.length && !opts.dryRun) {
    // appendToPipeline assumes the file exists (onboarding creates it) — cover fresh setups.
    if (!existsSync(PIPELINE_PATH)) {
      mkdirSync(path.dirname(PIPELINE_PATH), { recursive: true });
      writeFileSync(PIPELINE_PATH, '# Pipeline\n\n## Pendientes\n', 'utf-8');
    }
    await appendToPipeline(offers);
    await appendToScanHistory(offers, date);
    saved = true;
    log(`\nResults saved to ${PIPELINE_PATH} and data/scan-history.tsv`);

    if (opts.mdOut) {
      try {
        mkdirSync(opts.mdOut, { recursive: true });
        const digest = [
          `# Reverse ATS Scan — ${date}`,
          `> ${offers.length} jobs | since ${opts.sinceDays}d | ${opts.liveness ? 'liveness ✓' : 'no liveness check'}`,
          '',
          ...offers.map(o => {
            const posted = o.postedAt ? new Date(o.postedAt).toISOString().slice(0, 10) : 'n/a';
            return `- [${o.title} @ ${o.company}](${o.url}) — ${o.location || 'N/A'} | ${o.source} | ${posted}`;
          }),
          '',
        ].join('\n');
        writeFileSync(path.join(opts.mdOut, `${date}.md`), digest, 'utf-8');
        log(`Markdown digest saved to ${path.join(opts.mdOut, `${date}.md`)}`);
      } catch (err) {
        console.error(`⚠️  Could not write markdown digest: ${err.message}`);
      }
    }
  }

  // Sweep completed — the checkpoint's job is done. A run the breaker stopped
  // did NOT complete: deleting here would destroy the resume point the outage
  // branch just wrote, which is the one case --resume exists for (#2283).
  if (useCheckpoint && !stoppedByOutage && existsSync(CHECKPOINT_PATH)) unlinkSync(CHECKPOINT_PATH);

  // The authoritative machine-readable result: lets a caller (e.g. the web)
  // tell a *degraded* scan (capped / stale dataset / undated dropped) apart
  // from a genuinely *empty* one. In --json mode stdout carries ONLY this.
  if (opts.json) {
    process.stdout.write(JSON.stringify({
      date,
      sources: opts.ats,
      resumed: Boolean(checkpoint),
      sinceDays: opts.sinceDays,
      companiesAvailable: totalCompaniesAvailable,
      companiesScanned: totalCompaniesScanned,
      capHit,
      // The most degraded outcome this payload can report: the sweep did not
      // finish its sources, and a checkpoint is waiting for --resume. Without
      // it a caller can't tell a stopped run from a complete one except by
      // stat'ing the checkpoint file itself.
      stoppedByOutage,
      datasetStatus,
      postingsKept: offers.length,
      postingsDroppedNoDate: droppedNoDate,
      postingsFilteredBlacklist: blacklistResult.filteredBlacklist,
      postingsAnnotatedBlacklisted: blacklistResult.annotatedBlacklisted,
      postingsDroppedContent: droppedContent,
      unreachableBoards: totalErrors,
      cappedBoards,
      stoppedByTime: expired(),
      bySource,
      dnsPacing: { delayed: pacing.delayed, waitedMs: Math.round(pacing.waitedMs) },
      saved,
      offers: offers.map(o => ({
        company: o.company,
        title: o.title,
        url: o.url,
        location: o.location || null,
        postedAt: o.postedAt ? new Date(o.postedAt).toISOString().slice(0, 10) : null,
        dateStatus: o.dateStatus || (o.postedAt ? 'dated' : 'unknown'),
        blacklisted: Boolean(o.blacklisted),
        note: o.note || null,
        source: o.source,
      })),
    }) + '\n');
    return;
  }

  if (!offers.length) {
    log('\nNothing new.');
    return;
  }
  if (opts.dryRun) {
    log('\n(dry run — run without --dry-run to save results)');
    return;
  }
  log(`\n→ Run /career-ops pipeline to evaluate new offers.`);
}

// Only run main() when invoked directly, not when imported by tests.
if (isMainModule(import.meta.url)) {
  main().catch(err => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
