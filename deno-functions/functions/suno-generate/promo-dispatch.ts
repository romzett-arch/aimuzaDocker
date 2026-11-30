interface MusicPromoClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
}

export async function dispatchPromoAware(
  client: MusicPromoClient, userId: string, trackIds: string[], hasReference: boolean,
  endpoint: string, apiKey: string | undefined, payload: Record<string, unknown>,
) {
  const { data, error } = await client.rpc("claim_promo_music", {
    p_user_id: userId, p_track_ids: trackIds, p_has_reference: hasReference,
  });
  if (error) throw error;
  if (data !== true) return null;

  return fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify(payload),
  });
}
