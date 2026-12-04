import { randomInt, createHash } from 'node:crypto';
import { pool } from '../db.js';
import { postMaxBot } from './max-bot.js';

// Одноразовые коды подтверждения действий администратора. Код выпускается для super_admin с
// привязанным MAX, бот доставляет его личным сообщением, здесь остаётся только отпечаток,
// привязанный к администратору, действию и его предмету (сверка — Deno, _shared/admin-otp.ts).
// Код живёт 5 минут; новый код того же действия делает прежний недействительным.
export const OTP_PURPOSES = new Map([
  ['db-admin', 'вход в управление базой данных'],
  ['export-database', 'экспорт базы данных'],
  ['admin-change-user-password', 'смену пароля пользователя'],
  ['admin-impersonate', 'вход от имени пользователя'],
]);
export const OTP_TTL_SECONDS = 5 * 60;
export const OTP_RESEND_SECONDS = 30;
const ISSUE_LIMIT = 5;
const ISSUE_WINDOW_MS = 15 * 60 * 1000;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

// Текст составляет сервер и только из известных действий: клиент не может передать своё.
const message = (purpose, code) => [
  `Код подтверждения AIMUZA: ${code}`,
  `Действие: ${OTP_PURPOSES.get(purpose)}.`,
  'Код действует 5 минут. Вводите его только на сайте aimuza.ru: бот и поддержка никогда не спрашивают его в чате.',
  'Если вы не запрашивали код, кто-то вошёл в ваш аккаунт администратора — смените пароль.',
].join('\n');

// null — доставлено; иначе код отказа для ответа администратору.
async function deliver(maxId, text) {
  const reply = await postMaxBot('/internal/admin/notify', { userId: Number(maxId), text }, 15_000);
  if (!reply) return 'MAX_BOT_UNAVAILABLE';
  // Бот прежней версии не знает этот адрес и отвечает 404 до проверки секрета: он ещё не выпущен,
  // это не отказ MAX — администратору предлагают подождать или ввести PIN.
  if (reply[0] === 404) return 'MAX_BOT_UNAVAILABLE';
  return reply[0] === 200 ? null : 'MAX_DELIVERY_FAILED';
}

// [статус, тело]. client и notify передаются проверками; по умолчанию — база и настоящий бот.
export async function issueAdminCode(userId, purpose, subject = '', { client = pool, notify = deliver } = {}) {
  if (typeof subject !== 'string' || subject.length > 128) return [400, { code: 'BAD_INPUT' }];
  if (!OTP_PURPOSES.has(purpose)) return [400, { code: 'BAD_INPUT' }];
  const { rows: links } = await client.query('SELECT max_id FROM max_chat_accounts WHERE user_id = $1', [userId]);
  const link = links[0];
  if (!link) return [409, { code: 'NO_MAX_LINK' }];

  // Лимит выпуска: бот не превращается в рассылку. wait — сколько секунд до следующего кода.
  const { rows: [recent] } = await client.query(
    `SELECT count(*)::int AS total,
            ceil(extract(epoch FROM $3 * interval '1 millisecond' - (now() - max(created_at))))::int AS wait
       FROM admin_one_time_codes
      WHERE user_id = $1 AND purpose = $2 AND subject = $4
        AND created_at > now() - $5 * interval '1 millisecond'`,
    [userId, purpose, OTP_RESEND_SECONDS * 1000, subject, ISSUE_WINDOW_MS]);
  if (recent.total >= ISSUE_LIMIT) return [429, { code: 'OTP_RATE_LIMIT', retryAfterSeconds: ISSUE_WINDOW_MS / 1000 }];
  if (recent.wait > 0) return [429, { code: 'OTP_RATE_LIMIT', retryAfterSeconds: recent.wait }];

  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const codeHash = sha256([userId, purpose, subject, code].join(':'));
  const { rows } = await client.query(
    `WITH expired AS (
       UPDATE admin_one_time_codes SET expires_at = now()
        WHERE user_id = $1 AND purpose = $2 AND subject = $3 AND consumed_at IS NULL AND expires_at > now()
     )
     INSERT INTO admin_one_time_codes (user_id, purpose, subject, code_hash, expires_at)
     VALUES ($1, $2, $3, $4, now() + $5 * interval '1 millisecond')
     RETURNING id`,
    [userId, purpose, subject, codeHash, OTP_TTL_SECONDS * 1000]);
  const failed = await notify(link.max_id, message(purpose, code));
  if (failed) {
    // Недоставленный код недействителен.
    await client.query('UPDATE admin_one_time_codes SET expires_at = now() WHERE id = $1', [rows[0].id]).catch(() => {});
    return [failed === 'MAX_DELIVERY_FAILED' ? 502 : 503, { code: failed }];
  }
  return [200, { expiresIn: OTP_TTL_SECONDS, resendAfter: OTP_RESEND_SECONDS }];
}
