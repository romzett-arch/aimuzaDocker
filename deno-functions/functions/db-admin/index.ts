import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { pinFailureResponse } from "../_shared/admin-pin.ts";
import { verifyAdminProof, type AdminProof } from "../_shared/admin-otp.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

type AccessCheck =
  | { success: true; userId: string; sessionToken?: string }
  | { success: false; status: 400 | 401 | 403 | 429 | 500; error: string; code?: string };

// Verify super_admin and the confirmation: a one-time code from MAX, a session token or the
// fallback PIN. A confirmed code opens a session, because the browser calls this function repeatedly.
async function verifySuperAdminAndProof(
  authHeader: string,
  proof: AdminProof,
  supabaseUrl: string,
  supabaseServiceKey: string,
  supabaseAnonKey: string
): Promise<AccessCheck> {
  if (!authHeader?.startsWith('Bearer ')) {
    return { success: false, status: 401, error: 'Unauthorized' };
  }

  const userClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } }
  });

  const token = authHeader.replace('Bearer ', '');
  const { data: claims, error: claimsError } = await userClient.auth.getClaims(token);
  
  if (claimsError || !claims?.claims) {
    return { success: false, status: 401, error: 'Invalid token' };
  }

  const userId = claims.claims.sub as string;
  const adminClient = createClient(supabaseUrl, supabaseServiceKey);

  // Check super_admin role
  const { data: userRole } = await adminClient
    .from('user_roles')
    .select('role')
    .eq('user_id', userId)
    .single();

  if (!userRole || userRole.role !== 'super_admin') {
    return { success: false, status: 403, error: 'Доступ запрещён. Только для super_admin.' };
  }

  const proofCheck = await verifyAdminProof(adminClient, userId, proof, 'db-admin', { actionType: 'admin_db_pin_failed', session: true });
  if (!proofCheck.ok) return { success: false, status: proofCheck.status, error: proofCheck.error, code: proofCheck.code };

  return { success: true, userId, ...(proofCheck.sessionToken ? { sessionToken: proofCheck.sessionToken } : {}) };
}

