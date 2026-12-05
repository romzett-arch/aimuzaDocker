import multer from 'multer';
import { ORG, audit, fail, member, revision, route, uuid } from '../services/legal/core.js';
import { letterheadUploadLimits, letterheadValues, publicLetterhead } from '../services/legal/letterheads.js';

const upload = multer({storage:multer.memoryStorage(),limits:letterheadUploadLimits}).any();
const readUpload = (req,res,next) => upload(req,res,error=>{
  if (error) return next(fail(400,`Проверьте число изображений и размер каждого файла (до ${Math.round(letterheadUploadLimits.fileSize/1048576)} МБ)`));
  next();
});

export function letterheads(router) {
  router.get('/letterheads',route(async(c,req)=>{
    await member(c,req.user);
    const result = await c.query(`SELECT id,revision,kind,name,requisites,default_signer_id,is_default,seal IS NOT NULL AS has_seal,
      COALESCE((SELECT jsonb_agg((item - 'facsimile') ||
          jsonb_build_object('has_facsimile',jsonb_typeof(item->'facsimile')='string') ORDER BY position)
        FROM jsonb_array_elements(signers) WITH ORDINALITY AS signer(item,position)), '[]') AS signers
      FROM legal.letterheads WHERE organization_id=$1 ORDER BY is_default DESC,name,id`,[ORG]);
    return result.rows;
  }));

  const save = route(async(c,req)=>{
    const m = await member(c,req.user,true);
    if (!m.manage_templates) throw fail(403,'Право управления бланками не назначено');
    if (!Array.isArray(req.files)) throw fail(400,'Передайте карточку и изображения как форму');
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['legal-letterheads:'+ORG]);
    const id = req.params.id ? uuid(req.params.id) : null;
    const old = id ? (await c.query('SELECT * FROM legal.letterheads WHERE id=$1 AND organization_id=$2 FOR UPDATE',[id,ORG])).rows[0] : null;
    if (id && !old) throw fail(404,'Бланк не найден');
    const values = await letterheadValues(req.body,req.files,old);
    if (old) revision(old,values.revision);
    if (values.makeDefault) {
      await c.query('UPDATE legal.letterheads SET is_default=false,revision=revision+1 WHERE organization_id=$1 AND is_default AND id IS DISTINCT FROM $2',[ORG,id]);
    }
    const params = [values.kind,values.name,values.requisites,JSON.stringify(values.signers),values.defaultSigner,values.seal,values.makeDefault||!!old?.is_default];
    const result = old ? await c.query(`UPDATE legal.letterheads SET kind=$1,name=$2,requisites=$3,signers=$4,
      default_signer_id=$5,seal=$6,is_default=$7,revision=revision+1 WHERE id=$8 RETURNING *`,[...params,id])
      : await c.query(`INSERT INTO legal.letterheads(kind,name,requisites,signers,default_signer_id,seal,is_default,organization_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,[...params,ORG]);
    const row = result.rows[0];
    await audit(c,req.user,old?'letterhead.updated':'letterhead.created','letterhead',row.id);
    return publicLetterhead(row);
  });
  router.post('/letterheads',readUpload,save);
  router.post('/letterheads/:id',readUpload,save);
}
