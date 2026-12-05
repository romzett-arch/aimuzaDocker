// Normalizes an uploaded seal or signature into a cropped PNG with a transparent background.
// A scan of a sheet is reduced to its marks: page margins, paper, shadows and dust are removed.
import sharp from 'sharp';
import { fail } from './core.js';
import { inkRegion, opaqueBounds } from './facsimile-regions.js';
import { isPdf, pdfImage } from './facsimile-scan.js';

export const facsimileLimits = Object.freeze({ fileSize:10*1024*1024, pixels:40_000_000 });
// 500 px across the largest placement (38 mm) is still above 330 dpi.
const ANALYSIS_SIDE = 1200, OUTPUT_SIDE = 500, PAPER_SIDE = 64, PAPER_RADIUS = 2;
// Paper difference up to NOISE is transparent, INK and above is solid ink.
const NOISE = 30, INK = 100;
// Up to 256 colours are indistinguishable from the original at a third of the size. The quantizer's default
// effort is eight times slower for the same file; a seal of one ink gains nothing from it.
const FEW_COLOURS = 256, PALETTE = { palette:true, quality:90, effort:3 };

const nothing = () => { throw fail(400,'На изображении не найдена печать или подпись. Снимите оттиск крупнее на светлом листе.'); };
const inside = (side, extra={}) => ({ width:side, height:side, fit:'inside', ...extra });
async function pixels(image) {
  const result = await image.raw().toBuffer({ resolveWithObject:true });
  return { ...result.info, data:result.data };
}

// Whole degrees clockwise, as the preview in the card turns the file. An absent value keeps the file as it is.
function turn(value) {
  if (value==null || value==='') return 0;
  const angle = typeof value==='number' || (typeof value==='string' && value.trim()) ? Number(value) : NaN;
  if (!Number.isInteger(angle) || Math.abs(angle) > 180) throw fail(400,'Поворот задаётся целым числом градусов от −180 до 180');
  return angle;
}

// Opens the upload for each pass. A PDF page image is used as the PDF shows it, without EXIF rotation;
// a plain image follows its EXIF orientation. Only PNG and JPEG are read besides PDF scans.
async function source(buffer) {
  const options = { limitInputPixels:facsimileLimits.pixels }, pdf = isPdf(buffer);
  let open = () => sharp(buffer,options), orient = true;
  if (pdf) {
    const image = pdfImage(buffer,facsimileLimits.pixels);
    if (image.jpeg) open = () => sharp(image.jpeg,options);
    else open = () => sharp(image.data,{ raw:{ width:image.width, height:image.height, channels:image.channels } });
    orient = false;
  }
  const unsupported = () => fail(400, pdf
    ? 'Не удалось извлечь изображение из PDF. Экспортируйте скан из приложения как JPEG или PNG.'
    : 'Загрузите обычное изображение PNG или JPEG либо одностраничный PDF-скан до 10 МБ и 40 млн пикселей');
  try {
    const meta = await open().metadata();
    if (!pdf && (!['png','jpeg'].includes(meta.format) || (meta.pages ?? 1) > 1)) throw unsupported();
  } catch {
    throw unsupported();
  }
  return () => { const image = open(); return orient ? image.rotate() : image; };
}

// Size of the page after a turn. The renderer rounds these up; a pixel less keeps every crop inside the page.
function turnedSize(width, height, angle) {
  const rad = Math.abs(angle)*Math.PI/180, cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad)), slack = angle%90 ? 1 : 0;
  return { width:Math.floor(width*cos+height*sin)-slack, height:Math.floor(width*sin+height*cos)-slack };
}

// The region in pixels of the full page, with a margin for the error of the mapping from the small copy.
function pageBox(region, width, height, page) {
  const box = { left:Math.max(0,Math.floor(region.minX*page.width/width)-2), top:Math.max(0,Math.floor(region.minY*page.height/height)-2) };
  box.width = Math.min(page.width,Math.ceil((region.maxX+1)*page.width/width)+2)-box.left;
  box.height = Math.min(page.height,Math.ceil((region.maxY+1)*page.height/height)+2)-box.top;
  return box;
}

