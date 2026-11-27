// @ts-check
/**
 * lib/liveness-api.mjs — zero-token liveness check for ATS-hosted job postings.
 *
 * Many postings live on ATS platforms (Greenhouse, Lever, Ashby, Workday, ...) that
 * expose a public JSON endpoint. We can confirm whether a posting is still live by
 * hitting that endpoint directly — no browser, no LLM tokens — and only fall back to
 * the Playwright check (lib/liveness-browser.mjs) for non-ATS pages or when the API is
 * inconclusive. This is the cheap first rung of the liveness ladder.
 *
 * CONSERVATIVE BY DESIGN: a false "expired" is worse than the status quo (the user
 * misses a real job). So on a definitive 404/410 we return `expired`, and for
 * anything ambiguous (unknown ATS, redirect, 429/5xx, network/timeout) we return
 * `null` (→ caller falls back to Playwright).
 *
 * Three endpoint shapes:
 *   - Per-job (Greenhouse, Lever, Workday): the URL maps to a single-job endpoint,
 *     so a 200 is itself proof the posting is live.
 *   - Org-level (Ashby): the URL maps to the org's whole job board. A 200 only
 *     proves the board exists, so the provider's `interpret` step parses the board
 *     and confirms THIS posting is still listed before returning active/expired.
 *     (Ashby pages are JS-rendered, so the browser/static rung sees only nav/footer
 *     and false-reports live postings as expired — this API rung is authoritative.)
 *   - Per-job HTML (LinkedIn): the guest endpoint returns the rendered posting as
 *     HTML and answers 200 for closed postings too, so `interpret` reads two
 *     independent signals out of the body and only concludes when they agree.
 *   - Embedded Greenhouse (`gh_jid` on the company's own site): a provider-owned
 *     `check` reads candidate boards' listings and decides only from a board it
 *     has confirmed serves that site (classifyGreenhouseEmbed).
 *   - Redirect-as-answer (WeWorkRemotely): the posting URL itself, requested with
 *     redirects off; a redirect to the site root is the board's own "removed".
 *
 * SSRF-safe by construction: the request URL is built from a FIXED, hard-coded API
 * host plus path segments extracted from the posting URL with a strict charset
 * (no slashes / traversal), and server-side redirects are refused.
 */

import { DEFAULT_USER_AGENT } from './user-agent.mjs';

const TIMEOUT_MS = 8_000;
// Strict path-segment charset. Anything with a slash, dot-dot, or other char is
// rejected before it can reach the fixed-host API URL template.
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

// Most providers extract single path segments (SAFE_SEGMENT covers those directly).
// Workday's job path is genuinely multi-segment (a location slug + a title slug,
// e.g. "Toronto-ON-CAN/Agentic-AI-Engineer_R260010125"), so a `parts` value may
// itself contain slashes. This still validates every individual segment against
// the same strict charset (and rejects ".." in any of them) — it only relaxes
// "no slash at all" to "no *unsafe* content between slashes", so the traversal/
// injection guarantee is unchanged.
function isSafeValue(v) {
  if (typeof v !== 'string' || v.length === 0) return false;
  // SAFE_SEGMENT's charset includes "." (some real segments use dots), so ".."
  // alone passes that regex — same as the single-segment guard in
  // resolveAtsApi below, the explicit `!includes('..')` check per segment is
  // load-bearing, not redundant with the regex test.
  return v.split('/').every((seg) => seg.length > 0 && SAFE_SEGMENT.test(seg) && !seg.includes('..'));
}

