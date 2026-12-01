import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { updateVideoAddon } from "../_shared/music-video/addon-state.ts";
import type { VideoTrack } from "./match-addon.ts";

async function refundMusicVideo(
  supabase: SupabaseClient,
  trackId: string,
  userId: string,
  reason: string,
): Promise<void> {
  const { data: service } = await supabase
    .from("addon_services")
    .select("price_rub")
    .eq("name", "short_video")
    .single();

  if (!service?.price_rub) return;

  await supabase.rpc("refund_generation_failed", {
    p_user_id: userId,
    p_amount: service.price_rub,
    p_track_id: trackId,
    p_description: `Возврат за ошибку генерации музыкального видео: ${reason}`,
  });
}

async function resumeReleasePackageBuild(trackId: string): Promise<void> {
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !supabaseServiceKey) return;

  try {
    const response = await fetch(`${supabaseUrl.replace(/\/$/, "")}/functions/v1/generate-release-package`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Authorization": `Bearer ${supabaseServiceKey}`,
      },
      body: JSON.stringify({ track_id: trackId }),
    });

    const payload = await response.text();
    console.log(`[video-cb] release-package resume ${response.status}: ${payload}`);
  } catch (error) {
    console.error("[video-cb] release-package resume failed:", error);
  }
}

type VideoCallbackResult = {
  callbackType?: string;
  code?: number;
  msg?: string;
  data?: import("../_shared/music-video/provider.ts").VideoProviderData;
  videoUrl: string | null;
};

export async function settleVideo(
  supabase: SupabaseClient,
  addonId: string,
  track: VideoTrack,
  { callbackType, code, msg, data, videoUrl }: VideoCallbackResult,
): Promise<void> {
  const { id: trackId, user_id: userId, title: trackTitle } = track;

  if (callbackType === "complete" || callbackType === "SUCCESS") {
    const finalVideoUrl = videoUrl || data?.data?.[0]?.video_url || data?.data?.[0]?.mp4_url;
    console.log(`Video completed for track ${trackId}, URL: ${finalVideoUrl}`);
    const { error: updateError } = await updateVideoAddon(supabase, addonId, {
      status: "completed",
      result_url: finalVideoUrl || JSON.stringify(data),
    });
    if (updateError) console.error("Error updating addon:", updateError);

    const { data: pendingReleasePackage } = await supabase
      .from("release_packages")
      .select("id")
      .eq("track_id", trackId)
      .eq("status", "processing")
      .maybeSingle();

    if (pendingReleasePackage?.id) {
      await resumeReleasePackageBuild(trackId);
    }

    // Create notification for user
    await supabase.from("notifications").insert({
      user_id: userId,
      type: "addon_completed",
      title: "Музыкальное видео готово",
      message: `Видео для трека "${trackTitle}" успешно создано`,
      target_type: "track",
      target_id: trackId,
    });
    return;
  }

  const notifyFailure = callbackType === "FAILED" || callbackType === "error";
  if (!notifyFailure && code === 200) return;

  console.error(`${notifyFailure ? "Video generation failed" : "Suno video callback error"} for track ${trackId}: ${msg}`);
  const reason = msg || "Video generation failed";
  const { error: updateError } = await updateVideoAddon(supabase, addonId, {
    status: "failed",
    result_url: JSON.stringify({ error: reason }),
  });
  if (notifyFailure && updateError) console.error("Error updating addon:", updateError);
  await refundMusicVideo(supabase, trackId, userId, reason);

  if (notifyFailure) {
    await supabase.from("notifications").insert({
      user_id: userId,
      type: "addon_failed",
      title: "Ошибка создания видео",
      message: `Не удалось создать видео для трека "${trackTitle}"`,
      target_type: "track",
      target_id: trackId,
    });
  }
}
