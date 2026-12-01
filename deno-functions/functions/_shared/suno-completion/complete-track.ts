import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  AUDIO_RECOVERY_REQUIRED_MESSAGE,
  copyFirstAvailableFileToStorage,
  isManagedTrackStorageUrl,
} from "./audio-storage.ts";
import { resolveTrackDuration } from "./duration.ts";
import { claimSunoOriginalIngest, enqueuePlaybackMaster } from "./master-job.ts";

type CompletionTrack = {
  id: string;
  audio_url?: string | null;
  cover_url?: string | null;
  master_audio_url?: string | null;
  suno_audio_id?: string | null;
};

type CompletionMedia = {
  audioId: string | null;
  audioUrls: string[];
  coverUrls: string[];
  duration: unknown;
};

type CompletionSource =
  | { kind: "polling"; userId: string }
  | { kind: "callback"; description: string | null };

type CompletionResult =
  | { status: "saved"; audioUrl: string; coverUrl: string | null }
  | { status: "already-stored" }
  | { status: "skipped" };

async function copyAsset(
  client: SupabaseClient,
  urls: string[],
  path: string,
  source: CompletionSource,
): Promise<string | null> {
  try {
    return await copyFirstAvailableFileToStorage(client, urls, "tracks", path);
  } catch (error) {
    if (source.kind === "polling") throw error;
    console.error(`Error copying Suno asset ${path}:`, error);
    return null;
  }
}

export async function completeSunoTrack(
  client: SupabaseClient,
  track: CompletionTrack,
  media: CompletionMedia,
  source: CompletionSource,
): Promise<CompletionResult> {
  const { id } = track;
  const { audioId } = media;
  if (audioId && track.suno_audio_id === audioId && track.audio_url && isManagedTrackStorageUrl(track.audio_url)) {
    if (isManagedTrackStorageUrl(track.master_audio_url)) {
      console.log(`Track ${id} already saved for Suno audio ${audioId}`);
    } else {
      await enqueuePlaybackMaster(client, id, track.audio_url);
      await client.from("tracks").update({
        status: "completed",
        processing_stage: "mastering_queued",
        processing_progress: 85,
        error_message: null,
      }).eq("id", id).is("master_audio_url", null);
      await client.from("generation_logs").update({ status: "completed" }).eq("track_id", id);
      console.log(`Track ${id} original is already stored; master job is queued`);
    }
    return { status: "already-stored" };
  }

  if (!(await claimSunoOriginalIngest(client, id, audioId ? String(audioId) : null))) {
    console.log(`Track ${id} original ingest is already owned by another request`);
    return { status: "skipped" };
  }

  const audioUrl = await copyAsset(client, media.audioUrls, `audio/${id}.mp3`, source);
  let coverUrl = isManagedTrackStorageUrl(track.cover_url) ? track.cover_url ?? null : null;
  // Polling keeps a stored cover. Callback may refresh it from the provider.
  if (media.coverUrls.length > 0 && (!coverUrl || source.kind === "callback")) {
    coverUrl = await copyAsset(client, media.coverUrls, `covers/${id}.jpg`, source) ?? coverUrl;
  }

  function updateTrack(patch: Record<string, unknown>) {
    if (source.kind === "polling") {
      return client.from("tracks").update(patch).eq("id", id).eq("user_id", source.userId);
    }
    return client.from("tracks").update({ ...patch, description: source.description }).eq("id", id);
  }

  if (!audioUrl) {
    const { error } = await updateTrack({
      audio_url: null,
      cover_url: coverUrl,
      status: "failed",
      error_message: AUDIO_RECOVERY_REQUIRED_MESSAGE,
      suno_audio_id: audioId,
    });
    if (error) {
      console.error(`Error marking track ${id} as recovery-required:`, error);
    } else {
      await client.from("generation_logs").update({ status: "failed" }).eq("track_id", id);
    }
    return { status: "skipped" };
  }

  const duration = await resolveTrackDuration(media.duration, [audioUrl, ...media.audioUrls]);
  const { error } = await updateTrack({
    audio_url: audioUrl,
    cover_url: coverUrl,
    ...(duration != null ? { duration } : {}),
    status: "processing",
    processing_stage: "mastering_queued",
    processing_progress: 85,
    error_message: null,
    suno_audio_id: audioId,
  });
  if (error) {
    console.error(`Error updating track ${id}:`, error);
    return { status: "skipped" };
  }

  try {
    await enqueuePlaybackMaster(client, id, audioUrl);
  } catch (queueError) {
    console.error(`Could not queue master for track ${id}:`, queueError);
    await client.from("tracks").update({ processing_stage: "mastering_queue_failed" }).eq("id", id);
    return { status: "skipped" };
  }

  await client.from("tracks").update({ status: "completed" }).eq("id", id).is("master_audio_url", null);
  await client.from("generation_logs").update({ status: "completed" }).eq("track_id", id);
  await client.from("track_health_reports").upsert({
    track_id: id,
    normalization_status: "pending",
    updated_at: new Date().toISOString(),
  }, { onConflict: "track_id" });
  console.log(`Track ${id} original saved via ${source.kind}; durable master job queued`);
  return { status: "saved", audioUrl, coverUrl };
}
