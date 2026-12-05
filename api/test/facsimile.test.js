import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { inkRegion } from '../src/services/legal/facsimile-regions.js';
import { pdfImage } from '../src/services/legal/facsimile-scan.js';
import { facsimileDataUrl, facsimileLimits } from '../src/services/legal/facsimile-image.js';

const MAX = facsimileLimits.pixels;
const refuse = (run, pattern) => assert.rejects(Promise.resolve().then(run), error => error.status===400 && pattern.test(error.message));
const tile = async (width, height, background, left, top) =>
  ({ input:await sharp({ create:{ width, height, channels:3, background } }).png().toBuffer(), left, top });
// A sheet with a blue mark, a smaller mark beside it, two grains of dust and the scanner's edge line.
const sheet = async () => sharp({ create:{ width:1600, height:1200, channels:3, background:'#ffffff' } }).composite(await Promise.all([
  tile(300,140,'#2a35c8',600,500), tile(24,24,'#2a35c8',925,560), tile(4,4,'#000000',120,900), tile(4,4,'#000000',1300,200),
  tile(1600,3,'#111111',0,10)]));
async function decode(url) {
  assert.match(url,/^data:image\/png;base64,/);
  return sharp(Buffer.from(url.split(',')[1],'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject:true });
}
const at = (image, x, y) => [...image.data.slice((y*image.info.width+x)*4, (y*image.info.width+x)*4+4)];
function opaque(image) {
  let count = 0;
  for (let i = 3; i < image.data.length; i += 4) if (image.data[i]===255) count++;
  return count;
}

function pdf(objects) {
  let text = '%PDF-1.4\n';
  const offsets = [];
  for (const body of objects) { offsets.push(text.length); text += `${offsets.length} 0 obj\n${body}\nendobj\n`; }
  const start = text.length;
  text += `xref\n0 ${objects.length+1}\n0000000000 65535 f \n`+offsets.map(offset => `${String(offset).padStart(10,'0')} 00000 n \n`).join('')
    +`trailer\n<< /Size ${objects.length+1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(text,'latin1');
}
// A document where every page shows one image.
function document(images) {
  const first = 3+images.length, pages = images.map((_, i) => `${3+i} 0 R`);
  return pdf(['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.join(' ')}] /Count ${images.length} >>`,
    ...images.map((_, i) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 841] /Resources << /XObject << /Im0 ${first+i} 0 R >> >> >>`),
    ...images]);
}
const stream = (dictionary, data) => `<< ${dictionary} /Length ${data.length} >>\nstream\n${data.toString('latin1')}\nendstream`;
const jpegObject = (jpeg, width, height, compact=false) => compact
  ? `<</Type/XObject/Subtype/Image/Filter/DCTDecode/BitsPerComponent 8/ColorSpace/DeviceRGB/Width ${width}/Height ${height}/Length ${jpeg.length}>>\r\nstream\r\n${jpeg.toString('latin1')}\r\nendstream`
  : stream(`/Type /XObject /Subtype /Image /Filter /DCTDecode /BitsPerComponent 8 /ColorSpace /DeviceRGB /Width ${width} /Height ${height}`, jpeg);
const flateObject = (raw, width, height, colors, params='') => stream(
  `/Type /XObject /Subtype /Image /Filter /FlateDecode /BitsPerComponent 8 /Width ${width} /Height ${height} /ColorSpace /Device${colors===1?'Gray':'RGB'}${params}`,
  deflateSync(raw));
const parms = (predictor, colors, width) => ` /DecodeParms << /Predictor ${predictor} /Colors ${colors} /Columns ${width} /BitsPerComponent 8 >>`;
// Encodes raw rows the way a PDF producer does before Flate compression: 'tiff', or a PNG filter 0–4.
function predict(raw, width, colors, mode) {
  const stride = width*colors, rows = raw.length/stride, tiff = mode==='tiff', out = Buffer.alloc(rows*(stride+(tiff ? 0 : 1)));
  for (let y = 0; y < rows; y++) {
    const line = y*(stride+(tiff ? 0 : 1));
    if (!tiff) out[line] = mode;
    for (let x = 0; x < stride; x++) {
      const a = x < colors ? 0 : raw[y*stride+x-colors], b = y ? raw[(y-1)*stride+x] : 0, c = y && x >= colors ? raw[(y-1)*stride+x-colors] : 0;
      const p = a+b-c, pa = Math.abs(p-a), pb = Math.abs(p-b), pc = Math.abs(p-c);
      out[line+x+(tiff ? 0 : 1)] = raw[y*stride+x]
        -(tiff || mode===1 ? a : mode===2 ? b : mode===3 ? (a+b)>>1 : mode===4 ? (pa<=pb && pa<=pc ? a : pb<=pc ? b : c) : 0);
    }
  }
  return out;
}
const noise = length => Buffer.from({ length }, (_, i) => (i*2654435761 >>> (i%7)) & 255);

test('ink region follows the largest group of marks and ignores dust and the edge line', () => {
  const width = 200, height = 150, mask = new Uint8Array(width*height);
  const mark = (minX, minY, maxX, maxY) => { for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) mask[y*width+x] = 1; };
  mark(80, 60, 109, 79); mark(112, 70, 117, 75); mark(20, 120, 23, 123); mark(150, 20, 153, 23);
  for (let x = 0; x < width; x++) mask[2*width+x] = 1;
  assert.deepEqual(inkRegion(mask, width, height), { minX:80, minY:60, maxX:117, maxY:79 });
  assert.equal(inkRegion(new Uint8Array(width*height), width, height), null);
});

test('a PDF scan yields its page image, with or without whitespace in the dictionary and with an indirect length', async () => {
  const jpeg = await (await sheet()).jpeg().toBuffer();
  for (const compact of [false, true]) assert.deepEqual(pdfImage(document([jpegObject(jpeg, 1600, 1200, compact)]), MAX), { jpeg });
  const image = `<< /Type /XObject /Subtype /Image /Filter /DCTDecode /BitsPerComponent 8 /ColorSpace /DeviceRGB /Width 1600 /Height 1200 /Length 6 0 R >>`
    +`\nstream\n${jpeg.toString('latin1')}\r\nendstream`;
  assert.deepEqual(pdfImage(pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 5 0 R >> >> >>', '42', image, String(jpeg.length)]), MAX), { jpeg });
});

test('Flate images are inflated, un-predicted and converted to RGB samples', () => {
  const [width, height] = [24, 16], rgb = noise(width*height*3), gray = noise(width*height);
  const image = object => pdfImage(document([object]), MAX);
  const expected = { data:rgb, width, height, channels:3 };
  assert.deepEqual(image(flateObject(rgb, width, height, 3)), expected);
  assert.deepEqual(image(flateObject(rgb, width, height, 3, parms(1, 3, width))), expected);
  for (const mode of [0, 1, 2, 3, 4]) assert.deepEqual(image(flateObject(predict(rgb, width, 3, mode), width, height, 3, parms(mode+10, 3, width))), expected);
  assert.deepEqual(image(flateObject(predict(rgb, width, 3, 'tiff'), width, height, 3, parms(2, 3, width))), expected);
  assert.deepEqual(image(flateObject(predict(gray, width, 1, 'tiff'), width, height, 1, parms(2, 1, width))), { data:gray, width, height, channels:1 });
  const cmyk = Buffer.alloc(width*height*4);
  for (let i = 0; i < width*height; i++) for (let c = 0; c < 3; c++) cmyk[i*4+c] = 255-rgb[i*3+c];
  const converted = pdfImage(document([flateObject(cmyk, width, height, 3).replace('/DeviceRGB', '/DeviceCMYK')]), MAX);
  assert.equal(converted.channels, 3);
  converted.data.forEach((value, i) => assert.ok(Math.abs(value-rgb[i]) <= 1));
});

test('a deflated JPEG is unpacked and a thumbnail does not win over the page image', async () => {
  const jpeg = await (await sheet()).jpeg().toBuffer(), thumb = await sharp({ create:{ width:32, height:24, channels:3, background:'#888888' } }).jpeg().toBuffer();
  assert.deepEqual(pdfImage(document([jpegObject(thumb, 32, 24), jpegObject(jpeg, 1600, 1200)]), MAX), { jpeg });
  const packed = stream('/Type /XObject /Subtype /Image /Filter [/FlateDecode /DCTDecode] /Width 1600 /Height 1200 /ColorSpace /DeviceRGB /BitsPerComponent 8', deflateSync(jpeg));
  assert.deepEqual(pdfImage(document([packed]), MAX), { jpeg });
});

test('PDFs that are not a single plain scan are refused with a reason', async () => {
  const jpeg = await (await sheet()).jpeg().toBuffer(), object = jpegObject(jpeg, 1600, 1200), broken = /Не удалось извлечь изображение из PDF/;
  refuse(() => pdfImage(document([object, object]), MAX), /одностраничный/);
  refuse(() => pdfImage(document([object]).subarray(0, 400)), broken);
  refuse(() => pdfImage(Buffer.from('%PDF-1.7\n%%EOF'), MAX), broken);
  refuse(() => pdfImage(document([jpegObject(jpeg, 1600, 1200).replace('/DCTDecode', '/JPXDecode')]), MAX), broken);
  refuse(() => pdfImage(document([jpegObject(jpeg, 1600, 1200).replace('/Width 1600', '/Width 999999')]), MAX), /больше 40 млн пикселей/);
  refuse(() => pdfImage(document([flateObject(noise(32*24*3), 32, 24, 3).replace('/DeviceRGB', '/DeviceGray')]), MAX), broken);
  refuse(() => pdfImage(document([flateObject(predict(noise(32*24*3), 32, 3, 2), 32, 24, 3, parms(12, 1, 32))]), MAX), broken);
  // A tiny declared size in front of a stream that inflates far beyond the pixel budget.
  refuse(() => pdfImage(document([flateObject(Buffer.alloc(5000, 7), 8, 8, 3)]), 1000), broken);
  // Uncompressed samples get half of the budget of a JPEG that the decoder streams.
  refuse(() => pdfImage(document([flateObject(noise(30*20*3), 30, 20, 3)]), 1000), /больше 0 млн пикселей/);
  assert.deepEqual(pdfImage(document([jpegObject(jpeg, 1600, 1200)]), 1600*1200), { jpeg });
  refuse(() => pdfImage(Buffer.from(document([object]).toString('latin1').replace('/Root 1 0 R', '/Root 1 0 R /Encrypt 8 0 R /ID [<01><02>]'), 'latin1'), MAX), /паролем/);
});

test('a scan is reduced to its marks with a transparent background', async () => {
  const image = await decode(await facsimileDataUrl(await (await sheet()).jpeg().toBuffer()));
  assert.ok(image.info.width>=330 && image.info.width<=380 && image.info.height>=140 && image.info.height<=180, `${image.info.width}x${image.info.height}`);
  assert.equal(at(image, 0, 0)[3], 0);
  assert.equal(at(image, 0, image.info.height-1)[3], 0);
  const [red, green, blue, alpha] = at(image, image.info.width>>2, image.info.height>>2);
  assert.equal(alpha, 255);
  assert.ok(blue > 170 && red < 90 && green < 90, `ink ${red},${green},${blue}`);
  const count = opaque(image);
  assert.ok(count > 38000 && count < 58000, `opaque ${count}`);
});

test('the same sheet as an opaque RGBA PNG and as a PDF scan gives the same result', async () => {
  const jpeg = await (await sheet()).jpeg().toBuffer(), reference = await decode(await facsimileDataUrl(jpeg));
  assert.deepEqual((await decode(await facsimileDataUrl(document([jpegObject(jpeg, 1600, 1200, true)])))).info, reference.info);
  const rgba = await decode(await facsimileDataUrl(await (await sheet()).ensureAlpha().png().toBuffer()));
  assert.deepEqual(rgba.info, reference.info);
  at(rgba, rgba.info.width>>2, rgba.info.height>>2).forEach((channel, i) => assert.ok(Math.abs(channel-[42, 53, 200, 255][i]) <= 6));
});

test('the scan follows the EXIF orientation of a phone photo', async () => {
  // Stored 400x200; shown rotated, the tall stroke and the square beside it form a wide group.
  const photo = await sharp({ create:{ width:400, height:200, channels:3, background:'#ffffff' } })
    .composite(await Promise.all([tile(30,150,'#2a35c8',100,30), tile(30,30,'#2a35c8',140,110)])).png().toBuffer();
  const image = await decode(await facsimileDataUrl(await sharp(photo).withMetadata({ orientation:6 }).jpeg().toBuffer()));
  assert.ok(image.info.width > image.info.height*1.5, `${image.info.width}x${image.info.height}`);
  assert.ok(opaque(image) > 0.8*(150*30+30*30), `opaque ${opaque(image)}`);
});

test('a drawing with its own transparency is trimmed and kept as drawn', async () => {
  const drawing = await sharp({ create:{ width:400, height:300, channels:4, background:{ r:0, g:0, b:0, alpha:0 } } })
    .composite([{ input:await sharp({ create:{ width:100, height:60, channels:3, background:'#e02020' } }).png().toBuffer(), left:150, top:120 }]).png().toBuffer();
  const image = await decode(await facsimileDataUrl(drawing));
  assert.ok(image.info.width>=104 && image.info.width<=112 && image.info.height>=64 && image.info.height<=70, `${image.info.width}x${image.info.height}`);
  const red = [224, 32, 32, 255];
  // A drawing of one tone takes a palette: its colour may move by a level, the shape may not.
  at(image, image.info.width>>1, image.info.height>>1).forEach((channel, i) => assert.ok(Math.abs(channel-red[i]) <= 3, `tone ${channel}`));
  assert.equal(at(image, 0, 0)[3], 0);
  assert.ok(indexed(await facsimileDataUrl(drawing)));
});

test('a solid mark without paper is kept whole, an empty sheet is refused', async () => {
  const solid = await decode(await facsimileDataUrl(await sharp({ create:{ width:160, height:36, channels:4, background:'#2856ac' } }).png().toBuffer()));
  assert.deepEqual([solid.info.width, solid.info.height], [160, 36]);
  // Palette quantization may move a tone by a level or two; the mark itself stays whole and opaque.
  assert.equal(at(solid, 80, 18)[3], 255);
  at(solid, 80, 18).slice(0, 3).forEach((channel, i) => assert.ok(Math.abs(channel-[40, 86, 172][i]) <= 2));
  for (const background of ['#ffffff', '#f0f0f0']) await refuse(async () => facsimileDataUrl(await sharp({ create:{ width:800, height:600, channels:3, background } }).jpeg().toBuffer()), /не найдена/);
  await refuse(async () => facsimileDataUrl(await sharp({ create:{ width:800, height:600, channels:3, background:'#fafafa' } })
    .composite([await tile(800,3,'#111111',0,8)]).jpeg().toBuffer()), /не найдена/);
});

test('unreadable and oversized uploads are refused', async () => {
  const hint = /PNG или JPEG/;
  await refuse(() => facsimileDataUrl(Buffer.from('<svg onload="alert(1)"></svg>')), hint);
  await refuse(async () => facsimileDataUrl(await sharp({ create:{ width:40, height:40, channels:3, background:'#ffffff' } }).webp().toBuffer()), hint);
  await refuse(async () => facsimileDataUrl(await sharp({ create:{ width:40, height:40, channels:3, background:'#ffffff' } }).gif().toBuffer()), hint);
  await refuse(() => facsimileDataUrl(Buffer.from('%PDF-1.4\nnot really a pdf')), /извлечь изображение из PDF/);
  await refuse(async () => facsimileDataUrl(await sharp({ create:{ width:6400, height:6400, channels:3, background:'#2a35c8' } }).png().toBuffer()), /пикселей/);
});

// The marks alone on a sheet, without the edge line: turned as one piece they must give the same marks.
const marks = async () => sharp({ create:{ width:1600, height:1200, channels:3, background:'#ffffff' } })
  .composite(await Promise.all([tile(300,140,'#2a35c8',600,500), tile(24,24,'#2a35c8',925,560)]));
const drawing = async () => sharp({ create:{ width:400, height:300, channels:4, background:{ r:0, g:0, b:0, alpha:0 } } })
  .composite([await tile(100,60,'#e02020',150,120)]);
// A PNG is stored with a palette when its colour type in the IHDR chunk is 3.
const indexed = url => Buffer.from(url.split(',')[1],'base64')[25]===3;

test('a scan turned by any whole degrees is found on the turned page and gives the same marks', async () => {
  const plain = await (await marks()).jpeg().toBuffer(), reference = await decode(await facsimileDataUrl(plain));
  for (const angle of [90, -30, 105, 180]) {
    const turned = await sharp(plain).rotate(angle,{ background:'#ffffff' }).jpeg().toBuffer();
    const image = await decode(await facsimileDataUrl(turned,{ rotate:-angle }));
    // Two interpolations widen the faint edge by a pixel or two, so the shape is compared within a small margin.
    assert.ok(Math.abs(image.info.width-reference.info.width)<=5 && Math.abs(image.info.height-reference.info.height)<=5, `${angle}: ${image.info.width}x${image.info.height}`);
    assert.ok(Math.abs(opaque(image)-opaque(reference))/opaque(reference) < 0.04, `${angle}: opaque ${opaque(image)}`);
    const [red, , blue, alpha] = at(image, image.info.width>>2, image.info.height>>2);
    assert.equal(alpha, 255);
    assert.ok(blue > 150 && red < 110, `${angle}: ink ${red},${blue}`);
    assert.equal(at(image, 0, 0)[3], 0);
  }
});

test('the line a scanner leaves at the edge of the sheet stays an artifact after any turn', async () => {
  const plain = await (await sheet()).jpeg().toBuffer(), reference = await decode(await facsimileDataUrl(plain));
  for (const angle of [45, -45, 75, -75, 30]) {
    const turned = await sharp(plain).rotate(angle,{ background:'#ffffff' }).jpeg().toBuffer();
    const image = await decode(await facsimileDataUrl(turned,{ rotate:-angle }));
    assert.ok(Math.abs(image.info.width-reference.info.width)<=5 && Math.abs(image.info.height-reference.info.height)<=5, `${angle}: ${image.info.width}x${image.info.height}`);
    assert.ok(Math.abs(opaque(image)-opaque(reference))/opaque(reference) < 0.06, `${angle}: opaque ${opaque(image)}`);
    assert.ok(image.info.width<=500 && image.info.height<=500, `${angle}: ${image.info.width}x${image.info.height} exceeds the output size`);
  }
});

test('a drawing keeps its transparency through a turn, and a scan with an opaque alpha channel stays a scan', async () => {
  const art = await (await drawing()).png().toBuffer(), reference = await decode(await facsimileDataUrl(art));
  const clear = { r:0, g:0, b:0, alpha:0 };
  const image = await decode(await facsimileDataUrl(await sharp(art).rotate(90,{ background:clear }).png().toBuffer(),{ rotate:-90 }));
  assert.ok(Math.abs(image.info.width-reference.info.width)<=3 && Math.abs(image.info.height-reference.info.height)<=3, `${image.info.width}x${image.info.height}`);
  at(image, image.info.width>>1, image.info.height>>1).forEach((channel, i) => assert.ok(Math.abs(channel-[224, 32, 32, 255][i]) <= 3, `tone ${channel}`));
  assert.equal(at(image, 0, 0)[3], 0);
  assert.equal(at(image, image.info.width-1, image.info.height-1)[3], 0);
  const scan = await (await marks()).ensureAlpha().png().toBuffer(), sheet = await decode(await facsimileDataUrl(scan));
  const kept = await decode(await facsimileDataUrl(await sharp(scan).rotate(90,{ background:clear }).png().toBuffer(),{ rotate:-90 }));
  assert.ok(Math.abs(kept.info.width-sheet.info.width)<=2 && Math.abs(kept.info.height-sheet.info.height)<=2, `${kept.info.width}x${kept.info.height}`);
  assert.equal(at(kept, 0, 0)[3], 0);
  assert.ok(at(kept, kept.info.width>>2, kept.info.height>>2)[2] > 150);
});

test('the turn is whole degrees within ±180 and may be left out', async () => {
  const plain = await (await marks()).jpeg().toBuffer();
  for (const rotate of [-181, 181, 12.5, 'abc', true, ' ', {}]) await refuse(async () => facsimileDataUrl(plain,{ rotate }), /Поворот/);
  for (const rotate of [undefined, '', '45', 0, 180, -180]) assert.match(await facsimileDataUrl(plain,{ rotate }), /^data:image\/png;base64,/);
});

test('line art is stored with a palette and a drawing of many tones without loss', async () => {
  const ring = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320"><g fill="none" stroke="#1a1aff">'
    +'<circle cx="160" cy="160" r="150" stroke-width="6"/><circle cx="160" cy="160" r="120" stroke-width="2"/></g>'
    +'<rect x="100" y="150" width="120" height="20" fill="#1a1aff"/></svg>')).png().toBuffer();
  assert.ok(indexed(await facsimileDataUrl(ring)), 'one ink takes a palette');
  const [width, height] = [200, 100], raw = Buffer.alloc(width*height*4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set([x, y*2, (x+y)>>1, 255], (y*width+x)*4);
  const gradient = await sharp({ create:{ width:260, height:160, channels:4, background:{ r:0, g:0, b:0, alpha:0 } } })
    .composite([{ input:await sharp(raw,{ raw:{ width, height, channels:4 } }).png().toBuffer(), left:30, top:30 }]).png().toBuffer();
  assert.ok(!indexed(await facsimileDataUrl(gradient)), 'many tones stay without loss');
});
