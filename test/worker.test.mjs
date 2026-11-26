// Worker tests — vitest. Exercises the Hono app via app.request() with an
// in-memory stub facilitator (no network) and a fully mocked fetchImpl.
// Fixture PDFs are built in-memory (zlib deflate = PDF FlateDecode).
import { describe, it, expect } from 'vitest';
import { deflateSync } from 'node:zlib';
import { createWorkerApp, workerConfig } from '../src/worker.mjs';
import { pdfToPages } from '../src/pdf.mjs';
import {
  extractJsonFromText, findJsonCandidates, csvToJson, jsonToCsv,
  guardUrl, verifyEmail,
} from '../src/tools.mjs';

const SELLER = '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PRICE = '$0.002';
const AMOUNT = '2000';

// ------------------------------------------------------------- PDF fixtures

function pdfEscape(s) {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Build a minimal 2-page PDF; content streams compressed (FlateDecode). */
function buildFixturePdf(pagesText, { compress = true } = {}) {
  const objects = [];
  const pageObjNums = [];
  // objects: 1 = catalog, 2 = pages, 3.. = per page: (content, page)
  let num = 3;
  for (const text of pagesText) {
    const contentNum = num++;
    const pageNum = num++;
    const lines = text.split('\n')
      .map((l) => `BT /F1 12 Tf 72 720 Td (${pdfEscape(l)}) Tj ET`)
      .join('\n');
    const content = compress ? deflateSync(Buffer.from(lines)) : Buffer.from(lines);
    objects[contentNum] = `${contentNum} 0 obj\n<< /Length ${content.length} /Filter ${compress ? '/FlateDecode' : 'None'} >>\nstream\n${content.toString('latin1')}\nendstream\nendobj\n`;
    objects[pageNum] = `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${contentNum} 0 R >>\nendobj\n`;
    pageObjNums.push(pageNum);
  }
  const kids = pageObjNums.map((n) => `${n} 0 R`).join(' ');
  objects[1] = `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  objects[2] = `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageObjNums.length} >>\nendobj\n`;
  let out = '%PDF-1.4\n';
  for (let i = 1; i < objects.length; i++) out += objects[i];
  out += 'trailer\n<< /Root 1 0 R >>\n%%EOF';
  return Buffer.from(out, 'latin1');
}

const FIXTURE_PDF = buildFixturePdf([
  'Invoice #2026-001',
  'Total due: $150.00',
], {});
const UNCOMPRESSED_PDF = buildFixturePdf(['Hello page one', 'Second line'], { compress: false });

function pdfBytesResponse(bytes) {
  return {
    ok: true, status: 200,
    headers: new Headers({ 'content-type': 'application/pdf' }),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

// ------------------------------------------------------------------ mock fetch

function mockFetch(overrides = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url) });
    const ov = Object.entries(overrides).find(([k]) => String(url).includes(k));
    if (ov) {
      if (ov[1] === 'throw') throw new Error('network unreachable');
      if (ov[1] === 'http503') return { ok: false, status: 503, headers: new Headers(), text: async () => 'unavailable' };
      if (ov[1] === 'pdf') return pdfBytesResponse(FIXTURE_PDF);
    }
    if (String(url).includes('cloudflare-dns.com/dns-query')) {
      const name = decodeURIComponent(String(url).match(/name=([^&]+)/)?.[1] ?? '');
      const hasMx = !name.startsWith('nomx.');
      const body = hasMx
        ? { Status: 0, Answer: [{ type: 15, data: '10 mx.example.com.' }] }
        : { Status: 0, Answer: [] };
      return {
        ok: true, status: 200, headers: new Headers(),
        text: async () => JSON.stringify(body), json: async () => body,
      };
    }
    if (/^https?:\/\//.test(String(url))) return pdfBytesResponse(FIXTURE_PDF);
    return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
  };
  fn.calls = calls;
  return fn;
}

function makeApp(overrides = {}, extraDeps = {}) {
  return createWorkerApp(overrides, {
    fetchImpl: mockFetch(),
    facilitator: stubFacilitator(),
    bypassHeader: 'x-test-bypass',
    bypassValue: 'letmein',
    ...extraDeps,
  });
}

function stubFacilitator() {
  return {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
      extensions: [],
    }),
    verify: async () => ({ isValid: true, payer: '0x1234567890abcdef1234567890abcdef12345678' }),
    settle: async () => ({ success: true, transaction: '0xdeadbeef', network: 'eip155:8453' }),
  };
}

const bypass = { 'x-test-bypass': 'letmein' };

function decodePaymentHeader(res) {
  const hdr = res.headers.get('payment-required');
  expect(hdr).toBeTruthy();
  const b64 = hdr.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (hdr.length % 4)) % 4);
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
}

// ------------------------------------------------------------------- tests

describe('free routes', () => {
  it('GET /health → 200 with paid endpoints and $0.002 price', async () => {
    const res = await makeApp().request('/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.price).toBe(PRICE);
    expect(body.amount ?? undefined).toBeUndefined();
    expect(body.network).toBe('eip155:8453');
    expect(body.paidEndpoints).toContain('/v1/pdf2text');
  });

  it('GET /openapi.json → all paid paths with x-payment-info (payTo + price)', async () => {
    const res = await makeApp().request('/openapi.json');
    const body = await res.json();
    for (const p of ['/v1/pdf2text', '/v1/extract-json', '/v1/csv2json', '/v1/json2csv', '/v1/email-verify']) {
      expect(body.paths[p]).toBeTruthy();
      expect(body.paths[p].post['x-payment-info'].payTo).toBe(SELLER);
      expect(body.paths[p].post['x-payment-info'].price).toBe(PRICE);
    }
  });

  it('GET /.well-known/x402 → manifest lists paid resources with accepts.payTo + amount 2000', async () => {
    const res = await makeApp().request('/.well-known/x402');
    const body = await res.json();
    expect(body.x402Version).toBe(2);
    const paths = body.resources.map((r) => new URL(r.resource).pathname);
    for (const p of ['/v1/pdf2text', '/v1/extract-json', '/v1/csv2json', '/v1/json2csv', '/v1/email-verify']) {
      expect(paths).toContain(p);
    }
    const acc = body.resources[0].accepts[0];
    expect(acc.payTo).toBe(SELLER);
    expect(acc.amount).toBe(AMOUNT);
    expect(acc.asset).toBe(USDC_BASE);
    expect(acc.network).toBe('eip155:8453');
  });
});

describe('bare probes → 402 with payTo in header AND body', () => {
  for (const [path, label] of [
    ['/v1/pdf2text', 'empty body'],
    ['/v1/extract-json', 'empty body'],
    ['/v1/csv2json', 'empty body'],
    ['/v1/json2csv', 'empty body'],
    ['/v1/email-verify', 'empty body'],
  ]) {
    it(`POST ${path} (${label}) → 402, PAYMENT-REQUIRED header decodes to payTo`, async () => {
      const res = await makeApp().request(path, { method: 'POST' });
      expect(res.status).toBe(402);
      const decoded = decodePaymentHeader(res);
      expect(decoded.accepts[0].payTo).toBe(SELLER);
      const body = await res.json();
      expect(body.accepts[0].payTo).toBe(SELLER);
      expect(body.accepts[0].amount).toBe(AMOUNT);
      expect(res.headers.get('payment-required')).toBeTruthy();
    });
  }
});

describe('invalid params → 400 (pre-gate, before payment)', () => {
  it('pdf2text JSON body without url → 400', async () => {
    const res = await makeApp().request('/v1/pdf2text', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nope: 1 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_body');
  });

  it('pdf2text SSRF-guard: url=http://127.0.0.1/x.pdf → 400 blocked_target', async () => {
    const res = await makeApp().request('/v1/pdf2text', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1/secret.pdf' }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('blocked_target');
  });

  it('pdf2text non-PDF bytes → 400 invalid_pdf', async () => {
    const res = await makeApp().request('/v1/pdf2text', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'not a pdf at all',
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_pdf');
  });

  it('extract-json missing text (bare probe) → 402 with payTo in header & body', async () => {
    const res = await makeApp().request('/v1/extract-json', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ schema: {} }),
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.accepts[0].payTo).toBe('0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512');
  });

  it('json2csv non-array body → 400', async () => {
    const res = await makeApp().request('/v1/json2csv', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_body');
  });

  it('email-verify missing email (bare probe) → 402 with payTo', async () => {
    const res = await makeApp().request('/v1/email-verify', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.accepts[0].payTo).toBe('0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512');
  });
});

describe('pdf2text', () => {
  it('fixture PDF bytes (FlateDecode) → per-page text with chars', async () => {
    const res = await makeApp().request('/v1/pdf2text', {
      method: 'POST', headers: { ...bypass, 'content-type': 'application/pdf' }, body: FIXTURE_PDF,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.pageCount).toBe(2);
    expect(body.pages[0]).toEqual({ page: 1, text: 'Invoice #2026-001', chars: 17 });
    expect(body.pages[1].text).toContain('Total due: $150.00');
    expect(body.pages[1].chars).toBeGreaterThan(0);
  });

  it('fixture PDF via {url} (mock upstream, SSRF-safe) → same result + X-Cache', async () => {
    const app = makeApp();
    const res = await app.request('/v1/pdf2text', {
      method: 'POST', headers: { ...bypass, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/doc.pdf' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('https://example.com/doc.pdf');
    expect(body.pages.length).toBe(2);
    const res2 = await app.request('/v1/pdf2text', {
      method: 'POST', headers: { ...bypass, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/doc.pdf' }),
    });
    expect(res2.headers.get('x-cache')).toBe('hit');
  });

  it('uncompressed PDF → text extracted too', async () => {
    const res = await makeApp().request('/v1/pdf2text', {
      method: 'POST', headers: { ...bypass, 'content-type': 'application/pdf' }, body: UNCOMPRESSED_PDF,
    });
    const body = await res.json();
    expect(body.pages[0].text).toBe('Hello page one');
  });

  it('upstream PDF fetch 503 → 502 upstream_error', async () => {
    const res = await makeApp({}, { fetchImpl: mockFetch({ 'example.com': 'http503' }) }).request('/v1/pdf2text', {
      method: 'POST', headers: { ...bypass, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/doc.pdf' }),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe('upstream_error');
  });

  it('image-only (no text operators) PDF → empty page texts, honest chars=0', async () => {
    const empty = buildFixturePdf([' ']);
    const parsed = await pdfToPages(new Uint8Array(empty));
    expect(parsed.pages[0].chars).toBe(0);
  });
});

describe('extract-json', () => {
  it('code-fence ```json block → parsed data', () => {
    const out = extractJsonFromText(
      'Sure! Here it is:\n```json\n{"name": "Ada", "age": 36}\n```\nHope that helps.',
      { type: 'object', properties: { name: { type: 'string' }, age: { type: 'number' } }, required: ['name', 'age'] },
    );
    expect(out.data).toEqual({ name: 'Ada', age: 36 });
    expect(out.missingRequired).toEqual([]);
    expect(out.coerced).toEqual([]);
    expect(out.confidence).toBe(1);
  });

  it('messy text without fences → brace-balance matching finds embedded JSON', () => {
    const out = extractJsonFromText(
      'The answer is {"status": "ok", "count": 3} as returned by the API today.',
      { type: 'object', properties: { status: { type: 'string' }, count: { type: 'number' } } },
    );
    expect(out.data.status).toBe('ok');
    expect(out.data.count).toBe(3);
  });

  it('type coercion: string "5" → number 5, "true" → true, coerced reported', () => {
    const out = extractJsonFromText(
      '{"qty": "5", "active": "true"}',
      { type: 'object', properties: { qty: { type: 'number' }, active: { type: 'boolean' } } },
    );
    expect(out.data).toEqual({ qty: 5, active: true });
    expect(out.coerced.length).toBe(2);
    expect(out.coerced[0].reason).toBe('string→number');
    expect(out.confidence).toBeLessThan(1);
  });

  it('missing required key → data without it, missingRequired listed', () => {
    const out = extractJsonFromText(
      '```json\n{"name": "Kim"}\n```',
      { type: 'object', properties: { name: { type: 'string' }, email: { type: 'string' } }, required: ['name', 'email'] },
    );
    expect(out.data).toEqual({ name: 'Kim' });
    expect(out.missingRequired).toEqual(['email']);
    expect(out.confidence).toBe(0.8);
  });

  it('no parseable JSON in text → throws no_json_found (400)', () => {
    expect(() => extractJsonFromText('just words, nothing here', {})).toThrowError(/No parseable JSON/);
  });

  it('nested schema: array items validated & coerced', () => {
    const out = extractJsonFromText(
      '{"items": [{"price": "12.5"}, {"price": "3"}]}',
      { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { price: { type: 'number' } } } } } },
    );
    expect(out.data.items).toEqual([{ price: 12.5 }, { price: 3 }]);
    expect(out.coerced.length).toBe(2);
  });

  it('findJsonCandidates: fences first, then balanced braces honoring strings', () => {
    const cands = findJsonCandidates('x {"a": "}{"} y');
    expect(cands.some((c) => { try { return JSON.parse(c).a === '}{'; } catch { return false; } })).toBe(true);
  });
});

