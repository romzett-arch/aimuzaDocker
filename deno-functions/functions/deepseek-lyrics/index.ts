import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, DEEPSEEK_AGENT_ID } from "./types.ts";
import type { RequestBody } from "./types.ts";
import { checkAndDeductBalance } from "./billing.ts";
import { buildPrompts } from "./prompts.ts";
import { generateLyrics } from "./generate.ts";
import { improveLyrics } from "./improve.ts";
import { fixPronunciation } from "./pronunciation.ts";
import { createLyricsModel, readModelText } from "./model.ts";
import { buildFallbackB9Payload, buildFallbackMarkup, buildFallbackStylePrompt } from "./fallbacks.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  let supabase: SupabaseClient | null = null;
  let currentUserId: string | null = null;
  let persistenceFailed = false;
  let currentBody: RequestBody | null = null;
  let currentMode: string | null = null;
  let previousBalanceForRefund: number | null = null;

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(
        JSON.stringify({ error: "Необходима авторизация" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const token = authHeader.replace("Bearer ", "");
    let user_id: string | null = null;

    try {
      const { data, error: authError } = await supabase.auth.getClaims(token);
      if (!authError && data?.claims?.sub) {
        user_id = data.claims.sub as string;
      } else {
        console.warn("Auth getClaims fallback:", authError);
      }
    } catch (claimsError) {
      console.warn("Auth getClaims threw, using getUser fallback:", claimsError);
    }

    if (!user_id) {
      const userClient = createClient(
        Deno.env.get("SUPABASE_URL")!,
        supabaseAnonKey,
        { global: { headers: { Authorization: authHeader } } }
      );
      const { data: userData, error: userError } = await userClient.auth.getUser();

      if (userError || !userData?.user?.id) {
        console.error("Auth error:", userError);
        return new Response(
          JSON.stringify({ error: "Неверный токен авторизации" }),
          { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      user_id = userData.user.id;
    }

    currentUserId = user_id;
    const body = await req.json() as RequestBody;
    currentBody = body;
    const { mode, lyrics, style, theme, autoEval } = body;
    currentMode = mode;

    console.log("Timeweb lyrics request:", { mode, user_id, agent: 'DeepSeek', hasLyrics: !!lyrics, style, theme });

    const TIMEWEB_TOKEN = Deno.env.get("TIMEWEB_AGENT_TOKEN");
    if (!TIMEWEB_TOKEN) {
      throw new Error("DeepSeek token not configured");
    }

    const skipBilling = autoEval === true && (mode === "analyze_prompt" || mode === "analyze_style");

    const billingResult = await checkAndDeductBalance(supabase, user_id, mode, skipBilling);
    if (billingResult.error) {
      const status = billingResult.error === "Недостаточно средств на балансе" ? 402 : 500;
      return new Response(
        JSON.stringify({ error: billingResult.error }),
        { status, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const { previousBalance } = billingResult;
    previousBalanceForRefund = previousBalance;
    const callModel = createLyricsModel(TIMEWEB_TOKEN);

    const chargedClient = supabase;
    const restoreBalance = () => chargedClient.from("profiles").update({ balance: previousBalance }).eq("user_id", user_id);
    const saveLyrics = (prompt: string, text: string) => chargedClient.from("generated_lyrics").insert({
      user_id, prompt, lyrics: text, title: null,
    });
    const scenario = { body, callModel, restoreBalance, saveLyrics };

    // Await the operation here so failures pass through the existing refund path.
    switch (mode) {
      case "generate": return await generateLyrics(scenario);
      case "improve": return await improveLyrics(scenario);
      case "fix_pronunciation": return await fixPronunciation(scenario);
    }

    const { systemPrompt, userPrompt } = buildPrompts(mode, body);
    console.log(`Calling DeepSeek agent: ${DEEPSEEK_AGENT_ID}`);

    const response = await callModel({ systemPrompt, userPrompt }, 0.8);

    console.log("Timeweb response status:", response.status);

    if (!response.ok) {
      const errorText = await response.text();
      console.error("Timeweb API error:", response.status, errorText);
      if (mode === "create_prompt") {
        return new Response(
          JSON.stringify({
            success: true,
            stylePrompt: buildFallbackStylePrompt(lyrics, style),
            mode,
            message: "Промт создан в упрощённом режиме",
            fallback: true,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if (mode === "markup") {
        return new Response(
          JSON.stringify({
            success: true,
            lyrics: buildFallbackMarkup(lyrics),
            mode,
            message: "Разметка временно недоступна, возвращён исходный текст",
            fallback: true,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      if (["suggest_tags", "build_style", "analyze_style", "analyze_prompt", "auto_tag_all"].includes(mode)) {
        return new Response(
          JSON.stringify({ success: true, ...buildFallbackB9Payload(mode, body), mode, fallback: true }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      await supabase.from("profiles").update({ balance: previousBalance }).eq("user_id", user_id);
      throw new Error("Ошибка API Timeweb");
    }

    const generatedContent = await readModelText(response);
    console.log("Timeweb response received");

    if (!generatedContent) {
      await supabase.from("profiles").update({ balance: previousBalance }).eq("user_id", user_id);
      throw new Error("Не удалось сгенерировать текст");
    }

    const isB9Mode = ["suggest_tags", "build_style", "analyze_style", "analyze_prompt", "auto_tag_all"].includes(mode);
    if (mode !== "create_prompt" && !isB9Mode) {
      const { error: saveError } = await saveLyrics(`[GENERATE] ${theme || style || ""}`, generatedContent);
      if (saveError) {
        persistenceFailed = true;
        throw new Error("Не удалось сохранить текст. Повторите позже.");
      }
    }

    if (mode === "create_prompt") {
      return new Response(
        JSON.stringify({ success: true, stylePrompt: generatedContent.trim(), mode, message: "Промт создан!" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (mode === "markup") {
      return new Response(
        JSON.stringify({ success: true, lyrics: generatedContent.trim(), mode, message: "Текст размечен!" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (isB9Mode) {
      let jsonStr = generatedContent.trim();
      const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (jsonMatch) jsonStr = jsonMatch[1].trim();
      try {
        const parsed = JSON.parse(jsonStr);
        return new Response(
          JSON.stringify({ success: true, ...parsed, mode }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch (e) {
        console.error("B9 JSON parse error:", e);
        return new Response(
          JSON.stringify({
            success: true,
            ...buildFallbackB9Payload(mode, body),
            mode,
            fallback: true,
            raw: generatedContent.slice(0, 500),
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    if (mode === "ideas") {
      const ideas: Array<{ title: string; mood: string; concept: string; tags: string; lyrics: string }> = [];
      const ideaBlocks = generatedContent.split(/---IDEA_\d+---/).filter((b: string) => b.trim());

      for (const block of ideaBlocks) {
        const titleMatch = block.match(/НАЗВАНИЕ:\s*(.+)/i);
        const moodMatch = block.match(/НАСТРОЕНИЕ:\s*(.+)/i);
        const conceptMatch = block.match(/КОНЦЕПЦИЯ:\s*(.+)/i);
        const tagsMatch = block.match(/ТЕГИ:\s*(.+)/i);
        const lyricsMatch = block.match(/ТЕКСТ:\s*([\s\S]+?)(?=(?:---IDEA_|$))/i);

        if (titleMatch) {
          ideas.push({
            title: titleMatch[1].trim(),
            mood: moodMatch?.[1]?.trim() || "",
            concept: conceptMatch?.[1]?.trim() || "",
            tags: tagsMatch?.[1]?.trim() || "",
            lyrics: lyricsMatch?.[1]?.trim() || "",
          });
        }
      }

      return new Response(
        JSON.stringify({ success: true, ideas, mode, message: "Идеи сгенерированы!" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({ success: true, lyrics: generatedContent.trim(), mode, message: "Текст сгенерирован!" }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error: unknown) {
    console.error("Error in deepseek-lyrics:", error);
    const message = error instanceof Error ? error.message : "Unknown error";

    if (supabase && currentUserId && previousBalanceForRefund !== null && currentMode && currentMode !== "analyze_prompt" && currentMode !== "analyze_style") {
      try {
        await supabase.from("profiles").update({ balance: previousBalanceForRefund }).eq("user_id", currentUserId);
      } catch (refundError) {
        console.error("deepseek-lyrics refund failed:", refundError);
      }
    }

    if (persistenceFailed) return new Response(JSON.stringify({ error: message }), { status: 503, headers: { ...corsHeaders, "Content-Type": "application/json" } });

    if (currentBody && currentMode === "create_prompt") {
      return new Response(
        JSON.stringify({
          success: true,
          stylePrompt: buildFallbackStylePrompt(currentBody.lyrics, currentBody.style),
          mode: currentMode,
          message: "Промт создан в упрощённом режиме",
          fallback: true,
          fallback_reason: message,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (currentBody && currentMode === "markup") {
      return new Response(
        JSON.stringify({
          success: true,
          lyrics: buildFallbackMarkup(currentBody.lyrics),
          mode: currentMode,
          message: "Разметка временно недоступна, возвращён исходный текст",
          fallback: true,
          fallback_reason: message,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (currentBody && currentMode && ["suggest_tags", "build_style", "analyze_style", "analyze_prompt", "auto_tag_all"].includes(currentMode)) {
      return new Response(
        JSON.stringify({
          success: true,
          ...buildFallbackB9Payload(currentMode, currentBody),
          mode: currentMode,
          fallback: true,
          fallback_reason: message,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (currentBody && currentMode === "generate") {
      const fallbackText = (currentBody.lyrics || currentBody.theme || "").trim();
      if (fallbackText) {
        return new Response(
          JSON.stringify({
            success: true,
            lyrics: fallbackText,
            mode: currentMode,
            message: "Текст подготовлен в упрощённом режиме",
            fallback: true,
            fallback_reason: message,
          }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }

    return new Response(
      JSON.stringify({ error: message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
