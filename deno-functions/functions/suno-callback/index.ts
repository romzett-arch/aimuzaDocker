import { saveMusicLyrics } from "../_shared/music-lyrics.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { callbackAuthorized, escapeLikeLiteral } from "../_shared/callback-auth.ts";
import {
  getGenerationVariantIndex,
  stripTrackGenerationMetadata,
} from "../_shared/track-generation-metadata.ts";
import { completeSunoTrack } from "../_shared/suno-completion/complete-track.ts";
import { classifyTrackWithAI, processTrackAddons } from "./classification.ts";
import { getSunoAudioUrls, getSunoCoverUrls, hasDirectAudioSource } from "../_shared/suno-completion/provider-media.ts";
import { getSunoErrorMessage, handleFailedTracksWithRefunds } from "./errors.ts";
import { corsHeaders } from "./types.ts";
import type { MatchedTrack, SunoCallbackPayload, SunoTrackData, TrackToFail } from "./types.ts";

function getCallbackTaskId(payload: SunoCallbackPayload): string | null {
  return payload?.data?.task_id ?? payload?.data?.taskId ?? null;
}

function runBackgroundTask(task: Promise<unknown>) {
  const runtime = (globalThis as typeof globalThis & {
    EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void };
  }).EdgeRuntime;

  if (runtime?.waitUntil) {
    runtime.waitUntil(task);
    return;
  }

  void task.catch((error) => {
    console.error("Background task failed:", error);
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    if (req.method !== "POST" || !callbackAuthorized(req, "SUNO_CALLBACK_SECRET")) {
      return new Response(JSON.stringify({ error: "Unauthorized callback" }), { status: 401, headers: corsHeaders });
    }

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    const callbackData = (await req.json()) as SunoCallbackPayload;
    console.log("Received authenticated Suno callback");

    const tracks = (callbackData?.data?.data || callbackData?.data || []) as SunoTrackData[];
    const taskId = getCallbackTaskId(callbackData);
    if (!taskId || !/^[a-zA-Z0-9_-]{1,160}$/.test(taskId)) {
      return new Response(JSON.stringify({ error: "Invalid task id" }), { status: 400, headers: corsHeaders });
    }
    const callbackType = callbackData?.data?.callbackType;
    const responseCode = callbackData?.code;
    const errorMessage = callbackData?.msg;

    console.log(`Callback type: ${callbackType}, Task ID: ${taskId}, Code: ${responseCode}, Tracks count: ${tracks.length}`);

    await saveMusicLyrics(supabaseAdmin, taskId, tracks || []);

    const isError =
      responseCode !== 200 ||
      callbackType === "fail" ||
      callbackType === "error" ||
      callbackType === "failed";

    if (isError) {
      console.log(`Received error callback for task ${taskId} - code: ${responseCode}, type: ${callbackType}`);

      const errorInfo = getSunoErrorMessage(responseCode || 500, errorMessage || callbackData?.data?.fail_reason);
      const failReason = errorInfo.short;

      if (!taskId) {
        console.warn("Failure callback received without taskId. Ignoring to prevent cross-user refunds.");
        return new Response(
          JSON.stringify({ received: true, warning: "Failure callback ignored: missing taskId" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const { data: taskTracks } = await supabaseAdmin
        .from("tracks")
        .select("id, user_id, description")
        .in("status", ["processing", "pending"])
        .ilike("description", `%[task_id: ${escapeLikeLiteral(taskId)}]%`)
        .limit(2);

      if (!taskTracks || taskTracks.length === 0) {
        console.warn(`Failure callback ignored: no tracks found for task_id ${taskId}`);
        return new Response(
          JSON.stringify({ received: true, warning: "Failure callback ignored: no matching tracks", task_id: taskId }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      const tracksToFail: TrackToFail[] = taskTracks;
      await handleFailedTracksWithRefunds(supabaseAdmin, tracksToFail, failReason, errorInfo);
      console.log(`Marked ${tracksToFail.length} tracks as failed with refunds`);

      return new Response(
        JSON.stringify({ received: true, message: "Failure callback processed with refunds" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (!Array.isArray(tracks) || tracks.length === 0) {
      console.log("No tracks in callback data");
      return new Response(JSON.stringify({ received: true, message: "No tracks to process" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // "text" часто приходит раньше прямых CDN/temp URL и содержит только stream-ссылки.
    // Если начать копирование на этом этапе, параллельный polling/callback начинает дублировать upload-ы.
    if (callbackType === "text" && !tracks.some(hasDirectAudioSource)) {
      console.log(`Skipping text callback for task ${taskId} until direct audio URLs are available`);
      return new Response(JSON.stringify({ received: true, message: "Waiting for direct audio URLs" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // "text" = промежуточный/финальный callback от erweima.ai с готовыми треками
    if (callbackType !== "complete" && callbackType !== "first" && callbackType !== "text") {
      console.log(`Skipping callback type: ${callbackType}`);
      return new Response(JSON.stringify({ received: true, message: `Callback type ${callbackType} acknowledged` }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let allMatchedTracks: MatchedTrack[] = [];

    if (taskId) {
      const { data: taskTracks, error: taskFindError } = await supabaseAdmin
        .from("tracks")
        .select("id, title, description, lyrics, user_id, status, audio_url, master_audio_url, suno_audio_id")
        .ilike("description", `%[task_id: ${escapeLikeLiteral(taskId)}]%`)
        .order("created_at", { ascending: true })
        .limit(4);

      if (taskFindError) {
        console.error("Error finding tracks by task_id:", taskFindError);
      } else if (taskTracks && taskTracks.length > 0) {
        allMatchedTracks = taskTracks as MatchedTrack[];
        console.log(`Found ${taskTracks.length} tracks matching task_id ${taskId} (statuses: ${taskTracks.map((t) => t.status).join(", ")})`);
      }
    }

    if (allMatchedTracks.length === 0) {
      console.warn(`No tracks found matching task_id ${taskId}. Callback will be ignored to prevent cross-user mixing.`);
      console.warn(`Callback data had ${tracks.length} audio tracks, but no matching DB records.`);
      return new Response(
        JSON.stringify({
          received: true,
          warning: "No matching tracks found for task_id",
          task_id: taskId,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    let updatedCount = 0;

    // Normalize ALL Suno results — keep original indices intact, collect all URL variants
    const normalizedSunoResults = tracks.map((track: SunoTrackData) => {
      const audioUrls = getSunoAudioUrls(track);
      const coverUrls = getSunoCoverUrls(track);
      const audioUrl = audioUrls[0] || null;
      return { ...track, audioUrl, audioUrls, coverUrls };
    });

    // Pending DB tracks (not yet completed/failed)
    const pendingDbTracks = allMatchedTracks.filter(
      (t) => t.status !== "completed" && t.status !== "failed"
    );

    console.log(`Matching ${normalizedSunoResults.length} Suno results to ${pendingDbTracks.length} pending DB tracks (total DB: ${allMatchedTracks.length})`);

    // Match by hidden variant metadata; legacy title suffixes remain supported.
    for (const trackToUpdate of pendingDbTracks) {
      const recordIndex = getGenerationVariantIndex(
        trackToUpdate.description,
        trackToUpdate.title,
      );

      if (recordIndex >= normalizedSunoResults.length) {
        console.log(`No Suno record at index ${recordIndex} for track ${trackToUpdate.id} (${trackToUpdate.title})`);
        continue;
      }

      const track = normalizedSunoResults[recordIndex];
      if (!track.audioUrl) {
        console.log(`Suno record[${recordIndex}] has no audio URL for track ${trackToUpdate.id} (${trackToUpdate.title}), skipping`);
        continue;
      }

      if (callbackType !== "complete" && !hasDirectAudioSource(track)) {
        console.log(`Skipping stream-only record[${recordIndex}] for track ${trackToUpdate.id} until direct audio URL is available`);
        continue;
      }

      const sunoAudioId = track.id;
      // Preserve description without duplicating task_id
      const descAlreadyHasTaskId = trackToUpdate.description?.includes("[task_id:");
      const updatedDescription = descAlreadyHasTaskId
        ? trackToUpdate.description
        : (trackToUpdate.description ? `${trackToUpdate.description}\n\n[task_id: ${taskId}]` : `[task_id: ${taskId}]`);

      const completion = await completeSunoTrack(
        supabaseAdmin,
        trackToUpdate,
        {
          audioId: sunoAudioId || null,
          audioUrls: track.audioUrls,
          coverUrls: track.coverUrls,
          duration: track.duration,
        },
        { kind: "callback", description: updatedDescription },
      );
      if (completion.status !== "saved") continue;
      updatedCount++;

      await processTrackAddons(
        supabaseAdmin, trackToUpdate.id, trackToUpdate.title || "Untitled",
        completion.coverUrl, completion.audioUrl, taskId, sunoAudioId,
      );
      const originalDescription = stripTrackGenerationMetadata(trackToUpdate.description) || null;
      const trackLyrics = trackToUpdate.lyrics || null;
      runBackgroundTask(
        classifyTrackWithAI(supabaseAdmin, trackToUpdate.id, originalDescription, trackLyrics),
      );
    }

    return new Response(JSON.stringify({ success: true, updated: updatedCount }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Error in suno-callback:", error);
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    return new Response(JSON.stringify({ error: errorMessage }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});
