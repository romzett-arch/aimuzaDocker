import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { persistAddonState } from "../_shared/music-video/addon-state.ts";
import type { VideoAddonTarget } from "../_shared/music-video/addon-state.ts";
import { fetchVideoTaskState, getResponseTaskId, requestVideoGeneration } from "../_shared/music-video/provider.ts";
import type { StartVideoRequest } from "../_shared/music-video/provider.ts";
import { videoJson } from "../_shared/music-video/responses.ts";

export async function startVideo(
  supabase: SupabaseClient,
  target: VideoAddonTarget,
  request: StartVideoRequest,
  apiKey: string,
): Promise<Response> {
  const result = await requestVideoGeneration(request, apiKey);
  const responseTaskId = getResponseTaskId(result) || request.taskId;
  if (result?.code === 409 && responseTaskId) {
    const state = await fetchVideoTaskState(responseTaskId, apiKey);
    if (state.status === "completed") {
      await persistAddonState(supabase, { ...target, status: "completed", resultUrl: state.videoUrl });
      return videoJson({ success: true, video_url: state.videoUrl, message: "Music video ready" });
    }
    if (state.status === "failed") throw new Error(state.errorMessage);

    await persistAddonState(supabase, {
      ...target,
      status: "processing",
      resultUrl: JSON.stringify({ video_task_id: responseTaskId, suno_audio_id: request.audioId }),
    });
    return videoJson({ success: true, taskId: responseTaskId, message: "Music video generation in progress" });
  }

  if (result?.code !== 200) {
    throw new Error(result?.msg || "Failed to start music video generation");
  }
  await persistAddonState(supabase, {
    ...target,
    status: "processing",
    resultUrl: JSON.stringify({ video_task_id: responseTaskId, suno_audio_id: request.audioId }),
  });
  return videoJson({ success: true, taskId: responseTaskId });
}
