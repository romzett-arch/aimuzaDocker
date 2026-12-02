import { resolveSiteTextModel, siteTextFetch } from "../_shared/site-text-model.ts";

export async function callDeepSeek(systemPrompt: string, userMessage: string): Promise<string | null> {
  const connection = await resolveSiteTextModel();
  if (!connection) {
    console.warn("[forum-automod] Текстовая модель сайта не подключена");
    return null;
  }
  const response = await siteTextFetch(connection, { source: "forum-automod", action: "moderate_forum_content", reason: "Автоматическая модерация нового материала форума" }, {
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userMessage },
    ],
    temperature: 0.1,
    max_tokens: 500,
  });

  if (!response.ok) {
    console.warn(`[forum-automod] DeepSeek API error: ${response.status}`);
    return null;
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || null;
}
