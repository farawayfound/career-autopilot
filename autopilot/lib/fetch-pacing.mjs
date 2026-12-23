// autopilot/lib/fetch-pacing.mjs — a 429 is a statement about OUR request
// rate, never a verdict on the posting, and the thing a remote rate-limits is
// the BUCKET it actually enforces the limit on, not the hostname we happened
// to dial.
//
// Measured incident (the autopilot host, 2026-09-15 10:53:54Z–10:57:51Z): the triage
// pre-pass fetched postings at 13 different Workday tenants — all
// `*.wd1.myworkdayjobs.com` — and got 27 × `HTTP 429` in four minutes.
// Workday rate-limits its shared `wdN` cluster by client IP, so 13 tenants at
// 2-concurrent each (autopilot.mjs's old `perHostFetchLimiter`, keyed on
// `new URL(url).host` — the TENANT hostname) looked to Workday like one host
// at ~26-concurrent. Before this module, a 429 was also indistinguishable
// from a genuine fetch failure: three of them retired a posting as
// `failed x3`, and a 429 on a generic (non-JSON-API) page was reported as
// `unsupported`, checking the row off as permanently unfetchable.
//
// This module supplies three things callers combine themselves (jd.mjs
// throws RateLimitedError on a 429/999; autopilot.mjs treats that throw as a
// DEFERRAL rather than a strike — see offerFailure there):
//   1. A typed error (RateLimitedError) + a classifier (isRateLimited) so a
//      429 can be told apart from every other fetch failure, including one
//      thrown by a code path this module has never heard of (the regex net
//      in isRateLimited).
//   2. The bucket rule (pacingKeyFor): every Workday tenant on the same
//      shard shares ONE bucket; everything else keeps its own hostname as
//      today.
//   3. A per-bucket pacer (createFetchPacer) that caps concurrency, spaces
//      consecutive starts, and — on a 429 — opens a CLUSTER-WIDE cooldown
//      that every caller sharing the bucket waits out, with one built-in
//      retry so the common case (one burst, one wait) resolves as a success
//      the offer itself never sees.

/**
 * Thrown for an HTTP 429 (or LinkedIn's own 999 rate-limit code) in place of
 * the generic `HTTP ${status} from ${url}` Error every other fetch failure
 * throws. `message` keeps that exact shape — `describeError()`
 * (autopilot/lib/llm.mjs) and every log grep for "HTTP 429" still work
 * unchanged — with an optional human-readable suffix appended only when a
 * Retry-After value is known.
 */
export class RateLimitedError extends Error {
  /**
   * @param {object} opts
   * @param {string} opts.url - The URL that was fetched.
   * @param {number} opts.status - 429, 999 for LinkedIn's own code, or 406 from Greenhouse (isRateLimitStatus).
   * @param {string} [opts.host=''] - `new URL(url).host`, or '' when url did not parse.
   * @param {number|null} [opts.retryAfterMs=null] - Parsed Retry-After, ms, or null when absent/unparseable.
   */
  constructor({ url, status, host = '', retryAfterMs = null }) {
    const suffix = retryAfterMs != null ? ` (retry after ${Math.round(retryAfterMs / 1000)}s)` : '';
    super(`HTTP ${status} from ${url}${suffix}`);
    this.name = 'RateLimitedError';
    this.code = 'RATE_LIMITED';
    this.status = status;
    this.url = url;
    this.host = host;
    this.retryAfterMs = retryAfterMs;
  }
}

/** Ceiling on any parsed Retry-After — a remote asking for longer than this waits at most this long. */
export const RETRY_AFTER_MAX_MS = 300_000;

/**
 * Parse an HTTP `Retry-After` header value into milliseconds.
 *
 * Accepts either form the spec allows: delta-seconds (`"30"` → 30000ms) or an
 * HTTP-date (parsed and measured against `now`, floored at 0 for a date
 * already in the past — the server is saying "you may retry", not "time
 * travel"). Anything else, or a missing value, is not an error: it just
 * means the caller falls back to its own policy default.
 *
 * @param {string|null|undefined} headerValue - The raw `retry-after` header value.
 * @param {{now?: number}} [opts] - `now` in ms epoch, injectable for tests.
 * @returns {number|null} Milliseconds to wait, capped at RETRY_AFTER_MAX_MS, or null.
 */
