export function readSessionVersion(source) {
  const raw = source?.session_version ?? source?.raw_user_meta_data?.session_version ?? 0;
  const version = Number(raw);
  return Number.isSafeInteger(version) && version >= 0 ? version : 0;
}

// Счётчик смен пароля аккаунта. Его двигает триггер trg_bump_password_version при каждом
// изменении пароля — каким бы маршрутом пароль ни менялся. По нему проверяется привязка MAX:
// обычный выход с сайта двигает только счётчик сессий и привязку не сбрасывает.
export function readPasswordVersion(source) {
  const version = Number(source?.raw_user_meta_data?.password_version ?? 0);
  return Number.isSafeInteger(version) && version >= 0 ? version : 0;
}
