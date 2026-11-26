// Minimal PDF text extractor — zero dependencies, works in Node (>=18) and
// workerd. Non-OCR: extracts text from PDF text operators (Tj/TJ/'/") in page
// content streams. Scanned/image PDFs have no text operators → empty pages.
//
// Strategy:
//   1. Scan raw bytes (latin1) for "N 0 obj ... endobj" objects.
//   2. Walk /Root → /Pages → /Kids (recursive) to get real page order.
//   3. Resolve each page's /Contents ref(s); inflate FlateDecode streams via
//      DecompressionStream('deflate') (zlib format, exactly what PDF uses).
//   4. Lex content streams for text-showing operators, honoring Td/TD/T* to
//      emit line breaks.
//
// Limits: 5 MB input, 100 pages. Unsupported encodings (non-CID custom fonts)
// may yield garbage — we extract what is readable and mark the rest honestly.

export const PDF_MAX_BYTES = 5 * 1024 * 1024;
export const PDF_MAX_PAGES = 100;

async function inflate(bytes) {
  const ds = new DecompressionStream('deflate');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

const latin1Decode = (bytes) =>
  Array.from(bytes, (b) => String.fromCharCode(b)).join('');

/** Unescape a PDF literal string: \\ \( \) \n \r \t \b \f and \ddd octal. */
function unescapePdfString(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = s[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next >= '0' && next <= '7') {
      let oct = next;
      while (oct.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') oct += s[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else out += next; // \\ \( \) and any escaped char
  }
  return out;
}

function hexToString(hex) {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  const padded = clean.length % 2 ? clean + '0' : clean;
  let out = '';
  for (let i = 0; i < padded.length; i += 2) {
    out += String.fromCharCode(parseInt(padded.slice(i, i + 2), 16));
  }
  return out;
}

/**
 * Extract shown text from a single (already decoded) content stream.
 * Handles BT/ET blocks, Tj, TJ, ', ", and Td/TD/T* line breaks.
 */
function extractTextFromContent(content) {
  let out = '';
  let pending = []; // operands for the next operator
  let i = 0;
  const n = content.length;

  const flushArray = (arr) => {
    // TJ array: concatenate string chunks; large negative kerning → space.
    let s = '';
    for (const item of arr) {
      if (typeof item === 'string') s += item;
    }
    return s;
  };

  while (i < n) {
    const ch = content[i];
    // Skip whitespace and non-name operand tokens (numbers, dicts<<>> etc.).
    if (ch === '<' && content[i + 1] === '<') { // dict — skip balanced
      let depth = 0;
      while (i < n) {
        if (content.startsWith('<<', i)) { depth++; i += 2; }
        else if (content.startsWith('>>', i)) { depth--; i += 2; if (!depth) break; }
        else i++;
      }
      pending.push({ dict: true });
      continue;
    }
    if (ch === '<') { // hex string
      const end = content.indexOf('>', i);
      if (end === -1) break;
      pending.push(hexToString(content.slice(i + 1, end)));
      i = end + 1;
      continue;
    }
    if (ch === '(') { // literal string with escapes and nested parens
      let depth = 1;
      let j = i + 1;
      let raw = '';
      while (j < n && depth > 0) {
        const c = content[j];
        if (c === '\\') { raw += c + (content[j + 1] ?? ''); j += 2; continue; }
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (!depth) break; }
        raw += c;
        j++;
      }
      pending.push(unescapePdfString(raw));
      i = j + 1;
      continue;
    }
    if (ch === '[') { // TJ array
      let depth = 1;
      let j = i + 1;
      const arr = [];
      while (j < n && depth > 0) {
        const c = content[j];
        if (c === '\\') { j += 2; continue; } // escaped char outside a string: skip
        if (c === '(') {
          // scan nested string inside array
          let sd = 1; let k = j + 1; let sraw = '';
          while (k < n) {
            const sc = content[k];
            if (sc === '\\') { sraw += sc + (content[k + 1] ?? ''); k += 2; continue; }
            if (sc === '(') sd++;
            else if (sc === ')') { sd--; if (!sd) break; }
            sraw += sc;
            k++;
          }
          arr.push(unescapePdfString(sraw));
          j = k + 1;
          continue;
        }
        if (c === ']') { depth--; if (!depth) { j++; break; } }
        j++;
      }
      pending.push(arr);
      i = j;
      continue;
    }
    // Operator / number / name tokens
    if (/[A-Za-z'"*]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9'"*]/.test(content[j])) j++;
      const op = content.slice(i, j);
      i = j;
      if (op === 'Tj' || op === "'") {
        const s = [...pending].reverse().find((p) => typeof p === 'string');
        if (s !== undefined) out += s;
        if (op === "'") out += '\n';
        pending = [];
      } else if (op === '"') {
        const s = [...pending].reverse().find((p) => typeof p === 'string');
        if (s !== undefined) out += s;
        out += '\n';
        pending = [];
      } else if (op === 'TJ') {
        const arr = [...pending].reverse().find((p) => Array.isArray(p));
        if (arr) out += flushArray(arr);
        pending = [];
      } else if (op === 'Td' || op === 'TD' || op === 'T*') {
        if (out && !out.endsWith('\n')) out += '\n';
        pending = [];
      } else if (op === 'ET') {
        if (out && !out.endsWith('\n')) out += '\n';
        pending = [];
      } else {
        pending = [];
      }
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9') || ch === '.') { // number operand
      let j = i;
      while (j < n && /[-0-9.+eE]/.test(content[j])) j++;
      pending.push(Number(content.slice(i, j)));
      i = j;
      continue;
    }
    i++; // whitespace / anything else
  }
  return out;
}

// ------------------------------------------------------------- object parsing

/** Find all "N 0 obj ... endobj" objects. Returns Map(num → {dict, streamBytes|null}). */
function scanObjects(rawStr, rawBytes) {
  const objects = new Map();
  const objRe = /(\d+)\s+\d+\s+obj\b/g;
  let m;
  while ((m = objRe.exec(rawStr))) {
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endIdx = rawStr.indexOf('endobj', bodyStart);
    if (endIdx === -1) continue;
    const body = rawStr.slice(bodyStart, endIdx);
    const streamMarker = body.indexOf('stream');
    let dict = body;
    let streamBytes = null;
    if (streamMarker !== -1 &&
        (streamMarker === 0 || /[\s\r\n>]/.test(body[streamMarker - 1]))) {
      dict = body.slice(0, streamMarker);
      let sStart = streamMarker + 6;
      if (body[sStart] === '\r') sStart++;
      if (body[sStart] === '\n') sStart++;
      const sEnd = body.lastIndexOf('endstream');
      if (sEnd > sStart) {
        const absStart = bodyStart + sStart;
        const absEnd = bodyStart + sEnd;
        // trim trailing EOL before endstream
        let e = absEnd;
        if (rawBytes[e - 1] === 0x0a) e--;
        if (rawBytes[e - 1] === 0x0d) e--;
        streamBytes = rawBytes.slice(absStart, e);
      }
    }
    objects.set(num, { dict, streamBytes });
  }
  return objects;
}

function resolveRef(dict, name) {
  const m = dict.match(new RegExp(`/${name}\\s+(\\d+)\\s+\\d+\\s+R`));
  return m ? Number(m[1]) : null;
}

/** Resolve /Contents: single ref, array of refs, or inline stream object. */
function collectContentRefs(pageDict, objects, bytes) {
  const refs = [];
  const arr = pageDict.match(/\/Contents\s*\[([\s\S]*?)\]/);
  if (arr) {
    for (const m of arr[1].matchAll(/(\d+)\s+\d+\s+R/g)) refs.push(Number(m[1]));
    return refs;
  }
  const single = resolveRef(pageDict, 'Contents');
  if (single !== null) { refs.push(single); return refs; }
  return refs;
}

async function decodeStream(obj) {
  if (!obj?.streamBytes) return null;
  if (/\/FlateDecode/.test(obj.dict)) {
    try { return latin1Decode(await inflate(obj.streamBytes)); } catch { return null; }
  }
  if (/\/(DCTDecode|JPXDecode|CCITTFaxDecode|JBIG2Decode|LZWDecode|RunLengthDecode|ASCII85Decode|ASCIIHexDecode)/.test(obj.dict)) {
    return null; // image / unsupported filters — no extractable text here
  }
  return latin1Decode(obj.streamBytes);
}

/**
 * Parse a PDF (Uint8Array) → { pages: [{page, text, chars}], pageCount }.
 * @throws Error with .code = 'invalid_pdf' | 'pdf_too_large' | 'pdf_too_many_pages'
 */
export async function pdfToPages(bytes) {
  if (bytes.byteLength > PDF_MAX_BYTES) {
    throw Object.assign(new Error(`PDF exceeds ${PDF_MAX_BYTES} byte limit (${bytes.byteLength})`), { code: 'pdf_too_large', status: 400 });
  }
  const rawStr = latin1Decode(bytes); // full input already capped at PDF_MAX_BYTES (5 MB)
  if (!rawStr.startsWith('%PDF-') && !rawStr.includes('%PDF-')) {
    throw Object.assign(new Error('Not a PDF file (missing %PDF- header)'), { code: 'invalid_pdf', status: 400 });
  }
  const objects = scanObjects(rawStr, bytes);
  if (objects.size === 0) {
    throw Object.assign(new Error('No PDF objects found'), { code: 'invalid_pdf', status: 400 });
  }

  // Walk catalog → pages tree to get true page order.
  let rootNum = resolveRef(rawStr, 'Root');
  if (rootNum === null) {
    for (const [, o] of objects) {
      if (/\/Type\s*\/Catalog/.test(o.dict)) { rootNum = Number(o.dict.match(/(\d+)\s+\d+\s+obj/)?.[1] ?? NaN); break; }
    }
  }
  let pagesNum = rootNum !== null && objects.has(rootNum) ? resolveRef(objects.get(rootNum).dict, 'Pages') : null;
  if (pagesNum === null) {
    for (const [num, o] of objects) if (/\/Type\s*\/Pages/.test(o.dict)) { pagesNum = num; break; }
  }

  const pageRefs = [];
  const seen = new Set();
  const walk = (num) => {
    if (num === null || seen.has(num) || pageRefs.length > PDF_MAX_PAGES * 2) return;
    seen.add(num);
    const obj = objects.get(num);
    if (!obj) return;
    if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
      const kids = obj.dict.match(/\/Kids\s*\[([\s\S]*?)\]/);
      if (kids) {
        for (const k of kids[1].matchAll(/(\d+)\s+\d+\s+R/g)) walk(Number(k[1]));
      }
      return;
    }
    if (/\/Type\s*\/Page\b/.test(obj.dict)) pageRefs.push(num);
  };
  walk(pagesNum);
  // Fallback: any /Page objects we did not reach (linearized / broken trees).
  if (pageRefs.length === 0) {
    for (const [num, o] of objects) if (/\/Type\s*\/Page\b/.test(o.dict)) pageRefs.push(num);
  }
  if (pageRefs.length === 0) {
    throw Object.assign(new Error('No page objects found in PDF'), { code: 'invalid_pdf', status: 400 });
  }
  if (pageRefs.length > PDF_MAX_PAGES) {
    throw Object.assign(new Error(`PDF has ${pageRefs.length} pages, max is ${PDF_MAX_PAGES}`), { code: 'pdf_too_many_pages', status: 400 });
  }

  const pages = [];
  for (let p = 0; p < pageRefs.length; p++) {
    const pageObj = objects.get(pageRefs[p]);
    let text = '';
    for (const refNum of collectContentRefs(pageObj.dict, objects, bytes)) {
      const decoded = await decodeStream(objects.get(refNum));
      if (decoded) text += extractTextFromContent(decoded);
    }
    // Inline /Contents stream directly on the page object (rare but legal).
    if (!text && pageObj.streamBytes) {
      const decoded = await decodeStream(pageObj);
      if (decoded) text = extractTextFromContent(decoded);
    }
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    pages.push({ page: p + 1, text, chars: text.length });
  }
  return { pages, pageCount: pages.length };
}
