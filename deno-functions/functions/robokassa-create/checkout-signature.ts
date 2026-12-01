import { robokassaMd5 } from "../_shared/robokassa-mode.ts";

export function signCheckout(input: {
  merchantLogin: string;
  outSum: string;
  invId: string;
  receipt: string;
  password1: string;
  paymentMethod: "bank_card" | "sbp" | "all";
}) {
  const { merchantLogin, outSum, invId, receipt, password1, paymentMethod } = input;
  const encodedReceipt = encodeURIComponent(receipt);
  // The SBP widget sends raw JSON. Hosted checkout signs the URL-encoded receipt.
  const receiptForSignature = paymentMethod === "sbp" ? receipt : encodedReceipt;
  const signature = robokassaMd5(`${merchantLogin}:${outSum}:${invId}:${receiptForSignature}:${password1}`);

  return { signature, encodedReceipt };
}