// Each ATS: detect its posting URL, then map to a public JSON API URL.
// `match` returns the extracted path params (or null); `api` builds the FIXED-host URL.
// Optional per-provider fields:
//   `timeoutMs`  — override the default fetch timeout (slow/rate-limited APIs).
//   `throttleMs` — minimum interval between our requests to this provider.
//   `accept`     — override the Accept header (providers that answer in HTML).
//   `interpret`  — read the 200 response body to decide liveness (org-level APIs
//                  where a 200 alone doesn't prove THIS posting is live, and
//                  per-job APIs that answer 200 for a closed posting).
//   `api404Authoritative` — defaults to true (a 404/410 means gone). Set to
//                  false when the provider's public API can 404 a posting that
//                  is still genuinely live elsewhere (see the `lever` entry).
const ATS_PROVIDERS = [
  {
    id: 'greenhouse',
    // boards.greenhouse.io/{board}/jobs/{id} · job-boards[.eu].greenhouse.io/{board}/jobs/{id}
    match(u) {
      if (!/(^|\.)greenhouse\.io$/.test(u.hostname)) return null;
      const m = u.pathname.match(/^\/([^/]+)\/jobs\/(\d+)\/?$/);
      return m ? { board: m[1], id: m[2] } : null;
    },
    api: ({ board, id }) => `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${id}`,
  },
  {
    id: 'greenhouse_embed',
    // A Greenhouse job shown on the company's OWN site — stripe.com/jobs/
    // search?gh_jid=…, coreweave.com/careers/job?…&board=coreweave&gh_jid=…,
    // jobs.elastic.co/jobs?gh_jid=…. The board's own API hands these out as
    // the posting's `absolute_url`, so a guest's discovery produces them
    // constantly (≈150 of one guest's 453 rows, 2026-11-26), and the page
    // itself is a JavaScript shell the static rung reads as `no_apply_control`.
    //
    // The posting URL names the job (`gh_jid`) but usually not the board, so
    // candidate boards come from the URL — an explicit `board`/`for` param,
    // else the site's own name (stripe.com → stripe, careers.datadoghq.com →
    // datadoghq, datadog) — and each is confirmed against the board's public
    // listing before it decides anything (checkGreenhouseEmbed). Candidates
    // travel as one slash-joined value so isSafeValue validates every one.
    match(u) {
      if (/(^|\.)greenhouse\.io$/.test(u.hostname)) return null; // the greenhouse rung's own hosts
      const id = u.searchParams.get('gh_jid');
      if (!id || !/^\d{4,15}$/.test(id)) return null;
      const boards = greenhouseBoardCandidates(u);
      return boards.length ? { id, host: u.hostname.toLowerCase(), boards: boards.join('/') } : null;
    },
    api: ({ boards }) => `https://boards-api.greenhouse.io/v1/boards/${boards.split('/')[0]}/jobs`,
    check: (parts) => checkGreenhouseEmbed(parts),
    // Some boards hand out plain-http absolute_urls (circleci, squarespace).
    // Safe to accept here and nowhere else: this rung never fetches the
    // posting URL, only the fixed https Greenhouse API host.
    allowHttp: true,
  },
  {
    id: 'remoteok',
    // remoteok.com/remote-jobs/{slug}-{id}. A live posting carries a
    // schema.org JobPosting block; a closed one is still HTTP 200, with the
    // block gone and "Looks like this career opportunity is no longer
    // available." in its place (measured 2026-11-27). The generic rung found
    // no apply control on either, so both read uncertain.
    match(u) {
      if (!/^(www\.)?remoteok\.(com|io)$/.test(u.hostname)) return null;
      const m = u.pathname.match(/^\/remote-jobs\/([^/]+)\/?$/);
      return m ? { slug: m[1] } : null;
    },
    api: ({ slug }) => `https://remoteok.com/remote-jobs/${slug}`,
    accept: 'text/html',
    throttleMs: 1_500,
    async interpret(res) {
      let html;
      try { html = await res.text(); } catch { return null; }
      return classifyRemoteOkPage(html);
    },
  },
  {
    id: 'weworkremotely',
    // weworkremotely.com/remote-jobs/{slug}. Measured 2026-11-27: a listed
    // posting answers 200 with a schema.org JobPosting block (37 of 37
    // feed-listed postings), a removed one answers 301 to the site root (every
    // October row of one guest's tracker, and a few from November). The
    // generic rung FOLLOWED that redirect and read the homepage, which has no
    // apply control — `uncertain`, every night, for every removed posting. So
    // this rung requests the posting itself with redirects off and reads the
    // redirect's target instead of the page it points at.
    match(u) {
      if (!/^(www\.)?weworkremotely\.com$/.test(u.hostname)) return null;
      const m = u.pathname.match(/^\/remote-jobs\/([^/]+)\/?$/);
      return m ? { slug: m[1] } : null;
    },
    api: ({ slug }) => `https://weworkremotely.com/remote-jobs/${slug}`,
    accept: 'text/html',
    redirect: 'manual',
    throttleMs: 1_000,
    async interpret(res) {
      let html = '';
      if (res.status === 200) {
        try { html = await res.text(); } catch { return null; }
      }
      return classifyWwrResponse({ status: res.status, location: res.headers.get('location'), html });
    },
  },
  {
    id: 'lever',
    // jobs.(eu.)?lever.co/{slug}/{id}
    match(u) {
      const host = u.hostname.match(/^jobs\.((?:eu\.)?lever\.co)$/);
      if (!host) return null;
      const m = u.pathname.match(/^\/([^/]+)\/([^/?#]+)\/?$/);
      return m ? { apiHost: `api.${host[1]}`, slug: m[1], id: m[2] } : null;
    },
    api: ({ apiHost, slug, id }) => `https://${apiHost}/v0/postings/${slug}/${id}`,
    // Lever's Confidential/Internal Postings feature explicitly excludes some
    // live postings from the public v0/postings API while the direct
    // jobs.lever.co page keeps serving them normally. Real-world repro
    // (2026-08-09): api.lever.co 404s two postings whose jobs.lever.co pages
    // return 200 with the real job title and a working Apply control. A 404
    // here is NOT proof of removal — fall through to Playwright instead.
    api404Authoritative: false,
  },
  {
    id: 'ashby',
    // jobs.ashbyhq.com/{org}/{jobId}[/application]. Ashby's public posting API is
    // ORG-level (the whole job board), not per-job — so `api` maps to the board and
    // `interpret` confirms this {jobId} is still listed. Only {org} reaches the
    // fixed-host URL; {jobId} is used solely to filter the parsed board (SAFE_SEGMENT
    // still validates both).
    match(u) {
      if (u.hostname !== 'jobs.ashbyhq.com') return null;
      const m = u.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/application)?\/?$/);
      return m ? { org: m[1], jobId: m[2] } : null;
    },
    api: ({ org }) => `https://api.ashbyhq.com/posting-api/job-board/${org}`,
    // Ashby's posting-api has a server-side latency floor and rate-limits repeated
    // unauthenticated hits (see providers/ashby.mjs). Give it more room than the ATS
    // default so a slow-but-live board doesn't time out into a Playwright fallback.
    timeoutMs: 20_000,
    async interpret(res, { jobId }) {
      let json;
      try {
        json = await res.json();
      } catch {
        return null; // unparseable body → inconclusive, let the browser decide
      }
      return classifyAshbyBoard(json, jobId);
    },
  },
  {
    id: 'workday',
    // {tenant}.{shard}.myworkdayjobs.com[/{xx-XX}]/{site}/job/{jobPath...}
    // Mirrors the tenant/shard/site detection in providers/workday.mjs, but for a
    // single posting rather than the board-wide CXS search endpoint. Workday's
    // per-job CXS endpoint (`/wday/cxs/{tenant}/{site}/job/{jobPath}`) is a
    // genuinely PER-JOB API like Greenhouse/Lever — a 200 is itself proof the
    // posting is live, confirmed against real tenants (BMO, TD, Manulife, CIBC):
    // an existing posting returns 200, a garbage job id returns 404.
    //
    // jobPath is intentionally multi-segment (Workday encodes a location slug and
    // a title slug as separate path parts, e.g.
    // "Toronto-ON-CAN/Agentic-AI-Engineer_R260010125") — isSafeValue (not the
    // single-segment SAFE_SEGMENT check other providers use directly) validates
    // it component-by-component.
    match(u) {
      const m = `${u.hostname}${u.pathname}`.match(
        /^([\w-]+)\.(wd[\w-]*)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)\/job\/(.+?)\/?$/
      );
      if (!m) return null;
      const [, tenant, shard, site, jobPath] = m;
      return { tenant, shard, site, jobPath };
    },
    api: ({ tenant, shard, site, jobPath }) =>
      `https://${tenant}.${shard}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/job/${jobPath}`,
  },
  {
    id: 'linkedin',
    // linkedin.com/jobs/view/{id} · .../jobs/view/{title-slug}-{id} · any page that
    // carries the posting in ?currentJobId= (search and collection views).
    //
    // LinkedIn had no rung here, so every LinkedIn URL fell through to Playwright —
    // where /jobs/view/{id} redirects to a generic search page and no verdict can be
    // trusted. The guest endpoint below returns the rendered posting as HTML with no
    // auth and no browser, and it answers 200 for closed postings as well as live
    // ones, so liveness has to come from the body (`interpret`), never from the
    // status code alone.
    match(u) {
      if (!/(^|\.)linkedin\.com$/.test(u.hostname)) return null;
      const path = u.pathname.match(/^\/jobs\/view\/(?:.*-)?(\d+)\/?$/);
      if (path) return { id: path[1] };
      const current = u.searchParams.get('currentJobId');
      return current && /^\d+$/.test(current) ? { id: current } : null;
    },
    api: ({ id }) => `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`,
    // The endpoint is unauthenticated and rate-limited. Space our calls; the
    // interval sits on the provider so it holds for every caller rather than only
    // the loop in scripts/scan/check-liveness.mjs.
    throttleMs: 3_500,
    // We parse HTML here, so ask for it. The endpoint also serves HTML under an
    // application/json Accept, but a request that misdescribes what it wants is one
    // content-negotiation change away from breaking silently.
    accept: 'text/html',
    async interpret(res) {
      let html;
      try {
        html = await res.text();
      } catch {
        return null; // unreadable body → inconclusive, let the browser decide
      }
      return classifyLinkedInPosting(html);
    },
  },
];