describe('csv2json / json2csv', () => {
  it('comma CSV with quotes → array of objects', () => {
    const out = csvToJson('name,city\n"Ali, Jr",Jakarta\nBudi,Bandung');
    expect(out.delimiter).toBe(',');
    expect(out.rowCount).toBe(2);
    expect(out.data[0]).toEqual({ name: 'Ali, Jr', city: 'Jakarta' });
    expect(out.data[1]).toEqual({ name: 'Budi', city: 'Bandung' });
  });

  it('semicolon + pipe + tab delimiter auto-detect', () => {
    expect(csvToJson('a;b\n1;2').delimiter).toBe(';');
    expect(csvToJson('a|b\n1|2').delimiter).toBe('|');
    expect(csvToJson('a\tb\n1\t2').delimiter).toBe('\\t');
  });

  it('type inference: number, boolean, ISO date kept as string, null tokens', () => {
    const out = csvToJson('id,active,due,note\n42,true,2024-01-15,null\n7,false,2024-02-01,-');
    expect(out.data[0]).toEqual({ id: 42, active: true, due: '2024-01-15', note: null });
    expect(out.data[1]).toEqual({ id: 7, active: false, due: '2024-02-01', note: null });
  });

  it('escaped quotes "" inside quoted field survive', () => {
    const out = csvToJson('q\n"He said ""hi"""');
    expect(out.data[0].q).toBe('He said "hi"');
  });

  it('json2csv escapes quotes, commas, newlines (RFC 4180)', () => {
    const out = jsonToCsv([{ a: 'has,comma', b: 'has"quote', c: 'line1\nline2' }]);
    expect(out.columns).toEqual(['a', 'b', 'c']);
    const rows = out.csv.split('\r\n');
    expect(rows[0]).toBe('a,b,c');
    expect(rows[1]).toBe('"has,comma","has""quote","line1\nline2"');
  });

  it('json2csv: union of keys in first-seen order, null → empty cell', () => {
    const out = jsonToCsv([{ x: 1 }, { y: 2, x: null }]);
    expect(out.columns).toEqual(['x', 'y']);
    expect(out.csv.split('\r\n')[2]).toBe(',2');
  });

  it('empty CSV body → throws 400', () => {
    expect(() => csvToJson('   ')).toThrowError();
  });
});

