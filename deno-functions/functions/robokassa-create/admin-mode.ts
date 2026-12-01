import { randomInt } from "node:crypto";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  getRobokassaCredentials,
  getRobokassaMode,
  ROBOKASSA_MODE_KEY,
  robokassaMd5,
} from "../_shared/robokassa-mode.ts";
import { buildHostedCheckoutUrl } from "./hosted-checkout.ts";

const TEST_AMOUNT = 10;

export async function handleRobokassaAdminAction(
  client: SupabaseClient,
  userId: string,
  body: Record<string, unknown>,
): Promise<[number, Record<string, unknown>]> {
  const { data: isAdmin, error: roleError } = await client.rpc("is_admin", { _user_id: userId });
  if (roleError) throw roleError;
  if (isAdmin !== true) return [403, { error: "Недостаточно прав" }];

  const liveAvailable = !!getRobokassaCredentials("live");
  const testCredentials = getRobokassaCredentials("test");
  const availability = { liveAvailable, testAvailable: !!testCredentials };

  switch (body.action) {
    case "get_mode":
      return [200, { mode: await getRobokassaMode(client), ...availability }];
    case "set_mode": {
      const { mode } = body;
      if (mode !== "live" && mode !== "test" && mode !== "off") {
        return [400, { error: "Неизвестный режим Робокассы" }];
      }
      if ((mode === "live" && !liveAvailable) || (mode === "test" && !testCredentials)) {
        return [409, { error: "Для выбранного режима не настроены серверные пароли Робокассы" }];
      }
      const { error } = await client.from("settings").upsert(
        { key: ROBOKASSA_MODE_KEY, value: mode },
        { onConflict: "key" },
      );
      if (error) throw error;
      return [200, { mode, ...availability }];
    }
    case "create_test": {
      if (!testCredentials || await getRobokassaMode(client) !== "test") {
        return [409, { error: "Сначала включите тестовый режим Робокассы" }];
      }
      const invId = String(randomInt(3_000_000_000, 4_000_000_000));
      const { data, error } = await client.from("robokassa_test_payments")
        .insert({ inv_id: invId, user_id: userId, amount: TEST_AMOUNT })
        .select("id")
        .single();
      if (error) throw error;

      const { merchantLogin, password1 } = testCredentials;
      const outSum = String(TEST_AMOUNT);
      const returnUrl = new URL("/admin/revenue", Deno.env.get("BASE_URL") || "https://aimuza.ru").href;
      const encodedReturn = encodeURIComponent(returnUrl);
      const signature = robokassaMd5(
        [merchantLogin, outSum, invId, encodedReturn, "GET", encodedReturn, "GET", password1].join(":"),
      );
      return [200, {
        paymentId: data.id,
        paymentUrl: buildHostedCheckoutUrl({
          merchantLogin, outSum, invId, isTest: true,
          description: "Тестовый платёж AIMUZA", returnUrl, signature,
        }),
      }];
    }
    case "check_test": {
      const { paymentId } = body;
      if (typeof paymentId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(paymentId)) {
        return [400, { error: "Некорректный номер тестового платежа" }];
      }
      const { data, error } = await client.from("robokassa_test_payments")
        .select("completed_at").eq("id", paymentId).eq("user_id", userId).maybeSingle();
      if (error) throw error;
      if (!data) return [404, { error: "Тестовый платёж не найден" }];
      return [200, { completed: !!data.completed_at }];
    }
    default:
      return [400, { error: "Неизвестное действие" }];
  }
}
