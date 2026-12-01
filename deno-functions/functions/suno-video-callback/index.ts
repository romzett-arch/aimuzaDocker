import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { VideoProviderPayload } from "../_shared/music-video/provider.ts";
import { corsHeaders, videoJson } from "../_shared/music-video/responses.ts";
import { matchVideoAddon } from "./match-addon.ts";
import { settleVideo } from "./settle-video.ts";

function getTaskId(payload: VideoProviderPayload): string | null {
  return payload?.data?.task_id
    ?? payload?.data?.taskId
    ?? payload?.task_id
    ?? payload?.taskId
    ?? null;
}

function getVideoUrl(payload: VideoProviderPayload): string | null {
  return payload?.data?.video_url
    ?? payload?.data?.videoUrl
    ?? payload?.data?.data?.[0]?.video_url
    ?? payload?.data?.data?.[0]?.mp4_url
    ?? null;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  try {
    const callbackSecret = Deno.env.get("SUNO_CALLBACK_SECRET");
    if (!callbackSecret) {
      return new Response(JSON.stringify({ error: "Callback secret is not configured" }), {
        status: 503,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    const requestUrl = new URL(req.url);
    const headerToken = req.headers.get("x-callback-secret")
      || req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const queryToken = requestUrl.searchParams.get("secret");
    if (headerToken !== callbackSecret && queryToken !== callbackSecret) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const body: VideoProviderPayload = await req.json();
    console.log("Suno video callback received:", JSON.stringify(body));

    const { code, msg, data } = body;
    const task_id = getTaskId(body);
    const video_url = getVideoUrl(body);

    // Determine callback type from response structure
    let callbackType = data?.callbackType;
    if (!callbackType && video_url) {
      callbackType = "complete"; // If we have video_url, it's complete
    }
    console.log(`Video callback type: ${callbackType}, task_id: ${task_id}`);
    const match = await matchVideoAddon(supabase, task_id, body);
    if (match.status !== "found") {
      if (match.status === "service-missing") return videoJson({ received: true, error: "Addon service not found" });
      if (match.status === "lookup-failed") return videoJson({ received: true, error: "Error finding addon" });
      return videoJson({ received: true, message: "No matching addon" });
    }

    await settleVideo(supabase, match.addonId, match.track, { callbackType, code, msg, data, videoUrl: video_url });
    return videoJson({ received: true, success: true });
  } catch (error) {
    console.error("suno-video-callback error:", error);
    return new Response(
      JSON.stringify({
        received: true,
        error: error instanceof Error ? error.message : "Unknown error",
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      }
    );
  }
});
