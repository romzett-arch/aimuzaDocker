import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export const TRACKS_BUCKET = "tracks";

export async function uploadBytes(
  supabase: SupabaseClient,
  fileName: string,
  bytes: Uint8Array,
  contentType: string,
) {
  const body = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes);
  const { error } = await supabase.storage
    .from(TRACKS_BUCKET)
    .upload(fileName, new Blob([body], { type: contentType }), {
      upsert: true,
      contentType,
      cacheControl: "0",
    });

  if (error) {
    throw new Error(`${fileName}: ${error.message}`);
  }
}