// LinkedIn renders a closed posting with an explicit banner
// (`<figcaption class="closed-job__flavor--closed">No longer accepting
// applications</figcaption>`) and drops the apply control. A live posting shows one
// of two apply controls: the on-site button, or the off-site sign-in modal.
const LINKEDIN_CLOSED_MARKER = /No longer accepting applications/i;
const LINKEDIN_APPLY_CONTROL = /public_jobs_apply-link-onsite|job-details-topcard-apply-modal/;

/**
 * Decide liveness for one LinkedIn posting from its guest-endpoint HTML.
 * Pure + deterministic (no I/O), mirroring classifyLiveness in lib/liveness-core.mjs.
 *
 * The two signals are read independently and must agree before this concludes
 * anything. A body carrying the closed banner AND an apply control, or neither, is
 * a page we do not recognise — a layout change, a partial render, an interstitial —
 * and it returns `uncertain` rather than picking the likelier answer.
 *
 * The asymmetry is deliberate and is the whole reason for the two-signal rule, and
 * it is this module's CONSERVATIVE BY DESIGN rule applied to a body read rather than
 * a status code: a wrong `expired` costs the user a real job they never see again,
 * while a wrong `uncertain` costs one re-check on the next sweep.
 *
 * @param {any} html - the guest endpoint's response body
 * @returns {{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null}
 *   null = nothing to read (empty or non-string body) → caller falls back.
 */
