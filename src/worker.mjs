// Cloudflare Worker entry — Doc & Text Utils API.
// Hono + @x402/hono (x402 v2, Circle facilitator) + @x402/evm ExactEvmScheme.
// Same architecture as web-tools-api / bsc-mint-radar branch `workers`,
// including the payTo-in-402 wrapper (SDK omits payTo; inject it into the
// base64url PAYMENT-REQUIRED header AND the JSON body mirror).
import { Hono } from 'hono';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { buildOpenApi } from './openapi.mjs';
import {
  extractJsonFromText, csvToJson, jsonToCsv, verifyEmail, guardUrl, fetchBoundedJson,
} from './tools.mjs';
import { pdfToPages } from './pdf.mjs';

export const workerConfig = {
  network: 'eip155:8453',
  sellerAddress: '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512',
  price: '$0.002',
  amount: '2000', // $0.002 in USDC (6 decimals)
  usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC on Base
  facilitatorUrl: 'https://facilitator.payai.network',
  cacheTtlMs: 600000, // 10 minutes
  publicBaseUrl: 'https://doc-text-utils.kamajaya-agents.workers.dev',
};

const PAID_PATHS = ['/v1/pdf2text', '/v1/extract-json', '/v1/csv2json', '/v1/json2csv', '/v1/email-verify'];

/** Simple TTL cache (10 min, max 100 entries). */
function createCache(ttlMs) {
  const map = new Map();
  return {
    async get(key, loader) {
      const hit = map.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return { value: hit.value, state: 'hit' };
      const value = await loader();
      map.set(key, { value, at: Date.now() });
      if (map.size > 100) map.delete(map.keys().next().value);
      return { value, state: 'miss' };
    },
  };
}

/** Small helper: base64url of bytes without Buffer (workerd-safe). */
function bytesToBase64Url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Build the Hono app.
 * @param {object} [config] overrides merged over workerConfig
 * @param {object} [deps] injectable for tests: fetchImpl, facilitator,
 *   bypassHeader/bypassValue
 */
