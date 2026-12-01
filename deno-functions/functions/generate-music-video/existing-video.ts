import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { persistAddonState } from "../_shared/music-video/addon-state.ts";
import type { VideoAddonTarget } from "../_shared/music-video/addon-state.ts";
import { fetchVideoTaskState } from "../_shared/music-video/provider.ts";
import { videoJson } from "../_shared/music-video/responses.ts";

function getStoredVideoTaskId(rawValue: string | null | undefined): string | null {
  if (!rawValue) return null;

  try {
    const parsed = JSON.parse(rawValue) as {
      video_task_id?: string;
      task_id?: string;
      taskId?: string;
    };

    return parsed.video_task_id ?? parsed.task_id ?? parsed.taskId ?? null;
  } catch {
    return null;
  }
}

type ExistingVideoAddon = { status: string; result_url: string | null };

export async function checkExistingVideo(
  supabase: SupabaseClient,
  target: VideoAddonTarget,
  existingAddon: ExistingVideoAddon | null,
  taskId: string,
  audioId: string,
  apiKey: string,
): Promise<Response | null> {
  const existingVideoTaskId = getStoredVideoTaskId(existingAddon?.result_url);

  async function saveReady(videoUrl: string) {
    await persistAddonState(supabase, { ...target, status: "completed", resultUrl: videoUrl });
    return videoJson({ success: true, video_url: videoUrl, message: "Music video ready" });
  }

  if (existingAddon && existingVideoTaskId && existingAddon.status !== "completed") {
    const state = await fetchVideoTaskState(existingVideoTaskId, apiKey);
    if (state.status === "completed") return await saveReady(state.videoUrl);
    if (state.status === "processing") {
      if (existingAddon.status !== "processing") {
        await persistAddonState(supabase, {
          ...target,
          status: "processing",
          resultUrl: JSON.stringify({ video_task_id: existingVideoTaskId, suno_audio_id: audioId }),
        });
      }
      return videoJson({
        success: true,
        taskId: existingVideoTaskId,
        message: "Music video generation already in progress",
      });
    }
  }

  if (existingAddon?.status === "processing") {
    const trackedTaskId = existingVideoTaskId || taskId;
    const state = await fetchVideoTaskState(trackedTaskId, apiKey);
    if (state.status === "completed") return await saveReady(state.videoUrl);
    if (state.status === "failed") {
      await persistAddonState(supabase, {
        ...target,
        status: "failed",
        resultUrl: JSON.stringify({ error: state.errorMessage, video_task_id: trackedTaskId }),
      });
      return videoJson({ error: state.errorMessage }, 500);
    }
    return videoJson({
      success: true,
      taskId: trackedTaskId,
      message: "Music video generation already in progress",
    });
  }

  return null;
}
