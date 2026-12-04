// Личное сообщение администратору по команде сервера: одноразовые коды подтверждения.
// Текст составляет сервер; бот проверяет адресата и размер и не повторяет отправку.
export function createNotifyService({ max }) {
  return async (input) => {
    const userId = Number(input?.userId);
    const { text } = input ?? {};
    if (!Number.isSafeInteger(userId) || userId < 1 || typeof text !== "string" || !text || text.length > 1000) {
      return [400, { code: "BAD_INPUT" }];
    }
    try {
      await max.send({ userId }, { text });
      return [200, { ok: true }];
    } catch (error) {
      // 4xx от MAX — адресат недоступен (не начинал диалог или заблокировал бота), иначе — сбой сети.
      const rejected = error.status >= 400 && error.status < 500;
      return rejected ? [422, { code: "MAX_REJECTED" }] : [503, { code: "MAX_UNAVAILABLE" }];
    }
  };
}
