import { paySiteText } from "../_shared/site-text-billing.ts";
import { resolveSiteTextModel, siteTextFetch } from "../_shared/site-text-model.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};


serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return new Response(
        JSON.stringify({ error: "Необходима авторизация" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const token = authHeader.replace("Bearer ", "");
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims?.(token) ?? { data: null, error: new Error("getClaims not available") };
    if (claimsError || !claimsData?.claims?.sub) {
      return new Response(
        JSON.stringify({ error: "Неверный токен" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const user_id = claimsData.claims.sub as string;
    const body = await req.json() as { mode: "description" | "tags"; title: string; lyrics?: string; genreName?: string; description?: string };

    const { mode, title, lyrics = "", genreName = "", description = "" } = body;

    if (!title?.trim()) {
      return new Response(
        JSON.stringify({ error: "Укажите название трека" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const serviceName = mode === "description" ? "track_description" : "track_auto_tags";
    const { data: service, error: serviceError } = await supabase
      .from("addon_services")
      .select("price_rub,is_active")
      .eq("name", serviceName)
      .maybeSingle();

    if (serviceError) throw new Error("Не удалось получить цену услуги");
    if (service && !service.is_active) {
      return Response.json({ error: "Услуга отключена" }, { status: 403, headers: corsHeaders });
    }
    const price = service?.price_rub ?? (mode === "description" ? 3 : 0);

    if (price > 0) {
      const { data: profile } = await supabase.from("profiles").select("balance").eq("user_id", user_id).maybeSingle();
      if (!profile || (profile.balance || 0) < price) {
        return new Response(
          JSON.stringify({ error: "Недостаточно средств на балансе" }),
          { status: 402, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

    }
    const respond = async (result: Record<string, unknown>) => {
      const paymentError = await paySiteText(supabase, user_id, serviceName, price);
      return paymentError
        ? Response.json({ error: paymentError.error }, { status: paymentError.status, headers: corsHeaders })
        : Response.json(result, { headers: corsHeaders });
    };

    const connection = await resolveSiteTextModel();
    if (!connection) throw new Error("Текстовая модель сайта не подключена");


    if (mode === "description") {
      const systemPrompt = `Ты эксперт по описанию музыкальных треков. Создай краткое SEO-описание (2-4 предложения) для трека на основе названия, текста и жанра.
Правила: опиши настроение, тему, стиль; пиши на русском; без хештегов; максимум 200 символов.`;
      const userPrompt = `Название: ${title}\n${genreName ? `Жанр: ${genreName}\n` : ""}${lyrics ? `Текст (первые 500 символов):\n${lyrics.substring(0, 500)}` : ""}`;

      const res = await siteTextFetch(connection, { source: "track-metadata", action: "generate_track_metadata", reason: "Пользователь запросил генерацию метаданных трека", entityType: serviceName }, {
        messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
        temperature: 0.5,
        max_tokens: 300,
      });

      if (!res.ok) throw new Error("AI API error");
      const data = await res.json();
      const description = data.choices?.[0]?.message?.content?.trim() || "";
      if (!description) throw new Error("Модель вернула пустое описание");
      return await respond({ description });
    }

    // mode === "tags"
    const systemPrompt = `Ты эксперт по SEO-тегам для музыки. Подбери 5-10 ключевых тегов для поиска (на русском, через запятую).
Учитывай: жанр, настроение, тему, инструменты, стиль. Теги — отдельные слова или короткие фразы.`;
    const userPrompt = `Название: ${title}\n${genreName ? `Жанр: ${genreName}\n` : ""}${description ? `Описание: ${description.substring(0, 300)}\n` : ""}${lyrics ? `Текст:\n${lyrics.substring(0, 400)}` : ""}`;

    const res = await siteTextFetch(connection, { source: "track-metadata", action: "generate_track_metadata", reason: "Пользователь запросил генерацию метаданных трека", entityType: serviceName }, {
      messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }],
      temperature: 0.3,
      max_tokens: 150,
    });

    if (!res.ok) throw new Error("AI API error");
    const data = await res.json();
    const tagsText = data.choices?.[0]?.message?.content?.trim() || "";
    const tags = tagsText.split(/[,،،、;]/).map((t: string) => t.trim()).filter(Boolean).slice(0, 10);
    if (!tags.length) throw new Error("Модель вернула пустой список тегов");
    return await respond({ tags });
  } catch (err) {
    console.error("[track-metadata]", err);
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "Ошибка сервера" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
