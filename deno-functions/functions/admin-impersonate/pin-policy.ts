import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "./constants.ts";
import { sha256 } from "./utils.ts";

const MAX_PIN_FAILURES = 3;
const PIN_WINDOW_MS = 15 * 60 * 1000;

export async function checkImpersonationPin(
  adminClient: SupabaseClient,
  adminUserId: string,
  { pin, target_user_id, action }: { pin?: unknown; target_user_id?: string; action?: string },
): Promise<Response | null> {
  if (!pin || typeof pin !== 'string' || pin.length !== 6) {
    return new Response(
      JSON.stringify({ error: 'Требуется 6-значный PIN-код' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const { data: pinSetting } = await adminClient
    .from('settings')
    .select('value')
    .eq('key', 'backup_pin_hash')
    .single();

  if (!pinSetting?.value) {
    return new Response(
      JSON.stringify({ error: 'PIN-код не настроен' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const pinWindowStart = new Date(Date.now() - PIN_WINDOW_MS).toISOString();
  const { count: failedPinCount, error: failedPinCountError } = await adminClient
    .from('impersonation_action_logs')
    .select('id', { count: 'exact', head: true })
    .eq('admin_user_id', adminUserId)
    .eq('action_type', 'pin_failed')
    .eq('result_status', 'error')
    .gte('created_at', pinWindowStart);

  if (failedPinCountError) {
    console.error('Failed to check impersonation PIN attempt limit:', failedPinCountError);
    return new Response(
      JSON.stringify({ error: 'Не удалось проверить лимит попыток PIN' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  if ((failedPinCount ?? 0) >= MAX_PIN_FAILURES) {
    return new Response(
      JSON.stringify({
        error: 'Слишком много неверных попыток PIN. Попробуйте через 15 минут',
        code: 'PIN_ATTEMPTS_EXCEEDED',
      }),
      {
        status: 429,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
          'Retry-After': '900',
        },
      }
    );
  }

  const pinHash = await sha256(pin);
  if (pinHash !== pinSetting.value) {
    console.warn(`Invalid PIN attempt by super_admin: ${adminUserId}`);

    await adminClient.from('impersonation_action_logs').insert({
      admin_user_id: adminUserId,
      target_user_id: target_user_id || '00000000-0000-0000-0000-000000000000',
      action_type: 'pin_failed',
      action_payload: { action },
      result_status: 'error',
      error_message: 'Invalid PIN',
    });

    return new Response(
      JSON.stringify({ error: 'Неверный PIN-код' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  return null;
}