// Токен сеанса уходит вместе с ответом на запрос, которым подтвердили код.
async function withSessionToken(response: Response, sessionToken: string): Promise<Response> {
  const text = await response.text();
  try {
    const payload = JSON.parse(text);
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      return new Response(JSON.stringify({ ...payload, sessionToken }), { status: response.status, headers: response.headers });
    }
  } catch {
    // Ответ не в JSON — возвращается как есть.
  }
  return new Response(text, { status: response.status, headers: response.headers });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    const body = await req.json().catch(() => ({}));
    const { otp, sessionToken, pin, action, table, data, id, limit = 100, offset = 0 } = body;

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY')!;

    // Verify access
    const verification = await verifySuperAdminAndProof(
      authHeader || '',
      { otp, sessionToken, pin },
      supabaseUrl,
      supabaseServiceKey,
      supabaseAnonKey
    );

    if (!verification.success) {
      return pinFailureResponse(verification, corsHeaders);
    }

    const adminClient = createClient(supabaseUrl, supabaseServiceKey);
    console.log(`DB Admin action: ${action} by super_admin: ${verification.userId}`);

    const respond = async (): Promise<Response> => {
      switch (action) {
        case 'list_tables': {
          // Get list of public tables
          const { data: tables, error } = await adminClient
            .from('information_schema.tables')
            .select('table_name')
            .eq('table_schema', 'public')
            .eq('table_type', 'BASE TABLE');

          if (error) {
            // Fallback: return predefined list
            const knownTables = [
              'profiles', 'tracks', 'genres', 'genre_categories', 'ai_models',
              'vocal_types', 'templates', 'artist_styles', 'addon_services',
              'user_prompts', 'generated_lyrics', 'lyrics_items', 'playlists',
              'playlist_tracks', 'track_likes', 'track_comments', 'user_follows',
              'payments', 'subscriptions', 'subscription_plans', 'user_roles',
              'settings', 'notifications', 'contests', 'contest_entries',
              'achievements', 'user_achievements', 'referral_codes', 'referrals',
              'store_items', 'item_purchases', 'support_tickets', 'ticket_messages',
              'conversations', 'messages', 'user_blocks', 'error_logs',
              'performance_alerts', 'role_change_logs', 'security_audit_log'
            ];
            return new Response(
              JSON.stringify({ tables: knownTables }),
              { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          return new Response(
            JSON.stringify({ tables: tables?.map((t) => t.table_name) || [] }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        case 'get_table_data': {
          if (!table) {
            return new Response(
              JSON.stringify({ error: 'Table name required' }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          // Get count
          const { count } = await adminClient
            .from(table)
            .select('*', { count: 'exact', head: true });

          // Get data with pagination
          const { data: rows, error } = await adminClient
            .from(table)
            .select('*')
            .range(offset, offset + limit - 1)
            .order('created_at', { ascending: false, nullsFirst: false });

          if (error) {
            return new Response(
              JSON.stringify({ error: error.message }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          return new Response(
            JSON.stringify({ data: rows || [], count: count || 0, limit, offset }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        case 'update_row': {
          if (!table || !id || !data) {
            return new Response(
              JSON.stringify({ error: 'Table, id, and data required' }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          const { error } = await adminClient
            .from(table)
            .update(data)
            .eq('id', id);

          if (error) {
            return new Response(
              JSON.stringify({ error: error.message }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          console.log(`Updated row ${id} in ${table}`);
          return new Response(
            JSON.stringify({ success: true }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        case 'delete_row': {
          if (!table || !id) {
            return new Response(
              JSON.stringify({ error: 'Table and id required' }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          const { error } = await adminClient
            .from(table)
            .delete()
            .eq('id', id);

          if (error) {
            return new Response(
              JSON.stringify({ error: error.message }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          console.log(`Deleted row ${id} from ${table}`);
          return new Response(
            JSON.stringify({ success: true }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        case 'insert_row': {
          if (!table || !data) {
            return new Response(
              JSON.stringify({ error: 'Table and data required' }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          const { data: inserted, error } = await adminClient
            .from(table)
            .insert(data)
            .select()
            .single();

          if (error) {
            return new Response(
              JSON.stringify({ error: error.message }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          console.log(`Inserted row in ${table}`);
          return new Response(
            JSON.stringify({ success: true, data: inserted }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        case 'export_table': {
          if (!table) {
            return new Response(
              JSON.stringify({ error: 'Table name required' }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          const { data: rows, error } = await adminClient
            .from(table)
            .select('*')
            .limit(50000);

          if (error) {
            return new Response(
              JSON.stringify({ error: error.message }),
              { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
            );
          }

          return new Response(
            JSON.stringify({ table, count: rows?.length || 0, data: rows || [] }),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        case 'export_all': {
          const knownTables = [
            'profiles', 'tracks', 'genres', 'genre_categories', 'ai_models',
            'vocal_types', 'templates', 'artist_styles', 'addon_services',
            'user_prompts', 'generated_lyrics', 'lyrics_items', 'playlists',
            'playlist_tracks', 'track_likes', 'track_comments', 'user_follows',
            'payments', 'subscriptions', 'subscription_plans', 'user_roles',
            'settings', 'notifications', 'contests', 'contest_entries',
            'achievements', 'user_achievements', 'referral_codes', 'referrals',
            'store_items', 'item_purchases'
          ];

          const exportData: Record<string, unknown> = {
            exported_at: new Date().toISOString(),
            exported_by: verification.userId,
            tables: {}
          };

          for (const tableName of knownTables) {
            try {
              const { data: rows } = await adminClient
                .from(tableName)
                .select('*')
                .limit(10000);
              
              (exportData.tables as Record<string, unknown>)[tableName] = {
                count: rows?.length || 0,
                data: rows || []
              };
            } catch {
              (exportData.tables as Record<string, unknown>)[tableName] = { error: 'Failed to export', count: 0 };
            }
          }

          return new Response(
            JSON.stringify(exportData, null, 2),
            { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
        }

        default:
          return new Response(
            JSON.stringify({ error: 'Unknown action' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          );
      };
    };

    const response = await respond();
    // Токен сеанса уходит вместе с ответом на запрос, которым подтвердили код.
    return verification.sessionToken ? withSessionToken(response, verification.sessionToken) : response;

  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('DB Admin error:', errorMessage);
    return new Response(
      JSON.stringify({ error: errorMessage }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
