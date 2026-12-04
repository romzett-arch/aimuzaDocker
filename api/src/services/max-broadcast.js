import { postMaxBot } from './max-bot.js';

// Рассылку выполняет max-bot: повтор запроса с тем же ID и теми же параметрами
// возвращает исходную рассылку, с другими — 409.
export async function requestMaxBroadcast(owner, input) {
  const reply = await postMaxBot('/internal/admin/broadcast', { ...input, owner }, 12_000);
  if (reply && [200, 400, 404, 409].includes(reply[0])) return reply;
  return [503, { code: 'MAX_BOT_UNAVAILABLE' }];
}