export function parseRetryAfter(headerValue, { now = Date.now() } = {}) {
  if (headerValue == null) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    return Math.min(parseInt(raw, 10) * 1000, RETRY_AFTER_MAX_MS);
  }
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) {
    return Math.min(Math.max(0, parsed - now), RETRY_AFTER_MAX_MS);
  }
  return null;
}

/**
 * Does this answer mean "you are asking too often"? A 429 always does. So does a
 * 406 from a Greenhouse host (2026-12-23): its JSON API answers 429 first and,
 * when requests keep coming, switches to 406 for every posting for a while. The
 * requests are the same ones it served minutes earlier (`accept: application/json`,
 * the only thing the API returns), so the status cannot be about the format asked
 * for. Measured on one scan: a 429, a 60 s cooldown, then 21 postings refused with
 * 406 within two minutes (17 of them in seven seconds), each counted as a failure of the POSTING; the next morning
 * the postings that were read again all answered normally. No other host is known to do this, so no
 * other host's 406 is read this way.
 *
 * @param {string} url
 * @param {number} status
 * @returns {boolean}
 */
export function isRateLimitStatus(url, status) {
  if (status === 429) return true;
  if (status !== 406) return false;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return host === 'greenhouse.io' || host.endsWith('.greenhouse.io');
}

/**
 * Build a RateLimitedError from a fetch URL + a fetch Response-like object.
 *
 * Tolerant of `res.headers` being absent or not carrying a `.get` (a caller
 * may hand this a minimal stand-in, in tests or otherwise) — no header means
 * no Retry-After, not a throw.
 *
 * @param {string} url - The URL that was fetched.
 * @param {{status?: number, headers?: {get?: (name: string) => string|null}}} res - A fetch Response, or a Response-like.
 * @returns {RateLimitedError}
 */
export function rateLimitedError(url, res) {
  const status = res?.status ?? 429;
  let host = '';
  try { host = new URL(url).host; } catch { /* unparseable url — host stays '' */ }
  const headerValue = (res?.headers && typeof res.headers.get === 'function')
    ? res.headers.get('retry-after')
    : null;
  return new RateLimitedError({ url, status, host, retryAfterMs: parseRetryAfter(headerValue) });
}

/**
 * Is `err` a rate-limit signal? Checked three ways, widest last: a typed
 * RateLimitedError (`code`), a plain object shaped like one (`status`), and —
 * the net that catches a 429/999 thrown by a code path this module was never
 * wired into, present or future — a message of the exact `HTTP 429/999 from
 * …` shape every fetch failure in this codebase throws. Anchored to the
 * START of the message on purpose: LlmPool.chat (autopilot/lib/llm.mjs)
 * aggregates every endpoint attempt into one `All inference attempts failed
 * for role "…":\n<name>: HTTP 429 from …` error when a role's endpoints all
 * fail, and an unanchored substring match would call a genuine total
 * inference outage a harmless job-board deferral the moment any ONE
 * attempted endpoint happened to 429 — masking the outage (no strike, no
 * skip, no backoff) instead of surfacing it. Every message this net is
 * actually meant to catch — this module's own RateLimitedError, and every
 * plain `HTTP ${status} from ${url}` a fetch path in this codebase throws —
 * already starts with exactly that text, so anchoring loses no coverage.
 *
 * @param {*} err
 * @returns {boolean}
 */
export function isRateLimited(err) {
  return err?.code === 'RATE_LIMITED'
    || err?.status === 429
    || /^HTTP (429|999)\b/.test(String(err?.message || ''));
}

/**
 * Pacing-bucket rules, first match wins. A rule's `key` is what every fetch
 * matching `test` shares a bucket with; no match falls back to the lowercase
 * host (today's per-host behaviour, unchanged).
 *
 * `workday-shard`: Workday's public job-search API is served off a shared
 * `wdN` cluster (`https://<tenant>.wd1.myworkdayjobs.com/...`) that Workday
 * itself rate-limits by client IP across every tenant on it — see the module
 * header for the measured burst. `<tenant>` is exactly one label (every
 * tenant seen in that incident — wf, usbank, tencent, uslbm, topcon,
 * trimble, unum, stryker, stjude, maxar, r1rcm, rakuten, oclc — fits this
 * shape), so a two-label prefix (`a.b.wd1.myworkdayjobs.com`) deliberately
 * does not match and keeps its own hostname bucket rather than guessing.
 */
