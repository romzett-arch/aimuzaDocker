import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isManagedTrackStorageUrl } from "../_shared/suno-completion/audio-storage.ts";

type MatchedTrack = {
  id: string;
  title: string | null;
  description: string | null;
  status: string;
  audio_url: string | null;
  master_audio_url: string | null;
  cover_url: string | null;
  suno_audio_id: string | null;
  error_message: string | null;
};

function isRecoveryRequiredError(message: string | null | undefined): boolean {
  return typeof message === "string" && message.includes("не удалось сохранить");
}

const trackColumns = "id, title, description, status, audio_url, master_audio_url, cover_url, suno_audio_id, error_message";

type MatchedTracks = { status: "completed" } | { status: "candidates"; tracks: MatchedTrack[] };

export async function findPollingTracks(
  client: SupabaseClient,
  taskId: string,
  userId: string,
  trackId?: string,
): Promise<MatchedTracks> {
  const hasTask = (description?: string | null) =>
    description?.includes(`[task_id: ${taskId}]`) || description?.includes(`[task_id:${taskId}]`);

  if (!trackId) {
    // Older callers supply only taskId. Keep the authenticated owner filter.
    const { data } = await client
      .from("tracks")
      .select(trackColumns)
      .eq("user_id", userId)
      .in("status", ["processing", "pending", "failed"])
      .order("created_at", { ascending: true });
    const tracks = (data || []).filter(track => hasTask(track.description));
    return { status: "candidates", tracks };
  }

  // Bot tokens and some hosted sessions cannot use the user-scoped REST path.
  const { data: track, error } = await client
    .from("tracks")
    .select(trackColumns)
    .eq("id", trackId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    console.error(`Error loading target track ${trackId}:`, error);
  } else if (track) {
    if (!hasTask(track.description)) {
      console.warn(`Track ${trackId} does not belong to task ${taskId}, skipping polling recovery`);
    } else if (track.status === "completed" && isManagedTrackStorageUrl(track.audio_url)) {
      return { status: "completed" };
    } else if (track.status === "failed" && !isRecoveryRequiredError(track.error_message)) {
      console.log(`Track ${trackId} is failed for another reason, skipping auto-recovery`);
    } else {
      return { status: "candidates", tracks: [track] };
    }
  }

  return { status: "candidates", tracks: [] };
}
