import { readModelText } from "./model.ts";
import { buildPrompts } from "./prompts.ts";
import type { LyricsScenarioContext } from "./scenario-context.ts";
import { corsHeaders } from "./types.ts";

export async function generateLyrics({ body, callModel, restoreBalance, saveLyrics }: LyricsScenarioContext): Promise<Response> {
  const { mode, lyrics, theme, style } = body;
  const pass1 = buildPrompts(mode, body, { pass: 1 });
  console.log("PASS 1 (structure): calling API...");
  const pass1Response = await callModel(pass1, 0.6);

  if (!pass1Response.ok) {
    const errorText = await pass1Response.text();
    console.error("Pass 1 API error:", pass1Response.status, errorText);
    const fallbackText = (lyrics || theme || "").trim();
    if (fallbackText) {
      await saveLyrics(`[GENERATE-FALLBACK] ${theme || style || ""}`, fallbackText);
      return new Response(
        JSON.stringify({ success: true, lyrics: fallbackText, mode, message: "Текст подготовлен в упрощённом режиме" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    await restoreBalance();
    throw new Error("Ошибка API (проход 1)");
  }

  const pass1Text = await readModelText(pass1Response);
  if (!pass1Text) {
    await restoreBalance();
    throw new Error("Не удалось сгенерировать структуру текста");
  }
  console.log("PASS 1 done, length:", pass1Text.length);

  const pass2 = buildPrompts(mode, body, { pass: 2, intermediateText: pass1Text });
  console.log("PASS 2 (imagery): calling API...");
  const pass2Response = await callModel(pass2, 0.8);

  let finalText: string;
  if (!pass2Response.ok) {
    console.error("Pass 2 failed, returning pass 1 result");
    finalText = pass1Text;
    await saveLyrics(`[GENERATE-2PASS-FALLBACK] ${theme || style || ""}`, finalText);
    return new Response(
      JSON.stringify({ success: true, lyrics: finalText, mode, message: "Текст создан!" }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  finalText = await readModelText(pass2Response) || pass1Text;
  console.log("PASS 2 done, length:", finalText.length);

  await saveLyrics(`[GENERATE-2PASS] ${theme || style || ""}`, finalText);

  return new Response(
    JSON.stringify({ success: true, lyrics: finalText.trim(), mode, message: "Текст создан!" }),
    { headers: { ...corsHeaders, "Content-Type": "application/json" } }
  );
}
