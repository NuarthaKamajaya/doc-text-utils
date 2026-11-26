# Doc & Text Utils API

Cloudflare Workers + x402 v2 paid API for document & text utilities.

- **Price:** $0.002 USDC per request (amount `2000`, 6 decimals) on Base (`eip155:8453`), USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`
- **payTo:** `0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512`
- **Facilitator:** Circle (`https://api.circle.com/v1/facilitator/x402`) — set `CIRCLE_API_KEY` via `npx wrangler secret put CIRCLE_API_KEY`. No secrets in code.

## Paid endpoints (POST)

| Path | Input | Output |
|---|---|---|
| `/v1/pdf2text` | `application/pdf` bytes, **or** JSON `{"url": "https://…"}` | `{source, pageCount, pages: [{page, text, chars}]}` |
| `/v1/extract-json` | `{"text": "...", "schema": {...}}` | `{data, missingRequired, coerced, confidence, candidateCount}` |
| `/v1/csv2json` | raw CSV body | `{data: [...], delimiter, rowCount}` |
| `/v1/json2csv` | JSON array of objects | `{csv, columns, rowCount}` |
| `/v1/email-verify` | `{"email": "…"}` | `{verdict: DELIVERABLE/ROLE/RISKY/INVALID, reasons, mx, disposable, role}` |

Bare probe (empty body) → `402` with payment requirements; **payTo appears both in the base64url `PAYMENT-REQUIRED` header and the JSON body** (x402 v2 SDK omits it — we rewrite it). Present-but-invalid body → honest `400`.

## Free endpoints

- `GET /health`
- `GET /openapi.json` — all 5 paid paths with `x-payment-info`
- `GET /.well-known/x402` — x402 v2 manifest, 5 resources

## Honest limitations (read before relying on this)

- **pdf2text is NON-OCR.** It extracts text from PDF text operators (`Tj`/`TJ`/`'`/`"`) in page content streams (FlateDecode inflated via `DecompressionStream('deflate')`, uncompressed streams passed through). Scanned/image-only PDFs and text using non-CID custom encodings that we cannot map → empty or garbled pages (`chars: 0` is reported honestly). **Unsupported PDF structures (returns `invalid_pdf`): cross-reference streams and compressed object streams (`/ObjStm`, PDF 1.5+ xref-stream style — common in output of many modern generators).** `/ToUnicode`/CMap CID fonts are not mapped → those pages may yield garbled text; a `warnings[]` field on the response flags this. Caps: 5 MB input, 100 pages. URL mode is SSRF-guarded (private/localhost/referral IPs refused) with a 15 s timeout.
- **extract-json uses NO LLM.** Pure heuristics: ` ```json ` code fences first, then brace-balance matching (string/escape aware). It validates against a JSON Schema *subset* (types string/number/boolean/array/object, `enum`, `required`, `properties`, `items`) and lightly coerces types (`"5"` → `5`, `"true"` → `true`). If the text contains no parseable JSON, you get a clean `400 no_json_found` — not a hallucinated object.
- **email-verify does NOT do SMTP probing.** `DELIVERABLE` means "RFC-lite-valid syntax, valid hostname, domain has MX records (via DNS-over-HTTPS at cloudflare-dns.com)" — *not* a confirmed mailbox. Disposable detection = hardcoded top-50 list + name heuristics. Role accounts (`info@`, `admin@`, `support@`, …) → `ROLE`. DNS failure → `RISKY` with `mx_lookup_failed`.
- CSV type inference: number, boolean, ISO date (kept as JSON string), null tokens (`""`, `null`, `-`, `NaN`) → `null`. Leading-zero integers stay strings.

## Architecture

Same proven architecture as `web-tools-api`: Hono + `@x402/hono` (x402 v2) + `@x402/evm` `ExactEvmScheme`, `withPayToInBody` 402 rewriter, TTL cache (`Map`, 10 min, max 100 entries), `fetchBoundedJson` with 15 s timeout on all upstream calls, `wrangler.jsonc` with `nodejs_compat`.

**Why a hand-rolled PDF parser (no pdfjs-dist):** pdfjs-dist in workerd requires special configuration (disabled worker src / legacy build) and is a large dependency; the zero-dep parser (`src/pdf.mjs`) covers the non-OCR text-extraction case and runs identically in Node (vitest) and workerd. Trade-off: exotic encodings/CID fonts are not mapped — see limitations above.

## Develop / test

```bash
npm test        # vitest — 42 tests, all green
npx wrangler dev
npx wrangler deploy   # then: npx wrangler secret put CIRCLE_API_KEY
```

`node_modules` is a symlink into the shared workspace store; no secrets are committed.
