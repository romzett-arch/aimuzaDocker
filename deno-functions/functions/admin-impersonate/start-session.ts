import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "./constants.ts";

// Full impersonation uses a real, short-lived Supabase session for the
// target account. This makes auth.uid(), RLS, RPCs, realtime and every
// existing/new frontend hook consistently operate as that user.
export async function startImpersonationSession(
  adminClient: SupabaseClient,
  params: {
    supabaseUrl: string;
    supabaseServiceKey: string;
    adminUserId: string;
    target_user_id: string;
    targetProfile: { user_id: string; username: string | null; balance: number | null };
  },
): Promise<Response> {
  const { supabaseUrl, supabaseServiceKey, adminUserId, target_user_id, targetProfile } = params;
  const { data: targetAuth, error: targetAuthError } = await adminClient.auth.admin.getUserById(target_user_id);
  const targetEmail = targetAuth.user?.email;

  if (targetAuthError || !targetEmail) {
    return new Response(
      JSON.stringify({ error: 'У целевого пользователя не найден auth-аккаунт или email' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  // AIMUZA uses its own auth server. Ask its service-role-only endpoint for
  // a normal target-user JWT after the admin and PIN checks above.
  const sessionResponse = await fetch(`${supabaseUrl}/auth/v1/admin/impersonation-session`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${supabaseServiceKey}`,
      apikey: supabaseServiceKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ user_id: target_user_id }),
  });
  const sessionPayload = await sessionResponse.json().catch(() => ({}));
  const targetSession = sessionResponse.ok
    && typeof sessionPayload?.access_token === 'string' && sessionPayload.access_token
    && typeof sessionPayload?.refresh_token === 'string' && sessionPayload.refresh_token
    ? {
        access_token: sessionPayload.access_token,
        refresh_token: sessionPayload.refresh_token,
      }
    : null;

  const jsonHeaders = { ...corsHeaders, 'Content-Type': 'application/json' };
  if (!targetSession && sessionResponse.status !== 404) {
    const emailUnconfirmed = sessionResponse.status === 403
      && sessionPayload?.error === 'Email must be confirmed';
    const status = sessionResponse.status === 403 ? 403 : 500;
    console.error('Impersonation session issuance failed:', sessionResponse.status);
    return new Response(
      JSON.stringify({
        error: emailUnconfirmed
          ? 'У целевого пользователя не подтверждён email'
          : 'Не удалось создать временную сессию пользователя',
      }),
      { status, headers: jsonHeaders },
    );
  }

  // Standard GoTrue lacks the AIMUZA endpoint and returns a verifiable hash.
  let hashedToken: string | null = null;
  if (!targetSession) {
    const linkResponse = await fetch(`${supabaseUrl}/auth/v1/admin/generate_link`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${supabaseServiceKey}`,
        apikey: supabaseServiceKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ type: 'magiclink', email: targetEmail }),
    });
    const linkPayload = await linkResponse.json().catch(() => ({}));
    const properties = linkPayload?.properties ?? linkPayload?.data?.properties ?? linkPayload;
    const hash = properties?.hashed_token;
    if (!linkResponse.ok || typeof hash !== 'string' || !hash) {
      console.error('Impersonation magic link did not return a verification hash:', linkResponse.status);
      return new Response(
        JSON.stringify({ error: 'Не удалось создать временную сессию пользователя' }),
        { status: 500, headers: jsonHeaders },
      );
    }
    hashedToken = hash;
  }

  await Promise.all([
    adminClient.from('impersonation_action_logs').insert({
      admin_user_id: adminUserId,
      target_user_id,
      action_type: 'start_session',
      action_payload: {},
      result_status: 'success',
      error_message: null,
    }),
    adminClient.from('role_change_logs').insert({
      user_id: target_user_id,
      changed_by: adminUserId,
      action: 'impersonation_started',
      metadata: { username: targetProfile.username, session_mode: true },
    }),
  ]);

  return new Response(
    JSON.stringify({
      success: true,
      target_session: targetSession,
      hashed_token: hashedToken,
      verification_type: hashedToken ? 'magiclink' : null,
      target_user: {
        id: targetProfile.user_id,
        username: targetProfile.username,
        balance: targetProfile.balance || 0,
      },
    }),
    { headers: jsonHeaders }
  );
}
