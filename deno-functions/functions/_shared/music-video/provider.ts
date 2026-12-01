export interface VideoProviderItem {
  id?: string;
  video_url?: string;
  mp4_url?: string;
}
export interface VideoProviderData {
  taskId?: string;
  task_id?: string;
  musicId?: string;
  music_id?: string;
  videoUrl?: string;
  video_url?: string;
  callbackType?: string;
  successFlag?: string;
  errorMessage?: string;
  errorCode?: string;
  response?: { videoUrl?: string; video_url?: string };
  data?: VideoProviderItem[];
}
export interface VideoProviderPayload {
  code?: number;
  msg?: string;
  taskId?: string;
  task_id?: string;
  musicId?: string;
  music_id?: string;
  data?: VideoProviderData;
}

export function getResponseTaskId(payload: VideoProviderPayload): string | null {
  return payload?.data?.taskId
    ?? payload?.data?.task_id
    ?? payload?.taskId
    ?? payload?.task_id
    ?? null;
}

function getReadyVideoUrl(payload: VideoProviderPayload): string | null {
  return payload?.data?.response?.videoUrl
    ?? payload?.data?.response?.video_url
    ?? payload?.data?.videoUrl
    ?? payload?.data?.video_url
    ?? null;
}

const TERMINAL_VIDEO_FAILURE_FLAGS = new Set([
  "FAILED",
  "FAIL",
  "ERROR",
  "CANCELLED",
  "CANCELED",
  "REJECTED",
]);

type VideoTaskState =
  | { status: "completed"; videoUrl: string }
  | { status: "failed"; errorMessage: string }
  | { status: "processing" };

export async function fetchVideoRecordInfo(taskId: string, apiKey: string) {
  const response = await fetch(
    `https://api.sunoapi.org/api/v1/mp4/record-info?taskId=${encodeURIComponent(taskId)}`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );
  return { ok: response.ok, payload: await response.json().catch(() => ({})) };
}

export async function fetchVideoTaskState(taskId: string, apiKey: string): Promise<VideoTaskState> {
  const { ok, payload: result } = await fetchVideoRecordInfo(taskId, apiKey);
  if (!ok || result?.code !== 200) {
    return { status: "processing" };
  }

  if (!result?.data) {
    return { status: "processing" };
  }

  const successFlag = String(result?.data?.successFlag || "").toUpperCase();
  const readyVideoUrl = getReadyVideoUrl(result);
  if (readyVideoUrl) {
    return { status: "completed", videoUrl: readyVideoUrl };
  }

  if (successFlag && TERMINAL_VIDEO_FAILURE_FLAGS.has(successFlag)) {
    return {
      status: "failed",
      errorMessage: result?.data?.errorMessage || result?.data?.errorCode || "Music video generation failed",
    };
  }

  if (result?.data?.errorMessage) {
    return {
      status: "failed",
      errorMessage: result.data.errorMessage,
    };
  }

  return { status: "processing" };
}

export type StartVideoRequest = { taskId: string; audioId: string; author: string; domainName: string };

export async function requestVideoGeneration({ taskId, audioId, author, domainName }: StartVideoRequest, apiKey: string) {
  const callbackSecret = Deno.env.get("SUNO_CALLBACK_SECRET");
  const callbackBaseUrl = `${Deno.env.get("BASE_URL") || "https://aimuza.ru"}/functions/v1/suno-video-callback`;
  const callbackUrl = callbackSecret
    ? `${callbackBaseUrl}?secret=${encodeURIComponent(callbackSecret)}`
    : callbackBaseUrl;
  const response = await fetch("https://api.sunoapi.org/api/v1/mp4/generate", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      taskId,
      audioId,
      callBackUrl: callbackUrl,
      author,
      domainName,
    }),
  });

  return response.json().catch(() => ({}));
}
