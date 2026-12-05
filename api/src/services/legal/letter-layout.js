export const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function titleFromBody(body) {
  return Array.from(body.split(/\r?\n/,1)[0].trim()).slice(0,100).join('');
}

const image = (value, className, label) => /^data:image\/png;base64,[a-z0-9+/=]+$/i.test(value||'')
  ? `<img class="${className}" src="${value}" alt="${label}">` : '';

export function renderLetterhead(snapshot,registeredAt) {
  const {letterhead,signer} = snapshot.printing;
  const date = new Date(registeredAt).toLocaleDateString('ru-RU',{timeZone:'Europe/Moscow'});
  const showHeading = snapshot.title!==titleFromBody(snapshot.body);
  const paragraphs = snapshot.body.split(/\r?\n(?:[ \t]*\r?\n)+/).map(line=>`<p>${escape(line)}</p>`).join('');
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><style>
  @font-face{font-family:"Times New Roman";src:url("times.ttf") format("truetype");font-weight:400}
  @font-face{font-family:"Times New Roman";src:url("timesbd.ttf") format("truetype");font-weight:700}
  @page{size:A4;margin:22mm 20mm}
  body{margin:0;font:12pt/1.35 "Times New Roman",serif;color:#000;overflow-wrap:anywhere}
  header{border-bottom:1px solid;padding-bottom:3mm;margin-bottom:5mm}
  .details,.recipient{white-space:pre-wrap}
  .recipient{text-align:right;margin:5mm 0}
  h1{font-size:12pt;margin:6mm 0 4mm;break-after:avoid}
  main{margin-top:4mm}
  main p{text-align:justify;white-space:pre-line;margin:0 0 4mm;orphans:2;widows:2}
  .signing{break-inside:avoid;margin-top:8mm}
  .signer{display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:5mm}
  .signer span:last-child{text-align:right}
  .facsimile{max-width:38mm;max-height:15mm;display:block}
  .seal{max-width:38mm;max-height:38mm;display:block;margin:0 auto}
  /* As on paper, the seal takes the lower part of the signature; the position and the name stay readable. */
  .signed .seal{margin-top:-6mm}
  </style><body><header><strong>${escape(letterhead.name)}</strong>
  <div class="details">${escape(letterhead.details)}</div></header>
  <div>${escape(snapshot.number)} от ${escape(date)}</div>
  ${snapshot.recipient?`<div class="recipient">${escape(snapshot.recipient)}</div>`:''}
  ${showHeading?`<h1>${escape(snapshot.title)}</h1>`:''}<main>${paragraphs}</main>
  ${snapshot.files?.length?`<p>Приложения: ${snapshot.files.map(f=>escape(f.name)).join('; ')}</p>`:''}
  <section class="signing${signer?' signed':''}">
  ${signer?`<div class="signer"><span>${escape(signer.position)}</span><div>${image(signer.facsimile,'facsimile','Факсимиле')}</div><span>${escape(signer.name)}</span></div>`:''}
  ${image(letterhead.seal,'seal','Печать организации')}</section></body></html>`;
}
