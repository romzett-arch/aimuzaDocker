import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type VideoAddonTarget = { trackId: string; userId: string; addonServiceId: string };

export function updateVideoAddon(
  supabase: SupabaseClient,
  addonId: string,
  fields: { status: string; result_url: string; user_id?: string },
) {
  return supabase.from("track_addons")
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq("id", addonId);
}

export async function persistAddonState(
  supabase: SupabaseClient,
  params: VideoAddonTarget & { status: string; resultUrl: string },
): Promise<string> {
  const { trackId, userId, addonServiceId, status, resultUrl } = params;

  const { data: existingAddon, error: existingAddonError } = await supabase
    .from("track_addons")
    .select("id")
    .eq("track_id", trackId)
    .eq("addon_service_id", addonServiceId)
    .maybeSingle();

  if (existingAddonError) {
    throw new Error(`track_addons_lookup_failed: ${existingAddonError.message}`);
  }

  if (existingAddon?.id) {
    const { error: updateError } = await updateVideoAddon(supabase, existingAddon.id, {
      user_id: userId,
      status,
      result_url: resultUrl,
    });

    if (updateError) {
      throw new Error(`track_addons_update_failed: ${updateError.message}`);
    }

    return existingAddon.id;
  }

  const { data: insertedAddon, error: insertError } = await supabase
    .from("track_addons")
    .insert({
      track_id: trackId,
      user_id: userId,
      addon_service_id: addonServiceId,
      status,
      result_url: resultUrl,
      updated_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (insertError || !insertedAddon?.id) {
    throw new Error(`track_addons_insert_failed: ${insertError?.message || "missing_inserted_id"}`);
  }

  return insertedAddon.id;
}