export const PACING_RULES = [
  {
    name: 'workday-shard',
    test: /^[\w-]+\.(wd[\w-]*)\.myworkdayjobs\.com$/i,
    key: (host, m) => `${m[1].toLowerCase()}.myworkdayjobs.com`,
  },
];

/**
 * Map a posting URL onto its pacing bucket key.
 *
 * A URL `new URL()` cannot parse gets the raw string as its own key rather
 * than throwing or sharing one bucket with every other unparseable URL
 * (which would serialise them against each other for no reason — the same
 * choice autopilot.mjs's original perHostFetchLimiter made).
 *
 * @param {string} url
 * @returns {string}
 */
export function pacingKeyFor(url) {
  let host;
  try {
    host = new URL(url).host;
  } catch {
    return String(url);
  }
  const lower = host.toLowerCase();
  for (const rule of PACING_RULES) {
    const m = lower.match(rule.test);
    if (m) return rule.key(lower, m);
  }
  return lower;
}

/** Every bucket with no more specific policy: today's perHostFetchLimiter behaviour — 2 concurrent, no spacing. */
export const DEFAULT_POLICY = { limit: 2, minIntervalMs: 0, cooldownMs: 45_000 };

// A slower cadence and a longer cooldown than the default reflect a ceiling
// shared by every tenant on the shard, not one dialled host: the 2026-09-15
// incident measured 27 × HTTP 429 in four minutes from 13 tenants on wd1
// alone, each pacing itself independently at 2-concurrent and adding up to
// ~26-concurrent against Workday's own per-IP limit.
export const WORKDAY_POLICY = { limit: 2, minIntervalMs: 750, cooldownMs: 60_000 };

/**
 * Resolve the pacing policy for a bucket key (the output of `pacingKeyFor`,
 * or `keyFor` when a caller overrides it).
 *
 * @param {string} key
 * @returns {{limit: number, minIntervalMs: number, cooldownMs: number}}
 */
export function pacingPolicyFor(key) {
  if (typeof key === 'string' && key.toLowerCase().endsWith('.myworkdayjobs.com')) return WORKDAY_POLICY;
  return DEFAULT_POLICY;
}

/**
 * Build a per-key fetch pacer: `pace(url, fn)` runs `fn` no sooner than its
 * bucket's policy allows, and never more than `policy.limit` of that
 * bucket's `fn` calls run at once.
 *
 * Per-key in-memory state: `{ active, queue: [resolve], nextAt, coolUntil,
 * policy }`. `policy` is resolved once, at bucket creation, from `policyFor`.
 *
 * Concurrency (the slot) and pacing (nextAt/coolUntil) are orthogonal and
 * both apply per bucket:
 *
 *   1. SLOT — at most `policy.limit` callers run `fn` at once, queued FIFO
 *      beyond that. The slot is HANDED OVER to the next waiter in `finally`,
 *      never released and re-taken: a finisher that decrements and lets the
 *      woken waiter re-increment leaves a window in which a newly arriving
 *      call takes the free slot first, and the waiter then pushes the
 *      bucket one over the cap. (Inherited verbatim from
 *      autopilot.mjs's original perHostFetchLimiter.)
 *   2. PACING — holding the slot, wait until `max(nextAt, coolUntil)`
 *      before calling `fn`, then set `nextAt = now() + minIntervalMs`. The
 *      wait is a LOOP that re-reads `nextAt`/`coolUntil` after every sleep,
 *      not one wait-then-go: `coolUntil` is bucket-shared mutable state a
 *      concurrent caller can raise (never lower — see below) while this
 *      caller is asleep, most obviously right when a burst first turns into
 *      a 429 — a single wait computed BEFORE that update would walk this
 *      caller straight into the cooldown someone else just opened, defeating
 *      the whole point of a cluster-wide cooldown.
 *   3. On a RATE-LIMITED throw from `fn` (`isRateLimited(err)` true):
 *      `coolUntil` becomes `max(coolUntil, now() + (err.retryAfterMs ??
 *      policy.cooldownMs))` — MAX, never shortened, so one caller's
 *      Retry-After can never cut short a longer cooldown another caller in
 *      the same bucket already opened. `log?.('fetch_rate_limited', { key,
 *      host, status, retry_in_ms, attempt })` fires every time this
 *      happens, retried or not. While `attempt < maxRetries`, loop back and
 *      retry `fn` on the SAME slot once the (possibly just-raised) cooldown
 *      clears; otherwise rethrow the same error — a caller sees a
 *      RateLimitedError, never a generic one, so it can tell a deferral from
 *      a real failure.
 *   4. Any OTHER error from `fn` propagates untouched: no retry, no
 *      cooldown, no change to `nextAt`.
 *
 * `now`/`sleep` are injectable so tests can drive a virtual clock instead of
 * real timers; `log` is the ctx.logEvent seam (event name, payload object).
 *
 * @param {object} [opts]
 * @param {(url: string) => string} [opts.keyFor] - Maps a URL to its pacing bucket key.
 * @param {(key: string) => {limit: number, minIntervalMs: number, cooldownMs: number}} [opts.policyFor]
 * @param {() => number} [opts.now] - Current time, ms epoch.
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @param {((name: string, payload: object) => void)|null} [opts.log]
 * @param {number} [opts.maxRetries] - Retries inside the pacer before a RateLimitedError is rethrown.
 * @returns {(url: string, fn: () => Promise<any>) => Promise<any>}
 */
