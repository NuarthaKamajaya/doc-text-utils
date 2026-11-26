// Doc & Text Utils API — endpoint implementations.
// extract-json (no-LLM heuristic), csv2json / json2csv, email-verify (no SMTP),
// plus the SSRF-guarded bounded fetch reused for pdf2text URL mode.

export const UA =
  'doc-text-utils/1.0 (x402 paid API; operator contact: Imayaizanayafi@gmail.com)';

// ---------------------------------------------------------------- SSRF guard

const PRIVATE_HOST_RE = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /^\[?::$/,
  /^\[?f[cd]/i, // fc00::/7, fdxx unique-local
  /^\[?fe[89ab]/i, // fe80::/10 link-local
];

function isPrivateIpLiteral(host) {
  const h = host.replace(/^\[|\]$/g, '');
  if (h.includes(':')) return true; // conservative: block all IPv6 literals
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => Number.isNaN(n) || n > 255)) return true;
  const [a, b] = o;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a >= 224)
  );
}

/**
 * Validate an http(s) URL and reject private/localhost targets (SSRF guard).
 * @returns {{ok: true, url: URL} | {ok: false, error: string, message: string}}
 */
export function guardUrl(raw, { allowPrivate = false } = {}) {
  if (!raw || typeof raw !== 'string') {
    return { ok: false, error: 'invalid_url', message: 'Provide an http(s) URL' };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: 'invalid_url', message: `Not a valid URL: ${raw.slice(0, 200)}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'invalid_url', message: `Only http(s) allowed, got ${url.protocol}` };
  }
  if (!url.hostname) {
    return { ok: false, error: 'invalid_url', message: 'URL has no hostname' };
  }
  if (!allowPrivate) {
    const host = url.hostname;
    if (PRIVATE_HOST_RE.some((re) => re.test(host)) || isPrivateIpLiteral(host)) {
      return { ok: false, error: 'blocked_target', message: `Refusing to fetch private/localhost target: ${host}` };
    }
  }
  return { ok: true, url };
}

/**
 * Bounded JSON fetch: 15 s timeout, JSON parse, max 2 MB body.
 * `guard` toggles the SSRF check (off for fixed allow-listed upstreams like
 * cloudflare-dns.com). Throws Error with .code/.status on failure.
 */
export async function fetchBoundedJson(url, init, label, fetchImpl = fetch, guard = true) {
  if (guard) {
    const g = guardUrl(url);
    if (!g.ok) throw Object.assign(new Error(g.message), { code: g.error, status: 400 });
  }
  let res;
  try {
    res = await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(15000),
      headers: { 'User-Agent': UA, ...(init?.headers ?? {}) },
    });
  } catch (e) {
    throw Object.assign(new Error(`${label} fetch failed: ${e.message}`), { code: 'upstream_unavailable', status: 502 });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`${label} returned HTTP ${res.status}`), { code: 'upstream_error', status: 502 });
  }
  const text = await res.text();
  if (text.length > 2 * 1024 * 1024) {
    throw Object.assign(new Error(`${label} response too large`), { code: 'upstream_too_large', status: 502 });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`${label} returned non-JSON body`), { code: 'upstream_invalid', status: 502 });
  }
}

// -------------------------------------------------------------- extract-json
// Heuristic, NO LLM: find JSON candidates in text (code fences, brace-balance
// matching), parse, validate against a JSON Schema subset, lightly coerce
// types ("5" → 5, "true" → true), track missing required keys.

export function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { ok: false, error: 'invalid_schema', message: 'schema must be a JSON object' };
  }
  const t = schema.type;
  const allowed = ['string', 'number', 'boolean', 'array', 'object'];
  if (t !== undefined && !allowed.includes(t)) {
    return { ok: false, error: 'invalid_schema', message: `schema.type must be one of ${allowed.join(', ')}` };
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    return { ok: false, error: 'invalid_schema', message: 'schema.enum must be an array' };
  }
  if (schema.required !== undefined && !Array.isArray(schema.required)) {
    return { ok: false, error: 'invalid_schema', message: 'schema.required must be an array' };
  }
  if (schema.properties !== undefined &&
      (typeof schema.properties !== 'object' || Array.isArray(schema.properties))) {
    return { ok: false, error: 'invalid_schema', message: 'schema.properties must be an object' };
  }
  return { ok: true };
}

/**
 * Extract JSON candidates from text, in priority order:
 *   1. ```json fenced blocks (then any fenced block that starts with { or [)
 *   2. Brace/bracket balance matching from the first { or [ — respecting
 *      strings and escapes — including outermost-to-innermost slices.
 */
export function findJsonCandidates(text) {
  const candidates = [];
  const fenceRe = /```(?:json)?\s*\n?([\s\S]*?)```/gi;
  for (const m of text.matchAll(fenceRe)) {
    const body = m[1].trim();
    if (body) candidates.push(body);
  }
  // Brace-balance scan, O(n) overall: track unclosed-bracket start positions in a
  // stack; when a closer matches, slice once — no rescanning from every start.
  const MAX_STARTS = 500;
  let starts = 0;
  const stack = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (inStr) { if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === '{' || c === '[') {
      if (stack.length < 64) stack.push({ open: c, i });
      continue;
    }
    if (c === '}' || c === ']') {
      const exp = stack.length ? (stack[stack.length - 1].open === '{' ? '}' : ']') : null;
      if (exp === c) {
        candidates.push(text.slice(stack[stack.length - 1].i, i + 1));
        stack.length = stack.length - 1; // pop this frame (nested ones already closed)
        if (++starts >= MAX_STARTS || candidates.length >= 40) return candidates;
      } else {
        stack.length = 0; // mismatched closer — reset framing
      }
    }
  }
  return candidates;
}

function coerceValue(value, schema, coerced, path) {
  const t = schema?.type;
  if (t === 'number') {
    if (typeof value === 'string') {
      const n = Number(value.trim());
      if (value.trim() !== '' && !Number.isNaN(n)) {
        coerced.push({ path: path || '$', from: value, to: n, reason: 'string→number' });
        return n;
      }
    }
    if (typeof value === 'boolean') return value ? 1 : 0;
  }
  if (t === 'boolean' && typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'true' || v === 'yes') { coerced.push({ path: path || '$', from: value, to: true, reason: 'string→boolean' }); return true; }
    if (v === 'false' || v === 'no') { coerced.push({ path: path || '$', from: value, to: false, reason: 'string→boolean' }); return false; }
  }
  if (t === 'string' && (typeof value === 'number' || typeof value === 'boolean')) {
    coerced.push({ path: path || '$', from: value, to: String(value), reason: `${typeof value}→string` });
    return String(value);
  }
  return value;
}

function validateNode(value, schema, path, state) {
  const t = schema?.type;
  // Coerce light type mismatches first.
  const matches = (v) =>
    t === undefined ? true :
    t === 'array' ? Array.isArray(v) :
    t === 'object' ? typeof v === 'object' && v !== null && !Array.isArray(v) :
    t === 'number' ? typeof v === 'number' :
    t === 'boolean' ? typeof v === 'boolean' :
    t === 'string' ? typeof v === 'string' : true;
  if (!matches(value)) {
    value = coerceValue(value, schema, state.coerced, path);
    if (!matches(value)) {
      state.errors.push({ path: path || '$', message: `expected ${t}, got ${Array.isArray(value) ? 'array' : typeof value}` });
      return undefined;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    state.errors.push({ path: path || '$', message: `value not in enum [${schema.enum.join(', ')}]` });
    return undefined;
  }
  if (t === 'object' && schema.properties) {
    const out = {};
    for (const [key, sub] of Object.entries(schema.properties)) {
      if (value[key] !== undefined && value[key] !== null) {
        const v = validateNode(value[key], sub, path ? `${path}.${key}` : key, state);
        if (v !== undefined) out[key] = v;
      } else if ((schema.required ?? []).includes(key)) {
        state.missingRequired.push(path ? `${path}.${key}` : key);
      }
    }
    return out;
  }
  if (t === 'array' && schema.items && Array.isArray(value)) {
    return value.map((v, idx) => validateNode(v, schema.items, `${path || '$'}[${idx}]`, state));
  }
  return value;
}

/**
 * extract-json: parse the best candidate JSON from text against a schema subset.
 * @returns {{data, missingRequired, coerced, confidence, candidateCount}}
 * @throws {code:'no_text'|'invalid_schema'} → 400; {code:'no_json_found'} → 400
 */
export function extractJsonFromText(text, schema) {
  if (typeof text !== 'string' || text.length === 0) {
    throw Object.assign(new Error('Provide a non-empty `text` field'), { code: 'missing_text', status: 400 });
  }
  const ns = normalizeSchema(schema);
  if (!ns.ok) throw Object.assign(new Error(ns.message), { code: ns.error, status: 400 });

  const candidates = findJsonCandidates(text);
  const attempts = [];
  for (const cand of candidates) {
    let parsed;
    try { parsed = JSON.parse(cand); } catch { continue; }
    const state = { coerced: [], missingRequired: [], errors: [] };
    const data = validateNode(parsed, schema ?? {}, '', state);
    attempts.push({
      data, parsed,
      missingRequired: state.missingRequired,
      coerced: state.coerced,
      errors: state.errors,
      score: state.errors.length * 10 + state.missingRequired.length,
    });
  }
  if (attempts.length === 0) {
    throw Object.assign(
      new Error('No parseable JSON found in text (checked code fences and brace-balance matching)'),
      { code: 'no_json_found', status: 400, candidateCount: candidates.length },
    );
  }
  attempts.sort((a, b) => a.score - b.score || (JSON.stringify(b.parsed) ?? '').length - (JSON.stringify(a.parsed) ?? '').length);
  const best = attempts[0];
  const penalty = best.coerced.length * 0.1 + best.missingRequired.length * 0.2 + best.errors.length * 0.3;
  const confidence = Math.max(0, Math.round((1 - Math.min(penalty, 0.95)) * 100) / 100);
  return {
    data: best.data,
    missingRequired: best.missingRequired,
    coerced: best.coerced,
    confidence,
    candidateCount: candidates.length,
  };
}

// ------------------------------------------------------------------ csv2json

function detectDelimiter(sample) {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? '';
  let inStr = false;
  const counts = { ',': 0, ';': 0, '|': 0, '\t': 0 };
  for (const c of firstLine) {
    if (c === '"') inStr = !inStr;
    else if (!inStr && c in counts) counts[c]++;
  }
  let best = ',';
  let bestN = 0;
  for (const [d, n] of Object.entries(counts)) {
    if (n > bestN) { best = d; bestN = n; }
  }
  if (bestN === 0) {
    // try second line (some files have quoted multi-char first line)
    for (const [d, n] of Object.entries(counts)) if (n > bestN) { best = d; bestN = n; }
  }
  return best;
}

/** Parse CSV text into rows (state machine: quotes, "" escape, \r\n). */
export function parseCsv(text, delimiter) {
  const rows = [];
  let row = [];
  let field = '';
  let inStr = false;
  let i = 0;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); rows.push(row); row = []; };
  while (i < text.length) {
    const c = text[i];
    if (inStr) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inStr = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"' && field === '') { inStr = true; i++; continue; }
    if (c === delimiter) { pushField(); i++; continue; }
    if (c === '\r') { i++; continue; }
    if (c === '\n') { pushRow(); i++; continue; }
    field += c; i++;
  }
  if (field !== '' || row.length > 0) pushRow();
  // drop fully-empty trailing rows
  while (rows.length && rows[rows.length - 1].every((f) => f === '')) rows.pop();
  return rows;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const NULL_TOKENS = new Set(['', 'null', 'NULL', 'None', 'none', 'nil', 'NIL', 'NaN', '-']);

function inferCell(value) {
  if (NULL_TOKENS.has(value)) return null;
  if (value === 'true' || value === 'TRUE' || value === 'True') return true;
  if (value === 'false' || value === 'FALSE' || value === 'False') return false;
  if (/^[+-]?\d+$/.test(value) && !/^[+-]?0\d/.test(value)) return Number(value);
  if (/^[+-]?\d+\.\d+$/.test(value)) return Number(value);
  if (/^[+-]?(\d+\.?\d*|\.\d+)[eE][+-]?\d+$/.test(value)) return Number(value);
  if (ISO_DATE_RE.test(value)) return value; // ISO date: kept as string (JSON-native)
  return value;
}

/**
 * csv2json: raw CSV text → array of objects with type inference
 * (number / boolean / ISO-date-string / null). First row = header.
 */
export function csvToJson(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw Object.assign(new Error('Provide a non-empty CSV body'), { code: 'missing_csv', status: 400 });
  }
  const delimiter = detectDelimiter(text);
  const rows = parseCsv(text, delimiter);
  if (rows.length < 1) {
    throw Object.assign(new Error('CSV has no rows'), { code: 'invalid_csv', status: 400 });
  }
  const headers = rows[0].map((h, idx) => h.trim() || `column_${idx + 1}`);
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const obj = {};
    headers.forEach((h, idx) => { obj[h] = inferCell(rows[r][idx] ?? ''); });
    out.push(obj);
  }
  return { data: out, delimiter: delimiter === '\t' ? '\\t' : delimiter, rowCount: out.length };
}

/** Escape a cell for RFC 4180 CSV output. */
function csvEscape(v) {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * json2csv: array of objects → CSV string. Columns = union of keys in
 * first-seen order. Nested objects/arrays are JSON-stringified. Non-array
 * input throws 400.
 */
export function jsonToCsv(input) {
  if (!Array.isArray(input)) {
    throw Object.assign(new Error('Body must be a JSON array of objects'), { code: 'invalid_body', status: 400 });
  }
  if (input.some((r) => typeof r !== 'object' || r === null || Array.isArray(r))) {
    throw Object.assign(new Error('All rows must be JSON objects'), { code: 'invalid_body', status: 400 });
  }
  const columns = [];
  const seen = new Set();
  for (const row of input) {
    for (const k of Object.keys(row)) {
      if (!seen.has(k)) { seen.add(k); columns.push(k); }
    }
  }
  const lines = [columns.map(csvEscape).join(',')];
  for (const row of input) {
    lines.push(columns.map((c) => csvEscape(row[c])).join(','));
  }
  return { csv: lines.join('\r\n'), columns, rowCount: input.length };
}

// -------------------------------------------------------------- email-verify

const DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org',
  '10minutemail.com', '10minutemail.net', 'temp-mail.org', 'tempmail.com',
  'tempmail.net', 'tempmailo.com', 'yopmail.com', 'yopmail.net', 'throwawaymail.com',
  'trashmail.com', 'trashmail.de', 'trash-mail.com', 'sharklasers.com', 'getnada.com',
  'nada.email', 'dispostable.com', 'maildrop.cc', 'fakeinbox.com', 'mailnesia.com',
  'tempinbox.com', 'spam4.me', 'grr.la', 'mytrashmail.com', 'mohmal.com', 'emailondeck.com',
  'emailtemporario.com.br', 'throwam.com', 'mintemail.com', 'spamgourmet.com', 'burnermail.io',
  'mailcatch.com', 'inboxbear.com', 'harakirimail.com', 'mailtemp.net', 'linshiyouxiang.net',
  'moakt.com', 'tmpmail.org', 'tempmailaddress.com', 'email-fake.com', 'fakemail.net',
  'instantemailaddress.com', 'tempr.email', 'discard.email', 'spambox.us', 'muellmail.com',
  'superrito.com', '1secmail.com', '1secmail.net', '1secmail.org', 'esiix.com', 'wwjmp.com',
]);

const DISPOSABLE_HEURISTIC_RE = /(temp|trash|fake|burner|disposable|throwaway|10min|mailinator|guerrilla|yopmail|spam|discard|secmail)/i;

const ROLE_ACCOUNTS = new Set([
  'info', 'admin', 'administrator', 'support', 'sales', 'contact', 'help', 'billing',
  'webmaster', 'postmaster', 'hostmaster', 'noreply', 'no-reply', 'donotreply',
  'office', 'team', 'hello', 'mail', 'root', 'abuse', 'security', 'marketing',
  'hr', 'jobs', 'careers', 'service', 'enquiries', 'inquiries', 'press', 'legal',
]);

/** RFC-lite syntax check (not full RFC 5322). */
function checkSyntax(email) {
  if (typeof email !== 'string' || email.length === 0 || email.length > 254) {
    return { ok: false, reason: 'email must be a non-empty string of ≤254 chars' };
  }
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) {
    return { ok: false, reason: 'missing or misplaced @' };
  }
  if (email.indexOf('@') !== at) return { ok: false, reason: 'multiple @ characters' };
  const [local, domain] = [email.slice(0, at), email.slice(at + 1)];
  if (local.length > 64) return { ok: false, reason: 'local part > 64 chars' };
  if (!/^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+$/.test(local)) {
    return { ok: false, reason: 'local part has invalid characters' };
  }
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return { ok: false, reason: 'local part has leading/trailing/double dot' };
  }
  if (!/^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(domain)) {
    return { ok: false, reason: 'domain is not a valid hostname (labels + TLD)' };
  }
  const tld = domain.split('.').pop();
  if (!/^[A-Za-z]{2,}$/.test(tld)) return { ok: false, reason: 'TLD must be alphabetic (≥2 chars)' };
  return { ok: true, local, domain: domain.toLowerCase() };
}

