import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { buildHostedCheckoutUrl } from "./hosted-checkout.ts";
import { createTopupPayment } from "../_shared/promo-topup.ts";
import { getRobokassaCredentials, getRobokassaMode, robokassaMd5 } from "../_shared/robokassa-mode.ts";
import { handleRobokassaAdminAction } from "./admin-mode.ts";

const ALLOWED_ORIGINS = [
  "https://aimuza.ru",
  "http://localhost",
  "http://localhost:3000",
  "http://localhost:5173",
];

function getCorsHeaders(req: Request) {
  const origin = req.headers.get("origin") || "";
  const allowed = ALLOWED_ORIGINS.some((o) => origin.startsWith(o));
  return {
    "Access-Control-Allow-Origin": allowed ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
  };
}

const MIN_AMOUNT = 10;
const MAX_AMOUNT = 150_000;

// Робокасса InvId: числовой ID из последовательности, хранится как external_id
// Вместо обрезки UUID используем timestamp + random для уникальности
function generateInvId(): string {
  const min = 100_000_000;
  const max = 2_147_483_647;
  return String(Math.floor(Math.random() * (max - min + 1)) + min);
}

serve(async (req) => {
  const cors = getCorsHeaders(req);

  if (req.method === "OPTIONS") {
    return new Response(null, { headers: cors });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl?.trim() || !supabaseServiceKey?.trim()) {
      return json(cors, 503, {
        error: "Платёжный шлюз Робокассы временно не настроен",
        code: "robokassa_not_configured",
      });
    }
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // --- Auth ---
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return json(cors, 401, { error: "Необходима авторизация" });
    }

    const token = authHeader.replace("Bearer ", "");
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return json(cors, 401, { error: "Неверный токен авторизации" });
    }

    // --- Validate input ---
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(cors, 400, { error: "Некорректный запрос" });
    }
    if (body.action !== undefined) {
      const [status, response] = await handleRobokassaAdminAction(supabase, user.id, body);
      return json(cors, status, response);
    }
    if (await getRobokassaMode(supabase) !== "live") {
      return json(cors, 503, { error: "Пополнение через Робокассу временно недоступно" });
    }
    const credentials = getRobokassaCredentials("live");
    if (!credentials) {
      return json(cors, 503, {
        error: "Платёжный шлюз Робокассы временно не настроен",
        code: "robokassa_not_configured",
      });
    }
    const { merchantLogin, password1 } = credentials;

    const amount = Number(body.amount);
    const paymentMethod = body.payment_method === undefined
      ? "sbp"
      : body.payment_method;

    if (paymentMethod !== "bank_card" && paymentMethod !== "sbp" && paymentMethod !== "all") {
      return json(cors, 400, { error: "Неподдерживаемый способ оплаты" });
    }

    if (!Number.isFinite(amount) || !Number.isInteger(amount)) {
      return json(cors, 400, { error: "Сумма должна быть целым числом" });
    }
    if (amount < MIN_AMOUNT) {
      return json(cors, 400, {
        error: `Минимальная сумма пополнения: ${MIN_AMOUNT} ₽`,
      });
    }
    if (amount > MAX_AMOUNT) {
      return json(cors, 400, {
        error: `Максимальная сумма пополнения: ${MAX_AMOUNT} ₽`,
      });
    }

    const description =
      typeof body.description === "string" && body.description.length <= 200
        ? body.description
        : `Пополнение баланса на ${amount} ₽`;

    // --- Generate unique InvId ---
    const invId = generateInvId();

    const payment = await createTopupPayment(supabase, {
      userId: user.id, amount, system: "robokassa", description,
      externalId: invId, method: paymentMethod, promoCode: body.promo_code,
    });
    if ("error" in payment) return json(cors, payment.status, { error: payment.error });

    // --- Receipt для фискализации 54-ФЗ ---
    const receipt = JSON.stringify({
      sno: "usn_income",
      items: [
        {
          name: description.slice(0, 128),
          quantity: 1,
          sum: amount,
          payment_method: "full_payment",
          payment_object: "service",
          tax: "none",
        },
      ],
    });
    const outSum = String(amount);
    const receiptForSignature = encodeURIComponent(receipt);

    // --- Подпись для Robokassa iFrame и Robokassa.pay.startOp с Receipt ---
    const signatureString =
      `${merchantLogin}:${outSum}:${invId}:${receiptForSignature}:${password1}`;
    const signature = robokassaMd5(signatureString);

    if (paymentMethod === "all" || paymentMethod === "bank_card") {
      const bankCard = paymentMethod === "bank_card";
      return json(cors, 200, {
        success: true,
        payment_id: payment.paymentId,
        bonus: payment.offer,
        payment_method: paymentMethod,
        payment_url: buildHostedCheckoutUrl({
          merchantLogin,
          outSum,
          invId,
          description,
          encodedReceipt: receiptForSignature,
          signature,
          isTest: false,
          email: user.email || undefined,
          preferredMethod: bankCard ? "BankCard" : undefined,
        }),
        ...(bankCard && { iframe_options: {
          MerchantLogin: merchantLogin,
          OutSum: outSum,
          InvId: Number(invId),
          Description: description.slice(0, 100),
          Culture: "ru",
          Encoding: "utf-8",
          Receipt: receiptForSignature,
          SignatureValue: signature,
          IsTest: 0,
          Settings: JSON.stringify({ PaymentMethods: ["BankCard"], Mode: "modal" }),
        } }),
      });
    }

    return json(cors, 200, {
      success: true,
      payment_id: payment.paymentId,
      bonus: payment.offer,
      payment_method: "sbp",
      qr_options: {
        paymentMethod: "SBP",
        email: user.email || "",
        merchantLogin,
        outSum: amount,
        invId: Number(invId),
        receipt,
        signature,
        isTest: 0,
      },
    });
  } catch (error: unknown) {
    console.error("Robokassa create error:", error);
    return json(getCorsHeaders(req), 500, { error: "Внутренняя ошибка сервера" });
  }
});

function json(
  cors: Record<string, string>,
  status: number,
  data: Record<string, unknown>
) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });
}
