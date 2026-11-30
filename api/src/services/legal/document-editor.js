import { ORG, audit, caseAccess, choice, date, document, fail, snapshot, text, uuid } from './core.js';
import { printConfiguration } from './letterheads.js';
import { titleFromBody } from './letter-layout.js';

const fields = ['case_id','party_id','template_version_id','related_document_id','title','kind','direction','recipient',
  'external_number','received_at','body','letterhead_id','signer_id'];

export async function editorValues(c,m,b,previous) {
  const values = {...previous,...Object.fromEntries(fields.filter(key=>b[key]!==undefined).map(key=>[key,b[key]]))};
  const body = text(values.body,100000);
  const previousTitleWasDerived = previous?.letterhead_id && values.title===previous.title
    && previous.title===titleFromBody(previous.body);
  const title = values.letterhead_id
    ? (!previousTitleWasDerived && text(values.title,300)) || titleFromBody(body) || 'Документ'
    : text(values.title,300,true);
  const row = {
    case_id:values.case_id ? uuid(values.case_id) : null,
    party_id:values.party_id ? uuid(values.party_id) : null,
    template_version_id:values.template_version_id ? uuid(values.template_version_id) : null,
    related_document_id:values.related_document_id ? uuid(values.related_document_id) : null,
    title,
    kind:choice(values.kind??'letter',['letter','claim','contract','other']),
    direction:choice(values.direction??'outgoing',['outgoing','incoming','internal']),
    recipient:text(values.recipient,3000), external_number:text(values.external_number,200),
    received_at:values.received_at ? date(String(values.received_at)).slice(0,10) : null,
    body, letterhead_id:values.letterhead_id ? uuid(values.letterhead_id) : null,
    signer_id:values.signer_id ? uuid(values.signer_id) : null,
  };
  if (b.letterhead_id!==undefined && row.letterhead_id!==previous?.letterhead_id && b.signer_id===undefined) row.signer_id=null;
  if (previous && row.case_id!==previous.case_id) throw fail(400,'Для другого дела создайте связанный документ');
  const caseRow = row.case_id ? await caseAccess(c,m,row.case_id) : null;
  if (!caseRow && m.scope!=='all') throw fail(403,'Выберите доступное дело');
  if (row.party_id) {
    const party = await c.query('SELECT name FROM legal.parties WHERE id=$1 AND organization_id=$2',[row.party_id,ORG]);
    if (!party.rowCount) throw fail(400,'Контрагент не найден');
    if (m.scope!=='all' && caseRow.party_id!==row.party_id) throw fail(403,'Выберите контрагента дела');
    if (row.letterhead_id && row.direction==='outgoing' && !row.recipient) row.recipient=party.rows[0].name;
  }
  if (row.related_document_id) await document(c,m,row.related_document_id);
  if (row.template_version_id) {
    const template = await c.query('SELECT id FROM legal.template_versions WHERE id=$1 AND organization_id=$2',[row.template_version_id,ORG]);
    if (!template.rowCount) throw fail(400,'Шаблон не найден');
  }
  return row;
}

export async function createDraft(c,user,values,{validatePrint=true}={}) {
  if (validatePrint) await printConfiguration(c,values,true);
  const row = (await c.query(`INSERT INTO legal.documents(organization_id,case_id,party_id,template_version_id,
    related_document_id,title,kind,direction,recipient,external_number,received_at,body,letterhead_id,signer_id,created_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
  [ORG,...fields.map(key=>values[key]),user.id])).rows[0];
  await snapshot(c,user,row);
  await audit(c,user,'document.created','document',row.id,row.case_id);
  return row;
}

export async function updateDraft(c,user,id,values,{validatePrint=true}={}) {
  if (validatePrint) await printConfiguration(c,values,true);
  const row = (await c.query(`UPDATE legal.documents SET party_id=$2,template_version_id=$3,related_document_id=$4,title=$5,
    kind=$6,direction=$7,recipient=$8,external_number=$9,received_at=$10,body=$11,letterhead_id=$12,signer_id=$13,
    revision=revision+1 WHERE id=$1 RETURNING *`,[id,...fields.slice(1).map(key=>values[key])])).rows[0];
  await snapshot(c,user,row);
  await audit(c,user,'document.updated','document',id,row.case_id);
  return row;
}
