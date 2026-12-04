import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { constantTimeEqual } from "./callback-auth.ts";

// Общий лимит подтверждений для админ-функций: неудачи PIN (здесь) и одноразового кода из MAX
// (admin-otp.ts) считает один счётчик. Неудачи пишутся в impersonation_action_logs, поэтому счётчик
// переживает перезапуск сервиса и один для всех функций: перебор через соседнюю функцию не расширяет лимит.
export const MAX_PIN_FAILURES = 10;
export const PIN_WINDOW_MS = 15 * 60 * 1000;
const FAILURE_FILTER = "action_type.like.%pin_failed,action_type.like.%otp_failed";

type PinVerification =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 429 | 500; error: string; code?: string };

export type PinFailureLog = {
  /** Порог блокировки для этой функции; по умолчанию MAX_PIN_FAILURES. Счётчик всегда общий. */
  maxFailures?: number;
  targetUserId?: string;
  action?: string;
};

export async function sha256Hex(message: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Неудачи подтверждений администратора за окно лимита. */
export async function countRecentFailures(client: SupabaseClient, adminUserId: string) {
  const windowStart = new Date(Date.now() - PIN_WINDOW_MS).toISOString();
  const { count, error } = await client
    .from("impersonation_action_logs")
    .select("id", { count: "exact", head: true })
    .eq("admin_user_id", adminUserId)
    .or(FAILURE_FILTER)
    .eq("result_status", "error")
    .gte("created_at", windowStart);
  if (error) console.error("Failed to check attempt limit", error);
  return { count, error };
}

/** Записывает неудачу подтверждения: по таким строкам считается общий лимит. */
export async function recordProofFailure(
  client: SupabaseClient,
  adminUserId: string,
  actionType: string,
  log: PinFailureLog = {},
  message = "Invalid PIN",
): Promise<void> {
  const { error } = await client.from("impersonation_action_logs").insert({
    admin_user_id: adminUserId,
    target_user_id: log.targetUserId,
    action_type: actionType,
    action_payload: log.action ? { action: log.action } : {},
    result_status: "error",
    error_message: message,
  });
  if (error) console.error("Failed to record confirmation failure", error);
}

// Отказ, когда общий лимит исчерпан или его нельзя прочитать; null — попытка разрешена.
async function limitReached(
  client: SupabaseClient,
  adminUserId: string,
  maxFailures: number,
): Promise<PinVerification | null> {
  const { count, error } = await countRecentFailures(client, adminUserId);
  if (error) return { ok: false, status: 500, error: "Не удалось проверить лимит подтверждений" };
  if ((count ?? 0) >= maxFailures) {
    return { ok: false, status: 429, error: "Лимит подтверждений исчерпан. Попробуйте через 15 минут", code: "PIN_ATTEMPTS_EXCEEDED" };
  }
  return null;
}

/** Сверяет PIN с settings.backup_pin_hash; actionType — имя неудачи в журнале. */
export async function verifyAdminPin(
  client: SupabaseClient,
  adminUserId: string,
  pin: unknown,
  actionType: string,
  log: PinFailureLog = {},
): Promise<PinVerification> {
  if (typeof pin !== "string" || pin.length !== 6) {
    return { ok: false, status: 400, error: "Требуется 6-значный PIN-код" };
  }

  const { data: setting } = await client
    .from("settings")
    .select("value")
    .eq("key", "backup_pin_hash")
    .single();
  if (!setting?.value) return { ok: false, status: 500, error: "PIN-код не настроен" };

  const reached = await limitReached(client, adminUserId, log.maxFailures ?? MAX_PIN_FAILURES);
  if (reached) return reached;

  if (!constantTimeEqual(await sha256Hex(pin), String(setting.value))) {
    await recordProofFailure(client, adminUserId, actionType, log);
    return { ok: false, status: 403, error: "Неверный PIN-код" };
  }
  return { ok: true };
}

export function pinFailureResponse(
  check: { status: number; error: string; code?: string },
  corsHeaders: Record<string, string>,
): Response {
  const headers: Record<string, string> = { ...corsHeaders, "Content-Type": "application/json" };
  if (check.status === 429) headers["Retry-After"] = String(PIN_WINDOW_MS / 1000);
  return new Response(JSON.stringify({ error: check.error, code: check.code }), { status: check.status, headers });
}
