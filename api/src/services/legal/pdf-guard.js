// Bounds what the PDF library may inflate in an uploaded file. A reader decodes only the streams that hold
// objects and the content of a page; in documents made by office software and scanners they are small. A stream
// of that kind that inflates to hundreds of megabytes is not a document but an attempt to exhaust the memory.
import zlib from 'node:zlib';

const OBJECT_STREAMS = 64 << 20, CONTENT_STREAMS = 32 << 20;
// These filters expand without a limit that can be measured in advance. They went out of use decades ago.
const OLD_FILTERS = ['LZWDecode', 'RunLengthDecode'];
const whitespace = byte => byte === 32 || (byte >= 9 && byte <= 13);
const delimiter = byte => whitespace(byte) || [40, 41, 47, 60, 62, 91, 93, 123, 125].includes(byte);

export const refuse = code => { throw Object.assign(new Error(code), { code }); };
// A file that arrives from a file read or from another thread is not always a Buffer. Searched as a plain
// array, a word would be taken for a byte and never be found.
const buffer = view => Buffer.isBuffer(view) ? view : Buffer.from(view.buffer, view.byteOffset, view.byteLength);

// Reads the dictionary of an indirect object the way a PDF reader does. Nested dictionaries, arrays, strings
// and comments are skipped, so a name written inside a string cannot pose as an entry of the outer dictionary.
// Returns the values of its entries (names and plain tokens, a name or an array of names for a filter) and the
// position after the closing ">>", or null when there is no dictionary here.
export function dictionary(bytes, at) {
  while (at < bytes.length && whitespace(bytes[at])) at++;
  if (bytes[at] !== 60 || bytes[at + 1] !== 60) return null;
  const values = {};
  let depth = 1, key = null, list = null;
  at += 2;
  // A closing bracket ends the value of an entry at the top level as much as a closing brace does.
  const close = () => { if (depth === 1) { key = null; list = null; } };
  while (at < bytes.length) {
    const byte = bytes[at];
    if (whitespace(byte)) { at++; continue; }
    if (byte === 37) { while (at < bytes.length && bytes[at] !== 10 && bytes[at] !== 13) at++; continue; }
    if (byte === 60 && bytes[at + 1] === 60) { depth++; at += 2; continue; }
    if (byte === 62 && bytes[at + 1] === 62) {
      depth--;
      close();
      at += 2;
      if (!depth) return { values, end: at };
      continue;
    }
    // An array written as the value of an entry holds the names of its filters.
    if (byte === 91) { list = depth === 1 && key !== null ? (values[key] ??= []) : null; depth++; at++; continue; }
    if (byte === 93) { depth--; close(); at++; if (!depth) return null; continue; }
    if (byte === 60) {
      at++;
      while (at < bytes.length && bytes[at] !== 62) at++;
      at++;
      close();
      continue;
    }
    if (byte === 40) {
      let open = 1;
      at++;
      while (at < bytes.length && open) {
        if (bytes[at] === 92) at += 2;
        else { if (bytes[at] === 40) open++; else if (bytes[at] === 41) open--; at++; }
      }
      close();
      continue;
    }
    // Whatever the byte is, it is consumed: a file must never hold the reader in one place.
    const start = at;
    at++;
    while (at < bytes.length && !delimiter(bytes[at])) at++;
    const value = bytes.toString('latin1', start, at);
    // A name opens an entry; whatever follows it, up to the next name, is its value.
    if (depth === 1) {
      if (key === null && value[0] === '/') key = value.slice(1);
      else if (key !== null) { (values[key] ??= []).push(value[0] === '/' ? value.slice(1) : value); key = null; }
    } else if (depth === 2 && list && value[0] === '/') list.push(value.slice(1));
  }
  return null;
}

// Position after the keyword of an object header "12 0 obj", or -1 when "obj" belongs to other data.
function header(bytes, at) {
  let from = at;
  const digits = () => { const end = from; while (from > 0 && bytes[from - 1] >= 48 && bytes[from - 1] <= 57) from--; return from < end; };
  const space = () => { const end = from; while (from > 0 && whitespace(bytes[from - 1])) from--; return from < end; };
  if (!space() || !digits() || !space() || !digits() || (from > 0 && !delimiter(bytes[from - 1]))) return -1;
  from = at + 3;
  while (from < bytes.length && whitespace(bytes[from])) from++;
  return from;
}

