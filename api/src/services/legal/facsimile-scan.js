// Extracts the page image from a one-page scanner PDF (a phone app writes one JPEG or Flate image).
// Only the image stream dictionary is read. Encrypted, tiled and other encoded PDFs are refused.
import { inflateSync } from 'node:zlib';
import { fail } from './core.js';

const invalid = () => { throw fail(400,'Не удалось извлечь изображение из PDF. Экспортируйте скан из приложения как JPEG или PNG.'); };
export const isPdf = buffer => buffer.subarray(0,1024).includes('%PDF-');

const token = (text, at) => text.startsWith('<<',at) ? 2 : text.startsWith('>>',at) ? -2 : text[at]==='[' ? 1 : text[at]===']' ? -1 : 0;

// Opening and closing position of the dictionary that directly encloses a position.
function enclosing(text, at) {
  let depth = 0, start = -1;
  for (let i = at; i >= Math.max(0,at-16384); i--) {
    if (text.startsWith('>>',i)) depth++;
    else if (text.startsWith('<<',i)) { if (!depth) { start = i; break; } depth--; }
  }
  if (start < 0) return null;
  depth = 0;
  for (let i = start; i < Math.min(text.length,start+65536); i++) {
    if (text.startsWith('<<',i)) { depth++; i++; }
    else if (text.startsWith('>>',i)) { if (!--depth) return { start, end: i }; i++; }
  }
  return null;
}

// Same-length copy of a dictionary body where nested dictionaries and arrays are blanked out,
// so that a top-level key is never confused with a same-named key of a nested dictionary.
function scalars(body) {
  const flat = body.split('');
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const kind = token(body,i);
    if (kind > 0) { if (depth) flat.fill(' ',i,i+kind); depth++; i += kind-1; }
    else if (kind < 0) { depth--; if (depth) flat.fill(' ',i,i-kind); i += -kind-1; }
    else if (depth) flat[i] = ' ';
  }
  return flat.join('');
}

// Raw value that follows a top-level key: name, number, reference, keyword, dictionary or array.
function valueAfter(body, at) {
  const rest = body.slice(at).trimStart(), simple = rest.match(/^(\d+\s+\d+\s+R|\/[^\s/\[\]<>()]+|-?\d+(?:\.\d+)?|null|true|false)/);
  if (simple) return simple[0];
  if (token(rest,0) <= 0) return '';
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    const kind = token(rest,i);
    if (kind > 0) { depth++; i += kind-1; }
    else if (kind < 0) { depth--; i += -kind-1; if (!depth) return rest.slice(0,i+1); }
  }
  return '';
}
function entry(flat, body, key) {
  const at = flat.search(new RegExp(`/${key}(?![A-Za-z0-9])`));
  if (at < 0) return '';
  return valueAfter(body, at + key.length + 1);
}
const number = (dict, key) => dict.match(new RegExp(`/${key}\\s+(\\d+)`))?.[1];
const names = value => value.match(/\/[A-Za-z0-9]+/g)?.map(name => name.slice(1)) ?? [];

// Bounds of the stream data: the declared length when it ends at `endstream`, the keyword otherwise.
function streamBounds(text, flat, end) {
  const keyword = text.slice(end+2,end+64).match(/^\s*stream/);
  if (!keyword) return null;
  let start = end+2+keyword[0].length;
  if (text[start]==='\r') start++;
  if (text[start]==='\n') start++;
  // The length may be an indirect reference to a plain object holding the number.
  const reference = flat.match(/\/Length\s+(\d+)\s+(\d+)\s+R/), declared = Number(number(flat,'Length'));
  let length = Number.isInteger(declared) ? declared : NaN;
  const target = reference && text.match(new RegExp(`(?:^|[^\\d])${reference[1]}\\s+${reference[2]}\\s+obj\\s+(\\d+)`));
  if (target) length = Number(target[1]);
  let stop = -1;
  if (Number.isInteger(length) && length >= 0 && start+length <= text.length && /^(\r\n|\n|\r)?e/.test(text.slice(start+length,start+length+3))) stop = start+length;
  if (stop < 0) {
    // A producer that does not declare a usable length still ends the data with an EOL before the keyword.
    stop = text.indexOf('endstream',start);
    if (text[stop-2]==='\r' && text[stop-1]==='\n') stop -= 2;
    else if (text[stop-1]==='\n' || text[stop-1]==='\r') stop--;
  }
  return stop > start ? { start, stop } : null;
}

