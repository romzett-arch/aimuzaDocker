import { ORG,route,member,scope,document,audit,hash,uuid,text,choice,date,fail,revision } from '../services/legal/core.js';
import { createDraft,editorValues,updateDraft } from '../services/legal/document-editor.js';
import { previewPrint } from '../services/legal/document-print.js';
import { registrationReplay,registerDocument } from '../services/legal/document-registration.js';

export function documents(router) {
  router.get('/documents',route(async(c,req)=>{
    const m=await member(c,req.user),s=scope(m,'d','case_id');
    const params=[...s.params],q=text(req.query.q,150);
    params.push('%'+q+'%'); const n=params.length;
    let extra='';
    if(req.query.blanks_only==='true')extra+=' AND d.is_blank';
    if(req.query.case_id) {params.push(uuid(req.query.case_id));extra+=` AND d.case_id=$${params.length}`;}
    if(req.query.direction) {params.push(choice(req.query.direction,['incoming','outgoing','internal']));extra+=` AND d.direction=$${params.length}`;}
    if(req.query.status) {params.push(choice(req.query.status,['draft','registered','archived','annulled','deleted']));extra+=` AND d.status=$${params.length}`;}
    const rows=(await c.query(`SELECT d.id,d.title,d.kind,d.direction,d.status,d.revision,d.case_id,d.party_id,d.created_at,d.external_number,d.document_date::text AS document_date,d.source,d.is_blank,
      p.name AS party_name,r.number,r.registered_at,j.status AS pdf_status FROM legal.documents d
      LEFT JOIN legal.parties p ON p.id=d.party_id LEFT JOIN legal.register_entries r ON r.document_id=d.id
      LEFT JOIN legal.jobs j ON j.document_id=d.id AND j.type='pdf'
      WHERE d.organization_id='${ORG}' AND ${s.sql} ${extra}
      AND (d.title ILIKE $${n} OR d.body ILIKE $${n} OR d.external_number ILIKE $${n} OR COALESCE(r.number,'') ILIKE $${n} OR COALESCE(p.name,'') ILIKE $${n})
      ORDER BY d.created_at DESC LIMIT 500`,params)).rows;
    return rows;
  }));
  router.post('/documents',route(async(c,req)=>{
    const m=await member(c,req.user,true);
    return createDraft(c,req.user,await editorValues(c,m,req.body));
  }));
  router.post('/documents/preview',route(async(c,req,res)=>{
    const m=await member(c,req.user,true);
    return previewPrint(c,req,res,await editorValues(c,m,req.body));
  }));
  router.post('/documents/finalize',route(async(c,req)=>{
    const m=await member(c,req.user,true),b=req.body;
    const values=await editorValues(c,m,b);
    if(!values.letterhead_id) throw fail(400,'Выберите бланк');
    const key=uuid(b.idempotency_key),requestHash=hash({values,preview_token:b.preview_token});
    const replay=await registrationReplay(c,key,requestHash);
    if(replay) {
      await document(c,m,replay.document_id);
      return {id:replay.document_id};
    }
    const draft=await createDraft(c,req.user,values,{validatePrint:false});
    await registerDocument(c,req.user,draft,values,{key,requestHash,previewToken:b.preview_token,previewDocumentId:null});
    return {id:draft.id};
  }));
  router.post('/documents/:id/preview',route(async(c,req,res)=>{
    const m=await member(c,req.user,true),d=await document(c,m,req.params.id);
    revision(d,req.body.revision);
    if(d.status!=='draft') throw fail(409,'Предпросмотр доступен для черновика');
    const values=await editorValues(c,m,req.body,d);
    return previewPrint(c,req,res,{...d,...values});
  }));
  router.get('/documents/:id',route(async(c,req)=>{
    const m=await member(c,req.user),d=await document(c,m,req.params.id);
    const versions=(await c.query('SELECT id,revision,created_at,created_by FROM legal.document_versions WHERE document_id=$1 ORDER BY revision DESC',[d.id])).rows;
    const files=(await c.query('SELECT id,name,mime,size,sha256,purpose,status,created_at FROM legal.files WHERE document_id=$1 AND attached ORDER BY created_at',[d.id])).rows;
    const events=(await c.query('SELECT * FROM legal.correspondence_events WHERE document_id=$1 ORDER BY occurred_at DESC',[d.id])).rows;
    const registration=(await c.query('SELECT * FROM legal.register_entries WHERE document_id=$1',[d.id])).rows[0]||null;
    const pdfJob=(await c.query("SELECT id,status,attempts,last_error FROM legal.jobs WHERE document_id=$1 AND type='pdf'",[d.id])).rows[0]||null;
    await audit(c,req.user,'document.viewed','document',d.id,d.case_id);
    return {...d,versions,files,events,registration,pdfJob};
  }));
  router.get('/documents/:id/versions/:versionId',route(async(c,req)=>{
    const m=await member(c,req.user),d=await document(c,m,req.params.id);
    const row=(await c.query('SELECT * FROM legal.document_versions WHERE document_id=$1 AND id=$2',[d.id,uuid(req.params.versionId)])).rows[0];
    if(!row) throw fail(404,'Версия не найдена');
    await audit(c,req.user,'version.viewed','document',d.id,d.case_id,{version_id:row.id}); return row;
  }));
  router.patch('/documents/:id',route(async(c,req)=>{
    const m=await member(c,req.user,true),d=await document(c,m,req.params.id,true),b=req.body;
    revision(d,b.revision);
    if(d.status!=='draft') throw fail(409,'Редактировать можно только черновик');
    return updateDraft(c,req.user,d.id,await editorValues(c,m,b,d));
  }));
  router.post('/documents/:id/register',route(async(c,req)=>{
    const m=await member(c,req.user,true),d=await document(c,m,req.params.id,true),b=req.body;
    const key=uuid(b.idempotency_key),requestHash=hash({document_id:d.id,revision:b.revision,editor:b.editor,preview_token:b.preview_token});
    const replay=await registrationReplay(c,key,requestHash);
    if(replay) return replay;
    const existing=(await c.query('SELECT * FROM legal.register_entries WHERE document_id=$1',[d.id])).rows[0];
    if(existing) return existing;
    revision(d,b.revision);
    if(d.status!=='draft') throw fail(409,'Документ не является черновиком');
    const values=b.editor ? await editorValues(c,m,b.editor,d) : d;
    return registerDocument(c,req.user,d,values,{key,requestHash,previewToken:b.preview_token,saveEditor:!!b.editor});
  }));
  router.post('/documents/:id/state',route(async(c,req)=>{
    const m=await member(c,req.user,true),d=await document(c,m,req.params.id,true),b=req.body;
    revision(d,b.revision);
    const target=choice(b.status,['archived','annulled','deleted','draft']);
    const transitions={draft:['deleted'],deleted:['draft'],registered:['archived','annulled'],archived:['annulled'],annulled:[]};
    if(!transitions[d.status].includes(target)) throw fail(409,'Недопустимый переход состояния');
    const reason=text(b.reason,1000,target==='annulled');
    if(target==='annulled') await c.query('UPDATE legal.register_entries SET annul_reason=$2 WHERE document_id=$1',[d.id,reason]);
    const row=(await c.query('UPDATE legal.documents SET status=$2,revision=revision+1 WHERE id=$1 RETURNING *',[d.id,target])).rows[0];
    await audit(c,req.user,'document.'+target,'document',d.id,d.case_id,{reason});return row;
  }));
  router.post('/documents/:id/events',route(async(c,req)=>{
    const m=await member(c,req.user,true),d=await document(c,m,req.params.id,true),b=req.body;
    if(!['registered','archived'].includes(d.status)) throw fail(409,'Сначала зарегистрируйте документ');
    const row=(await c.query(`INSERT INTO legal.correspondence_events(organization_id,document_id,type,method,occurred_at,notes,created_by)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,[ORG,d.id,choice(b.type,['sent','delivered','received','response']),text(b.method,300,true),date(b.occurred_at),text(b.notes,3000),req.user.id])).rows[0];
    await audit(c,req.user,'correspondence.recorded','document',d.id,d.case_id,{type:row.type});return row;
  }));
  router.post('/documents/:id/retry-pdf',route(async(c,req)=>{
    const m=await member(c,req.user,true),d=await document(c,m,req.params.id);
    const result=await c.query("UPDATE legal.jobs SET status='pending',attempts=0,available_at=now(),last_error=NULL WHERE document_id=$1 AND type='pdf' AND status='failed' RETURNING id",[d.id]);
    if(!result.rowCount) throw fail(409,'Нет неудачного задания PDF');
    await audit(c,req.user,'pdf.retried','document',d.id,d.case_id);return {ok:true};
  }));
}
