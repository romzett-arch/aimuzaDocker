import { saveMusicLyrics } from "../_shared/music-lyrics.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getGenerationVariantIndex } from "../_shared/track-generation-metadata.ts";
import { findPollingTracks } from "./matched-tracks.ts";
import { fetchSunoStatus } from "./record-info.ts";
import { failAbandonedGenerations } from "./stale-generations.ts";
import { completeSunoTrack } from "../_shared/suno-completion/complete-track.ts";
import { getSunoAudioUrls, getSunoCoverUrls } from "../_shared/suno-completion/provider-media.ts";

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
    if (!authHeader?.startsWith("Bearer ")) {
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
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );

    // Get user via API-compatible auth endpoint
    const { data: { user }, error: userError } = await supabaseClient.auth.getUser();
    
    if (userError || !user) {
      console.error("Auth error:", userError);
      return new Response(
        JSON.stringify({ error: "Unauthorized" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    
    const userId = user.id;

    const { taskId: rawTaskId, trackId, cleanupStale } = await req.json();

    // The browser can be running under an impersonated session.  Do not rely
    // on a client-side RLS update to clear abandoned draft rows: reconcile
    // them through this authenticated function with the server client.
    if (cleanupStale === true) {
      const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const staleMessage = "Генерация не была запущена. Попробуйте создать трек заново.";

      // Uploaded tracks never go through generation — a stuck uploaded row
      // must be COMPLETED server-side, not failed (client used to do this;
      // now that tracks.status is server-only, the edge function owns it).
      await supabaseAdmin
        .from("tracks")
        .update({ status: "completed" })
        .eq("user_id", userId)
        .in("status", ["pending", "processing"])
        .lt("created_at", cutoff)
        .eq("source_type", "uploaded");

      let trackIds: string[];
      try {
        trackIds = await failAbandonedGenerations(supabaseAdmin, userId, cutoff, staleMessage);
      } catch (staleTracksError) {
        console.error("Error reconciling stale tracks:", staleTracksError);
        return new Response(
          JSON.stringify({ error: "Не удалось очистить зависшие генерации" }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
        );
      }

      if (trackIds.length > 0) {
        await supabaseAdmin
          .from("generation_logs")
          .update({ status: "failed", error_message: staleMessage })
          .eq("user_id", userId)
          .in("track_id", trackIds)
          .in("status", ["pending", "processing"]);
      }

      return new Response(
        JSON.stringify({ success: true, status: "reconciled", count: trackIds.length }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } },
      );
    }
    
    // Trim whitespace from taskId to prevent URL encoding issues
    const taskId = rawTaskId?.trim();

    if (!taskId) {
      return new Response(
        JSON.stringify({ error: "Missing taskId" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    console.log(`Checking status for task ${taskId}`);

    let statusData;
    try {
      statusData = await fetchSunoStatus(taskId);
    } catch (fetchError) {
      // Network error - don't mark track as failed, just return processing status
      console.log(`Network error checking status (will retry via polling):`, fetchError);
      return new Response(
        JSON.stringify({ 
          success: false,
          status: "processing",
          message: "Network issue, waiting for callback"
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    console.log("Status response:", JSON.stringify(statusData));

    if (statusData.code === 200 && statusData.data) {
      const records = statusData.data.response?.sunoData || statusData.data.data || [];
      const taskStatus = statusData.data.status;
      await saveMusicLyrics(supabaseAdmin, taskId, records);
      
      console.log(`Task status: ${taskStatus}, Records: ${records.length}`);
      
      // Check for failed status — all terminal failure states from Suno API docs
      const TERMINAL_FAILURES = [
        "GENERATE_AUDIO_FAILED", "CREATE_TASK_FAILED",
        "CALLBACK_EXCEPTION", "SENSITIVE_WORD_ERROR",
        "FAILED", "ERROR",
      ];
      if (TERMINAL_FAILURES.includes(taskStatus)) {
        console.log(`Task ${taskId} failed with status: ${taskStatus}`);
        
        if (trackId) {
          const errorMessage = statusData.data.fail_reason || statusData.data.error_message || 
                               statusData.msg || "Генерация отклонена сервисом";
          
          const { error: updateError } = await supabaseAdmin
            .from("tracks")
            .update({
              status: "failed",
              error_message: errorMessage,
            })
            .eq("id", trackId)
            .eq("user_id", userId);

          if (updateError) {
            console.error("Error updating failed track:", updateError);
          }
        }
        
        return new Response(
          JSON.stringify({ 
            success: false,
            status: taskStatus,
            error: statusData.data.fail_reason || "Generation failed"
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      
      // Normalize records: collect ALL URL variants for fallback during download.
      // record-info uses camelCase, callback uses snake_case.
      // Priority: sourceAudioUrl (stable CDN) > audioUrl (temp proxy) > stream URLs
      const normalizedRecords = records.map((r: Record<string, unknown>) => {
        const audioUrls = getSunoAudioUrls(r);
        const imageUrls = getSunoCoverUrls(r);

        return {
          audioUrl: audioUrls[0] || null,
          audioUrls,
          imageUrl: imageUrls[0] || null,
          imageUrls,
          duration: r.duration,
          id: r.id,
        };
      });

      if (normalizedRecords.length > 0 && normalizedRecords.some((r: { audioUrl: string | null }) => r.audioUrl)) {
        let completedByPolling = false;
        const matched = await findPollingTracks(supabaseAdmin, taskId, userId, trackId);
        if (matched.status === "completed") {
          return new Response(
            JSON.stringify({ success: true, status: "completed", records: normalizedRecords }),
            { headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
        const tracksWithTask = matched.tracks;

        console.log(`Found ${tracksWithTask.length} tracks matching task_id ${taskId} (statuses: ${tracksWithTask.map((t: { status: string }) => t.status).join(",")})`);

        for (const trk of tracksWithTask) {
          const recordIndex = getGenerationVariantIndex(trk.description, trk.title);

          if (recordIndex >= normalizedRecords.length) {
            console.log(`No Suno record at index ${recordIndex} for track ${trk.id} (${trk.title})`);
            continue;
          }

          const rec = normalizedRecords[recordIndex];
          if (!rec.audioUrl) {
            console.log(`Skipping track ${trk.id} — no valid audio URL at index ${recordIndex}`);
            continue;
          }

          const completion = await completeSunoTrack(
            supabaseAdmin,
            trk,
            {
              audioId: rec.id ? String(rec.id) : null,
              audioUrls: rec.audioUrls,
              coverUrls: rec.imageUrls,
              duration: rec.duration,
            },
            { kind: "polling", userId },
          );
          if (completion.status !== "skipped") completedByPolling = true;
        }

        if (completedByPolling) {
          return new Response(
            JSON.stringify({
              success: true,
              status: "completed",
              records: normalizedRecords,
            }),
            { headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }
      }

      return new Response(
        JSON.stringify({ 
          success: true,
          status: taskStatus,
          records: normalizedRecords 
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    
    // Handle API error response - but don't mark as failed for 404 (still processing)
    if (statusData.code !== 200) {
      console.log(`Suno API response: code=${statusData.code}, status=${statusData.status}`);
      
      // 404 often means the task is still being processed - don't mark as failed
      if (statusData.status === 404 || statusData.error === "Not Found") {
        console.log("Task not found in API - still processing, waiting for callback");
        return new Response(
          JSON.stringify({ 
            success: false,
            status: "processing",
            message: "Still processing, waiting for callback"
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
      
      // For other errors, mark as failed only if explicitly an error
      if (trackId && statusData.code && statusData.code >= 400 && statusData.code < 500 && statusData.code !== 404) {
        const { error: updateError } = await supabaseClient
          .from("tracks")
          .update({
            status: "failed",
            error_message: statusData.msg || "API error",
          })
          .eq("id", trackId)
          .eq("user_id", userId);

        if (updateError) {
          console.error("Error updating failed track:", updateError);
        }
      }
      
      return new Response(
        JSON.stringify({ 
          success: false,
          status: "processing",
          error: statusData.msg || "API error"
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ 
        success: false,
        status: "pending",
        data: statusData
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );

  } catch (error) {
    console.error("Error in suno-check-status:", error);
    // Don't return 500 for network issues - just indicate still processing
    return new Response(
      JSON.stringify({ 
        success: false,
        status: "processing",
        message: "Checking status, waiting for callback"
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
