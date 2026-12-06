import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

export class ReleaseDepositError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function ensureReleaseDeposit(
  client: SupabaseClient,
  apiUrl: string,
  authorization: string,
  details: { trackId: string; performer: string; author: string; hasLyrics: boolean; usePromo: boolean },
) {
  const { data, error } = await client.from("track_deposits")
    .select("id").eq("track_id", details.trackId).eq("method", "blockchain")
    .eq("status", "completed").limit(1).maybeSingle();
  if (error) throw error;
  if (data) return;

  const response = await fetch(new URL("/functions/v1/track-deposit", apiUrl), {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify({
      trackId: details.trackId,
      method: "blockchain",
      usePromo: details.usePromo,
      authorData: {
        performer_name: details.performer,
        music_author: details.author,
        lyrics_author: details.hasLyrics ? details.author : "",
      },
    }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ReleaseDepositError(body?.error || "Не удалось выполнить депонирование", response.status);
  }
}
