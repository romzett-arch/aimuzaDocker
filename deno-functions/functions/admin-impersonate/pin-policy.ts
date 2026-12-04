import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { pinFailureResponse, verifyAdminPin } from "../_shared/admin-pin.ts";
import { corsHeaders } from "./constants.ts";

// Имперсонация чувствительнее остальных действий: порог ниже, счётчик неудач общий.
const MAX_IMPERSONATION_PIN_FAILURES = 3;

export async function checkImpersonationPin(
  adminClient: SupabaseClient,
  adminUserId: string,
  { pin, target_user_id, action }: { pin?: unknown; target_user_id?: string; action?: string },
): Promise<Response | null> {
  const check = await verifyAdminPin(adminClient, adminUserId, pin, "pin_failed", {
    maxFailures: MAX_IMPERSONATION_PIN_FAILURES,
    targetUserId: target_user_id || "00000000-0000-0000-0000-000000000000",
    action,
  });
  return check.ok ? null : pinFailureResponse(check, corsHeaders);
}