// Every stream object of the file: the values of its dictionary entries and the position of its first byte.
export function streams(view) {
  const bytes = buffer(view);
  const list = [];
  for (let at = bytes.indexOf('obj'); at !== -1; at = bytes.indexOf('obj', at + 3)) {
    const start = header(bytes, at);
    if (start < 0) continue;
    const dict = dictionary(bytes, start);
    if (!dict) continue;
    let data = dict.end;
    while (data < bytes.length && whitespace(bytes[data])) data++;
    if (bytes.toString('latin1', data, data + 6) !== 'stream') continue;
    data += 6;
    if (bytes[data] === 13 && bytes[data + 1] === 10) data += 2;
    else if (whitespace(bytes[data])) data++;
    list.push({ values: dict.values, data });
  }
  return list;
}

// The reader ends a stream at its declared length when "endstream" follows there.
function declaredEnd(bytes, end) {
  for (;;) {
    if (whitespace(bytes[end])) end++;
    else if (bytes[end] === 37) { while (end < bytes.length && bytes[end] !== 10 && bytes[end] !== 13) end++; }
    else break;
  }
  return bytes.toString('latin1', end, end + 9) === 'endstream';
}

// Otherwise it ends at the first "endstream" that does not close a stream opened inside this one.
function nestedEnd(bytes, data) {
  let at = data;
  for (let level = 1; level;) {
    const open = bytes.indexOf('stream', at), close = bytes.indexOf('endstream', at);
    if (close < 0) return bytes.length;
    if (open >= 0 && open < close) { level++; at = open + 6; }
    else { level--; at = close + 9; }
  }
  return at - 9;
}

// Size the given bytes inflate to, counted against the budget that is left. What zlib cannot inflate at all,
// the reader cannot either: such a stream costs nothing.
function inflated(slice, budget) {
  try { return zlib.inflateSync(slice, { maxOutputLength: budget }).length; }
  catch (error) {
    if (error.code === 'ERR_BUFFER_TOO_LARGE') refuse('PDF_COMPRESSED');
    return 0;
  }
}

// The bytes a reader takes as the stream: up to its declared length, or else up to the keyword found above.
function streamBytes(bytes, data, declared) {
  const end = data + declared;
  const length = Number.isInteger(end) && end <= bytes.length && declaredEnd(bytes, end) ? end : nestedEnd(bytes, data);
  return bytes.subarray(data, length);
}

// Streams that hold objects and cross-reference tables are decoded as soon as the file is opened.
export function guardObjectStreams(view) {
  const bytes = buffer(view);
  let budget = OBJECT_STREAMS;
  for (const { values, data } of streams(bytes)) {
    if (!['ObjStm', 'XRef'].includes(values.Type?.[0])) continue;
    const filters = values.Filter ?? [];
    if (filters.some(name => OLD_FILTERS.includes(name))) refuse('PDF_FILTER');
    if (!filters.includes('FlateDecode')) continue;
    budget -= inflated(streamBytes(bytes, data, Number(values.Length?.[0])), budget);
  }
}

// A file that needs a password says so where its trailer is: in the cross-reference stream or in the trailer
// dictionary of an older file. The library reports it with an error that cannot be told from others by class.
export function encrypted(view) {
  const bytes = buffer(view);
  if (streams(bytes).some(({ values }) => values.Type?.[0] === 'XRef' && values.Encrypt)) return true;
  for (let at = bytes.indexOf('trailer'); at !== -1; at = bytes.indexOf('trailer', at + 7)) {
    if (dictionary(bytes, at + 7)?.values.Encrypt) return true;
  }
  return false;
}

// Page content is decoded when an image is placed on the page; it is measured before that.
export function guardContents(list) {
  let budget = CONTENT_STREAMS;
  for (const { bytes, filters } of list) {
    if (filters.some(name => OLD_FILTERS.includes(name))) refuse('PDF_FILTER');
    if (!filters.includes('FlateDecode')) continue;
    budget -= inflated(bytes, budget);
  }
}
