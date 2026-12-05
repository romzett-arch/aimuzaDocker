import assert from 'node:assert/strict';
import test from 'node:test';
import { renderLetterhead } from '../src/services/legal/letter-layout.js';

const picture = name => `data:image/png;base64,${name}`;
const snapshot = {
  title: 'О заключении договора', body: 'Уважаемые коллеги!', number: 'АИМ-ИСХ-2026-000042',
  printing: {
    letterhead: { id: 'card', name: 'ООО «Пример»', details: 'ИНН: 1234567890', seal: picture('QUFB') },
    signer: { id: 'signer', name: 'Иванов Иван Иванович', position: 'Генеральный директор', facsimile: picture('QkJC') },
  },
};
const date = new Date('2026-12-05T12:00:00Z');

test('the seal is 38 mm wide and takes the lower part of the signature when there is a signer', () => {
  const html = renderLetterhead(snapshot, date);
  assert.match(html, /\.seal\{max-width:38mm;max-height:38mm/);
  assert.match(html, /<section class="signing signed">/);
  assert.match(html, /\.signed \.seal\{margin-top:-\d+mm\}/);
  // Painted after the signature, the seal lies over it instead of under it.
  assert.ok(html.indexOf('class="facsimile"') < html.indexOf('class="seal"'));
});

test('without a signer the seal stands on its own and is not pulled up to the text', () => {
  const html = renderLetterhead({ ...snapshot, printing: { ...snapshot.printing, signer: null } }, date);
  assert.match(html, /<section class="signing">/);
  assert.match(html, /\.seal\{[^}]*margin:0 auto\}/);
  assert.ok(!html.includes('class="facsimile"'));
});

test('a letterhead without a seal prints the signature alone', () => {
  const html = renderLetterhead({ ...snapshot, printing: { ...snapshot.printing, letterhead: { ...snapshot.printing.letterhead, seal: null } } }, date);
  assert.ok(html.includes('class="facsimile"') && !html.includes('class="seal"'));
});