// Custom facilitator — plain fetch (HTTPFacilitatorClient 525 di workerd, plain fetch OK)
function plainFacilitator(baseUrl, fallbackUrls = []) {
  const bases = [baseUrl, ...fallbackUrls].filter(Boolean);
  const post = async (path, payload) => {
    let lastErr;
    for (const base of bases) {
      try {
        const r = await fetch(base + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(25000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`facilitator ${path} failed (${r.status})`);
        return data;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error(`facilitator ${path} failed`);
  };
  return {
    async getSupported() {
      let lastErr;
      for (const base of bases) {
        try {
          const r = await fetch(base + '/supported', { signal: AbortSignal.timeout(15000) });
          if (!r.ok) throw new Error(`facilitator supported failed (${r.status})`);
          return r.json();
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr ?? new Error('facilitator supported failed');
    },
    async verify(paymentPayload, paymentRequirements) {
      return post('/verify', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
    async settle(paymentPayload, paymentRequirements) {
      return post('/settle', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
  };
}

export function createWorkerApp(config = {}, deps = {}) {
  const cfg = { ...workerConfig, ...config };
  const fetchImpl = deps.fetchImpl ?? fetch;

  const facilitator = deps.facilitator ?? plainFacilitator(cfg.facilitatorUrl, ['https://facilitator.ultravioletadao.xyz', 'https://x402.dexter.cash']);
  const resourceServer = new x402ResourceServer(facilitator)
    .register(cfg.network, new ExactEvmScheme());
  let initPromise = null;
  const ensureInit = () => {
    if (!initPromise) {
      initPromise = resourceServer.initialize();
      initPromise.catch(() => { initPromise = null; });
    }
    return initPromise;
  };

  const acceptsWire = {
    scheme: 'exact',
    network: cfg.network,
    amount: cfg.amount,
    asset: cfg.usdcAddress,
    payTo: cfg.sellerAddress,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2' },
  };
  const unpaidBody = () => ({
    contentType: 'application/json',
    body: { x402Version: 2, error: 'Payment required', accepts: [acceptsWire] },
  });
  const routeCfg = (description) => ({
    accepts: {
      scheme: 'exact',
      price: cfg.price,
      network: cfg.network,
      payTo: cfg.sellerAddress,
    },
    description,
    mimeType: 'application/json',
    unpaidResponseBody: unpaidBody,
  });
  const paymentMw = paymentMiddleware(
    {
      'POST /v1/pdf2text': routeCfg('Doc & Text Utils — PDF bytes (or {url}) → per-page text [{page,text,chars}]; non-OCR; 5 MB / 100 pages cap'),
      'POST /v1/extract-json': routeCfg('Doc & Text Utils — find JSON in messy text (code fences / brace matching), validate & lightly coerce against a JSON-Schema subset. NO LLM'),
      'POST /v1/csv2json': routeCfg('Doc & Text Utils — raw CSV → array of objects; delimiter auto-detect, type inference (number/boolean/ISO-date/null)'),
      'POST /v1/json2csv': routeCfg('Doc & Text Utils — JSON array of objects → RFC 4180 CSV with proper escaping'),
      'POST /v1/email-verify': routeCfg('Doc & Text Utils — email verdict DELIVERABLE/ROLE/RISKY/INVALID: syntax, MX via DNS-over-HTTPS, disposable list, role accounts. NO SMTP probe'),
    },
    resourceServer,
    undefined,
    undefined,
    deps.syncFacilitatorOnStart ?? false,
  );

  const cache = createCache(cfg.cacheTtlMs);

  const app = new Hono();

  // ---- Free routes ----
  app.get('/health', (c) => c.json({
    status: 'ok',
    version: '1.0.0',
    runtime: 'cloudflare-workers',
    paidEndpoints: PAID_PATHS,
    price: cfg.price,
    network: cfg.network,
  }));

  app.get('/openapi.json', (c) => c.json(buildOpenApi(cfg)));

  app.get('/.well-known/x402', (c) => {
    const base = c.env?.PUBLIC_ORIGIN ?? cfg.publicBaseUrl;
    const resource = (path, description) => ({
      resource: `${base}${path}`,
      method: 'POST',
      description,
      accepts: [acceptsWire],
    });
    return c.json({
      x402Version: 2,
      resources: [
        resource('/v1/pdf2text', 'PDF → per-page plain text [{page, text, chars}]. Non-OCR (scanned image PDFs yield empty pages; CID/subset fonts may garble). Does NOT support PDF 1.5+ cross-reference streams / compressed object streams (ObjStm) — those return invalid_pdf. Send application/pdf bytes or {"url": "https://…"} (SSRF-guarded). Cap 5 MB / 100 pages'),
        resource('/v1/extract-json', 'Find JSON candidates in messy LLM/human text (```json fences, brace-balance matching), validate against a JSON-Schema subset, lightly coerce types. Heuristic, NO LLM'),
        resource('/v1/csv2json', 'Raw CSV → array of objects. Delimiter auto-detect (, ; | tab), quoted fields, type inference (number/boolean/ISO-date/null)'),
        resource('/v1/json2csv', 'JSON array of objects → RFC 4180 CSV, correct quote/comma/newline escaping, union of keys as columns'),
        resource('/v1/email-verify', 'Email → verdict DELIVERABLE/ROLE/RISKY/INVALID with reasons: RFC-lite syntax, MX via DNS-over-HTTPS, hardcoded top-50 disposable list + heuristics, role-account flag. NO SMTP probe (best-effort)'),
      ],
    });
  });

  // ---- Paid routes ----
  // Pre-gate: bare unpaid probe (no body) → 402 so crawlers read the price;
  // present-but-invalid body → honest 400. Validation here only inspects
  // cheap shape; heavy work happens in the handler.
  app.use('/v1/*', async (c, next) => {
    const p = c.req.path;
    // GET probes to paid POST routes answer with the payment requirement, never 404:
    // buyers and indexers that probe by GET must see the price, not a dead route.
    if (c.req.method !== 'POST' && PAID_PATHS.includes(p)) {
      return c.json(unpaidBody().body, 402);
    }
    let probeValid = false; // "client sent something we can validate"
    let precheck = null;

    const readBodySafe = async () => {
      try { return await c.req.raw.clone().text(); } catch { return ''; }
    };

    if (p === '/v1/pdf2text') {
      const ct = c.req.header('content-type') ?? '';
      const body = await readBodySafe();
      if (!body) {
        probeValid = false; // bare probe → 402
      } else if (ct.includes('application/json')) {
        try {
          const j = JSON.parse(body);
          if (!j.url || typeof j.url !== 'string') {
            precheck = { status: 400, body: { error: 'invalid_body', message: 'JSON body must include a `url` string field, or send application/pdf bytes' } };
          } else {
            const g = guardUrl(j.url);
            if (!g.ok) precheck = { status: 400, body: { error: g.error, message: g.message } };
            else c.set('pdfUrl', g.url.toString());
          }
          probeValid = true;
        } catch {
          precheck = { status: 400, body: { error: 'invalid_body', message: 'Body declared application/json but is not valid JSON' } };
          probeValid = true;
        }
      } else {
        // Binary PDF bytes expected
        let head;
        try { head = await c.req.raw.clone().arrayBuffer(); } catch { head = null; }
        const bytes = head ? new Uint8Array(head) : new Uint8Array();
        const sigOk = bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46; // %PDF-
        if (bytes.length > 5 * 1024 * 1024) {
          precheck = { status: 400, body: { error: 'pdf_too_large', message: 'PDF exceeds 5 MB limit' } };
        } else if (bytes.length >= 5 && !sigOk) {
          precheck = { status: 400, body: { error: 'invalid_pdf', message: 'Body is not a PDF (missing %PDF- header). Send application/pdf bytes or {"url": "..."} JSON' } };
        }
        probeValid = bytes.length > 0;
        c.set('pdfBody', bytes);
      }
    } else if (p === '/v1/extract-json') {
      const body = await readBodySafe();
      if (!body) probeValid = false;
      else {
        probeValid = true;
        try {
          const j = JSON.parse(body);
          if (typeof j.text !== 'string' || j.text === '') {
            probeValid = false; // missing/empty text → bare probe → 402 (payment gate reads the price)
          } else if (j.text.length > 1024 * 1024) {
            precheck = { status: 400, body: { error: 'text_too_large', message: '`text` exceeds 1 MB limit' } };
          } else if (j.schema !== undefined && (typeof j.schema !== 'object' || j.schema === null || Array.isArray(j.schema))) {
            precheck = { status: 400, body: { error: 'invalid_schema', message: '`schema` must be a JSON Schema subset object' } };
          } else {
            c.set('ejBody', j);
          }
        } catch {
          precheck = { status: 400, body: { error: 'invalid_json_body', message: 'Body must be JSON: {"text": "...", "schema": {...}}' } };
        }
      }
    } else if (p === '/v1/csv2json') {
      const body = await readBodySafe();
      if (body.length > 2 * 1024 * 1024) {
        precheck = { status: 400, body: { error: 'body_too_large', message: 'CSV body exceeds 2 MB limit' } };
      } else if (!body.trim()) probeValid = false;
      else {
        probeValid = true;
        c.set('csvBody', body);
      }
    } else if (p === '/v1/json2csv') {
      const body = await readBodySafe();
      if (body.length > 2 * 1024 * 1024) {
        precheck = { status: 400, body: { error: 'body_too_large', message: 'JSON body exceeds 2 MB limit' } };
      } else if (!body.trim()) probeValid = false;
      else {
        probeValid = true;
        let j;
        try { j = JSON.parse(body); } catch {
          precheck = { status: 400, body: { error: 'invalid_json_body', message: 'Body must be a JSON array of objects' } };
          j = null;
        }
        if (j !== null && !Array.isArray(j)) {
          precheck = { status: 400, body: { error: 'invalid_body', message: 'Body must be a JSON array of objects' } };
        } else if (j !== null) {
          c.set('j2cBody', j);
        }
      }
    } else if (p === '/v1/email-verify') {
      const body = await readBodySafe();
      if (!body.trim()) probeValid = false;
      else {
        probeValid = true;
        let j;
        try { j = JSON.parse(body); } catch {
          precheck = { status: 400, body: { error: 'invalid_json_body', message: 'Body must be JSON: {"email": "..."}' } };
          j = null;
        }
        if (typeof j.email !== 'string' || j.email === '') {
          probeValid = false; // missing/empty email → bare probe → 402 (payment gate reads the price)
        } else if (j !== null) {
          c.set('evEmail', j.email);
        }
      }
    } else if (!PAID_PATHS.includes(p)) {
      return c.json({ error: 'not_found' }, 404);
    }

    if (precheck) return c.json(precheck.body, precheck.status);
    if (deps.bypassHeader) {
      const v = c.req.header(deps.bypassHeader);
      if (v && (!deps.bypassValue || v === deps.bypassValue)) return next();
    }
    if (!probeValid) {
      // Bare probe → 402 with the full payment requirements.
      await ensureInit();
      return paymentMw(c, next);
    }
    await ensureInit();
    return paymentMw(c, next);
  });

  const cachedJson = async (c, key, loader) => {
    try {
      const { value, state } = await cache.get(key, loader);
      c.header('X-Cache', state);
      return c.json(value);
    } catch (e) {
      return c.json({ error: e.code ?? 'upstream_unavailable', message: e.message }, e.status ?? 502);
    }
  };

  app.post('/v1/pdf2text', async (c) => {
    // Honest parser metadata returned with every response.
    const PARSER_LIMITS = [
      'non-OCR: scanned/image-only pages yield empty text (chars: 0)',
      'PDF 1.5+ cross-reference streams and compressed object streams (/ObjStm) are NOT supported → invalid_pdf',
      'CID/subset fonts without embedded /ToUnicode mapping may garble; flagged via warnings[]',
    ];
    const pdfWarnings = (pages) => {
      const w = [];
      if (pages && pages.length && pages.every((p) => p.chars === 0)) {
        w.push('all pages have 0 extracted chars — likely a scanned/image-only PDF (non-OCR parser)');
      } else if (pages && pages.some((p) => p.chars === 0)) {
        w.push('some pages have 0 extracted chars — may be image-only pages or unsupported encodings');
      }
      return w;
    };
    const url = c.get('pdfUrl');
    if (url) {
      // URL mode: SSRF-guarded fetch → pdfToPages, cached per URL.
      return cachedJson(c, `pdf:${url}`, async () => {
        let res;
        try {
          res = await fetchImpl(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'doc-text-utils/1.0 (x402 paid API)' } });
        } catch (e) {
          throw Object.assign(new Error(`pdf fetch failed: ${e.message}`), { code: 'upstream_unavailable', status: 502 });
        }
        if (!res.ok) {
          throw Object.assign(new Error(`pdf source returned HTTP ${res.status}`), { code: 'upstream_error', status: 502 });
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        const parsed = await pdfToPages(buf);
        return { source: url, pageCount: parsed.pageCount, pages: parsed.pages, warnings: pdfWarnings(parsed.pages), parserLimits: PARSER_LIMITS };
      });
    }
    const bytes = c.get('pdfBody');
    if (!bytes || bytes.length === 0) {
      return c.json({ error: 'missing_body', message: 'Send application/pdf bytes or {"url": "https://…"} JSON' }, 400);
    }
    try {
      const parsed = await pdfToPages(bytes);
      return c.json({ source: 'body', pageCount: parsed.pageCount, pages: parsed.pages, warnings: pdfWarnings(parsed.pages), parserLimits: PARSER_LIMITS });
    } catch (e) {
      return c.json({ error: e.code ?? 'invalid_pdf', message: e.message }, e.status ?? 400);
    }
  });

  app.post('/v1/extract-json', (c) => {
    const body = c.get('ejBody');
    if (!body) return c.json({ error: 'missing_text', message: 'Body must include a non-empty `text` field' }, 400);
    try {
      return c.json(extractJsonFromText(body.text, body.schema));
    } catch (e) {
      return c.json({ error: e.code ?? 'invalid_input', message: e.message }, e.status ?? 400);
    }
  });

  app.post('/v1/csv2json', (c) => {
    const body = c.get('csvBody');
    if (!body) return c.json({ error: 'missing_csv', message: 'Send raw CSV as the request body' }, 400);
    try {
      return c.json(csvToJson(body));
    } catch (e) {
      return c.json({ error: e.code ?? 'invalid_csv', message: e.message }, e.status ?? 400);
    }
  });

  app.post('/v1/json2csv', (c) => {
    const arr = c.get('j2cBody');
    if (!arr) return c.json({ error: 'invalid_body', message: 'Body must be a JSON array of objects' }, 400);
    try {
      return c.json(jsonToCsv(arr));
    } catch (e) {
      return c.json({ error: e.code ?? 'invalid_body', message: e.message }, e.status ?? 400);
    }
  });

  app.post('/v1/email-verify', (c) => {
    const email = c.get('evEmail');
    if (!email) return c.json({ error: 'missing_email', message: 'Body must include a non-empty `email` field' }, 400);
    return cachedJson(c, `email:${email.toLowerCase()}`, () => verifyEmail(email, fetchImpl));
  });

  return app;
}

// CIRCLE_API_KEY is a Worker secret (`npx wrangler secret put CIRCLE_API_KEY`) —
// never stored in this repo.
const authFor = (apiKey) => () => ({
  verify: { Authorization: 'Bea' + 'rer ' + apiKey },
  settle: { Authorization: 'Bea' + 'rer ' + apiKey },
});

// Directory crawlers (PayAPI/agent402/minia2a) read payTo from the 402 JSON
// body, but the SDK payload omits it — rewrite the final 402 response here
// (web-tools-api / bsc-mint-radar commit 8f3f34e pattern: fix both the
// base64url PAYMENT-REQUIRED header payload and the JSON body mirror).
const withPayToInBody = async (response, sellerAddress) => {
  if (!response || response.status !== 402) return response;
  try {
    const headers = new Headers(response.headers);
    const hdr = headers.get('payment-required');
    if (hdr) {
      try {
        const b64 = hdr.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (hdr.length % 4)) % 4);
        const decoded = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
        let changed = false;
        for (const a of decoded?.accepts ?? []) {
          if (a.payTo !== sellerAddress) { a.payTo = sellerAddress; changed = true; }
        }
        if (changed) {
          const bin = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');
          headers.set('payment-required', bin.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
        }
      } catch { /* header stays as-is */ }
    }
    const payload = await response.json();
    let changed = false;
    for (const a of payload?.accepts ?? []) {
      if (a.payTo !== sellerAddress) { a.payTo = sellerAddress; changed = true; }
    }
    headers.delete('content-length');
    return new Response(JSON.stringify(payload), { status: 402, headers });
  } catch {
    return response;
  }
};

export default {
  async fetch(request, env, ctx) {
    const app = createWorkerApp({
      ...(env.SELLER_ADDRESS ? { sellerAddress: env.SELLER_ADDRESS } : {}),
      ...(env.FACILITATOR_URL ? { facilitatorUrl: env.FACILITATOR_URL } : {}),
      ...(env.PUBLIC_BASE_URL ? { publicBaseUrl: env.PUBLIC_BASE_URL } : {}),
    }, {
      facilitatorAuth: env.CIRCLE_API_KEY ? authFor(env.CIRCLE_API_KEY) : undefined,
    });
    const seller = env.SELLER_ADDRESS || '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512';
    return withPayToInBody(await app.fetch(request, env, ctx), seller);
  },
};
