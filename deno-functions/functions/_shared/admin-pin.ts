import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { constantTimeEqual } from "./callback-auth.ts";

// Общий лимит резервного PIN для админ-функций. Неудачи пишутся в
// impersonation_action_logs, поэтому счётчик переживает перезапуск сервиса
// и один для всех функций: перебор через соседнюю функцию не расширяет лимит.
export const MAX_PIN_FAILURES = 10;
export const PIN_WINDOW_MS = 15 * 60 * 1000;

export type PinVerification =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 429 | 500; error: string; code?: string };

export type PinFailureLog = {
  /** Порог блокировки для этой функции; по умолчанию MAX_PIN_FAILURES. Счётчик всегда общий. */
  maxFailures?: number;
  targetUserId?: string;
  action?: string;
};

async function sha256Hex(message: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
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

  const windowStart = new Date(Date.now() - PIN_WINDOW_MS).toISOString();
  const { count, error } = await client
    .from("impersonation_action_logs")
    .select("id", { count: "exact", head: true })
    .eq("admin_user_id", adminUserId)
    .like("action_type", "%pin_failed")
    .eq("result_status", "error")
    .gte("created_at", windowStart);
  if (error) {
    console.error("Failed to check PIN attempt limit", error);
    return { ok: false, status: 500, error: "Не удалось проверить лимит PIN" };
  }
  if ((count ?? 0) >= (log.maxFailures ?? MAX_PIN_FAILURES)) {
    return {
      ok: false, status: 429, error: "Лимит PIN исчерпан. Попробуйте через 15 минут", code: "PIN_ATTEMPTS_EXCEEDED",
    };
  }

  if (!constantTimeEqual(await sha256Hex(pin), String(setting.value))) {
    const { error: logError } = await client.from("impersonation_action_logs").insert({
      admin_user_id: adminUserId,
      target_user_id: log.targetUserId,
      action_type: actionType,
      action_payload: log.action ? { action: log.action } : {},
      result_status: "error",
      error_message: "Invalid PIN",
    });
    if (logError) console.error("Failed to record PIN failure", logError);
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
