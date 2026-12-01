import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, ALLOWED_ACTIONS } from "./constants.ts";
import { executeAction } from "./executeAction.ts";

export async function handleImpersonationAction(
  adminClient: SupabaseClient,
  params: {
    adminUserId: string;
    target_user_id: string;
    action?: string;
    payload?: Record<string, unknown>;
    targetUsername: string | null;
  },
): Promise<Response> {
  const { adminUserId, target_user_id, action, payload, targetUsername } = params;

  if (!action || !ALLOWED_ACTIONS[action]) {
    return new Response(
      JSON.stringify({ error: `Действие '${action}' не разрешено`, allowed: Object.keys(ALLOWED_ACTIONS) }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const actionConfig = ALLOWED_ACTIONS[action];

  for (const field of actionConfig.requiredFields) {
    if (!payload || payload[field] === undefined) {
      return new Response(
        JSON.stringify({ error: `Поле '${field}' обязательно для действия '${action}'` }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }
  }

  if (action === 'create_forum_topic' || action === 'create_forum_post') {
    const rateLimitType = action === 'create_forum_topic' ? 'topic' : 'post';
    const configField = action === 'create_forum_topic' ? 'max_topics_per_day' : 'max_posts_per_day';

    const { data: userStats } = await adminClient
      .from('forum_user_stats')
      .select('trust_level')
      .eq('user_id', target_user_id)
      .maybeSingle();

    const trustLevel = Math.min(userStats?.trust_level ?? 0, 4);

    const { data: configRow } = await adminClient
      .from('forum_reputation_config')
      .select(configField)
      .eq('trust_level', trustLevel)
      .maybeSingle();

    const maxPerDay = configRow ? (configRow as Record<string, number | null>)[configField] : null;

    if (maxPerDay !== null && maxPerDay !== undefined) {
      const windowStart = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const activityAction = action === 'create_forum_topic' ? 'topic_create' : 'post_create';

      const { count } = await adminClient
        .from('forum_activity_log')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', target_user_id)
        .eq('action', activityAction)
        .gte('created_at', windowStart);

      if ((count || 0) >= maxPerDay) {
        return new Response(
          JSON.stringify({
            error: rateLimitType === 'topic'
              ? `Лимит тем для этого пользователя исчерпан (${maxPerDay}/день, уровень ${trustLevel})`
              : `Лимит постов для этого пользователя исчерпан (${maxPerDay}/день, уровень ${trustLevel})`,
          }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }
  }

  console.log(`Impersonation action: ${action} by admin ${adminUserId} as user ${target_user_id}`);

  const result = await executeAction(adminClient, target_user_id, action, payload || {});

  if (result.error && (result.error as { message?: string }).message === 'Неизвестное действие') {
    return new Response(
      JSON.stringify({ error: 'Неизвестное действие' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  const logEntry = {
    admin_user_id: adminUserId,
    target_user_id: target_user_id,
    action_type: action,
    action_payload: payload,
    result_status: result.error ? 'error' : 'success',
    error_message: result.error ? JSON.stringify(result.error) : null,
  };

  await adminClient.from('impersonation_action_logs').insert(logEntry);

  if (result.error) {
    console.error(`Impersonation action failed:`, result.error);
    return new Response(
      JSON.stringify({ error: 'Ошибка выполнения действия', details: result.error }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }

  console.log(`Impersonation action success: ${action} for user ${target_user_id} by admin ${adminUserId}`);

  return new Response(
    JSON.stringify({
      success: true,
      action,
      target_user_id,
      target_username: targetUsername,
      data: result.data,
    }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  );
}