// Where a rectangle of the page ends up after a turn about the centre. The turn is rigid: the rectangle
// holds the same pixels afterwards, so nothing outside the region can enter the crop.
function turnedBox(box, page, angle, turned) {
  const rad = angle*Math.PI/180, cos = Math.cos(rad), sin = Math.sin(rad);
  const corners = [[box.left,box.top],[box.left+box.width,box.top],[box.left,box.top+box.height],[box.left+box.width,box.top+box.height]]
    .map(([x,y]) => [turned.width/2+(x-page.width/2)*cos-(y-page.height/2)*sin, turned.height/2+(x-page.width/2)*sin+(y-page.height/2)*cos]);
  const xs = corners.map(([x]) => x), ys = corners.map(([,y]) => y);
  const left = Math.max(0,Math.floor(Math.min(...xs))-2), top = Math.max(0,Math.floor(Math.min(...ys))-2);
  return { left, top, width:Math.min(turned.width,Math.ceil(Math.max(...xs))+2)-left, height:Math.min(turned.height,Math.ceil(Math.max(...ys))+2)-top };
}

// Paper colour under every pixel: the lightest tone around it, so that shadows on the sheet are ignored.
async function paper(rgb, width, height) {
  const small = await pixels(sharp(rgb,{ raw:{ width, height, channels:3 } }).resize({ width:PAPER_SIDE, height:PAPER_SIDE, fit:'inside' }));
  const { width:w, height:h, data } = small, lightest = Buffer.alloc(w*h*3), light = [0,0,0];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
    let value = 0;
    for (let dy = -PAPER_RADIUS; dy <= PAPER_RADIUS; dy++) for (let dx = -PAPER_RADIUS; dx <= PAPER_RADIUS; dx++) {
      const nx = x+dx, ny = y+dy;
      if (nx >= 0 && ny >= 0 && nx < w && ny < h) value = Math.max(value,data[(ny*w+nx)*3+c]);
    }
    lightest[(y*w+x)*3+c] = value;
    light[c] = Math.max(light[c],value);
  }
  // Inside a solid mark the neighbourhood holds no paper at all. Paper is never darker than mid-grey.
  const floor = light.map(value => Math.min(value,150));
  const scaled = await pixels(sharp(lightest,{ raw:{ width:w, height:h, channels:3 } }).resize(width,height,{ fit:'fill' }));
  for (let i = 0; i < scaled.data.length; i++) scaled.data[i] = Math.max(scaled.data[i],floor[i%3]);
  return { under:scaled.data, light };
}

// How far a pixel is from the paper under it: the strongest difference of the three channels.
const distance = (rgb, under, at) => Math.max(under[at]-rgb[at], under[at+1]-rgb[at+1], under[at+2]-rgb[at+2]);

// Ink coverage of each pixel from its distance to the paper under it.
function coverage(rgb, under, alpha) {
  for (let i = 0; i < alpha.length; i++) {
    const far = distance(rgb,under,i*3);
    alpha[i] = far <= NOISE ? 0 : far >= INK ? 255 : Math.round(255*(far-NOISE)/(INK-NOISE));
  }
}

// Number of tones a drawing uses where it is solid: line art has a handful, a photograph thousands.
function tones(out) {
  const seen = new Set();
  for (let i = 0; i < out.length; i += 4) if (out[i+3] >= 200) seen.add((out[i]<<16)|(out[i+1]<<8)|out[i+2]);
  return seen.size;
}

// Everything a lawyer can get wrong with a file is a 400 with a message that tells what to do instead.
export async function facsimileDataUrl(buffer, { rotate } = {}) {
  try { return await normalize(buffer, turn(rotate)); }
  catch (error) {
    if (error.status) throw error;
    throw fail(400,'Загрузите обычное изображение PNG или JPEG либо одностраничный PDF-скан до 10 МБ и 40 млн пикселей');
  }
}

