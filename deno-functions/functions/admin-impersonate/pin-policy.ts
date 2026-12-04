import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { pinFailureResponse } from "../_shared/admin-pin.ts";
import { verifyAdminProof } from "../_shared/admin-otp.ts";
import { corsHeaders } from "./constants.ts";

// Имперсонация чувствительнее остальных действий: порог ниже, счётчик неудач общий.
const MAX_IMPERSONATION_FAILURES = 3;

type ImpersonationProof = { otp?: unknown; pin?: unknown; target_user_id?: string; action?: string };

export async function checkImpersonationProof(
  adminClient: SupabaseClient,
  adminUserId: string,
  { otp, pin, target_user_id, action }: ImpersonationProof,
): Promise<Response | null> {
  // Код из MAX выпускается для входа от имени конкретного пользователя: на другом он не сработает.
  const check = await verifyAdminProof(adminClient, adminUserId, { otp, pin }, "admin-impersonate", {
    actionType: "pin_failed",
    maxFailures: MAX_IMPERSONATION_FAILURES,
    subject: target_user_id || "",
    targetUserId: target_user_id || "00000000-0000-0000-0000-000000000000",
    action,
  });
  return check.ok ? null : pinFailureResponse(check, corsHeaders);
}