export function classifyLinkedInPosting(html) {
  if (typeof html !== 'string' || html.length === 0) return null;
  const closed = LINKEDIN_CLOSED_MARKER.test(html);
  const apply = LINKEDIN_APPLY_CONTROL.test(html);
  if (closed && !apply) {
    return {
      result: 'expired',
      code: 'linkedin_closed_marker',
      reason: 'LinkedIn shows "No longer accepting applications" and no apply control',
    };
  }
  if (apply && !closed) {
    return {
      result: 'active',
      code: 'linkedin_apply_control',
      reason: 'LinkedIn shows an apply control and no closure banner (live)',
    };
  }
  return {
    result: 'uncertain',
    code: 'linkedin_signals_disagree',
    reason: closed
      ? 'LinkedIn shows both a closure banner and an apply control — unrecognised page'
      : 'LinkedIn shows neither a closure banner nor an apply control — unrecognised page',
  };
}

// ── Greenhouse embedded on a company's own site ───────────────────────────
//
// Board tokens are a single slug; anything else never reaches the fixed-host
// URL. Host labels that name a role rather than a company are skipped.
const GREENHOUSE_BOARD = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const GENERIC_HOST_LABELS = new Set([
  'www', 'jobs', 'job', 'careers', 'career', 'boards', 'job-boards', 'apply', 'join',
  'about', 'work', 'hire', 'hiring', 'talent', 'recruiting', 'team', 'people', 'en', 'us',
  // second-level parts of country domains (company.com.au, company.co.uk)
  'com', 'net', 'org', 'gov', 'edu',
]);
const MAX_BOARD_CANDIDATES = 4;

