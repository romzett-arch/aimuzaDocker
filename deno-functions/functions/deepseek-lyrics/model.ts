import { siteTextFetch, type TextModelConnection } from "../_shared/site-text-model.ts";

type LyricsPrompts = { systemPrompt: string; userPrompt: string };

export function createLyricsModel(connection: TextModelConnection, service: string) {
  return ({ systemPrompt, userPrompt }: LyricsPrompts, temperature: number): Promise<Response> =>
    siteTextFetch(connection, {
      source: "deepseek-lyrics",
      action: "generate_lyrics",
      reason: "Пользователь запросил генерацию текста песни",
      entityType: service,
    }, {
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
      temperature,
    }, 45000);
}

export type LyricsModel = ReturnType<typeof createLyricsModel>;

export async function readModelText(response: Response): Promise<string | undefined> {
  const result = await response.json();
  return result.choices?.[0]?.message?.content;
}
