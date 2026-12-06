interface ReleasePromoClient {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message?: string } | null }>;
}

type ReleaseAccess = "quota" | "promo";

interface ReleaseAccessResult {
  granted: ReleaseAccess | null;
  /** Дневной лимит тарифа без подписки; null — лимита нет. */
  dailyLimit: number | null;
}

async function authorizePromoRelease(
  client: ReleasePromoClient, userId: string, trackId: string, reserve: boolean,
) {
  const { data, error } = await client.rpc("promo_release_access", {
    p_user_id: userId, p_track_id: trackId, p_reserve: reserve,
  });
  if (error) throw new Error(error.message || "Не удалось проверить бонус на релиз-пакет");
  return data === true;
}

async function readDailyQuota(client: ReleasePromoClient, userId: string, trackId: string) {
  const { data, error } = await client.rpc("release_package_quota", { p_user_id: userId, p_track_id: trackId });
  if (error) throw new Error(`release_package_quota_failed:${error.message}`);
  const quota = (data ?? {}) as { allowed?: unknown; unlimited?: unknown; limit?: unknown };
  return {
    allowed: quota.allowed === true,
    dailyLimit: quota.unlimited === true ? null : Number(quota.limit) || 0,
  };
}

// Платный тариф собирает без ограничений; без подписки действует дневная квота тарифа,
// а промо-бонус расходуется после неё — независимо от квоты.
export async function resolveReleaseAccess(client: ReleasePromoClient, userId: string, trackId: string, tryPromo: boolean): Promise<ReleaseAccessResult> {
  const quota = await readDailyQuota(client, userId, trackId);
  if (quota.allowed) return { granted: "quota", dailyLimit: quota.dailyLimit };

  const promo = tryPromo && await authorizePromoRelease(client, userId, trackId, false);
  return { granted: promo ? "promo" : null, dailyLimit: quota.dailyLimit };
}

function accessDenied(code: string, message: string, headers: HeadersInit) {
  return Response.json({ success: false, error: message, code }, { status: 403, headers });
}

export function releaseAccessDenied(headers: HeadersInit) {
  return accessDenied(
    "release_package_access_denied",
    "Не удалось подтвердить бонус на релиз-пакет",
    headers,
  );
}

export function releaseDailyLimitResponse(dailyLimit: number | null, headers: HeadersInit) {
  const limit = dailyLimit ? ` (${dailyLimit} в сутки на тарифе «Новичок»)` : "";
  return accessDenied(
    "release_package_daily_limit_reached",
    `Дневной лимит релиз-пакетов исчерпан${limit}. Без ограничений — на тарифе «Музыкант» и выше.`,
    headers,
  );
}