/**
 * The Greenhouse boards a company-hosted `gh_jid` URL may belong to, most
 * specific first: an explicit `board`/`for` query param, then the site's own
 * labels (`careers.datadoghq.com` → `datadoghq`, `datadog`). Pure. A candidate
 * is only ever a guess — checkGreenhouseEmbed confirms it before trusting it.
 * @param {URL} u
 * @returns {string[]}
 */
export function greenhouseBoardCandidates(u) {
  const out = [];
  const add = (b) => {
    const v = String(b || '').trim().toLowerCase();
    if (v && GREENHOUSE_BOARD.test(v) && !out.includes(v)) out.push(v);
  };
  add(u.searchParams.get('board'));
  add(u.searchParams.get('for'));
  const labels = u.hostname.toLowerCase().split('.').slice(0, -1); // drop the TLD
  for (const label of labels) {
    if (label.length < 3 || GENERIC_HOST_LABELS.has(label)) continue;
    add(label);
    if (/hq$/.test(label) && label.length > 5) add(label.slice(0, -2)); // datadoghq → datadog
  }
  return out.slice(0, MAX_BOARD_CANDIDATES);
}

const sameSite = (a, b) => String(a).replace(/^www\./, '') === String(b).replace(/^www\./, '');
function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}

/**
 * Decide one embedded posting from the listings of its candidate boards.
 * Pure + deterministic, mirroring classifyAshbyBoard.
 *
 * A board counts only once it is CONFIRMED to be this site's: at least one job
 * it lists has an `absolute_url` on the same host as the posting. A guessed
 * slug can name an unrelated company's board (or none at all), and "job not
 * on some board" is evidence of nothing until we know it is the right board.
 * Measured 2026-11-27: every job on the stripe, coreweave, elastic, fivetran,
 * cribl, datadog, mongodb, circleci, fastly and squarespace boards points at
 * that company's own host, and the per-job endpoint of a wrong board is a 404.
 *
 *   listed on a confirmed board            → active
 *   confirmed board(s), job on none        → expired (the board removed it)
 *   no candidate confirmed / unreadable    → null (inconclusive, fall back)
 *
 * @param {{ board: string, status: number, jobs: { id: string, url: string }[] }[]} listings
 * @param {{ id: string, host: string }} posting
 */