describe('email-verify', () => {
  it('valid personal address with MX → DELIVERABLE', async () => {
    const out = await verifyEmail('budi.santoso@example.com', mockFetch());
    expect(out.verdict).toBe('DELIVERABLE');
    expect(out.role).toBe(false);
    expect(out.disposable).toBe(false);
    expect(out.mx).toEqual(['mx.example.com']);
  });

  it('role account info@ → ROLE', async () => {
    const out = await verifyEmail('support@example.com', mockFetch());
    expect(out.verdict).toBe('ROLE');
    expect(out.role).toBe(true);
  });

  it('disposable domain (hardcoded list) → RISKY', async () => {
    const out = await verifyEmail('x@mailinator.com', mockFetch());
    expect(out.verdict).toBe('RISKY');
    expect(out.disposable).toBe(true);
  });

  it('invalid syntax / bad TLD → INVALID without DNS call', async () => {
    const fetcher = mockFetch();
    const out = await verifyEmail('not-an-email', fetcher);
    expect(out.verdict).toBe('INVALID');
    expect(fetcher.calls.length).toBe(0);
    const out2 = await verifyEmail('a@b.c', fetcher);
    expect(out2.verdict).toBe('INVALID');
  });

  it('domain without MX → INVALID with reason', async () => {
    const out = await verifyEmail('user@nomx.example.com', mockFetch());
    expect(out.verdict).toBe('INVALID');
    expect(out.reasons.join(' ')).toMatch(/no MX|cannot receive mail/);
  });

  it('worker endpoint: email-verify cached (X-Cache miss → hit, 1 DNS call)', async () => {
    const fetcher = mockFetch();
    const app = makeApp({}, { fetchImpl: fetcher });
    const res1 = await app.request('/v1/email-verify', {
      method: 'POST', headers: { ...bypass, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'budi@example.com' }),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get('x-cache')).toBe('miss');
    const res2 = await app.request('/v1/email-verify', {
      method: 'POST', headers: { ...bypass, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'budi@example.com' }),
    });
    expect(res2.headers.get('x-cache')).toBe('hit');
    expect(fetcher.calls.filter((c) => c.url.includes('dns-query')).length).toBe(1);
  });
});

describe('shared architecture', () => {
  it('SSRF guardUrl blocks private targets, allows public', () => {
    expect(guardUrl('http://10.0.0.5/x').ok).toBe(false);
    expect(guardUrl('http://localhost/x').ok).toBe(false);
    expect(guardUrl('file:///etc/passwd').ok).toBe(false);
    expect(guardUrl('https://example.com/doc.pdf').ok).toBe(true);
  });

  it('unknown paid-ish path under /v1 → 404; unknown root path → 404', async () => {
    const app = makeApp();
    expect((await app.request('/v1/nope', { method: 'POST' })).status).toBe(404);
    expect((await app.request('/nope')).status).toBe(404);
  });

  it('paid probe 402 works without bypass header (no credentials in code)', async () => {
    const res = await makeApp().request('/v1/extract-json', { method: 'POST' });
    expect(res.status).toBe(402);
    const body = await res.json();
    expect(body.accepts[0].payTo).toBe(SELLER);
    expect(body.x402Version).toBe(2);
  });
});
