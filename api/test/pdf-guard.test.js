import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { dictionary, encrypted, guardContents, guardObjectStreams, streams } from '../src/services/legal/pdf-guard.js';

const file = (...parts) => Buffer.concat(parts.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part, 'latin1')));
const object = (number, dict, data) => file(`${number} 0 obj\n<< ${dict} >>\nstream\n`, data, '\nendstream\nendobj\n');
const packed = bytes => zlib.deflateSync(bytes);
const refuses = (run, code) => assert.throws(run, error => error.code === code);

test('the dictionary of an object is read past nested values, strings and comments', () => {
  const bytes = file('9 0 obj\n<< /Type /ObjStm % /Type /XRef in a comment\n/DecodeParms << /Predictor 12 /Columns 4 >>\n',
    '/ID [(stream 1 0 obj /Filter /DCTDecode) <A0 2F 4C 5A 57>]\n/Length 1200 /Filter [/FlateDecode] /N 7 /First 30 >>\nstream\n');
  const dict = dictionary(bytes, bytes.indexOf('<<'));
  assert.deepEqual(dict.values, { Type: ['ObjStm'], ID: [], Length: ['1200'], Filter: ['FlateDecode'], N: ['7'], First: ['30'] });
  assert.equal(bytes.toString('latin1', dict.end).trimStart().startsWith('stream'), true);
  // The stream keyword that follows a dictionary is what makes the object a stream.
  assert.equal(streams(bytes).length, 1);
  assert.equal(streams(bytes)[0].values.Type[0], 'ObjStm');
  // The same bytes seen as a plain array, the way they arrive from a file read in another thread.
  assert.deepEqual(streams(new Uint8Array(bytes)), streams(bytes));
});

test('an object without a stream and a word "obj" inside data do not count as streams', () => {
  const bytes = file('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    object(2, '/Type /XObject /Subtype /Image /Length 24', 'x 0 obj << /Type /ObjStm >>\nx'), '%%EOF\n');
  assert.equal(streams(bytes).length, 1);
  assert.equal(streams(bytes)[0].values.Subtype[0], 'Image');
});

test('the reader always moves on: characters that are no part of a dictionary do not hold it', () => {
  const bytes = file('<< /Size 4 /Name {x} ) } /N 1 /Filter [/FlateDecode /ASCIIHexDecode] >>');
  const dict = dictionary(bytes, 0);
  assert.equal(dict.values.Size[0], '4');
  assert.equal(dict.values.N[0], '1');
  // A filter written as an array is read the same way as a single name.
  assert.deepEqual(dict.values.Filter, ['FlateDecode', 'ASCIIHexDecode']);
  // Brackets closed more often than opened mean there is no dictionary here.
  assert.equal(dictionary(file('<< /Size 4 ] >>'), 0), null);
});

test('object streams are measured the way a reader finds their end', () => {
  const small = packed(Buffer.alloc(4096));
  const declared = file('%PDF-1.5\n', object(4, `/Type /ObjStm /N 1 /First 5 /Length ${small.length} /Filter /FlateDecode`, small), '%%EOF\n');
  assert.doesNotThrow(() => guardObjectStreams(declared));
  // Without a usable length the stream ends at the first closing keyword outside of nested streams.
  assert.doesNotThrow(() => guardObjectStreams(file('%PDF-1.5\n', object(4, '/Type /ObjStm /N 1 /First 5 /Length 999999 /Filter /FlateDecode', small), '%%EOF\n')));
  // A large image is never decoded by the library and is not measured.
  const image = packed(Buffer.alloc(100 << 20));
  assert.doesNotThrow(() => guardObjectStreams(file('%PDF-1.5\n', object(5, `/Type /XObject /Subtype /Image /Length ${image.length} /Filter /FlateDecode`, image), '%%EOF\n')));
});

test('an object stream that inflates too far, or that cannot be measured, is refused', () => {
  const bomb = packed(Buffer.alloc(70 << 20));
  refuses(() => guardObjectStreams(file('%PDF-1.5\n', object(4, `/Type /ObjStm /N 1 /First 5 /Length ${bomb.length} /Filter /FlateDecode`, bomb), '%%EOF\n')), 'PDF_COMPRESSED');
  refuses(() => guardObjectStreams(file('%PDF-1.5\n', object(4, '/Type /ObjStm /N 1 /First 5 /Length 20 /Filter /LZWDecode', 'aaaaaaaaaaaaaaaaaaaa'), '%%EOF\n')), 'PDF_FILTER');
  // The filter written as an array is recognised as well.
  refuses(() => guardObjectStreams(file('%PDF-1.5\n', object(4, `/Type /ObjStm /N 1 /First 5 /Length ${bomb.length} /Filter [/FlateDecode]`, bomb), '%%EOF\n')), 'PDF_COMPRESSED');
  // A file that is not a Buffer is guarded just the same.
  refuses(() => guardObjectStreams(new Uint8Array(file('%PDF-1.5\n', object(4, `/Type /ObjStm /N 1 /First 5 /Length ${bomb.length} /Filter /FlateDecode`, bomb), '%%EOF\n'))), 'PDF_COMPRESSED');
  // The length names a place where no keyword follows: the stream is read to its real end and measured there.
  refuses(() => guardObjectStreams(file('%PDF-1.5\n', object(4, '/Type /XRef /Length 3 /Filter /FlateDecode', bomb), '%%EOF\n')), 'PDF_COMPRESSED');
});

test('a document written by the library itself passes', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawText('Test');
  const packedFile = await doc.save();
  assert.doesNotThrow(() => guardObjectStreams(packedFile));
  const plainFile = await doc.save({ useObjectStreams: false });
  assert.doesNotThrow(() => guardObjectStreams(plainFile));
  // Neither file needs a password, whatever is written inside their pages.
  assert.equal(encrypted(packedFile), false);
  assert.equal(encrypted(plainFile), false);
});

