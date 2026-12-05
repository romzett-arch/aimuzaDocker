// Stamps an uploaded PDF with the seal and the facsimile of a letterhead. The result is a separate signed copy:
// the original stays as it was scanned or received.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { ORG, audit, document, fail, hash, member, revision, snapshot, storageLeft, uuid } from './core.js';
import { ROOT, filePath } from './file-rules.js';

export const stampLimits = Object.freeze({ marks: 60, scale: [0.5, 1.5], timeoutMs: 45000 });
// A seal is printed at the size it has on paper; a signature keeps the size it has in a created document.
const PRINTED = { seal: [38, 38], facsimile: [38, 15] };
const PNG = /^data:image\/png;base64,([a-z0-9+/=]+)$/i;
const messages = {
  PDF_ENCRYPTED: 'PDF защищён паролем. Снимите защиту и загрузите файл заново.',
  PDF_SIGNED: 'На PDF стоит электронная подпись: после наложения печати она станет недействительной.',
  PDF_FILTER: 'Файл не обработан: внутри PDF используется устаревшее сжатие. Пересохраните его и загрузите заново.',
  PDF_COMPRESSED: 'Файл не обработан: внутри PDF слишком большой объём сжатых данных.',
  PDF_INVALID: 'Не удалось обработать PDF. Файл повреждён или создан в необычном формате.',
  PAGE_RANGE: 'В документе нет такой страницы. Обновите карточку и повторите.',
  MARK_OUTSIDE: 'Печать или подпись выходит за пределы страницы.',
};

// The stored image and the size it is printed at. Anything that is not a usable PNG counts as absent.
export function printed(url, kind) {
  const match = PNG.exec(url ?? '');
  if (!match) return null;
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.length < 24) return null;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!(width > 0) || !(height > 0)) return null;
  let [printedWidth, printedHeight] = PRINTED[kind];
  if (width / height < printedWidth / printedHeight) printedWidth = printedHeight * width / height;
  else printedHeight = printedWidth * height / width;
  return { url: `data:image/png;base64,${match[1]}`, bytes, width: printedWidth, height: printedHeight };
}

async function printing(c, body) {
  const row = (await c.query('SELECT seal,signers FROM legal.letterheads WHERE id=$1 AND organization_id=$2', [uuid(body.letterhead_id), ORG])).rows[0];
  if (!row) throw fail(404, 'Бланк не найден');
  const signer = body.signer_id ? row.signers.find(item => item.id === uuid(body.signer_id)) : null;
  if (body.signer_id && !signer) throw fail(400, 'Выберите подписанта из этой карточки');
  return { seal: printed(row.seal, 'seal'), facsimile: printed(signer?.facsimile, 'facsimile') };
}

// Marks come from the browser in millimetres from the top-left corner of the page as it is displayed.
export function markValues(body, images) {
  const marks = body.marks;
  if (!Array.isArray(marks) || !marks.length || marks.length > stampLimits.marks) {
    throw fail(400, `Отметьте на странице от 1 до ${stampLimits.marks} мест`);
  }
  return marks.map(item => {
    const scale = item?.scale ?? 1;
    if (!Object.hasOwn(images, item?.kind) || !images[item.kind] || !Number.isInteger(item.page) || item.page < 1 || item.page > 1000
      || ![item.x, item.y].every(Number.isFinite)
      || typeof scale !== 'number' || scale < stampLimits.scale[0] || scale > stampLimits.scale[1]) {
      throw fail(400, 'Проверьте отмеченные места: страница, положение и размер');
    }
    return { kind: item.kind, page: item.page, x: item.x, y: item.y, width: images[item.kind].width * scale, height: images[item.kind].height * scale };
  });
}

const render = (source, images, marks) => new Promise((resolve, reject) => {
  const worker = new Worker(new URL('./stamp-worker.js', import.meta.url), { workerData: { source, images, marks } });
  let settled = false;
  const finish = (settle, value) => { if (settled) return; settled = true; clearTimeout(timer); void worker.terminate(); settle(value); };
  const timer = setTimeout(() => finish(reject, fail(503, 'Обработка PDF заняла слишком много времени. Попробуйте файл меньшего размера.')), stampLimits.timeoutMs);
  worker.once('message', message => finish(message.error ? reject : resolve, message.error ? fail(400, messages[message.error] ?? messages.PDF_INVALID) : Buffer.from(message.pdf)));
  worker.once('error', () => finish(reject, fail(400, messages.PDF_INVALID)));
  worker.once('exit', () => finish(reject, fail(400, messages.PDF_INVALID)));
});

