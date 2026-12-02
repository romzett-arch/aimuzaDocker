import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export async function paySiteText(client: SupabaseClient, userId: string, service: string, price: number) {
  const { data, error } = await client.rpc("security_pay_site_text", {
    p_user_id: userId, p_service_name: service, p_price: price,
  });
  if (error) throw new Error("Не удалось записать списание");
  if (data === "insufficient") return { status: 402, error: "Недостаточно средств на балансе" };
  if (data === "price_changed") return { status: 409, error: "Цена услуги изменилась. Повторите запрос" };
  if (data !== "paid") return { status: 403, error: "Услуга отключена" };
  return null;
}
