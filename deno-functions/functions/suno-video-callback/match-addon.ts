import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { fetchVideoRecordInfo, type VideoProviderPayload } from "../_shared/music-video/provider.ts";

function getMusicId(payload: VideoProviderPayload): string | null {
  return payload?.data?.musicId
    ?? payload?.data?.music_id
    ?? payload?.data?.data?.[0]?.id
    ?? payload?.musicId
    ?? payload?.music_id
    ?? null;
}

function parseAddonState(rawValue: unknown): {
  video_task_id?: string;
  suno_audio_id?: string;
} | null {
  if (!rawValue) return null;

  if (typeof rawValue === "object") {
    return rawValue as {
      video_task_id?: string;
      suno_audio_id?: string;
    };
  }

  if (typeof rawValue !== "string" || !rawValue.trim()) return null;

  try {
    return JSON.parse(rawValue) as {
      video_task_id?: string;
      suno_audio_id?: string;
    };
  } catch {
    return null;
  }
}

export type VideoTrack = {
  id: string;
  user_id: string;
  title: string;
  suno_audio_id: string | null;
};

function normalizeTrackData(rawValue: unknown): VideoTrack | null {
  if (!rawValue) return null;

  const candidate = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  if (!candidate || typeof candidate !== "object") return null;

  const track = candidate as Record<string, unknown>;
  if (typeof track.id !== "string" || typeof track.user_id !== "string") {
    return null;
  }

  return {
    id: track.id,
    user_id: track.user_id,
    title: typeof track.title === "string" ? track.title : "Трек",
    suno_audio_id: typeof track.suno_audio_id === "string" ? track.suno_audio_id : null,
  };
}

async function loadTrackData(
  supabase: SupabaseClient,
  trackId: string | null | undefined,
): Promise<VideoTrack | null> {
  if (!trackId) return null;

  const { data, error } = await supabase
    .from("tracks")
    .select("id, user_id, title, suno_audio_id")
    .eq("id", trackId)
    .maybeSingle();

  if (error) {
    console.error(`Failed to load track ${trackId}:`, error);
    return null;
  }

  return normalizeTrackData(data);
}

type MatchResult =
  | { status: "found"; addonId: string; track: VideoTrack }
  | { status: "service-missing" | "lookup-failed" | "no-match" };

export async function matchVideoAddon(
  supabase: SupabaseClient,
  taskId: string | null,
  payload: VideoProviderPayload,
): Promise<MatchResult> {
  let musicId = getMusicId(payload);
  const { data: addonService, error: addonServiceError } = await supabase
    .from("addon_services")
    .select("id")
    .eq("name", "short_video")
    .single();

  if (addonServiceError || !addonService?.id) {
    console.error("short_video addon service not found:", addonServiceError);
    return { status: "service-missing" };
  }

  const { data: addons, error: findError } = await supabase
    .from("track_addons")
    .select("id, track_id, user_id, addon_service_id, status, result_url, tracks(id, user_id, title, suno_audio_id)")
    .eq("addon_service_id", addonService.id)
    .in("status", ["processing", "completed"]);
  if (findError) {
    console.error("Error finding addons:", findError);
    return { status: "lookup-failed" };
  }

  const candidates = addons || [];
  let matchedAddon = candidates.find((addon) => {
    const result = parseAddonState(addon.result_url);
    const raw = typeof addon.result_url === "string" ? addon.result_url : JSON.stringify(addon.result_url ?? {});
    return result?.video_task_id === taskId || (taskId && raw.includes(taskId));
  });

  if (!matchedAddon && !musicId && taskId) {
    const apiKey = Deno.env.get("SUNO_API_KEY");
    if (apiKey) {
      try {
        const { payload } = await fetchVideoRecordInfo(taskId, apiKey);
        musicId = getMusicId(payload);
      } catch (error) {
        console.error("Failed to resolve callback musicId:", error);
      }
    }
  }

  if (!matchedAddon && musicId) {
    matchedAddon = candidates.find((addon) => {
      const result = parseAddonState(addon.result_url);
      const track = normalizeTrackData(addon.tracks);
      return (result?.suno_audio_id ?? track?.suno_audio_id ?? null) === musicId;
    });
    if (matchedAddon) console.log(`Matched video callback by musicId ${musicId} for addon ${matchedAddon.id}`);
  }

  if (!matchedAddon) {
    console.log("No matching addon found for video task_id:", taskId, "musicId:", musicId);
    return { status: "no-match" };
  }

  const track = normalizeTrackData(matchedAddon.tracks) ?? await loadTrackData(supabase, matchedAddon.track_id);
  if (!track) throw new Error(`track_relation_missing_for_addon:${matchedAddon.id}`);
  console.log(`Found addon ${matchedAddon.id} for track ${track.id}`);
  return { status: "found", addonId: matchedAddon.id, track };
}
