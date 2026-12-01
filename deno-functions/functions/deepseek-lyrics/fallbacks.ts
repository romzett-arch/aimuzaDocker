import type { RequestBody } from "./types.ts";

export function buildFallbackStylePrompt(lyrics?: string, style?: string): string {
  const normalizedStyle = style?.trim();
  if (normalizedStyle) {
    return normalizedStyle;
  }

  const source = (lyrics || "").replace(/\s+/g, " ").trim();
  if (!source) {
    return "pop, emotional, clean mix, expressive vocal, modern arrangement";
  }

  const shortSource = source.slice(0, 180);
  return `pop, melodic, emotional, expressive vocal, based on lyrics: ${shortSource}`;
}

export function buildFallbackMarkup(lyrics?: string): string {
  const text = (lyrics || "").trim();
  if (!text) {
    return "";
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd());

  return lines.join("\n");
}

export function buildFallbackB9Payload(mode: string, body: RequestBody) {
  if (mode === "analyze_prompt") {
    return {
      score: 60,
      summary: "AI-анализ временно недоступен, показан базовый разбор.",
      strengths: body.style ? ["Стиль уже задан"] : [],
      issues: body.style ? [] : ["Не заполнен style/prompt"],
      suggestions: body.style ? [] : ["Добавьте жанр, настроение, вокал и инструменты"],
      fix: body.style || "",
    };
  }

  if (mode === "analyze_style") {
    return {
      score: 60,
      summary: "AI-анализ стиля временно недоступен, показан базовый разбор.",
      strengths: body.style ? ["Строка стиля заполнена"] : [],
      issues: body.style ? [] : ["Стиль пока пустой"],
      suggestions: body.style ? [] : ["Добавьте жанр, темп, настроение и тип вокала"],
      fix: body.style || "",
    };
  }

  if (mode === "suggest_tags" || mode === "auto_tag_all") {
    return { suggestions: [] };
  }

  if (mode === "build_style") {
    return {
      style: buildFallbackStylePrompt(body.lyrics, body.style),
      suggestions: [],
    };
  }

  return {};
}