export function createFetchPacer({
  keyFor = pacingKeyFor,
  policyFor = pacingPolicyFor,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = null,
  maxRetries = 1,
} = {}) {
  const buckets = new Map(); // key -> { active, queue: [resolve], nextAt, coolUntil, policy }

  const bucketFor = (key) => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { active: 0, queue: [], nextAt: 0, coolUntil: 0, policy: policyFor(key) };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  return async function pace(url, fn) {
    const key = keyFor(url);
    const bucket = bucketFor(key);
    let host = '';
    try { host = new URL(url).host; } catch { /* unparseable — host stays '' for the log line */ }

    // 1. Slot — see the WHY above: handed over, never released-and-retaken.
    if (bucket.active >= bucket.policy.limit) {
      await new Promise((resolve) => bucket.queue.push(resolve));
    } else {
      bucket.active++;
    }

    try {
      let attempt = 0;
      for (;;) {
        // 2. Pacing — re-checked in a loop; see the WHY above.
        for (;;) {
          const waitUntil = Math.max(bucket.nextAt, bucket.coolUntil);
          const waitMs = waitUntil - now();
          if (waitMs <= 0) break;
          await sleep(waitMs);
        }
        bucket.nextAt = now() + bucket.policy.minIntervalMs;
        try {
          return await fn();
        } catch (err) {
          if (!isRateLimited(err)) throw err; // 4. any other error — untouched, no retry
          // 3. Rate-limited — open (never shorten) the cluster-wide cooldown.
          const retryInMs = err.retryAfterMs ?? bucket.policy.cooldownMs;
          bucket.coolUntil = Math.max(bucket.coolUntil, now() + retryInMs);
          if (log) {
            log('fetch_rate_limited', {
              key,
              host: err.host || host,
              status: err.status ?? 429,
              retry_in_ms: retryInMs,
              attempt,
            });
          }
          if (attempt >= maxRetries) throw err;
          attempt++;
          // Loop back to the outer for(;;): wait out the (now current)
          // cooldown on this same slot, then retry fn().
        }
      }
    } finally {
      const next = bucket.queue.shift();
      if (next) next(); else bucket.active--;
    }
  };
}

// ─────────────────────────────────────────────────────────────────────────
// The fetch GATE: one process-wide, per-bucket coordinator that a caller
// opts into by name (autopilot/lib/jd.mjs's getJson and the guest board
// listing walk). Everything above is untouched and keeps serving the admin
// pre-pass; the gate is the thing that makes a 429 seen by ONE caller a fact
// every other caller in the process respects.
//
// Why it exists. A guest scan treats a 429 as a deferral that returns at once
// (a typed RateLimitedError is never a strike), so the worker immediately
// takes the NEXT offer — which hits the same host and is deferred in turn, and
// a whole backlog is burned in seconds with nobody waiting. The gate gives the
// bucket ONE shared cooldown that the first 429 opens and every later caller
// waits out (bounded), plus a slot limit and optional spacing.
//
// Unconfigured is exactly what the code did before: `getFetchGate()` is null
// until a process configures one (the server, once, at boot), and a disabled
// gate's `run()` is `fn()`. Nothing here persists anything.
//
// The gate never converts a 429 into anything but a RateLimitedError, so a
// deferral stays a deferral and never a strike.
// ─────────────────────────────────────────────────────────────────────────

