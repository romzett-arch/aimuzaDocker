import { ORG, audit, fail, snapshot } from './core.js';
import { updateDraft } from './document-editor.js';
import { printConfiguration } from './letterheads.js';
import { printToken, registrationNumber } from './document-print.js';

export async function registrationReplay(c,key,requestHash) {
  await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['legal-register:'+key]);
  const replay=(await c.query('SELECT * FROM legal.register_entries WHERE organization_id=$1 AND idempotency_key=$2',[ORG,key])).rows[0];
  if (replay && replay.request_hash!==requestHash) throw fail(409,'Ключ запроса уже использован');
  return replay;
}

export async function registerDocument(c,user,d,values,{key,requestHash,previewToken,previewDocumentId=d.id,saveEditor=false}) {
  const printing=await printConfiguration(c,values,true);
  if (printing && !printing.signer) throw fail(400,'Добавьте и выберите подписанта для бланка');
  const files=(await c.query('SELECT id,name,sha256,status,purpose FROM legal.files WHERE document_id=$1 AND attached ORDER BY id',[d.id])).rows;
  if(files.some(f=>f.status!=='ready')) throw fail(409,'Дождитесь проверки всех файлов. Отклонённые вложения нужно удалить из черновика.');
  if(!values.body.trim() && (printing || !files.length)) throw fail(400,'Добавьте текст или оригинал документа');
  if(!printing && values.direction==='outgoing' && !values.recipient.trim()) throw fail(400,'Укажите адресата');
  if(values.direction==='incoming' && !values.received_at) throw fail(400,'Укажите дату получения');
  const org=printing ? null : (await c.query('SELECT id,name,details FROM legal.organizations WHERE id=$1 FOR SHARE',[ORG])).rows[0];
  if(!printing && values.direction==='outgoing' && !org.details.trim()) throw fail(400,'Сначала заполните реквизиты организации в разделе бланков');
  const template=printing ? null : values.template_version_id
    ? (await c.query('SELECT * FROM legal.template_versions WHERE id=$1',[values.template_version_id])).rows[0]
    : {header:org.name,footer:'',body:''};
  const clock=(await c.query("SELECT now() AS time, extract(year FROM now() AT TIME ZONE 'Europe/Moscow')::int AS year")).rows[0];
  const count=(await c.query(`INSERT INTO legal.register_counters(organization_id,direction,year,last_number) VALUES($1,$2,$3,1)
    ON CONFLICT(organization_id,direction,year) DO UPDATE SET last_number=legal.register_counters.last_number+1 RETURNING last_number`,[ORG,values.direction,clock.year])).rows[0].last_number;
  const number=registrationNumber(values.direction,clock.year,count);
  if(printing && previewToken!==printToken({...values,id:previewDocumentId,printing,number,files},clock.time)) {
    throw fail(409,'Форма изменилась или её номер уже занят. Откройте предпросмотр заново.','LEGAL_PRINT_PREVIEW_CONFLICT');
  }
  if(saveEditor) await updateDraft(c,user,d.id,{...values,signer_id:printing?.signer.id ?? values.signer_id},{validatePrint:false});
  const updated=(await c.query("UPDATE legal.documents SET status='registered',signer_id=$2,revision=revision+1 WHERE id=$1 RETURNING *",[d.id,printing?.signer.id ?? values.signer_id])).rows[0];
  const v=await snapshot(c,user,updated,{organization:org,template,files,number,...(printing?{printing}:{})});
  const entry=(await c.query(`INSERT INTO legal.register_entries(organization_id,document_id,version_id,direction,year,sequence,number,registered_by,idempotency_key,request_hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,[ORG,d.id,v.id,values.direction,clock.year,count,number,user.id,key,requestHash])).rows[0];
  await c.query("INSERT INTO legal.jobs(document_id,type) VALUES($1,'pdf')",[d.id]);
  await audit(c,user,'document.registered','document',d.id,d.case_id,{number});return entry;
}
