import { corsHeaders } from "./constants.ts";
import { authorizeSuperAdmin } from "./authorization.ts";
import { handleImpersonationAction } from "./handle-action.ts";
import { checkImpersonationProof } from "./pin-policy.ts";
import { startImpersonationSession } from "./start-session.ts";

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;

  try {
    const authorization = await authorizeSuperAdmin(
      req.headers.get('Authorization'),
      supabaseUrl,
      supabaseAnonKey,
      supabaseServiceKey,
    );
    if (authorization instanceof Response) return authorization;
    const { adminClient, adminUserId } = authorization;

    const body = await req.json();
    const { otp, pin, target_user_id, action, payload } = body;

    const proofError = await checkImpersonationProof(adminClient, adminUserId, { otp, pin, target_user_id, action });
    if (proofError) return proofError;

    if (!target_user_id) {
      return new Response(
        JSON.stringify({ error: 'target_user_id обязателен' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { data: targetProfile } = await adminClient
      .from('profiles')
      .select('user_id, username, balance')
      .eq('user_id', target_user_id)
      .single();

    if (!targetProfile) {
      return new Response(
        JSON.stringify({ error: 'Целевой пользователь не найден' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (action === 'start_session') {
      return await startImpersonationSession(adminClient, {
        supabaseUrl,
        supabaseServiceKey,
        adminUserId,
        target_user_id,
        targetProfile,
      });
    }

    return await handleImpersonationAction(adminClient, {
      adminUserId,
      target_user_id,
      action,
      payload,
      targetUsername: targetProfile.username,
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('Impersonation error:', errorMessage);
    return new Response(
      JSON.stringify({ error: errorMessage }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