test('a file that needs a password is recognised by its trailer, not by words inside its pages', () => {
  const body = object(2, '/Length 12', '/Encrypt x');
  assert.equal(encrypted(file('%PDF-1.4\n', body, 'trailer << /Size 3 /Root 1 0 R /Encrypt 9 0 R >>\n%%EOF')), true);
  assert.equal(encrypted(file('%PDF-1.4\n', object(4, '/Type /XRef /Size 3 /Root 1 0 R /Encrypt 9 0 R /Length 12', 'x'), '%%EOF')), true);
  assert.equal(encrypted(file('%PDF-1.4\n', body, 'trailer << /Size 3 /Root 1 0 R >>\n%%EOF')), false);
  assert.equal(encrypted(new Uint8Array(file('%PDF-1.4\n', body, 'trailer << /Root 1 0 R /Encrypt 9 0 R >>\n%%EOF'))), true);
});

test('page content is measured before it is decoded', () => {
  assert.doesNotThrow(() => guardContents([{ bytes: packed(Buffer.from('q Q')), filters: ['FlateDecode'] }, { bytes: Buffer.from('q Q'), filters: [] }]));
  refuses(() => guardContents([{ bytes: packed(Buffer.alloc(40 << 20)), filters: ['FlateDecode'] }]), 'PDF_COMPRESSED');
  // Two streams of one page are counted together.
  refuses(() => guardContents([{ bytes: packed(Buffer.alloc(20 << 20)), filters: ['FlateDecode'] }, { bytes: packed(Buffer.alloc(20 << 20)), filters: ['FlateDecode'] }]), 'PDF_COMPRESSED');
  refuses(() => guardContents([{ bytes: Buffer.from('x'), filters: ['FlateDecode', 'RunLengthDecode'] }]), 'PDF_FILTER');
  assert.doesNotThrow(() => guardContents([{ bytes: Buffer.from('x'), filters: [] }, { bytes: Buffer.from('x'), filters: ['DCTDecode'] }]));
});
