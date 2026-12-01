import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getRobokassaCredentials, matchesRobokassaSignature } from "./robokassa-mode.ts";

export async function completeRobokassaTestPayment(
  client: SupabaseClient,
  invId: string,
  outSum: string,
  signature: string,
) {
  const credentials = getRobokassaCredentials("test");
  if (!credentials) return new Response("bad config", { status: 500 });
  if (!matchesRobokassaSignature(signature, `${outSum}:${invId}:${credentials.password2}`)) {
    return new Response("bad sign", { status: 400 });
  }

  const { data, error } = await client
    .from("robokassa_test_payments")
    .select("amount,completed_at")
    .eq("inv_id", invId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return new Response("bad id", { status: 404 });
  if (Number(outSum) !== Number(data.amount)) return new Response("bad amount", { status: 400 });

  if (!data.completed_at) {
    const { error: updateError } = await client.from("robokassa_test_payments")
      .update({ completed_at: new Date().toISOString() })
      .eq("inv_id", invId)
      .is("completed_at", null);
    if (updateError) throw updateError;
  }

  return new Response(`OK${invId}`, { headers: { "Content-Type": "text/plain" } });
}
