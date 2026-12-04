// Вызовы max-bot по приватной сети: рассылка по группам и личные сообщения администратору.
// Адрес задаёт compose; переменная MAX_BOT_ORIGIN нужна локальным проверкам с ботом-дублёром.
const MAX_BOT_ORIGIN = process.env.MAX_BOT_ORIGIN?.trim() || 'http://max-bot:3215';

// Ответ бота — [статус, тело]; null, когда бот недоступен или секрет не настроен.
export async function postMaxBot(path, body, timeoutMs) {
  const secret = process.env.MAX_INTERNAL_SECRET?.trim();
  if (!secret || secret.length < 32) return null;
  try {
    const response = await fetch(new URL(path, MAX_BOT_ORIGIN), {
      method: 'POST',
      headers: { 'X-Aimuza-Max-Secret': secret, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return [response.status, await response.json().catch(() => null)];
  } catch {
    return null;
  }
}
