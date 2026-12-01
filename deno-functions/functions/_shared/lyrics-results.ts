import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

type LyricsVariant = { text?: unknown; lyrics?: unknown; title?: unknown; status?: string };
type LyricsData = LyricsVariant & {
  response?: { data?: LyricsVariant[]; sunoData?: LyricsVariant[] };
  sunoData?: LyricsVariant[];
  data?: LyricsVariant[];
  errorMessage?: string;
};
type LyricsPayload = { code?: number; data?: LyricsData | LyricsVariant[] };

// Provider callbacks and record-info have different envelopes. Keep every variant.
export function extractLyricsResults(payload: LyricsPayload): Array<{ key: string; text: string; title: string }> {
  const rawData = payload?.data;
  const data = Array.isArray(rawData) ? undefined : rawData;
  const candidates = [data?.response?.data, data?.response?.sunoData, data?.sunoData, data?.data,
    Array.isArray(rawData) ? rawData : undefined];
  const items = candidates.find(Array.isArray) ?? (data?.text || data?.lyrics ? [data] : []);
  return items.flatMap((item, index) => {
    const text = item?.text ?? item?.lyrics;
    // A failed individual variant must never hide another successful one.
    return typeof text === 'string' && text.trim() && item?.status !== 'FAILED'
      ? [{ key: String(index), text: text.trim(), title: typeof item.title === 'string' ? item.title.trim() : '' }]
      : [];
  });
}

export async function recoverLyricsJob(client: Pick<SupabaseClient, 'rpc'>, job: { id: string; provider_task_id?: string | null }, apiKey: string) {
  if (!job.provider_task_id) return [];
  const response = await fetch(`https://api.sunoapi.org/api/v1/lyrics/record-info?taskId=${encodeURIComponent(job.provider_task_id)}`, {
    headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new Error('Не удалось проверить создание текста');
  const payload = await response.json();
  const results = extractLyricsResults(payload);
  if (payload.code === 200 && payload.data?.status === 'SUCCESS' && results.length) {
    const { data, error } = await client.rpc('complete_lyrics_job', { p_job_id: job.id, p_results: JSON.stringify(results) });
    if (error) throw error;
    return data || [];
  }
  if (['FAILED','CREATE_TASK_FAILED','GENERATE_LYRICS_FAILED','SENSITIVE_WORD_ERROR'].includes(payload.data?.status)) {
    const { error } = await client.rpc('fail_lyrics_job', { p_job_id: job.id, p_error: payload.data?.errorMessage || 'Не удалось создать текст' });
    if (error) throw error;
    throw new Error('Не удалось создать текст. Средства возвращены.');
  }
  return [];
}