/**
 * MX lookup via DNS-over-HTTPS (cloudflare-dns.com, application/dns-json).
 * @returns {{hasMx: boolean, mx: string[], error?: string}}
 */
export async function lookupMx(domain, fetchImpl = fetch) {
  let data;
  try {
    data = await fetchBoundedJson(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`,
      { headers: { accept: 'application/dns-json' } },
      'doh-mx',
      fetchImpl,
      false, // fixed allow-listed upstream — no SSRF guard needed
    );
  } catch (e) {
    return { hasMx: null, mx: [], error: `mx_lookup_failed: ${e.message}` };
  }
  if (data.Status !== 0) {
    // NXDOMAIN (3) → domain does not exist at all
    if (data.Status === 3) return { hasMx: false, mx: [], nxdomain: true };
    return { hasMx: null, mx: [], error: `dns status ${data.Status}` };
  }
  const answers = (data.Answer ?? []).filter((a) => a.type === 15);
  const mx = answers.map((a) => (a.data ?? '').replace(/^\d+\s+/, '').replace(/\.$/, '').toLowerCase());
  return { hasMx: mx.length > 0, mx };
}

/**
 * email-verify. Honest best-effort: syntax + domain + MX (DoH) + disposable
 * list/heuristics + role accounts. NO SMTP probe — "DELIVERABLE" means
 * "syntactically valid, domain exists and accepts mail (has MX)", not
 * "mailbox confirmed".
 */
export async function verifyEmail(email, fetchImpl = fetch) {
  const reasons = [];
  const syn = checkSyntax(email);
  if (!syn.ok) {
    return { email: String(email ?? ''), verdict: 'INVALID', reasons: [syn.reason], checks: { syntax: false }, method: 'syntax + DNS MX (DoH) + heuristics — NO SMTP probe' };
  }
  const { local, domain } = syn;
  reasons.push('syntax_ok');

  const disposable = DISPOSABLE_DOMAINS.has(domain) ||
    (domain.split('.').slice(-2).join('.').length > 0 && DISPOSABLE_HEURISTIC_RE.test(domain));
  const isRole = ROLE_ACCOUNTS.has(local.toLowerCase());

  const mxRes = await lookupMx(domain, fetchImpl);
  if (mxRes.hasMx === null) {
    reasons.push(mxRes.error ?? 'mx_lookup_failed');
    return {
      email, domain, verdict: 'RISKY', reasons, mx: null,
      disposable, role: isRole,
      checks: { syntax: true, mx: 'unknown' },
      method: 'syntax + DNS MX (DoH) + heuristics — NO SMTP probe',
    };
  }
  if (!mxRes.hasMx) {
    reasons.push(mxRes.nxdomain ? `domain does not exist (NXDOMAIN): ${domain}` : `no MX records for ${domain} (domain cannot receive mail)`);
    return {
      email, domain, verdict: 'INVALID', reasons, mx: [], disposable, role: isRole,
      checks: { syntax: true, mx: false },
      method: 'syntax + DNS MX (DoH) + heuristics — NO SMTP probe',
    };
  }
  reasons.push(`mx_ok: ${mxRes.mx.slice(0, 3).join(', ')}${mxRes.mx.length > 3 ? ` +${mxRes.mx.length - 3} more` : ''}`);

  let verdict = 'DELIVERABLE';
  if (disposable) { verdict = 'RISKY'; reasons.push(`disposable/throwaway domain: ${domain}`); }
  if (isRole) {
    if (verdict === 'DELIVERABLE') verdict = 'ROLE';
    reasons.push(`role account: ${local.toLowerCase()}@ (shared inbox, not a personal mailbox)`);
  }
  return {
    email, domain, verdict, reasons, mx: mxRes.mx, disposable, role: isRole,
    checks: { syntax: true, mx: true, disposable, role: isRole },
    method: 'syntax + DNS MX (DoH) + heuristics — NO SMTP probe',
  };
}
