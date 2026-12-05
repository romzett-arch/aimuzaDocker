import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import test from 'node:test';
import { PDFArray, PDFDocument, PDFName } from 'pdf-lib';
import { markValues, printed, stampLimits } from '../src/services/legal/document-stamp.js';
import { stampPdf } from '../src/services/legal/pdf-stamp.js';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR4nGP4z8DwHwyBNAMDAwMABksD/7tS8L8AAAAASUVORK5CYII=';
const image = (width = 38, height = 19) => ({ bytes: Buffer.from(PNG, 'base64'), width, height });
const images = () => ({ seal: image(38, 38), facsimile: image(30, 15) });
const seal = { kind: 'seal', page: 1, x: 20, y: 30, width: 38, height: 38 };
const points = 72 / 25.4;
const refuses = (run, code) => assert.rejects(run, error => error.code === code);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.05, `${actual} is not ${expected}`);

// Everything the content streams of a page say, read from the raw streams of the file as it is.
async function contentOf(doc, index) {
  const leaves = [];
  doc.catalog.Pages().traverse(node => { if (node.constructor.name === 'PDFPageLeaf') leaves.push(node); });
  const contents = leaves[index].Contents();
  const items = contents instanceof PDFArray ? contents.asArray() : contents ? [contents] : [];
  return items.map(item => {
    const raw = doc.context.lookup(item);
    return (String(raw.dict.get(PDFName.of('Filter'))) === '/FlateDecode' ? zlib.inflateSync(raw.contents) : Buffer.from(raw.contents)).toString('latin1');
  }).join(' ');
}
// The operators the library appended to a page: position, turn and size of the last image placed there.
// The words of the text, as the page shows them, in their order.
const shown = text => [...text.matchAll(/<([0-9A-Fa-f]+)> Tj/g)].map(match => match[1]);
async function drawn(bytes, index = 0) {
  const all = [...(await contentOf(await PDFDocument.load(bytes), index))
    .matchAll(/q\s+1 0 0 1\s+([-\d.e]+)\s+([-\d.e]+)\s+cm\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)\s+0 0\s+cm\s+([\d.]+) 0 0\s+([\d.]+) 0 0\s+cm/g)];
  return all.at(-1).slice(1).map(Number);
}

