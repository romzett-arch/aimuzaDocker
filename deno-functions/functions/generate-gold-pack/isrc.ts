import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export async function ensureIsrcCode(
  supabase: SupabaseClient,
  trackId: string,
  currentIsrc: string | null | undefined,
): Promise<string> {
  if (currentIsrc) {
    return currentIsrc;
  }

  const year = new Date().getFullYear().toString().slice(-2);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const randomPart = crypto.getRandomValues(new Uint32Array(1))[0] % 100000;
    const candidate = `RUNFA${year}${randomPart.toString().padStart(5, "0")}`;

    const { error } = await supabase
      .from("tracks")
      .update({ isrc_code: candidate })
      .eq("id", trackId)
      .is("isrc_code", null);

    if (!error) {
      return candidate;
    }
  }

  const { data: refreshedTrack, error: refreshError } = await supabase
    .from("tracks")
    .select("isrc_code")
    .eq("id", trackId)
    .single();

  if (refreshError || !refreshedTrack?.isrc_code) {
    throw new Error("isrc_generation_failed");
  }

  return refreshedTrack.isrc_code;
}