let activeGate = null;

/** Install (or, with null, remove) the process-wide gate. */
export function setFetchGate(gate) { activeGate = gate || null; }

/** The process-wide gate, or null when none is configured (every caller is then a pass-through). */
export function getFetchGate() { return activeGate; }

/** Remove the process-wide gate (tests). */
export function _resetFetchGate() { activeGate = null; }

/** The bucket every Greenhouse host (boards API, board pages, EU) shares. */
export const GATE_GREENHOUSE_KEY = 'greenhouse.io';
const GATE_GREENHOUSE_HOST_RE = /^(boards-api|boards|job-boards)(\.eu)?\.greenhouse\.io$/;
const GATE_MAX_BUCKETS = 200;
const GATE_COOLDOWN_MIN_MS = 5_000;
const GATE_COOLDOWN_MAX_MS = 300_000;
const GATE_ENTRY_WINDOW_MS = 10_000;

/**
 * The gate bucket for a URL: the host actually dialled. Every Greenhouse host
 * folds into one bucket; every other host goes through `pacingKeyFor` (so
 * Workday tenants share their shard); an unparseable URL shares one inert
 * bucket rather than minting one per string.
 *
 * @param {string} url
 * @returns {string}
 */
export function gateKeyFor(url) {
  let host;
  try { host = new URL(url).host.toLowerCase(); } catch { return '_invalid'; }
  if (GATE_GREENHOUSE_HOST_RE.test(host)) return GATE_GREENHOUSE_KEY;
  return pacingKeyFor(url);
}

/**
 * The slot limit and start spacing for a gate bucket. Greenhouse's numbers are
 * the gate's own settings; any other bucket keeps `pacingPolicyFor`'s. Cooldown
 * lengths are the gate settings' for every bucket.
 *
 * @param {string} key
 * @param {{greenhouse_limit: number, greenhouse_min_interval_ms: number}} settings
 * @returns {{limit: number, minIntervalMs: number}}
 */
export function gatePolicyFor(key, settings) {
  if (key === GATE_GREENHOUSE_KEY) {
    return { limit: settings.greenhouse_limit, minIntervalMs: settings.greenhouse_min_interval_ms };
  }
  const base = pacingPolicyFor(key);
  return { limit: base.limit, minIntervalMs: base.minIntervalMs };
}

// What /health and the per-turn log may say about a bucket: a name from a fixed
// list, never an arbitrary host.
const gateSafeBucket = (key) => (key === GATE_GREENHOUSE_KEY || /^wd[\w-]*\.myworkdayjobs\.com$/.test(key) ? key : 'other');

const gateHostOf = (url) => { try { return new URL(url).host; } catch { return ''; } };

/**
 * Build a fetch gate.
 *
 * `run(url, fn, {interactive, spaced})` runs `fn` (the WHOLE request routine:
 * controller, timer, fetch, status check, body read — it throws a
 * RateLimitedError for a 429 exactly as the caller's code does today) under the
 * bucket's rules:
 *
 *   BACKGROUND (the default): a FIFO slot (`limit` at once per bucket); up to
 *   two attempts (the first plus one in-gate retry); before each attempt the
 *   bucket's cooldown is waited out — but only up to `max_wait_s` for one call
 *   and `episode_wait_s` in total across an outage (reset by the first
 *   success). Past either bound the call is REFUSED at once with a cooldown
 *   RateLimitedError (`fromCooldown: true`, no request made), which the caller
 *   handles as the deferral it already is. A persisting block therefore
 *   degrades to today's behaviour instead of a stalled queue, and the first
 *   call to arrive after each cooldown lapses is the probe. `spaced: false`
 *   skips the start spacing (listings: obey the slot limit and cooldown only).
 *   The request itself runs under a hard `deadline_s` backstop; a deadline is a
 *   plain error, not a deferral, and opens no cooldown.
 *
 *   INTERACTIVE (a candidate is waiting): no slot, no queue, no spacing, no
 *   retry. A cooldown with at most `interactive_wait_s` left is slept out, a
 *   longer one is ignored and the request goes now (it is the probe). A 429
 *   opens a cooldown only when none is open and never lengthens one.
 *
 * A non-rate-limit error propagates untouched: no retry, no cooldown.
 *
 * `settings` is the full table of the host that configures the gate; without it (or
 * with `enabled: false`) `run` is `fn()`.
 *
 * @param {object} [opts]
 * @param {() => number} [opts.now]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @param {(fn: () => void, ms: number) => (() => void)} [opts.setTimer] - schedules fn, returns a cancel.
 * @param {((name: string, payload: object) => void)|null} [opts.log]
 * @param {object} [opts.settings]
 */
