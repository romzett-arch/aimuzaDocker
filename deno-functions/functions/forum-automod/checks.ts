import type { AutomodResult, AutomodSettings, SupabaseClient } from "./types.ts";
import { callDeepSeek } from "./deepseek.ts";

export async function checkRateLimit(supabase: SupabaseClient, userId: string): Promise<AutomodResult | null> {
  const { data: rateLimitResult } = await supabase.rpc("forum_check_rate_limit", {
    p_user_id: userId,
  });

  if (rateLimitResult && !rateLimitResult.allowed) {
    console.log(`[forum-automod] Rate limit hit: ${rateLimitResult.message}`);
    return {
      allowed: false,
      reason: rateLimitResult.reason,
      message: rateLimitResult.message,
    };
  }
  return null;
}

export async function checkDuplicate(supabase: SupabaseClient, userId: string, text: string): Promise<AutomodResult | null> {
  const contentHash = text.substring(0, 200).trim().toLowerCase();
  if (contentHash.length <= 20) return null;

  const { data: recentPosts } = await supabase
    .from("forum_posts")
    .select("id, content")
    .eq("user_id", userId)
    .gte("created_at", new Date(Date.now() - 60 * 60 * 1000).toISOString())
    .limit(10);

  const isDuplicate = (recentPosts || []).some((p) =>
    p.content.substring(0, 200).trim().toLowerCase() === contentHash
  );

  if (isDuplicate) {
    console.log(`[forum-automod] Duplicate content detected`);
    return {
      allowed: false,
      reason: "duplicate",
      message: "Такое сообщение уже было отправлено. Пожалуйста, не дублируйте контент.",
    };
  }
  return null;
}

export async function checkAdPolicy(
  supabase: SupabaseClient,
  settingsMap: AutomodSettings,
  userId: string,
  userTrustLevel: number,
  text: string,
  flags: string[],
  setHidden: (v: boolean) => void
): Promise<AutomodResult | null> {
  const policy = settingsMap["ad_policy"];
  if (!policy?.enabled) return null;

  const urlRegex = /https?:\/\/[^\s<>"']+/gi;
  const urls = text.match(urlRegex) || [];
  const whitelist: string[] = policy.whitelist_domains || [];
  const blacklist: string[] = policy.blacklist_domains || [];
  const maxLinks = policy.max_links_per_post || 5;
  const minTrustLinks = policy.min_trust_level_links ?? 1;
  const minTrustPromo = policy.min_trust_level_promo ?? 2;
  const action = policy.action || "auto_hide";

  if (urls.length > 0 && userTrustLevel < minTrustLinks) {
    console.log(`[forum-automod] Ad policy: user trust_level=${userTrustLevel} < ${minTrustLinks}, links blocked`);
    return {
      allowed: false,
      reason: "ad_policy_trust",
      message: `Для размещения ссылок нужен уровень доверия ${minTrustLinks} (у вас: ${userTrustLevel}). Продолжайте активно общаться!`,
    };
  }

  if (urls.length > maxLinks) {
    console.log(`[forum-automod] Ad policy: too many links ${urls.length} > ${maxLinks}`);
    flags.push("ad_too_many_links");
    if (action === "auto_hide") setHidden(true);
    if (action === "block") {
      return { allowed: false, reason: "ad_too_many_links", message: `Максимум ${maxLinks} ссылок в одном сообщении.` };
    }
  }

  for (const url of urls) {
    try {
      const domain = new URL(url).hostname.toLowerCase();
      if (blacklist.some((bl: string) => domain.includes(bl.toLowerCase()))) {
        console.log(`[forum-automod] Ad policy: blacklisted domain ${domain}`);
        return {
          allowed: false,
          reason: "ad_blacklisted_domain",
          message: "Ссылки на этот ресурс запрещены на форуме.",
        };
      }
    } catch { /* Invalid URL */ }
  }

  const externalUrls = urls.filter((url) => {
    try {
      const domain = new URL(url).hostname.toLowerCase();
      return !whitelist.some((wl: string) => domain.includes(wl.toLowerCase()));
    } catch { return false; }
  });

  if (externalUrls.length > 0 && userTrustLevel < minTrustPromo) {
    console.log(`[forum-automod] Ad policy: external links from low-trust user, trust=${userTrustLevel}`);
    flags.push("ad_external_links");
    if (action === "auto_hide") setHidden(true);
    if (action === "block") {
      return { allowed: false, reason: "ad_external_links", message: `Размещение внешних ссылок доступно с уровня доверия ${minTrustPromo}.` };
    }
  }

  if (externalUrls.length > 0) {
    const maxPromo = policy.max_promo_per_day || 3;
    const { data: todayPosts } = await supabase
      .from("forum_posts")
      .select("id, content")
      .eq("user_id", userId)
      .gte("created_at", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
      .limit(50);

    const promoCount = (todayPosts || []).filter((p) => {
      const postUrls = p.content.match(urlRegex) || [];
      return postUrls.some((u: string) => {
        try {
          const d = new URL(u).hostname.toLowerCase();
          return !whitelist.some((wl: string) => d.includes(wl.toLowerCase()));
        } catch { return false; }
      });
    }).length;

    if (promoCount >= maxPromo) {
      console.log(`[forum-automod] Ad policy: daily promo limit reached ${promoCount} >= ${maxPromo}`);
      return {
        allowed: false,
        reason: "ad_daily_limit",
        message: `Лимит промо-постов в сутки: ${maxPromo}. Попробуйте завтра.`,
      };
    }
  }

  if (policy.ai_ad_detection && text.length >= 50) {
    try {
      const systemPrompt = `Ты — AI-модератор музыкального форума. Определи, содержит ли текст СКРЫТУЮ рекламу.
Скрытая реклама = завуалированные промо-посты, нативная реклама, "случайные" рекомендации коммерческих сервисов, партнёрские ссылки, рекрутинг.
НЕ реклама = обсуждение музыки, рекомендации бесплатных инструментов, обмен опытом, помощь другим, шеринг своих треков.
Отвечай ТОЛЬКО JSON: {"is_ad": true/false, "confidence": 0.0-1.0, "ad_type": "none|native_ad|affiliate|recruitment|promo|spam", "reason": "краткое пояснение"}`;

      const result = await callDeepSeek(systemPrompt, text.substring(0, 1000));
      if (result) {
        const jsonMatch = result.match(/\{[^}]*\}/s);
        if (jsonMatch) {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed.is_ad === true && (parsed.confidence || 0) >= 0.75) {
            console.log(`[forum-automod] Ad policy AI: type=${parsed.ad_type}, confidence=${parsed.confidence}, reason=${parsed.reason}`);
            flags.push(`ad_ai_${parsed.ad_type || "detected"}`);
            if (action === "auto_hide") setHidden(true);
            if (action === "block") {
              return { allowed: false, reason: "ad_detected", message: "Контент распознан как реклама и заблокирован." };
            }
          }
        }
      }
    } catch (error) {
      console.warn("[forum-automod] Ad policy AI check error:", error);
    }
  }

  return null;
}
