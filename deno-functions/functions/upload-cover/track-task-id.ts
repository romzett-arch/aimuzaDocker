import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// The Suno callback finds these tracks by the marker in their descriptions.
export async function storeCoverTaskId(
  supabaseAdmin: SupabaseClient,
  trackId: string,
  allTrackIds: string[],
  taskId: string,
): Promise<void> {
  const { data: pairTracks, error: pairErr } = await supabaseAdmin
    .from("tracks")
    .select("id, title, description")
    .in("id", allTrackIds);

  if (pairErr) console.error("Error fetching pair tracks:", pairErr);

  const tracksToUpdate = pairTracks && pairTracks.length > 0
    ? pairTracks
    : [{ id: trackId, title: null, description: null }];

  console.log(`Storing task_id ${taskId} in ${tracksToUpdate.length} tracks [${allTrackIds.join(", ")}]`);

  for (const track of tracksToUpdate) {
    if (track.description?.includes("[task_id:")) {
      console.log(`Track ${track.id} (${track.title}) already has task_id, skipping`);
      continue;
    }

    const existingDesc = track.description || "";
    const newDesc = existingDesc
      ? `${existingDesc}\n\n[task_id: ${taskId}]`
      : `[task_id: ${taskId}]`;

    const { error: updErr } = await supabaseAdmin
      .from("tracks")
      .update({ description: newDesc })
      .eq("id", track.id);

    if (updErr) console.error(`Failed to store task_id in track ${track.id}:`, updErr);
    else console.log(`Stored task_id ${taskId} in track ${track.id} (${track.title})`);
  }
}
