import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

function getTaskIdFromDescription(description: string | null | undefined): string | null {
  if (!description) return null;
  const match = description.match(/\[task_id:\s*([^\]]+)\]/i);
  return match?.[1]?.trim() || null;
}

type SourceTrack = {
  title: string | null;
  description: string | null;
  suno_audio_id: string | null;
};

export async function resolveVideoSource(
  supabase: SupabaseClient,
  trackId: string,
  track: SourceTrack,
  apiKey: string,
): Promise<{ taskId: string; audioId: string }> {
  const taskId = getTaskIdFromDescription(track.description);
  let audioId = track.suno_audio_id;

  if (!taskId) {
    throw new Error("У трека нет исходного ID для создания видео");
  }

  if (!audioId) {
    try {
      const infoResp = await fetch(
        `https://apibox.erweima.ai/api/v1/generate/record-info?taskId=${encodeURIComponent(taskId)}`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );
      const infoData = await infoResp.json().catch(() => ({}));
      const sunoRecords = infoData?.data?.response?.sunoData;
      const titleSuffix = track.title?.match(/\(v(\d+)\)/)?.[1];
      const idx = titleSuffix ? parseInt(titleSuffix, 10) - 1 : 0;
      const matched = Array.isArray(sunoRecords) ? (sunoRecords[idx] || sunoRecords[0]) : null;
      if (matched?.id) {
        audioId = matched.id;
        await supabase.from("tracks").update({ suno_audio_id: audioId }).eq("id", trackId);
      }
    } catch (lookupError) {
      console.error("Failed to resolve suno_audio_id for music video:", lookupError);
    }
  }

  if (!audioId) {
    throw new Error("Не удалось определить исходный ID аудио");
  }
  return { taskId, audioId };
}
