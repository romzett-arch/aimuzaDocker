import { robokassaMd5 } from "../_shared/robokassa-mode.ts";

export function signCheckout(input: {
  merchantLogin: string;
  outSum: string;
  invId: string;
  receipt: string;
  password1: string;
}) {
  const { merchantLogin, outSum, invId, receipt, password1 } = input;
  const encodedReceipt = encodeURIComponent(receipt);
  const signature = robokassaMd5(`${merchantLogin}:${outSum}:${invId}:${encodedReceipt}:${password1}`);

  return { signature, encodedReceipt };
}
