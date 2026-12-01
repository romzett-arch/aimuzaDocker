import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { MODE_SERVICE_MAP, type Mode } from "./types.ts";

const modeLabels: Record<Mode, string> = {
  create_prompt: "Создание промпта",
  markup: "Разметка текста",
  improve: "Улучшение текста",
  generate: "Генерация текста",
  ideas: "Идеи для текста",
  suggest_tags: "Подбор тегов",
  build_style: "Создание стиля",
  analyze_style: "Анализ стиля",
  analyze_prompt: "Анализ промпта",
  auto_tag_all: "Авто-теги",
  fix_pronunciation: "Исправление произношения",
};

export async function chargeDeepseekLyrics(
  supabase: SupabaseClient,
  operationId: string,
  userId: string,
  mode: Mode,
): Promise<boolean> {
  const { data, error } = await supabase.rpc("security_charge_deepseek_lyrics", {
    p_operation_id: operationId,
    p_user_id: userId,
    p_service_name: MODE_SERVICE_MAP[mode] || "generate_lyrics",
    p_description: modeLabels[mode] ?? modeLabels.generate,
  });
  if (error || typeof data !== "boolean") {
    throw new Error("Ошибка списания баланса", { cause: error });
  }
  return data;
}

export async function refundDeepseekLyrics(
  supabase: SupabaseClient,
  operationId: string,
  userId: string,
): Promise<void> {
  const { data, error } = await supabase.rpc("security_refund_deepseek_lyrics", {
    p_operation_id: operationId,
    p_user_id: userId,
  });
  if (error || typeof data !== "boolean") {
    throw new Error("Ошибка возврата баланса", { cause: error });
  }
}
