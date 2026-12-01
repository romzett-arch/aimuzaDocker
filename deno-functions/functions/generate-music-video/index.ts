import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, videoJson } from "../_shared/music-video/responses.ts";
import { checkExistingVideo } from "./existing-video.ts";
import { resolveVideoSource } from "./source-track.ts";
import { startVideo } from "./start-video.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const SUNO_API_KEY = Deno.env.get("SUNO_API_KEY");
  const supabase = createClient(supabaseUrl, supabaseServiceKey);

  try {
    if (!SUNO_API_KEY) throw new Error("SUNO_API_KEY not configured");

    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) return videoJson({ error: "Unauthorized" }, 401);
    if (authHeader !== `Bearer ${supabaseServiceKey}`) {
      const userClient = createClient(supabaseUrl, supabaseAnonKey, {
        global: { headers: { Authorization: authHeader } },
      });
      const { data: { user }, error } = await userClient.auth.getUser();
      if (error || !user) return videoJson({ error: "Unauthorized" }, 401);
      return videoJson({ error: "music_video_is_release_package_only" }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const trackId = typeof body?.track_id === "string" ? body.track_id : "";
    const author = typeof body?.author === "string" ? body.author.trim().slice(0, 50) : "";
    const domainName = typeof body?.domainName === "string" ? body.domainName.trim().slice(0, 50) : "aimuza.ru";

    if (!trackId) {
      throw new Error("track_id is required");
    }

    const { data: track, error: trackError } = await supabase
      .from("tracks")
      .select("id, user_id, title, description, audio_url, status, source_type, suno_audio_id, performer_name")
      .eq("id", trackId)
      .single();

    if (trackError || !track) {
      throw new Error("Track not found");
    }

    if ((track.source_type || "generated") !== "generated") {
      throw new Error("Music video is available only for generated tracks");
    }

    if (track.status !== "completed" || !track.audio_url) {
      throw new Error("Track is not ready for music video generation");
    }

    const { data: addonService, error: addonError } = await supabase
      .from("addon_services")
      .select("id, price_rub, is_active")
      .eq("name", "short_video")
      .single();

    if (addonError || !addonService?.id) {
      throw new Error("Music video service is unavailable");
    }

    const { data: existingAddon } = await supabase
      .from("track_addons")
      .select("id, status, result_url")
      .eq("track_id", trackId)
      .eq("addon_service_id", addonService.id)
      .maybeSingle();

    const existingReadyUrl = typeof existingAddon?.result_url === "string" && existingAddon.result_url.startsWith("http")
      ? existingAddon.result_url
      : null;

    if (existingAddon?.status === "completed" && existingReadyUrl) {
      return videoJson({ success: true, video_url: existingReadyUrl, message: "Music video already available" });
    }

    const { taskId, audioId } = await resolveVideoSource(supabase, trackId, track, SUNO_API_KEY);
    const target = { trackId, userId: track.user_id, addonServiceId: addonService.id };
    const existing = await checkExistingVideo(supabase, target, existingAddon, taskId, audioId, SUNO_API_KEY);
    if (existing) return existing;

    return await startVideo(supabase, target, {
      taskId,
      audioId,
      author: author || track.performer_name || "AIMuza Artist",
      domainName,
    }, SUNO_API_KEY);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Error in generate-music-video:", message);
    return videoJson({ error: message }, 500);
  }
});
