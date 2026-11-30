import sharp from 'sharp';
import { ORG, choice, fail, text, uuid } from './core.js';

export const requisiteLabels = {
  person_name:'ФИО', inn:'ИНН', registration_number:'ОГРН / ОГРНИП', kpp:'КПП',
  legal_address:'Юридический адрес', postal_address:'Почтовый адрес', bank:'Банк',
  account:'Расчётный счёт', correspondent_account:'Корреспондентский счёт', bik:'БИК',
  phone:'Телефон', email:'Электронная почта', extra:'Дополнительные реквизиты',
};
const imageLimit = 1024 * 1024;
export const letterheadUploadLimits = {files:11, fileSize:imageLimit, fields:1, fieldSize:64*1024, parts:13};

async function image(files, field, previous, remove) {
  const input = files.get(field);
  if (!input) return remove ? null : previous || null;
  files.delete(field);
  try {
    const source = sharp(input.buffer, {limitInputPixels: 4_000_000});
    const metadata = await source.metadata();
    if (!['png','jpeg'].includes(metadata.format) || (metadata.pages ?? 1) > 1) throw new Error();
    const png = await source.rotate().resize(600, 400, {fit:'inside', withoutEnlargement:true}).png().toBuffer();
    return 'data:image/png;base64,' + png.toString('base64');
  } catch {
    throw fail(400, 'Загрузите обычное изображение PNG или JPEG до 1 МБ и 4 млн пикселей');
  }
}

export function publicLetterhead(row) {
  const {seal, signers, organization_id, ...summary} = row;
  return {...summary, has_seal:!!seal, signers:signers.map(({id,name,position,facsimile})=>({
    id,name,position,has_facsimile:!!facsimile,
  }))};
}

export async function letterheadValues(body, uploads, old) {
  let data;
  try { data = JSON.parse(body.metadata); } catch { throw fail(400, 'Некорректные реквизиты'); }
  if (!data || !Array.isArray(data.signers) || data.signers.length > 10) {
    throw fail(400, 'В карточке можно настроить до 10 подписантов');
  }
  const files = new Map(uploads.map(file=>[file.fieldname,file]));
  if (files.size !== uploads.length) throw fail(400, 'Для одной позиции передано несколько изображений');
  const kind = choice(data.kind,['company','entrepreneur']);
  const requisites = Object.fromEntries(Object.keys(requisiteLabels).map(key=>[
    key, key==='kpp' && kind==='entrepreneur' ? '' : text(data.requisites?.[key],key==='extra'?5000:500),
  ]));
  const signers = [];
  for (const [index, signer] of data.signers.entries()) {
    const id = uuid(signer?.id);
    const previous = old?.signers.find(item=>item.id===id);
    signers.push({
      id, name:text(signer.name,300,true), position:text(signer.position,300,true),
      facsimile:await image(files,'signer-'+index,previous?.facsimile,signer.remove_facsimile===true),
    });
  }
  if (new Set(signers.map(s=>s.id)).size !== signers.length) throw fail(400, 'Подписанты должны быть уникальными');
  const defaultSigner = data.default_signer_id ? uuid(data.default_signer_id) : signers[0]?.id ?? null;
  if (defaultSigner && !signers.some(s=>s.id===defaultSigner)) throw fail(400, 'Выберите подписанта из этой карточки');
  const seal = await image(files,'seal',old?.seal,data.remove_seal===true);
  if (files.size) throw fail(400, 'Изображение не связано с карточкой или подписантом');
  return {revision:data.revision,kind,name:text(data.name,300,true),requisites,signers,defaultSigner,seal,makeDefault:data.is_default===true};
}

export async function printConfiguration(c, doc, lock=false) {
  if (!doc.letterhead_id) {
    if (doc.signer_id) throw fail(400,'Сначала выберите бланк');
    return null;
  }
  const row = (await c.query(
    'SELECT * FROM legal.letterheads WHERE id=$1 AND organization_id=$2'+(lock?' FOR SHARE':''),
    [uuid(doc.letterhead_id),ORG],
  )).rows[0];
  if (!row) throw fail(400,'Бланк не найден');
  const signer = row.signers.find(item=>item.id===(doc.signer_id || row.default_signer_id));
  if (doc.signer_id && !signer) throw fail(400,'Выберите действующего подписанта выбранного бланка');
  const details = Object.entries(requisiteLabels).filter(([key])=>row.requisites[key]).map(([key,label])=>
    key==='extra'?row.requisites[key]:label+': '+row.requisites[key],
  ).join('\n');
  return {letterhead:{id:row.id,name:row.name,details,seal:row.seal},signer:signer||null};
}
