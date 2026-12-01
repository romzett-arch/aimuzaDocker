import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getSunoErrorMessage } from "./errors.ts";
import { buildCoverPayload, cleanStyleForSuno } from "./cover-parameters.ts";
import { requestSunoCover } from "./suno-client.ts";
import { storeCoverTaskId } from "./track-task-id.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: "No authorization header" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseClient = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_ANON_KEY") ?? "",
      { global: { headers: { Authorization: authHeader } } }
    );

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    const { data: { user }, error: userError } = await supabaseClient.auth.getUser();
    if (userError || !user) {
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const { 
      trackId,
      trackIds: rawTrackIds,
      sourceAudioUrl,
      prompt,
      style,
      title, 
      instrumental,
      customMode: rawCustomMode,
    } = await req.json();

    if (!trackId || !sourceAudioUrl) {
      return new Response(
        JSON.stringify({ error: "Missing required fields: trackId, sourceAudioUrl" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const allTrackIds: string[] = Array.isArray(rawTrackIds) && rawTrackIds.length > 0
      ? rawTrackIds
      : [trackId];

    console.log(`Starting upload-cover for tracks [${allTrackIds.join(", ")}] by user ${user.id}`);
    console.log(`Source audio: ${sourceAudioUrl}`);
    console.log(`Style: ${style}, Instrumental: ${instrumental}`);

    const cleanedStyle = cleanStyleForSuno(style || "");
    console.log(`Cleaned style: ${cleanedStyle}`);

    const { error: updateError } = await supabaseClient
      .from("tracks")
      .update({ status: "processing", error_message: null })
      .in("id", allTrackIds)
      .eq("user_id", user.id);

    if (updateError) {
      console.error("Failed to update track status:", updateError);
    }

    const callbackSecret = Deno.env.get("SUNO_CALLBACK_SECRET");
    const explicitCallbackUrl = Deno.env.get("SUNO_CALLBACK_URL");
    const baseCallbackUrl = explicitCallbackUrl || `${Deno.env.get("SUPABASE_URL")}/functions/v1/suno-callback`;
    const callBackUrl = callbackSecret
      ? `${baseCallbackUrl}${baseCallbackUrl.includes('?') ? '&' : '?'}secret=${encodeURIComponent(callbackSecret)}`
      : baseCallbackUrl;

    const sunoPayload = buildCoverPayload({
      sourceAudioUrl,
      cleanedStyle,
      callBackUrl,
      prompt,
      title,
      instrumental,
      customMode: rawCustomMode,
    });

    if (sunoPayload.customMode) {
      console.log(`Custom mode: style="${sunoPayload.style}" (${String(sunoPayload.style).length} chars), title="${sunoPayload.title}"`);
    }

    const { sunoResponse, sunoData } = await requestSunoCover(sunoPayload);

    if (!sunoResponse.ok || sunoData.code !== 200) {
      const rawErrorMessage = sunoData.msg || "Failed to start cover generation";
      const errorCode = sunoData.code || sunoResponse.status || 500;
      const errorInfo = getSunoErrorMessage(errorCode, rawErrorMessage);
      const russianErrorMessage = errorInfo.short;

      console.error(`Suno API error (${errorCode}): ${rawErrorMessage} -> ${russianErrorMessage}`);

      await supabaseClient
        .from("tracks")
        .update({ status: "failed", error_message: russianErrorMessage })
        .in("id", allTrackIds)
        .eq("user_id", user.id);

      // Refund: find pending generation_logs for these tracks
      const { data: logs } = await supabaseClient
        .from("generation_logs")
        .select("id, cost_rub")
        .in("track_id", allTrackIds)
        .eq("user_id", user.id)
        .eq("status", "pending");

      let totalRefund = 0;
      if (logs && logs.length > 0) {
        totalRefund = logs.reduce((sum, log) => sum + (log.cost_rub || 0), 0);

        await supabaseClient
          .from("generation_logs")
          .update({ status: "failed" })
          .in("id", logs.map(l => l.id));

        if (totalRefund > 0) {
          const { data: profile } = await supabaseClient
            .from("profiles")
            .select("balance")
            .eq("user_id", user.id)
            .single();

          if (profile) {
            const newBalance = (profile.balance || 0) + totalRefund;
            await supabaseClient
              .from("profiles")
              .update({ balance: newBalance })
              .eq("user_id", user.id);

            await supabaseClient.from("balance_transactions").insert({
              user_id: user.id,
              amount: totalRefund,
              balance_after: newBalance,
              type: "refund",
              description: "Возврат за неудачную генерацию кавера",
              reference_id: trackId,
              reference_type: "track",
              metadata: { error: russianErrorMessage },
            });

            console.log(`Refunded ${totalRefund} to user ${user.id}`);
          }
        }
      }

      await supabaseAdmin
        .from("notifications")
        .insert({
          user_id: user.id,
          type: "refund",
          title: `Ошибка: ${russianErrorMessage}`,
          message: `${errorInfo.full}${totalRefund > 0 ? `\n\nВам возвращено ${totalRefund} ₽` : ""}`,
          target_type: "track",
          target_id: trackId,
        });

      return new Response(
        JSON.stringify({
          error: russianErrorMessage,
          details: errorInfo.full,
          refunded: totalRefund > 0,
          refundAmount: totalRefund,
        }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    // Robust taskId extraction (Suno API may use different key names)
    const taskId = sunoData.data?.taskId || sunoData.data?.task_id || sunoData.taskId || sunoData.task_id;
    console.log(`Cover generation started with task ID: ${taskId} (raw data keys: ${JSON.stringify(Object.keys(sunoData.data || {}))})`);

    if (taskId) {
      await storeCoverTaskId(supabaseAdmin, trackId, allTrackIds, taskId);
    }

    return new Response(
      JSON.stringify({ 
        success: true, 
        taskId,
        message: "Cover generation started successfully" 
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  } catch (error) {
    console.error("Error in upload-cover:", error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return new Response(
      JSON.stringify({ error: errorMessage }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
