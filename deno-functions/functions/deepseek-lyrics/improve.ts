import { readModelText } from "./model.ts";
import { buildPrompts } from "./prompts.ts";
import type { LyricsScenarioContext } from "./scenario-context.ts";
import { corsHeaders } from "./types.ts";

export async function improveLyrics({ body, callModel, restoreBalance, saveLyrics }: LyricsScenarioContext): Promise<Response> {
  const { mode, style } = body;
  const pass1 = buildPrompts(mode, body, { pass: 1 });
  console.log("IMPROVE PASS 1 (structure): calling API...");
  const imp1Response = await callModel(pass1, 0.6);

  if (!imp1Response.ok) {
    await restoreBalance();
    console.error("Improve Pass 1 error:", imp1Response.status);
    throw new Error("Ошибка API (улучшение, проход 1)");
  }

  const imp1Text = await readModelText(imp1Response);
  if (!imp1Text) {
    await restoreBalance();
    throw new Error("Не удалось улучшить текст (проход 1)");
  }
  console.log("IMPROVE PASS 1 done, length:", imp1Text.length);

  const pass2 = buildPrompts(mode, body, { pass: 2, intermediateText: imp1Text });
  console.log("IMPROVE PASS 2 (imagery): calling API...");
  const imp2Response = await callModel(pass2, 0.8);

  let improvedText: string;
  if (!imp2Response.ok) {
    console.error("Improve Pass 2 failed, using pass 1 result");
    improvedText = imp1Text;
  } else {
    improvedText = await readModelText(imp2Response) || imp1Text;
  }
  console.log("IMPROVE PASS 2 done, length:", improvedText.length);

  await saveLyrics(`[IMPROVE-2PASS] ${style || ""}`, improvedText);

  return new Response(
    JSON.stringify({ success: true, lyrics: improvedText.trim(), mode, message: "Текст улучшен!" }),
    { headers: { ...corsHeaders, "Content-Type": "application/json" } }
  );
}
