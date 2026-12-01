import { safeMediaFetch } from "../_shared/safe-media-fetch.ts";

function normalizeFetchUrl(sourceUrl: string): string {
  const fallbackOrigin = Deno.env.get("SUPABASE_URL") || Deno.env.get("BASE_URL") || "http://api:3000";
  let parsed: URL;

  try {
    parsed = new URL(sourceUrl);
  } catch {
    return sourceUrl;
  }

  if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
    const internalOrigin = new URL(fallbackOrigin);
    parsed.protocol = internalOrigin.protocol;
    parsed.hostname = internalOrigin.hostname;
    parsed.port = internalOrigin.port;
  }

  return parsed.toString();
}

export async function downloadTrackAudio(audioUrl: string): Promise<ArrayBuffer> {
  try {
    const fetchUrl = normalizeFetchUrl(audioUrl);
    if (fetchUrl !== audioUrl) {
      console.log(`Rewriting audio URL for container access: ${audioUrl} -> ${fetchUrl}`);
    }

    const response = await safeMediaFetch(fetchUrl);
    return await response.arrayBuffer();
  } catch (error) {
    console.error("Error fetching audio for hash:", error);
    throw new Error("Не удалось получить аудиофайл для хеширования");
  }
}