export function classifyGreenhouseEmbed(listings, { id, host }) {
  const confirmed = (listings || []).filter((l) => l?.status === 200 && Array.isArray(l.jobs)
    && l.jobs.some((j) => sameSite(hostOf(j.url), host)));
  if (!confirmed.length) return null;
  const on = confirmed.find((l) => l.jobs.some((j) => String(j.id) === String(id)));
  if (on) {
    return { result: 'active', code: 'greenhouse_embed_listed', reason: `Greenhouse board "${on.board}" lists job ${id} (live)` };
  }
  return {
    result: 'expired',
    code: 'greenhouse_embed_unlisted',
    reason: `Greenhouse board "${confirmed.map((l) => l.board).join('", "')}" serves ${host} and no longer lists job ${id}`,
  };
}

// One listing fetch per board per quarter hour: a sweep checks dozens of one
// company's postings in a row, and the answer is a whole board either way.
const BOARD_TTL_MS = 15 * 60_000;
const BOARD_TIMEOUT_MS = 20_000;
const boardCache = new Map();

/** Test seam: forget every cached board listing. */
export function _resetGreenhouseBoardCache() { boardCache.clear(); }

async function fetchBoardListing(board) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BOARD_TIMEOUT_MS);
  try {
    const res = await fetch(`https://boards-api.greenhouse.io/v1/boards/${board}/jobs`, {
      method: 'GET',
      headers: { 'user-agent': DEFAULT_USER_AGENT, accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (res.status === 404) return { board, status: 404, jobs: [] };
    if (res.status !== 200) return null;
    const json = await res.json();
    if (!json || !Array.isArray(json.jobs)) return null;
    return { board, status: 200, jobs: json.jobs.map((j) => ({ id: String(j?.id ?? ''), url: String(j?.absolute_url ?? '') })) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function boardListing(board) {
  const hit = boardCache.get(board);
  if (hit && Date.now() - hit.at < BOARD_TTL_MS) return hit.promise;
  const promise = fetchBoardListing(board).then((listing) => {
    if (!listing) boardCache.delete(board); // an unreadable answer is never cached
    return listing;
  });
  boardCache.set(board, { at: Date.now(), promise });
  return promise;
}

/** @param {{ id: string, host: string, boards: string }} parts */
async function checkGreenhouseEmbed({ id, host, boards }) {
  const listings = [];
  for (const board of String(boards).split('/').filter(Boolean)) {
    // eslint-disable-next-line no-await-in-loop
    const listing = await boardListing(board);
    if (!listing) continue;
    listings.push(listing);
    const verdict = classifyGreenhouseEmbed([listing], { id, host });
    if (verdict?.result === 'active') return verdict; // found it; no need to read the rest
  }
  return classifyGreenhouseEmbed(listings, { id, host });
}

// ── WeWorkRemotely ────────────────────────────────────────────────────────

/**
 * Decide a WeWorkRemotely posting from the posting URL's own response, read
 * with redirects OFF. Pure.
 *   3xx to the site root            → expired (WWR's answer for a removed listing)
 *   200 with a JobPosting block     → active
 *   anything else                   → null (fall back to the generic rung,
 *                                     which reads a challenge as uncertain)
 * A redirect anywhere else (a renamed slug, a login wall) is not read as a
 * closure: only the root is.
 * @param {{ status: number, location?: string|null, html?: string }} r
 */
export function classifyWwrResponse({ status, location = null, html = '' } = {}) {
  if (status >= 300 && status < 400) {
    if (!location) return null;
    let target;
    try { target = new URL(location, 'https://weworkremotely.com/'); } catch { return null; }
    if (/^(www\.)?weworkremotely\.com$/.test(target.hostname) && (target.pathname === '/' || target.pathname === '')) {
      return { result: 'expired', code: 'wwr_redirect_home', reason: 'WeWorkRemotely redirects the posting to its homepage — listing removed' };
    }
    return null;
  }
  if (status === 200 && /"@type"\s*:\s*"JobPosting"/.test(String(html))) {
    return { result: 'active', code: 'wwr_listing_live', reason: 'WeWorkRemotely serves the listing with its JobPosting data (live)' };
  }
  return null;
}

// ── RemoteOK ──────────────────────────────────────────────────────────────

const REMOTEOK_CLOSED = /this career opportunity is no longer available/i;
const JOB_POSTING_LD = /"@type"\s*:\s*"JobPosting"/;

/**
 * Decide a RemoteOK posting from its page. Pure. The two signals are read
 * independently and must agree, as classifyLinkedInPosting's are: the closed
 * banner with no JobPosting block → expired; the block with no banner →
 * active; both or neither → null (an unrecognised page, for the generic rung).
 * @param {string} html
 */
export function classifyRemoteOkPage(html) {
  if (typeof html !== 'string' || !html) return null;
  const closed = REMOTEOK_CLOSED.test(html);
  const live = JOB_POSTING_LD.test(html);
  if (closed && !live) return { result: 'expired', code: 'remoteok_closed_banner', reason: 'RemoteOK: "this career opportunity is no longer available"' };
  if (live && !closed) return { result: 'active', code: 'remoteok_listing_live', reason: 'RemoteOK serves the posting with its JobPosting data (live)' };
  return null;
}

// Reserved send times per provider, so back-to-back callers queue behind each
// other instead of all reading the same "last request" timestamp and firing
// together.
const nextRequestAt = new Map();

/**
 * Wait until this provider's next request slot, then reserve the one after it.
 *
 * @param {string} providerId
 * @param {number} [intervalMs] - minimum spacing; falsy means no throttling
 * @returns {Promise<number>} milliseconds actually waited
 */
export async function throttleProviderRequest(providerId, intervalMs) {
  if (!intervalMs) return 0;
  const now = Date.now();
  const earliest = Math.max(now, nextRequestAt.get(providerId) ?? 0);
  nextRequestAt.set(providerId, earliest + intervalMs);
  const wait = earliest - now;
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return wait;
}

/**
 * Decide liveness for one Ashby posting from its org's job-board API payload.
 * Pure + deterministic (no I/O), mirroring classifyLiveness in lib/liveness-core.mjs.
 *
 * The public board lists only currently-published postings, so a posting that is
 * absent (or explicitly `isListed: false`) has been removed/unlisted → expired.
 * A present, listed posting → active. An unexpected shape → null (inconclusive),
 * so a future API change degrades to a Playwright fallback rather than a false
 * "expired".
 *
 * @param {any} json - parsed job-board response, expected shape `{ jobs: [...] }`
 * @param {string} jobId - the {jobId} from jobs.ashbyhq.com/{org}/{jobId}
 * @returns {{ result: 'active' | 'expired', code: string, reason: string } | null}
 */
export function classifyAshbyBoard(json, jobId) {
  if (!json || !Array.isArray(json.jobs)) return null; // unexpected shape → fall back
  const target = String(jobId).toLowerCase();
  const job = json.jobs.find((j) => typeof j?.id === 'string' && j.id.toLowerCase() === target);
  if (job && job.isListed !== false) {
    return { result: 'active', code: 'ashby_api_ok', reason: 'Ashby posting is listed on the board (live)' };
  }
  return { result: 'expired', code: 'ashby_api_unlisted', reason: 'Ashby posting not listed on the board — removed/unlisted' };
}

/**
 * Map a posting URL to its ATS API URL, or null if it isn't a known ATS posting
 * (or any extracted segment fails the strict charset). Pure + deterministic.
 * @param {string} rawUrl
 * @returns {{ ats: string, apiUrl: string, parts: Record<string, string>, timeoutMs?: number, throttleMs?: number, accept?: string, interpret?: (res: Response, parts: Record<string, string>) => Promise<{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null>, api404Authoritative: boolean } | null}
 */
export function resolveAtsApi(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  for (const provider of ATS_PROVIDERS) {
    // https only, except a provider that never requests the posting URL itself.
    if (u.protocol !== 'https:' && !provider.allowHttp) continue;
    const parts = provider.match(u);
    if (!parts) continue;
    // SSRF guard: every derived value must be safe — a single path segment for
    // most providers, or (Workday) a slash-separated sequence of safe segments.
    // isSafeValue enforces the same charset + no-".." rule either way.
    if (!Object.values(parts).every(isSafeValue)) return null;
    return {
      ats: provider.id,
      apiUrl: provider.api(parts),
      parts,
      timeoutMs: provider.timeoutMs,
      throttleMs: provider.throttleMs,
      accept: provider.accept,
      interpret: provider.interpret,
      check: provider.check,
      redirect: provider.redirect === 'manual' ? 'manual' : 'error',
      api404Authoritative: provider.api404Authoritative !== false,
    };
  }
  return null;
}

/** True if `url` is an ATS posting we can check via API (lets callers stay lazy about the browser). */
export function isAtsPosting(url) {
  return resolveAtsApi(url) !== null;
}

/**
 * Zero-token liveness check via the posting's ATS API.
 * @param {string} url
 * @returns {Promise<{ result: 'active' | 'expired' | 'uncertain', code: string, reason: string } | null>}
 *   null = not a known ATS posting, or inconclusive → caller should fall back to Playwright.
 *   `uncertain` is a conclusion in its own right: the provider reached the posting
 *   and could not read it, and no other rung would do better.
 */
export async function checkLivenessViaApi(url) {
  const resolved = resolveAtsApi(url);
  if (!resolved) return null;
  const { ats, apiUrl, parts, interpret, check, redirect, timeoutMs, throttleMs, accept, api404Authoritative } = resolved;

  // Wait out any provider rate limit BEFORE arming the timeout, so the spacing
  // does not eat the budget the request itself needs.
  await throttleProviderRequest(ats, throttleMs);

  // A provider that needs more than one request (greenhouse_embed reads up to
  // a few candidate boards) does its own fetching, under the same rules: fixed
  // host, validated segments, no redirects, null when inconclusive.
  if (check) {
    try { return await check(parts); } catch { return null; }
  }

  // The timeout guards the whole classification (fetch + any `interpret` body read),
  // since aborting the shared signal also tears down an in-flight res.json().
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(apiUrl, {
        method: 'GET',
        headers: { 'user-agent': DEFAULT_USER_AGENT, accept: accept || 'application/json' },
        // Refuse server-side redirects (SSRF + ambiguity guard). A provider
        // that reads the redirect itself (weworkremotely) asks for 'manual':
        // the 3xx comes back with its Location header and is NEVER followed.
        redirect,
        signal: controller.signal,
      });
    } catch {
      return null; // network / timeout / redirect → inconclusive, let Playwright decide
    }

    if (res.status === 404 || res.status === 410) {
      if (!api404Authoritative) return null; // inconclusive → let Playwright check the real page
      return { result: 'expired', code: `${ats}_api_gone`, reason: `ATS API ${res.status} — posting removed` };
    }
    if (redirect === 'manual' && res.status >= 300 && res.status < 400) {
      return interpret ? await interpret(res, parts) : null;
    }
    if (res.status === 200) {
      // Org-level APIs (Ashby) inspect the body to confirm THIS posting; per-job
      // APIs (Greenhouse, Lever) treat a 200 as proof the posting is live.
      if (interpret) return await interpret(res, parts);
      return { result: 'active', code: `${ats}_api_ok`, reason: 'ATS API returns the posting (live)' };
    }
    return null; // 429/5xx/other → inconclusive, fall back to the browser check
  } catch {
    return null; // interpret abort / unexpected error → inconclusive
  } finally {
    clearTimeout(timer);
  }
}