// A valid file with a plain cross-reference table, built from the bodies of its objects.
function document(objects) {
  const parts = [Buffer.from('%PDF-1.4\n')], offsets = [];
  for (const [index, body] of objects.entries()) {
    offsets.push(Buffer.concat(parts).length);
    parts.push(Buffer.from(`${index + 1} 0 obj\n`), Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'), Buffer.from('\nendobj\n'));
  }
  const start = Buffer.concat(parts).length;
  const table = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.concat([...parts, Buffer.from(`${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`)]);
}
const stream = (dict, data) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`), data, Buffer.from('\nendstream')]);
const page = contents => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << >> /Contents 4 0 R >>'.replace('4 0 R', contents);
const booklet = contents => document(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', page('4 0 R'), contents]);

test('an image stands upright on a page the file shows turned, wherever its visible area starts', async () => {
  const [width, height, x, y] = [600, 800, 20 * points, 30 * points];
  const corner = { 0: [100 + x, 200 + height - y - 38 * points], 90: [100 + y + 38 * points, 200 + x],
    180: [100 + width - x, 200 + y + 38 * points], 270: [100 + height - y - 38 * points, 200 + width - x] };
  const turn = { 0: [1, 0, 0, 1], 90: [0, 1, -1, 0], 180: [-1, 0, 0, -1], 270: [0, -1, 1, 0] };
  for (const angle of [0, 90, 180, 270]) {
    const doc = await PDFDocument.create(), sheet = doc.addPage([width, height]);
    sheet.node.set(PDFName.of('MediaBox'), doc.context.obj([100, 200, 100 + width, 200 + height]));
    sheet.node.set(PDFName.of('Rotate'), doc.context.obj(angle));
    const [dx, dy, a, b, c, d, w, h] = await drawn(await stampPdf(await doc.save(), { seal: image() }, [seal]));
    near(dx, corner[angle][0]); near(dy, corner[angle][1]); near(w, 38 * points); near(h, 38 * points);
    [a, b, c, d].forEach((value, index) => near(value, turn[angle][index]));
  }
});

test('a page measured in a larger unit is stamped where the viewer shows the mark', async () => {
  const doc = await PDFDocument.create();
  const sheet = doc.addPage([297.5, 421]);
  // The viewer shows this page as large as A4; the millimetres of the marks belong to what it shows.
  sheet.node.set(PDFName.of('UserUnit'), doc.context.obj(2));
  const [dx, dy, , , , , w] = await drawn(await stampPdf(await doc.save(), { seal: image() }, [{ ...seal, x: 100, y: 150 }]));
  near(dx, 50 * points); near(dy, 421 - 94 * points); near(w, 19 * points);
  // Anything else in that place is not a unit: the page keeps its points, and it is small.
  for (const value of [0, -2, 'wide', [2]]) {
    sheet.node.set(PDFName.of('UserUnit'), doc.context.obj(value));
    near((await drawn(await stampPdf(await doc.save(), { seal: image() }, [{ ...seal, x: 20, y: 20 }])))[0], 20 * points);
  }
});

test('the pages and their content stay as they were, and the marks go to the pages they name', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]).drawText('First page');
  doc.addPage([595, 842]).drawText('Last page');
  const source = Buffer.from(await doc.save()), digest = createHash('sha256').update(source).digest('hex');
  const before = await PDFDocument.load(source);
  const result = await stampPdf(source, images(), [{ ...seal, page: 2 }]);
  const back = await PDFDocument.load(result);
  assert.equal(back.getPageCount(), 2);
  // The page that was not marked keeps its content as it was; the marked one keeps its words and their order.
  assert.equal(await contentOf(back, 0), await contentOf(before, 0));
  assert.deepEqual(shown(await contentOf(back, 1)), shown(await contentOf(before, 1)));
  near((await drawn(result, 1))[0], 20 * points);
  assert.equal(createHash('sha256').update(source).digest('hex'), digest, 'the uploaded file itself is not touched');
});

test('a file that needs a password is refused by name', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  const lock = doc.context.nextRef();
  doc.context.assign(lock, doc.context.obj({ Filter: 'Standard' }));
  const saved = await doc.save({ useObjectStreams: false });
  const text = Buffer.from(saved).toString('latin1');
  // The entry of the trailer is what makes the library refuse the file before it reads a page.
  const protectedFile = Buffer.from(text.replace(/trailer(\s*)<</, `trailer$1<< /Encrypt ${lock.objectNumber} ${lock.generationNumber} R`), 'latin1');
  assert.notEqual(protectedFile.toString('latin1'), text);
  await refuses(() => stampPdf(protectedFile, images(), [seal]), 'PDF_ENCRYPTED');
});

test('a document that bears an electronic signature is left alone', async () => {
  const withField = async value => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [doc.context.obj(value ? { FT: 'Sig', V: { Type: 'Sig' } } : { FT: 'Sig' })] }));
    return doc.save();
  };
  // An empty field to sign is not a signature.
  assert.ok((await stampPdf(await withField(false), images(), [seal])).length > 0);
  const signedFile = await withField(true);
  await refuses(() => stampPdf(signedFile, images(), [seal]), 'PDF_SIGNED');
  const certified = await PDFDocument.create();
  certified.addPage([595, 842]);
  certified.catalog.set(PDFName.of('Perms'), certified.context.obj({ DocMDP: certified.context.obj({}) }));
  const certifiedFile = await certified.save();
  await refuses(() => stampPdf(certifiedFile, images(), [seal]), 'PDF_SIGNED');
});

test('a mark that leaves the page, a missing page or a missing image is refused', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  const source = await doc.save();
  await refuses(() => stampPdf(source, images(), [{ ...seal, x: 190 }]), 'MARK_OUTSIDE');
  // A mark that was not measured before it came here has no place on the page.
  await refuses(() => stampPdf(source, images(), [{ kind: 'seal', page: 1, x: 20, y: 30, scale: 1 }]), 'MARK_OUTSIDE');
  await refuses(() => stampPdf(source, images(), [{ ...seal, page: 2 }]), 'PAGE_RANGE');
  await refuses(() => stampPdf(source, { seal: null, facsimile: null }, [seal]), 'PDF_INVALID');
  await refuses(() => stampPdf(Buffer.from('%PDF-1.4\n%%EOF'), images(), [seal]), 'PDF_INVALID');
});

test('page content that inflates too far is refused before the page is read', async () => {
  assert.ok((await stampPdf(booklet(stream('/Filter /FlateDecode', zlib.deflateSync(Buffer.from('q Q')))), images(), [seal])).length > 0);
  await refuses(() => stampPdf(booklet(stream('/Filter /FlateDecode', zlib.deflateSync(Buffer.alloc(40 << 20)))), images(), [seal]), 'PDF_COMPRESSED');
});

test('marks are checked before any work is done', () => {
  const sizes = { seal: { width: 38, height: 38 }, facsimile: { width: 30, height: 15 } };
  const [a, b] = markValues({ marks: [seal, { kind: 'facsimile', page: 3, x: 1, y: 2, scale: 0.5 }] }, sizes);
  assert.deepEqual([a.width, a.height, b.page, b.width, b.height], [38, 38, 3, 15, 7.5]);
  for (const marks of [[], [{ ...seal, kind: 'toString' }], [{ ...seal, kind: 'watermark' }], [{ ...seal, page: 0 }], [{ ...seal, page: 1.5 }],
    [{ ...seal, x: 'a' }], [{ ...seal, y: null }], [{ ...seal, scale: 2 }], [{ ...seal, scale: '1' }], Array(stampLimits.marks + 1).fill(seal)]) {
    assert.throws(() => markValues({ marks }, sizes), error => error.status === 400, JSON.stringify(marks).slice(0, 60));
  }
});

test('an image is given with the size it is printed at, and a missing or broken one counts as absent', () => {
  const sized = (kind, url) => { const { width, height } = printed(url, kind); return { width, height }; };
  const square = `data:image/png;base64,${PNG}`;
  // An image fits into its box on paper: a square seal fills 38 by 38, a square signature is held by the height.
  assert.deepEqual(sized('seal', square), { width: 38, height: 38 });
  assert.deepEqual(sized('facsimile', square), { width: 15, height: 15 });
  // 100 pixels wide and 50 high: the seal becomes 38 by 19, the signature keeps the height of its box.
  const wideBytes = Buffer.from(PNG, 'base64');
  wideBytes.writeUInt32BE(100, 16); wideBytes.writeUInt32BE(50, 20);
  const wide = `data:image/png;base64,${wideBytes.toString('base64')}`;
  assert.deepEqual(sized('seal', wide), { width: 38, height: 19 });
  assert.deepEqual(sized('facsimile', wide), { width: 30, height: 15 });
  assert.equal(printed(square, 'seal').bytes.length, Buffer.from(PNG, 'base64').length);
  // A card without an image, a file of another kind and a picture without a size are absent, not a failure.
  const flat = Buffer.from(PNG, 'base64'); flat.writeUInt32BE(0, 20);
  for (const absent of [undefined, null, '', 'data:image/jpeg;base64,/9j/', `data:image/png;base64,${flat.toString('base64')}`, 'data:image/png;base64,AAAA']) {
    assert.equal(printed(absent, 'seal'), null, String(absent).slice(0, 40));
  }
});

test('the thread hands back the file, or the reason it refused', async () => {
  const run = workerData => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../src/services/legal/stamp-worker.js', import.meta.url), { workerData });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  const done = await run({ source: await doc.save(), images: { seal: image() }, marks: [seal] });
  assert.equal(Buffer.from(done.pdf).subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(await run({ source: Buffer.from('%PDF-1.4\n%%EOF'), images: {}, marks: [seal] }), { error: 'PDF_INVALID' });
});
