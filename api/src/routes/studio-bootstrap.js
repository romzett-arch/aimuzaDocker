import { pool } from '../db.js';
import { needsNickname } from '../security/profile-onboarding.js';

export async function userBootstrap(userId) {
  const [profile, tracks, releases, service, subscription, tier, releasePackage] = await Promise.all([
    pool.query('SELECT p.user_id AS profile_id, p.username, p.avatar_url, p.balance, u.email, u.raw_user_meta_data FROM auth.users u LEFT JOIN public.profiles p ON p.user_id = u.id WHERE u.id = $1', [userId]),
    pool.query("SELECT count(*)::integer AS total FROM public.tracks WHERE user_id = $1", [userId]),
    pool.query("SELECT count(*)::integer AS total FROM public.silk_releases WHERE user_id = $1", [userId]),
    pool.query("SELECT name, price_rub FROM public.addon_services WHERE name IN ('generate_music_v6', 'vocal_separation', 'generate_lyrics') AND is_active IS TRUE"),
    pool.query("SELECT status, current_period_end FROM public.user_subscriptions WHERE user_id = $1 AND status IN ('active', 'canceled') AND current_period_end > now() ORDER BY current_period_end DESC LIMIT 1", [userId]),
    pool.query('SELECT public.get_user_subscription_tier($1) AS tier', [userId]),
    // Дневная квота релиз-пакетов: у тарифа без подписки она ограничена.
    pool.query('SELECT public.release_package_quota($1, NULL) AS quota', [userId]),
  ]);
  const profileRow = profile.rows[0] || {};
  return {
    id: userId,
    name: profileRow.username || 'Пользователь',
    email: profileRow.email || null,
    avatarUrl: profileRow.avatar_url || null,
    tariff: {
      key: tier.rows[0]?.tier?.tier_key || 'free',
      name: ({ free: 'Новичок', creator: 'Музыкант', pro: 'Артист', label: 'Лейбл' })[tier.rows[0]?.tier?.tier_key] || 'Новичок',
    },
    authed: true,
    nicknameRequired: profileRow.profile_id ? needsNickname(profileRow.raw_user_meta_data || {}, profileRow.username) : undefined,
    balance: Number(profileRow.balance || 0),
    currency: 'RUB',
    generationPrice: Number(service.rows.find((row) => row.name === 'generate_music_v6')?.price_rub || 0),
    vocalSeparationPrice: Number(service.rows.find((row) => row.name === 'vocal_separation')?.price_rub || 0),
    lyricsGenerationPrice: Number(service.rows.find((row) => row.name === 'generate_lyrics')?.price_rub || 0),
    stats: { tracks: tracks.rows[0]?.total || 0, releases: releases.rows[0]?.total || 0 },
    subscription: subscription.rows[0] || null,
    releasePackageQuota: {
      unlimited: releasePackage.rows[0]?.quota?.unlimited === true,
      limit: Number(releasePackage.rows[0]?.quota?.limit || 0),
      remaining: Number(releasePackage.rows[0]?.quota?.remaining || 0),
    },
    // Можно ли начать сборку прямо сейчас: платный тариф без ограничений,
    // у тарифа без подписки — пока не исчерпана дневная квота.
    canPrepareReleasePackage: releasePackage.rows[0]?.quota?.allowed === true,
  };
}
