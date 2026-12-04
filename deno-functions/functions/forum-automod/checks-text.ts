import type { AutomodSettings } from "./types.ts";

export function checkStopwords(
  settingsMap: AutomodSettings,
  text: string,
  flags: string[],
  setHidden: (v: boolean) => void
) {
  const config = settingsMap["stopwords"];
  if (!config?.enabled || !config?.words?.length) return;

  const lowerText = text.toLowerCase();
  const matched: string[] = [];

  for (const word of config.words) {
    const lowerWord = word.toLowerCase();
    try {
      const escaped = lowerWord.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = new RegExp(`(?:^|[\\s.,!?;:()\\[\\]{}"'\\-–—/])${escaped}(?:$|[\\s.,!?;:()\\[\\]{}"'\\-–—/])`, "i");
      if (regex.test(` ${lowerText} `)) {
        matched.push(word);
      }
    } catch {
      if (lowerText.includes(lowerWord)) {
        matched.push(word);
      }
    }
  }

  if (matched.length > 0) {
    console.log(`[forum-automod] Stopwords matched: ${matched.join(", ")}`);
    flags.push("stopwords");
    setHidden(true);
  }
}

export function checkLinks(
  settingsMap: AutomodSettings,
  text: string,
  flags: string[],
  setHidden: (v: boolean) => void
) {
  const config = settingsMap["link_filter"];
  if (!config?.enabled) return;

  const urlRegex = /https?:\/\/[^\s<>"']+/gi;
  const urls = text.match(urlRegex) || [];
  const maxLinks = config.max_links || 5;

  if (urls.length > maxLinks) {
    console.log(`[forum-automod] Too many links: ${urls.length} > ${maxLinks}`);
    flags.push("too_many_links");
    setHidden(true);
  }

  const blacklist: string[] = config.blacklist_domains || [];
  if (blacklist.length > 0) {
    for (const url of urls) {
      try {
        const domain = new URL(url).hostname.toLowerCase();
        if (blacklist.some((bl: string) => domain.includes(bl.toLowerCase()))) {
          console.log(`[forum-automod] Blacklisted domain: ${domain}`);
          flags.push("blacklisted_link");
          setHidden(true);
          break;
        }
      } catch { /* Invalid URL */ }
    }
  }
}

export function checkRegex(
  settingsMap: AutomodSettings,
  text: string,
  flags: string[],
  setHidden: (v: boolean) => void
) {
  const config = settingsMap["regex_filters"];
  if (!config?.enabled || !config?.patterns?.length) return;

  for (const pattern of config.patterns) {
    try {
      const regex = new RegExp(pattern, "gi");
      if (regex.test(text)) {
        console.log(`[forum-automod] Regex matched: ${pattern}`);
        flags.push("regex_match");
        setHidden(true);
        break;
      }
    } catch {
      console.warn(`[forum-automod] Invalid regex pattern: ${pattern}`);
    }
  }
}

export function checkNewbie(
  settingsMap: AutomodSettings,
  userTrustLevel: number,
  flags: string[],
  setHidden: (v: boolean) => void
) {
  const config = settingsMap["newbie_premod"];
  if (!config?.enabled) return;

  const maxTrustLevel = config.max_trust_level ?? 0;
  if (userTrustLevel <= maxTrustLevel) {
    console.log(`[forum-automod] Newbie premod: trust_level=${userTrustLevel}`);
    flags.push("newbie_premod");
    setHidden(true);
  }
}
