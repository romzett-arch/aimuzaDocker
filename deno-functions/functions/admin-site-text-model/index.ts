import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { checkTextModel, getTextModelStatus, saveTextModel, type TextModelSettings } from "../_shared/site-text-model.ts";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { headers, status });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers });
  if (req.method !== "POST") return json({ error: "Метод не поддерживается" }, 405);
  const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return json({ error: "Войдите в аккаунт" }, 401);

  const client = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: { user }, error: authError } = await client.auth.getUser(token);
  if (authError || !user) return json({ error: "Войдите в аккаунт" }, 401);
  const { data: roles, error: roleError } = await client.from("user_roles").select("role").eq("user_id", user.id);
  if (roleError || !roles?.some(({ role }) => role === "admin" || role === "super_admin")) {
    return json({ error: "Нужны права администратора" }, 403);
  }

  const body = await req.json().catch(() => null);
  try {
    if (body?.action === "status") return json(await getTextModelStatus());
    if (body?.action === "check") {
      await checkTextModel();
      return json({ ok: true });
    }
    if (body?.action !== "save" || typeof body.enabled !== "boolean" ||
      (body.provider !== "deepseek" && body.provider !== "timeweb")) return json({ error: "Проверьте параметры модели" }, 400);
    const settings: TextModelSettings = {
      provider: body.provider,
      enabled: body.enabled,
      model: typeof body.model === "string" ? body.model.trim().slice(0, 120) : "",
      agentId: typeof body.agentId === "string" ? body.agentId.trim().slice(0, 36) : "",
    };
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    await saveTextModel(settings, apiKey);
    return json(await getTextModelStatus());
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Ошибка подключения" }, 422);
  }
});
