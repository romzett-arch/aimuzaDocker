import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export function updateVideoAddon(
  supabase: SupabaseClient,
  addonId: string,
  fields: { status: string; result_url: string; user_id?: string },
) {
  return supabase.from("track_addons")
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq("id", addonId);
}

