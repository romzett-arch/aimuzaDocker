import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { constantTimeEqual } from "./callback-auth.ts";
import {
  MAX_PIN_FAILURES, countRecentFailures, recordProofFailure, sha256Hex, verifyAdminPin,
  type PinFailureLog,
} from "./admin-pin.ts";

// Подтверждение действий администратора одноразовым кодом из MAX. Код выпускает шлюз (API), бот
// доставает его личным сообщением; здесь код сверяется с отпечатком из admin_one_time_codes и
// тратится одним действием. Неудачи считает общий с PIN счётчик (admin-pin.ts).
// Порядок: токен сеанса → одноразовый код → запасной PIN. PIN перестаёт действовать для аккаунта,
// как только администратор один раз подтвердил действие кодом: пока код не заработал (бот
// недоступен, MAX не привязан), запасной путь остаётся, и никто не запирается вне инструментов.
export const OTP_TTL_MS = 5 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const SESSION_TTL_SECONDS = 10 * 60;

export type AdminProof = { otp?: unknown; sessionToken?: unknown; pin?: unknown };
export type ProofLog = PinFailureLog & {
  /** Имя неудачи PIN в журнале; для кода pin заменяется на otp. */
  actionType: string;
  /** Предмет действия (например, target_user_id): код выпущен только для него. */
  subject?: string;
  /** Выдать вместе с успешным кодом токен сеанса — для функции, которую вызывают многократно. */
  session?: boolean;
};
// 401 — сеанс панели БД истёк: окно возвращается к подтверждению.
type Denial = { ok: false; status: 400 | 401 | 403 | 429 | 500; error: string; code?: string };
export type ProofVerification = { ok: true; sessionToken?: string } | Denial;

const SESSION_EXPIRED: Denial = { ok: false, status: 401, error: "Сеанс истёк. Подтвердите доступ кодом из MAX", code: "SESSION_EXPIRED" };

async function sessionTokenHex(): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function verifySession(client: SupabaseClient, adminUserId: string, purpose: string, token: unknown): Promise<ProofVerification> {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return SESSION_EXPIRED;
  const { data, error } = await client
    .from("admin_one_time_codes")
    .select("id")
    .eq("session_hash", await sha256Hex(token))
    .eq("user_id", adminUserId)
    .eq("purpose", purpose)
    .gt("session_expires_at", new Date().toISOString())
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("Failed to check admin session", error);
    return { ok: false, status: 500, error: "Не удалось проверить сеанс" };
  }
  return data ? { ok: true } : SESSION_EXPIRED;
}

async function verifyCode(
  client: SupabaseClient,
  adminUserId: string,
  purpose: string,
  otp: string,
  log: ProofLog,
): Promise<ProofVerification> {
  const maxFailures = log.maxFailures ?? MAX_PIN_FAILURES;
  const subject = log.subject ?? "";
  const failureType = log.actionType.replace("pin", "otp");
  const { count, error: countError } = await countRecentFailures(client, adminUserId);
  if (countError) return { ok: false, status: 500, error: "Не удалось проверить лимит подтверждений" };
  if ((count ?? 0) >= maxFailures) {
    return { ok: false, status: 429, error: "Лимит подтверждений исчерпан. Попробуйте через 15 минут", code: "PIN_ATTEMPTS_EXCEEDED" };
  }

  const { data: code, error } = await client
    .from("admin_one_time_codes")
    .select("id, code_hash")
    .eq("user_id", adminUserId)
    .eq("purpose", purpose)
    .eq("subject", subject)
    .is("consumed_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error("Failed to read admin code", error);
    return { ok: false, status: 500, error: "Не удалось проверить код" };
  }
  if (!code) return { ok: false, status: 403, error: "Код не найден или истёк. Запросите новый код в MAX", code: "OTP_EXPIRED" };

  // Попытку забираем до сверки: параллельные запросы не переберут код сверх лимита.
  const { data: attempt, error: attemptError } = await client.rpc("admin_otp_take_attempt", { p_code_id: code.id, p_max_attempts: OTP_MAX_ATTEMPTS });
  if (attemptError) {
    console.error("Failed to take code attempt", attemptError);
    return { ok: false, status: 500, error: "Не удалось проверить код" };
  }
  const valid = attempt !== null && attempt !== undefined
    && constantTimeEqual(await sha256Hex([adminUserId, purpose, subject, otp].join(":")), String(code.code_hash));
  if (!valid) {
    // Предмет действия попадает в журнал тем же полем, что и у PIN.
    const failureLog = { ...log, targetUserId: log.targetUserId || log.subject || undefined };
    const exhausted = attempt === null || attempt === undefined;
    await recordProofFailure(client, adminUserId, failureType, failureLog, exhausted ? "Code attempts exhausted" : "Invalid code");
    return exhausted
      ? { ok: false, status: 429, error: "Слишком много неверных кодов. Запросите новый код в MAX", code: "OTP_ATTEMPTS_EXCEEDED" }
      : { ok: false, status: 403, error: "Неверный код", code: "OTP_INVALID" };
  }

  const sessionToken = log.session ? await sessionTokenHex() : null;
  const { data: consumed, error: consumeError } = await client.rpc("admin_otp_consume", {
    p_code_id: code.id,
    p_session_hash: sessionToken ? await sha256Hex(sessionToken) : null,
    p_session_seconds: SESSION_TTL_SECONDS,
  });
  if (consumeError) {
    console.error("Failed to consume admin code", consumeError);
    return { ok: false, status: 500, error: "Не удалось подтвердить код" };
  }
  if (!consumed) return { ok: false, status: 403, error: "Код уже использован. Запросите новый код в MAX", code: "OTP_EXPIRED" };
  return { ok: true, ...(sessionToken ? { sessionToken } : {}) };
}

async function verifyFallbackPin(
  client: SupabaseClient,
  adminUserId: string,
  pin: unknown,
  log: ProofLog,
): Promise<ProofVerification> {
  const { count, error } = await client
    .from("admin_one_time_codes")
    .select("id", { count: "exact", head: true })
    .eq("user_id", adminUserId)
    .not("consumed_at", "is", null);
  if (error) {
    console.error("Failed to check admin code history", error);
    return { ok: false, status: 500, error: "Не удалось проверить способ подтверждения" };
  }
  if ((count ?? 0) > 0) return { ok: false, status: 403, error: "Это действие подтверждается одноразовым кодом из MAX", code: "OTP_REQUIRED" };
  return verifyAdminPin(client, adminUserId, pin, log.actionType, log);
}

/** Сверяет подтверждение администратора для действия purpose; при успехе с сеансом возвращает sessionToken. */
export async function verifyAdminProof(
  client: SupabaseClient,
  adminUserId: string,
  proof: AdminProof,
  purpose: string,
  log: ProofLog,
): Promise<ProofVerification> {
  if (proof.sessionToken !== undefined) return verifySession(client, adminUserId, purpose, proof.sessionToken);
  if (proof.otp !== undefined) {
    return typeof proof.otp === "string" && /^\d{6}$/.test(proof.otp)
      ? verifyCode(client, adminUserId, purpose, proof.otp, log)
      : { ok: false, status: 400, error: "Требуется 6-значный код из MAX" };
  }
  if (proof.pin !== undefined) return verifyFallbackPin(client, adminUserId, proof.pin, log);
  return { ok: false, status: 400, error: "Требуется код из MAX или PIN-код" };
}
