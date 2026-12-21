// url-normalize.mjs — the URL helpers the review queue, the lead ledger
// and the SSRF guard (url-guard.mjs) all share. Split out of
// companion-queue.mjs, which still re-exports both so every existing importer
// keeps working unchanged: url-guard.mjs needed isProcessableUrl, and pulling
// in the whole request ledger (and its disk paths) for a ten-line scheme check
// would also have dragged that ledger into the public discovery node.
// Pure string logic: nothing imported, nothing read or written.
//
// Two keys, and which one to use:
//   postingKey()  is THE identity of a posting ("is this the same job?"). It is what a
//                 request, a panel, a poll or a lead is compared by. In memory only.
//   normalizeUrl() is the FROZEN legacy key: it strips gh_jid, so two jobs of one careers
//                 page look alike. Stored keys (the liveness sidecar, the lead ledger's
//                 fallback, the public discovery node's state) were written with it, so it
//                 never changes. Use it only to read or write such a store.
//
// CANONICAL KEY. normalizeUrl keeps a query's own spelling when it removed nothing from it
// (?q=a%20b, a bare ?foo), but URLSearchParams re-spells it ("a+b", "foo=") as soon as it
// deletes any parameter, so one URL with and without a tracking parameter gets two
// normalizeUrl keys. The guest turn's postingKey already wrote the query back out, so those
// two spellings were one posting there and still must be (a newsletter lead with tracking
// against the board's bare URL must not be evaluated twice). So postingKey is built on
// canon(raw) = normalizeUrl(raw) with the query always re-serialized.
//
// REFINEMENT PROPERTY (pinned by tests/url-normalize.test.mjs, over a generated matrix):
//   - canon is a function of normalizeUrl's output, so two URLs normalizeUrl makes equal
//     are always equal under canon; canon only ever JOINS two normalizeUrl keys that differ
//     in nothing but the query's spelling (same parameters, same order);
//   - postingKey equality refines canon equality: it only splits a canon group, and only
//     when the two URLs carry different non-redundant gh_jid sets;
//   - for a URL with no non-redundant gh_jid, postingKey(url) === canon(url), and for one
//     whose query needs no re-spelling that is normalizeUrl(url) byte for byte.
// So postingKey never splits what normalizeUrl joins except on a job id, and never joins
// what normalizeUrl keeps apart except a query written two ways.

// Tracking junk is the difference between "already queued" and a second
// evaluation of the same job: the same posting arrives as ?utm_source=... from
// a newsletter and bare from the board.
const STRIP_PARAMS = /^(utm_|gh_|ref$|source$|src$|mc_|fbclid$|gclid$|trk$|trkEmail$|trackingid$|lever-source)/i;

// The parameter whose value is a posting's own job id on a company's careers page: gh_jid is
// the id of a Greenhouse board embedded on the company's own site
// (https://example.com/jobs/search?gh_jid=123), so two postings of one such site differ only
// by it. STRIP_PARAMS' `gh_` prefix removes it from normalizeUrl; ghJid() reads it first.
const POSTING_PARAM = /^gh_jid$/i;

/**
 * FROZEN legacy comparison key — see the header. Never shown to anyone.
 *
 * It strips gh_jid, and its output is persisted (the liveness sidecar, canonicalLeadKey's
 * fallback, the public discovery node's state), so changing what it strips would orphan
 * stored entries. Code that must tell two postings of one company page apart uses
 * postingKey().
 */
export function normalizeUrl(raw) {
  const text = String(raw || '').trim();
  let url;
  try { url = new URL(text); } catch { return text.toLowerCase(); }
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (STRIP_PARAMS.test(name)) url.searchParams.delete(name);
  }
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.toString();
}

const parse = (raw) => {
  try { return new URL(String(raw || '').trim()); } catch { return null; }
};

const sortedUnique = (values) => [...new Set(values)].sort();

// Every non-empty gh_jid value of a parsed URL, in any spelling of the parameter name.
function gatherJids(url) {
  const out = [];
  for (const [name, value] of url.searchParams) {
    if (POSTING_PARAM.test(name) && value.trim() !== '') out.push(value.trim());
  }
  return out;
}

