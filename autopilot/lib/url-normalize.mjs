// url-normalize.mjs — the URL helpers the review queue, the lead ledger
// and the SSRF guard (url-guard.mjs) all share. Split out of
// companion-queue.mjs, which still re-exports both so every existing importer
// keeps working unchanged: url-guard.mjs needed isProcessableUrl, and pulling
// in the whole request ledger (and its disk paths) for a ten-line scheme check
// would also have dragged that ledger into the public discovery node.
// Pure string logic: nothing imported, nothing read or written.

// Tracking junk is the difference between "already queued" and a second
// evaluation of the same job: the same posting arrives as ?utm_source=... from
// a newsletter and bare from the board.
const STRIP_PARAMS = /^(utm_|gh_|ref$|source$|src$|mc_|fbclid$|gclid$|trk$|trkEmail$|trackingid$|lever-source)/i;

// A query parameter that names the posting ITSELF is never tracking. gh_jid is the job
// id of a Greenhouse board embedded on a company's own site (https://example.com/jobs?gh_jid=123),
// so two different postings of one such site differ only by it.
const POSTING_PARAMS = /^gh_jid$/i;

// One implementation for both keys, so the two cannot drift: they differ only in which
// parameters survive. The order of the remaining parameters is kept as given (both keys
// are order-sensitive: no place in the guest-turn path was found to reorder a posting's
// parameters, so postingKey does not sort them).
function comparisonKey(raw, keepPostingParams) {
  const text = String(raw || '').trim();
  let url;
  try { url = new URL(text); } catch { return text.toLowerCase(); }
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (keepPostingParams && POSTING_PARAMS.test(name)) continue;
    if (STRIP_PARAMS.test(name)) url.searchParams.delete(name);
  }
  // URLSearchParams spells a bare key ("?4692028006&board=x") as "4692028006=" once it has
  // deleted anything. normalizeUrl keeps that quirk (its stored keys carry it); postingKey
  // always writes the query back out, so the same posting with and without a tracking
  // parameter (coreweave's embedded boards use that bare key) is one key.
  if (keepPostingParams) url.search = url.searchParams.toString();
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

/**
 * Comparison key for "is this the same posting?" — never shown to anyone.
 *
 * It still strips gh_jid (the `gh_` prefix in STRIP_PARAMS) for its existing callers:
 * the review-queue duplicate check, request ids, the liveness sidecar keys and the lead
 * ledger persist these keys on disk, so changing what they strip would orphan stored
 * entries. Fixing that over-strip is its own change. Code that must tell two postings
 * of one company page apart uses postingKey().
 */
export function normalizeUrl(raw) {
  return comparisonKey(raw, false);
}

/**
 * normalizeUrl's rules, except that a parameter naming the posting itself (gh_jid) is
 * kept, so two different jobs on one company's careers page are two postings. The
 * identity of a posting inside a guest's turn (inbox, backlog, in-flight, evaluated).
 */
export function postingKey(raw) {
  return comparisonKey(raw, true);
}

export const isProcessableUrl = (raw) => {
  try {
    const url = new URL(String(raw || ''));
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch { return false; }
};
