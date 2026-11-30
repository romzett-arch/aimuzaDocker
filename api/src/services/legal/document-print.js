import { ORG, fail, hash } from './core.js';
import { printConfiguration } from './letterheads.js';
import { makePdf, renderLetter } from './pdf.js';

export function registrationNumber(direction,year,count) {
  const prefix = {outgoing:'ИСХ',incoming:'ВХ',internal:'ВН'}[direction];
  return `АИМ-${prefix}-${year}-${String(count).padStart(6,'0')}`;
}

export function printToken(snapshot, date) {
  return hash({document:snapshot.id??null, html:renderLetter(snapshot,date)});
}

export async function previewPrint(c,req,res,doc) {
  if (!doc.body.trim()) throw fail(400,'Введите основной текст документа');
  const printing = await printConfiguration(c,doc);
  if (!printing) throw fail(400,'Выберите бланк');
  const clock = (await c.query("SELECT now() AS time,extract(year FROM now() AT TIME ZONE 'Europe/Moscow')::int AS year")).rows[0];
  const counter = (await c.query('SELECT last_number FROM legal.register_counters WHERE organization_id=$1 AND direction=$2 AND year=$3',
    [ORG,doc.direction,clock.year])).rows[0];
  const files = doc.id ? (await c.query('SELECT id,name,sha256,status,purpose FROM legal.files WHERE document_id=$1 AND attached ORDER BY id',[doc.id])).rows : [];
  const number = registrationNumber(doc.direction,clock.year,Number(counter?.last_number||0)+1);
  const snapshot = {...doc,printing,number,files};
  await c.query('COMMIT');
  res.locals.legalCommitted=true;
  let pdf;
  try { pdf = await makePdf(snapshot,clock.time); }
  catch (error) {
    if (error.code==='LEGAL_PRINT_FONT_MISSING') throw error;
    throw fail(503,'Не удалось сформировать предпросмотр PDF. Повторите попытку.');
  }
  res.set({'Content-Type':'application/pdf','X-Legal-Preview':printToken(snapshot,clock.time)});
  res.send(pdf);
}