// The result of one request has an address of its own: a retry after a lost connection finds it instead of
// adding a second copy.
const resultId = (documentId, key) => {
  const hex = crypto.createHash('sha256').update(`legal-stamp:${documentId}:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const stamped = (c, documentId, key) => c.query(`SELECT metadata->>'file_id' AS id, metadata->>'request_hash' AS request FROM legal.audit_events
  WHERE organization_id=$1 AND action='document.stamped' AND object_id=$2 AND metadata->>'key'=$3`, [ORG, documentId, key]);

export async function stampDocument(c, user, id, body) {
  const m = await member(c, user, true), d = await document(c, m, id, true);
  if (d.source !== 'uploaded') throw fail(409, 'Печать ставится на загруженный документ');
  const source = (await c.query(`SELECT id,name,sha256 FROM legal.files WHERE id=$1 AND document_id=$2 AND attached
    AND status='ready' AND mime='application/pdf' AND purpose='original'`, [uuid(body.file_id), d.id])).rows[0];
  if (!source) throw fail(404, 'Оригинал в PDF не найден или ещё не проверен');
  const images = await printing(c, body), marks = markValues(body, images);
  const key = uuid(body.idempotency_key), fileId = resultId(d.id, key), requestHash = hash({ source: source.sha256, marks });
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ['legal-stamp:' + key]);
  const earlier = (await stamped(c, d.id, key)).rows[0];
  if (earlier) {
    if (earlier.request !== requestHash) throw fail(409, 'Ключ запроса уже использован');
    return { id: earlier.id, replayed: true };
  }
  revision(d, body.revision);
  const original = await fs.readFile(filePath(source.id));
  if (hash(original) !== source.sha256) throw fail(503, 'Проверка целостности файла не пройдена');
  const pdf = await render(original, images, marks);
  if (!await storageLeft(c, d.id, pdf.length)) throw fail(413, 'Превышен лимит хранилища или документа (100 МиБ)');
  const kinds = new Set(marks.map(mark => mark.kind));
  const label = kinds.size === 2 ? 'с печатью и подписью' : kinds.has('seal') ? 'с печатью' : 'с подписью';
  const name = `${source.name.replace(/\.pdf$/i, '').slice(0, 220)} (${label}).pdf`;
  await fs.mkdir(ROOT, { recursive: true });
  const temporary = filePath(fileId) + '.tmp';
  await fs.writeFile(temporary, pdf, { mode: 0o600 });
  await fs.rename(temporary, filePath(fileId));
  try {
    await c.query(`INSERT INTO legal.files(id,organization_id,document_id,name,storage_key,mime,size,sha256,purpose,status,created_by)
      VALUES($1,$2,$3,$4,$8,'application/pdf',$5,$6,'signed','ready',$7)`, [fileId, ORG, d.id, name, pdf.length, hash(pdf), user.id, fileId]);
    // A new placement of the same original takes the place of the previous one in the card. An archived document
    // does not allow removing files, so a mistake would otherwise stay there for good; the history keeps every copy.
    const previous = (await c.query(`SELECT metadata->>'file_id' AS id FROM legal.audit_events WHERE organization_id=$1 AND action='document.stamped'
      AND object_id=$2 AND metadata->>'source_id'=$3`, [ORG, d.id, source.id])).rows.map(row => row.id);
    if (previous.length) await c.query('UPDATE legal.files SET attached=false WHERE id=ANY($1::uuid[]) AND attached', [previous]);
    const updated = (await c.query('UPDATE legal.documents SET revision=revision+1 WHERE id=$1 RETURNING *', [d.id])).rows[0];
    await snapshot(c, user, updated, { stamp: { source_id: source.id, file_id: fileId, marks } });
    await audit(c, user, 'document.stamped', 'document', d.id, d.case_id, { source_id: source.id, file_id: fileId, key, request_hash: requestHash, sha256: hash(pdf), marks });
  } catch (error) {
    // The file belongs to a row that was not written: it is not kept.
    await fs.rm(filePath(fileId), { force: true });
    throw error;
  }
  return { id: fileId, replayed: false };
}

// What the stamping window draws while the marks are dragged: the images and the size each is printed at.
// A lawyer who may stamp sees the same pair of images that a printed document carries. A card or a signer
// without an image gets null: the window closes the tools that need it.
export async function letterheadImages(c, user, id) {
  await member(c, user, true);
  const row = (await c.query('SELECT id,seal,signers FROM legal.letterheads WHERE id=$1 AND organization_id=$2', [uuid(id), ORG])).rows[0];
  if (!row) throw fail(404, 'Бланк не найден');
  await audit(c, user, 'letterhead.viewed', 'letterhead', row.id);
  return { seal: printed(row.seal, 'seal'),
    signers: (row.signers ?? []).map(({ id: signer, facsimile }) => ({ id: signer, facsimile: printed(facsimile, 'facsimile') })) };
}