// Whether a path carries a gh_jid value as a complete token: bounded on each side by a
// non-alphanumeric character or by the start or end of the path. Built once per call. An
// alphanumeric value (every real Greenhouse id) is one lookup in the path's alphanumeric
// runs, so many parameters cost one split of the path; a value with punctuation in it
// (abc-123) cannot be a run, so it is matched literally with the same boundaries.
function pathCarrier(pathname) {
  const path = String(pathname || '');
  let tokens = null;
  return (value) => {
    if (/^[A-Za-z0-9]+$/.test(value)) {
      tokens ||= new Set(path.split(/[^A-Za-z0-9]+/));
      return tokens.has(value);
    }
    const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[^A-Za-z0-9])${literal}($|[^A-Za-z0-9])`).test(path);
  };
}

/**
 * The job ids a URL carries in gh_jid that its PATH does not already carry: the sorted,
 * unique, non-empty values of every parameter named gh_jid (the name matched
 * case-insensitively), minus any value that already appears in the pathname as a complete
 * token (alphanumerics bound it; punctuation inside the value is matched literally, so
 * /jobs/abc-123?gh_jid=abc-123 is one job). On any host. A repeated id is redundant because
 * the path already tells that job apart, and counting it would give ONE job two keys (the same URL with and without the
 * parameter: Greenhouse's own boards, boards.greenhouse.io/acme/jobs/123 and
 * ...?gh_jid=123, are written both ways, and so are many company sites). Empty for
 * anything that is not a parseable URL.
 */
export function ghJid(raw) {
  const url = parse(raw);
  if (!url) return [];
  const jids = gatherJids(url);
  if (!jids.length) return [];
  const carries = pathCarrier(url.pathname);
  return sortedUnique(jids).filter((value) => !carries(value));
}

/**
 * Every id a URL names for its job, used ONLY for vetoes, never as a key: every non-empty
 * gh_jid value (redundant or not) plus the /jobs/<id> id in the path of a greenhouse.io
 * board URL. So boards.greenhouse.io/stripe/jobs/111 and stripe.com/jobs/search?gh_jid=111
 * both say [111]. It never reads ?token=<digits> (parseAtsUrl does, on any host): a session
 * token that changes between the steps of one application must not read as another job.
 */
export function postingIds(raw) {
  const url = parse(raw);
  if (!url) return [];
  const ids = gatherJids(url);
  if (/(^|\.)greenhouse\.io$/i.test(url.hostname)) {
    const m = /\/jobs\/(\d+)(?:\/|$)/.exec(url.pathname);
    if (m) ids.push(m[1]);
  }
  return sortedUnique(ids);
}

/**
 * Whether two id sets (arrays from postingIds) PROVE two different jobs: both non-empty
 * and sharing no id. When either is empty nothing can be proven, and the caller behaves
 * exactly as it did before ids were read.
 */
export function postingIdsDisagree(a, b) {
  const left = new Set(a || []);
  const right = b || [];
  if (!left.size || !right.length) return false;
  return !right.some((id) => left.has(id));
}

// normalizeUrl's key with the query always written back out (see CANONICAL KEY above).
function canon(raw) {
  const base = normalizeUrl(raw);
  if (!parse(raw)) return base;
  let url;
  try { url = new URL(base); } catch { return base; }
  url.search = url.searchParams.toString();
  return url.toString();
}

/**
 * THE identity of a posting (see the header). canon(raw), plus — only for a URL carrying a
 * job id its path does not — a `#gh_jid=<ids>` suffix in the position of the fragment,
 * which normalizeUrl always removes: so a suffixed key can never equal a normalizeUrl
 * output, two jobs of one careers page (?gh_jid=1, ?gh_jid=2) are two postings, and the
 * ids are lifted out of the query, so their order, spelling and the other parameters'
 * order do not matter to them. For every other URL the key is the canonical key.
 *
 * In memory only: no postingKey output is persisted anywhere (a guest's inbox, state and
 * results are keyed by the raw URL; the request id hashes it, and is never stored).
 */
export function postingKey(raw) {
  const base = canon(raw);
  const ids = ghJid(raw);
  return ids.length ? `${base}#gh_jid=${ids.map(encodeURIComponent).join(',')}` : base;
}

export const isProcessableUrl = (raw) => {
  try {
    const url = new URL(String(raw || ''));
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch { return false; }
};