const paeth = (a,b,c) => {
  const p = a+b-c, pa = Math.abs(p-a), pb = Math.abs(p-b), pc = Math.abs(p-c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

// Reverses TIFF (2) and PNG (10–15) row predictors of 8-bit samples.
function unpredict(data, predictor, columns, colors) {
  const width = columns*colors, tiff = predictor===2, stride = tiff ? width : width+1, rows = Math.floor(data.length/stride);
  if (rows < 1) invalid();
  const out = Buffer.alloc(rows*width);
  let previous = Buffer.alloc(width), current = Buffer.alloc(width);
  for (let y = 0; y < rows; y++) {
    const type = tiff ? 0 : data[y*stride], source = y*stride+(tiff ? 0 : 1);
    if (type > 4) invalid();
    for (let x = 0; x < width; x++) {
      const left = x < colors ? 0 : current[x-colors], up = previous[x], corner = x < colors ? 0 : previous[x-colors];
      current[x] = data[source+x] + (tiff ? left : type===1 ? left : type===2 ? up : type===3 ? (left+up)>>1 : type===4 ? paeth(left,up,corner) : 0);
    }
    [previous,current] = [current,previous];
  }
  return out;
}

export function pdfImage(buffer, maxPixels) {
  const text = buffer.toString('latin1');
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(text)) throw fail(400,'PDF защищён паролем. Экспортируйте скан без защиты.');
  const images = [];
  // Names may touch each other (`/Subtype/Image`), so a value never requires whitespace after its key.
  for (const match of text.matchAll(/\/Subtype\s*\/Image(?![A-Za-z0-9])/g)) {
    const dict = enclosing(text,match.index);
    if (!dict) continue;
    const body = text.slice(dict.start+2,dict.end), flat = scalars(body), stream = streamBounds(text,flat,dict.end);
    const width = Number(number(flat,'Width')), height = Number(number(flat,'Height'));
    if (stream && width > 0 && height > 0) images.push({ width, height, flat, body, ...stream });
  }
  if (!images.length) invalid();
  const image = images.reduce((a,b) => a.width*a.height >= b.width*b.height ? a : b);
  // Several full-page images mean a multi-page document; small ones are thumbnails and overlays.
  if (images.filter(item => item.width*item.height*4 >= image.width*image.height).length > 1) {
    throw fail(400,'Загрузите одностраничный PDF с одним изображением печати или подписи.');
  }
  const tooLarge = share => fail(400,`Изображение в PDF больше ${Math.round(maxPixels*share/1e6)} млн пикселей. Экспортируйте скан из приложения как JPEG или PNG.`);
  if (image.width*image.height > maxPixels || entry(image.flat,image.body,'ImageMask')==='true') throw tooLarge(1);

  let data = buffer.subarray(image.start,image.stop), jpeg = null, components = null;
  const filters = names(entry(image.flat,image.body,'Filter'));
  for (const [index, filter] of filters.entries()) {
    if (filter==='DCTDecode' && index===filters.length-1) { jpeg = data; continue; }
    if (filter!=='FlateDecode' || jpeg) invalid();
    const params = entry(image.flat,image.body,'DecodeParms');
    const bits = Number(number(params,'BitsPerComponent') || number(image.flat,'BitsPerComponent') || 8), columns = Number(number(params,'Columns') || 1);
    const predictor = Number(number(params,'Predictor') || 1);
    // Columns only matters to a predictor; without one it keeps its default and says nothing about the image.
    if (bits!==8 || /\[/.test(params) || (predictor > 1 && columns!==image.width)) invalid();
    try { data = inflateSync(data,{maxOutputLength:maxPixels*4}); } catch { invalid(); }
    // A predictor is undone per colour component, so the component count it declares is binding.
    if (predictor > 1) components = Number(number(params,'Colors') || 1);
    if (predictor === 2 || predictor >= 10) data = unpredict(data,predictor,columns,components);
  }
  if (jpeg) {
    if (jpeg.length < 4 || jpeg[0]!==0xff || jpeg[1]!==0xd8 || jpeg[2]!==0xff) invalid();
    return { jpeg: Buffer.from(jpeg) };
  }
  const space = { DeviceGray:1, DeviceRGB:3, DeviceCMYK:4 }, declared = space[entry(image.flat,image.body,'ColorSpace').slice(1)];
  const ratio = data.length/(image.width*image.height), channels = [1,3,4].find(count => ratio >= count && ratio-count < 0.01);
  // Uncompressed samples sit in memory whole, unlike a JPEG that the decoder streams: half the pixel budget.
  if (!channels || (declared && declared!==channels) || (components && components!==channels)) invalid();
  if (image.width*image.height*2 > maxPixels) throw tooLarge(0.5);
  // DeviceCMYK is not a sharp raw layout; ink values are scaled to sRGB.
  const size = image.width*image.height;
  if (channels!==4) return { data:data.subarray(0,size*channels), width:image.width, height:image.height, channels };
  const pixels = Buffer.alloc(size*3);
  for (let i = 0; i < size; i++) for (let c = 0; c < 3; c++) pixels[i*3+c] = Math.round(255*(1-data[i*4+c]/255)*(1-data[i*4+3]/255));
  return { data:pixels, width:image.width, height:image.height, channels:3 };
}
