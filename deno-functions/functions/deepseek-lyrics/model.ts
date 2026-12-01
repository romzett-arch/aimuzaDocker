import { loggedTimewebFetch } from "../_shared/timeweb-audit.ts";
import { DEEPSEEK_AGENT_ID } from "./types.ts";

const modelName = "qwen3.5-flash";

type LyricsPrompts = { systemPrompt: string; userPrompt: string };

export function createLyricsModel(token: string) {
  const apiUrl = `https://agent.timeweb.cloud/api/v1/cloud-ai/agents/${DEEPSEEK_AGENT_ID}/v1/chat/completions`;
  return ({ systemPrompt, userPrompt }: LyricsPrompts, temperature: number): Promise<Response> =>
    loggedTimewebFetch({
      source: "deepseek-lyrics",
      action: "generate_lyrics",
      reason: "Пользователь запросил генерацию текста песни",
    }, apiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
      body: JSON.stringify({
        model: modelName,
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
        temperature,
      }),
    });
}

export type LyricsModel = ReturnType<typeof createLyricsModel>;

export async function readModelText(response: Response): Promise<string | undefined> {
  const result = await response.json();
  return result.choices?.[0]?.message?.content;
}
