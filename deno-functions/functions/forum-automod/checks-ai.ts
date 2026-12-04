import type { AutomodSettings } from "./types.ts";
import { callDeepSeek } from "./deepseek.ts";

export async function checkAIToxicity(
  settingsMap: AutomodSettings,
  text: string,
  flags: string[],
  setHidden: (v: boolean) => void
) {
  const aiConfig = settingsMap["ai_moderation"];
  if (!aiConfig?.enabled) return;

  const minLength = aiConfig.min_text_length || 20;
  if (text.length < minLength) return;

  try {
    const systemPrompt = `Ты — AI-модератор музыкального форума. Анализируй текст на:
1. Токсичность, оскорбления, hate speech
2. Спам, рекламу, фишинг
3. Угрозы, буллинг, домогательства
4. Откровенный NSFW-контент
5. Мошенничество, фейки

НЕ считай нарушением: критику музыки, дискуссии, сленг, мнения, юмор.

Отвечай ТОЛЬКО JSON: {"toxic": true/false, "confidence": 0.0-1.0, "category": "none|toxicity|spam|threats|nsfw|fraud", "reason": "краткое пояснение на русском"}`;

    const result = await callDeepSeek(systemPrompt, text.substring(0, 1000));
    if (!result) return;

    const jsonMatch = result.match(/\{[^}]*\}/s);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      const threshold = aiConfig.confidence_threshold || 0.7;
      if (parsed.toxic === true && (parsed.confidence || 0) >= threshold) {
        console.log(`[forum-automod] DeepSeek toxicity: category=${parsed.category}, confidence=${parsed.confidence}, reason=${parsed.reason}`);
        flags.push(`ai_${parsed.category || "toxic"}`);
        setHidden(true);
      }
    }
  } catch (error) {
    console.warn("[forum-automod] DeepSeek toxicity check error:", error);
  }
}

export async function checkAISpam(
  settingsMap: AutomodSettings,
  text: string,
  flags: string[],
  setHidden: (v: boolean) => void
) {
  const aiConfig = settingsMap["ai_moderation"];
  if (!aiConfig?.enabled || !aiConfig?.spam_detection) return;
  if (text.length < 30) return;

  try {
    const systemPrompt = `Определи, является ли текст спамом на музыкальном форуме.
Спам = реклама, крипто-схемы, казино, сомнительные ссылки, бессмысленный набор символов, SEO-спам.
НЕ спам = обсуждение музыки, просьбы о фидбеке, шеринг своих треков, вопросы.

Отвечай ТОЛЬКО JSON: {"spam": true/false, "confidence": 0.0-1.0, "reason": "краткое пояснение"}`;

    const result = await callDeepSeek(systemPrompt, text.substring(0, 800));
    if (!result) return;

    const jsonMatch = result.match(/\{[^}]*\}/s);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.spam === true && (parsed.confidence || 0) >= 0.75) {
        console.log(`[forum-automod] DeepSeek spam detected: ${parsed.reason}`);
        flags.push("ai_spam");
        setHidden(true);
      }
    }
  } catch (error) {
    console.warn("[forum-automod] DeepSeek spam check error:", error);
  }
}

export async function checkAIQuality(
  settingsMap: AutomodSettings,
  text: string,
  flags: string[]
) {
  const aiConfig = settingsMap["ai_moderation"];
  if (!aiConfig?.enabled || !aiConfig?.quality_check) return;
  if (text.length < 10) return;

  try {
    const systemPrompt = `Оцени качество текста для музыкального форума.
Низкое качество = полная бессмыслица, случайные символы, весь текст КАПСОМ (>80%), бот-генерация.
Допустимо = разговорный стиль, сленг, короткие ответы, эмодзи, музыкальные термины.

Отвечай ТОЛЬКО JSON: {"low_quality": true/false, "reason": "краткое пояснение"}`;

    const result = await callDeepSeek(systemPrompt, text.substring(0, 500));
    if (!result) return;

    const jsonMatch = result.match(/\{[^}]*\}/s);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.low_quality === true) {
        console.log(`[forum-automod] DeepSeek low quality: ${parsed.reason}`);
        flags.push("ai_low_quality");
      }
    }
  } catch (error) {
    console.warn("[forum-automod] DeepSeek quality check error:", error);
  }
}
