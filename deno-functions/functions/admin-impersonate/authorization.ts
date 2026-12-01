import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders } from "./constants.ts";

export async function authorizeSuperAdmin(
  authHeader: string | null,
  supabaseUrl: string,
  supabaseAnonKey: string,
  supabaseServiceKey: string,
): Promise<Response | { adminClient: SupabaseClient; adminUserId: string }> {
  if (!authHeader?.startsWith('Bearer ')) {
    return new Response(
      JSON.stringify({ error: 'Unauthorized' }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const token = authHeader.replace('Bearer ', '');
  const userClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } }
  });

  const { data: claims, error: claimsError } = await userClient.auth.getClaims(token);
  if (claimsError || !claims?.claims) {
    console.error('Claims error:', claimsError);
    return new Response(
      JSON.stringify({ error: 'Invalid token' }),
      { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const adminUserId = claims.claims.sub as string;

  const adminClient = createClient(supabaseUrl, supabaseServiceKey);

  const { data: userRole } = await adminClient
    .from('user_roles')
    .select('role')
    .eq('user_id', adminUserId)
    .single();

  if (!userRole || userRole.role !== 'super_admin') {
    console.warn(`Impersonation denied for user ${adminUserId}, role: ${userRole?.role}`);
    return new Response(
      JSON.stringify({ error: 'Доступ запрещён. Только для super_admin.' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  return { adminClient, adminUserId };
}
