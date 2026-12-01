import { readModelText } from "./model.ts";
import { buildPrompts } from "./prompts.ts";
import type { LyricsScenarioContext } from "./scenario-context.ts";
import { corsHeaders } from "./types.ts";

export async function fixPronunciation({ body, callModel, restoreBalance }: Pick<LyricsScenarioContext, "body" | "callModel" | "restoreBalance">): Promise<Response> {
  const { mode } = body;
  const { systemPrompt, userPrompt } = buildPrompts(mode, body);
  console.log("FIX_PRONUNCIATION: calling API...");
  const pronResponse = await callModel({ systemPrompt, userPrompt }, 0.2);

  if (!pronResponse.ok) {
    await restoreBalance();
    console.error("Fix pronunciation error:", pronResponse.status);
    throw new Error("Ошибка API (исправление произношения)");
  }

  const fixedText = await readModelText(pronResponse);
  if (!fixedText) {
    await restoreBalance();
    throw new Error("Не удалось исправить произношение");
  }
  console.log("FIX_PRONUNCIATION done, length:", fixedText.length);

  return new Response(
    JSON.stringify({ success: true, lyrics: fixedText.trim(), mode, message: "Произношение исправлено!" }),
    { headers: { ...corsHeaders, "Content-Type": "application/json" } }
  );
}