async function normalize(buffer, angle) {
  const plain = await source(buffer);
  // The group of marks is located on a small copy of the page as it was scanned: there a scanner's line
  // along the edge of the sheet is still at the edge and is still recognised as an artifact.
  const study = await pixels(plain().resize(inside(ANALYSIS_SIDE)).ensureAlpha());
  const { width, height, data } = study, count = width*height, mask = new Uint8Array(count);
  // A drawing that already has transparency keeps it; only its empty margins are trimmed.
  let transparent = false;
  for (let i = 3; i < data.length; i += 4) if (data[i] < 250) { transparent = true; break; }
  let light = [255,255,255];
  if (transparent) for (let i = 0; i < count; i++) mask[i] = data[i*4+3] > 40 ? 1 : 0;
  else {
    const rgb = Buffer.alloc(count*3);
    for (let i = 0, j = 0; i < data.length; i += 4, j += 3) { rgb[j] = data[i]; rgb[j+1] = data[i+1]; rgb[j+2] = data[i+2]; }
    const sheet = await paper(rgb,width,height);
    light = sheet.light;
    for (let i = 0; i < count; i++) mask[i] = distance(rgb,sheet.under,i*3) > NOISE ? 1 : 0;
  }
  // The full resolution is decoded only for the bounding box. The corners a turn uncovers are paper
  // for a scan and nothing for a drawing.
  const open = angle ? () => plain().rotate(angle,{ background:transparent ? { r:0, g:0, b:0, alpha:0 } : '#ffffff' }) : plain;
  const region = inkRegion(mask,width,height,{ scan:!transparent });
  if (!region) {
    if (transparent || light.every(value => value > 200)) nothing();
    // A solid mark without paper around it (a coloured stamp of a designer) has no group of marks.
    return 'data:image/png;base64,'+(await open().resize(inside(OUTPUT_SIDE,{ withoutEnlargement:true })).png(PALETTE).toBuffer()).toString('base64');
  }
  const meta = await plain().metadata(), swapped = (meta.orientation ?? 1) >= 5;
  const upright = { width:swapped ? meta.height : meta.width, height:swapped ? meta.width : meta.height };
  const found = pageBox(region,width,height,upright);
  const box = angle ? turnedBox(found,upright,angle,turnedSize(upright.width,upright.height,angle)) : found;

  // A scan is read as RGB even when its file carries an opaque alpha channel; a drawing keeps its own alpha.
  // After a turn the crop holds empty corners: it is scaled for the marks to fill the output, not the corners.
  const side = angle ? Math.round(OUTPUT_SIDE*Math.max(box.width,box.height)/Math.max(found.width,found.height)) : OUTPUT_SIDE;
  const area = open().extract(box).resize(inside(side,{ withoutEnlargement:true }));
  const crop = await pixels(transparent ? area.ensureAlpha() : area.removeAlpha());
  const alpha = new Uint8Array(crop.width*crop.height);
  if (transparent) for (let i = 0; i < alpha.length; i++) alpha[i] = crop.data[i*4+3];
  else coverage(crop.data,(await paper(crop.data,crop.width,crop.height)).under,alpha);
  const bounds = opaqueBounds(alpha,crop.width,crop.height,8);
  if (!bounds) nothing();
  // A two-pixel transparent margin keeps resampling from clipping the edge strokes.
  const pad = 2;
  const left = Math.max(0,bounds.minX-pad), top = Math.max(0,bounds.minY-pad);
  const right = Math.min(crop.width,bounds.maxX+1+pad), bottom = Math.min(crop.height,bounds.maxY+1+pad), size = right-left;
  const out = Buffer.alloc(size*(bottom-top)*4), step = crop.channels;
  // Clear pixels take the average ink colour: scan noise in them would not compress, and an ink-coloured
  // edge tints nothing when a PDF viewer interpolates the image.
  const ink = [0,0,0]; let solid = 0;
  if (!transparent) for (let i = 0; i < alpha.length; i++) if (alpha[i] >= 200) {
    solid++;
    for (let c = 0; c < 3; c++) ink[c] += crop.data[i*3+c];
  }
  for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
    const from = (y*crop.width+x)*step, to = ((y-top)*size+(x-left))*4, opacity = alpha[y*crop.width+x];
    if (transparent || opacity) { out[to] = crop.data[from]; out[to+1] = crop.data[from+1]; out[to+2] = crop.data[from+2]; }
    else for (let c = 0; c < 3; c++) out[to+c] = Math.round(ink[c]/solid);
    out[to+3] = opacity;
  }
  // A drawing of many tones (a logo with gradients, a cut-out photograph) is the only case kept without loss.
  // The margin added on top of the marks may carry a turned image past the output size; it is brought back.
  const trimmed = sharp(out,{ raw:{ width:size, height:bottom-top, channels:4 } });
  const png = await (angle ? trimmed.resize(inside(OUTPUT_SIDE,{ withoutEnlargement:true })) : trimmed)
    .png(transparent && tones(out) > FEW_COLOURS ? { compressionLevel:9 } : PALETTE).toBuffer();
  return 'data:image/png;base64,'+png.toString('base64');
}