export function createFetchGate({
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); },
  log = null,
  settings = null,
} = {}) {
  let cfg = settings ? { ...settings } : { enabled: false };
  const buckets = new Map(); // key -> bucket state
  let entries = []; // greenhouse gate-entry timestamps inside the last 10 s
  const zero = () => ({
    requests: 0,
    upstream_429s: 0,
    cooldowns_opened: 0,
    cooldown_waits: 0,
    wait_ms_total: 0,
    refused_from_cooldown: 0,
    interactive_calls: 0,
    deadline_hits: 0,
    peak_entries_10s: 0,
    last_cooldown: null, // { bucket (the real key), at, ms }
  });
  let counters = zero();

  const bucketFor = (key) => {
    let b = buckets.get(key);
    if (b) return b;
    if (buckets.size >= GATE_MAX_BUCKETS) {
      const t = now();
      for (const [k, v] of buckets) {
        if (v.active === 0 && v.waiters.length === 0 && v.coolUntil <= t && v.nextAt <= t) buckets.delete(k);
      }
    }
    b = { key, active: 0, waiters: [], nextAt: 0, coolUntil: 0, strikes: 0, episodeWaitMs: 0 };
    buckets.set(key, b);
    return b;
  };

  const ms = (seconds) => Number(seconds) * 1000;

  // Hand a slot to the next waiter, never release-and-retake (see createFetchPacer).
  const releaseSlot = (b) => {
    const next = b.waiters.shift();
    if (next) next(); else b.active--;
  };

  const cooldownError = (url, b, remaining) => {
    const err = new RateLimitedError({ url, status: 429, host: gateHostOf(url), retryAfterMs: remaining });
    err.message = `HTTP 429 from ${url} (fetch gate cooldown, retry after ${Math.ceil(remaining / 1000)}s)`;
    err.fromCooldown = true;
    return err;
  };

  // Open (or, with `onlyIfLapsed`, leave alone) the bucket's shared cooldown for a 429 a host answered.
  const noteUpstream429 = (b, err, { onlyIfLapsed = false } = {}) => {
    counters.upstream_429s++;
    const t = now();
    const wasLapsed = b.coolUntil <= t;
    if (onlyIfLapsed && !wasLapsed) return;
    if (wasLapsed) b.strikes++;
    const escalated = Math.min(ms(cfg.cooldown_max_s), ms(cfg.cooldown_s) * 2 ** (b.strikes - 1));
    const wanted = Number.isFinite(err?.retryAfterMs) ? err.retryAfterMs : escalated;
    const cooldown = Math.min(GATE_COOLDOWN_MAX_MS, Math.max(GATE_COOLDOWN_MIN_MS, wanted));
    b.coolUntil = Math.max(b.coolUntil, t + cooldown);
    if (wasLapsed) {
      counters.cooldowns_opened++;
      counters.last_cooldown = { bucket: b.key, at: t, ms: cooldown };
      if (log) log('fetch_gate_cooldown', { bucket: b.key, retry_in_ms: cooldown, strikes: b.strikes });
    }
  };

  // Wait out the bucket's cooldown within the per-call and per-episode bounds, or refuse.
  const waitOutCooldown = async (b, url) => {
    for (;;) {
      const remaining = Math.max(0, b.coolUntil - now());
      if (remaining <= 0) return;
      if (remaining > ms(cfg.max_wait_s) || b.episodeWaitMs + remaining > ms(cfg.episode_wait_s)) {
        counters.refused_from_cooldown++;
        throw cooldownError(url, b, remaining);
      }
      // Counted BEFORE the sleep: two calls waking the same cooldown together must each see
      // the other's share of the budget, or both would pass a check only one of them fits.
      b.episodeWaitMs += remaining;
      counters.cooldown_waits++;
      counters.wait_ms_total += remaining;
      await sleep(remaining);
    }
  };

  // fn under the hard deadline, measured from when it starts.
  const withDeadline = (fn) => new Promise((resolve, reject) => {
    let done = false;
    const cancel = setTimer(() => {
      if (done) return;
      done = true;
      counters.deadline_hits++;
      reject(new Error('fetch gate deadline'));
    }, ms(cfg.deadline_s));
    Promise.resolve().then(fn).then(
      (value) => { if (!done) { done = true; cancel(); resolve(value); } },
      (err) => { if (!done) { done = true; cancel(); reject(err); } },
    );
  });

  const noteEntry = (key) => {
    if (key !== GATE_GREENHOUSE_KEY) return;
    const t = now();
    entries = entries.filter((at) => at > t - GATE_ENTRY_WINDOW_MS);
    entries.push(t);
    if (entries.length > counters.peak_entries_10s) counters.peak_entries_10s = entries.length;
  };

  const runInteractive = async (b, fn) => {
    counters.interactive_calls++;
    const remaining = Math.max(0, b.coolUntil - now());
    if (remaining > 0 && remaining <= ms(cfg.interactive_wait_s)) {
      counters.cooldown_waits++;
      counters.wait_ms_total += remaining;
      await sleep(remaining);
    }
    counters.requests++;
    try {
      return await withDeadline(fn);
    } catch (err) {
      if (!err?.fromCooldown && isRateLimited(err)) noteUpstream429(b, err, { onlyIfLapsed: true });
      throw err;
    }
  };

  const runBackground = async (b, url, fn, spaced) => {
    if (b.active >= gatePolicyFor(b.key, cfg).limit) {
      await new Promise((resolve) => b.waiters.push(resolve));
    } else {
      b.active++;
    }
    try {
      for (let attempt = 0; ; attempt++) {
        for (;;) {
          await waitOutCooldown(b, url);
          const { minIntervalMs } = gatePolicyFor(b.key, cfg);
          if (spaced && minIntervalMs > 0) {
            const startAt = Math.max(now(), b.nextAt);
            b.nextAt = startAt + minIntervalMs;
            if (startAt > now()) await sleep(startAt - now());
          }
          if (b.coolUntil <= now()) break; // a sibling's 429 during the spacing wait sends us back to the cooldown
        }
        counters.requests++;
        try {
          const value = await withDeadline(fn);
          if (b.coolUntil <= now()) { b.strikes = 0; b.episodeWaitMs = 0; }
          return value;
        } catch (err) {
          if (err?.fromCooldown || !isRateLimited(err)) throw err;
          noteUpstream429(b, err);
          if (attempt >= 1) throw err;
        }
      }
    } finally {
      releaseSlot(b);
    }
  };

  const stats = () => {
    const lc = counters.last_cooldown;
    return {
      ...counters,
      buckets: buckets.size,
      last_cooldown: lc ? { bucket: gateSafeBucket(lc.bucket), at: new Date(lc.at).toISOString(), ms: lc.ms } : null,
    };
  };

  return {
    async run(url, fn, { interactive = false, spaced = true } = {}) {
      if (!cfg.enabled) return fn();
      const key = gateKeyFor(url);
      noteEntry(key);
      const b = bucketFor(key);
      return interactive ? runInteractive(b, fn) : runBackground(b, url, fn, spaced);
    },
    /** Update the knobs in place; a running call finishes on the values it started with. */
    configure(next) { cfg = { ...cfg, ...next }; },
    /** Whether `run` currently gates anything (false: it is a direct call). */
    isEnabled: () => Boolean(cfg.enabled),
    /** Aggregate counters, no URL, host or account. */
    stats,
    /** The /health shape: counters only. */
    healthView: () => ({ enabled: Boolean(cfg.enabled), ...stats() }),
    reset() { buckets.clear(); entries = []; counters = zero(); },
  };
}
