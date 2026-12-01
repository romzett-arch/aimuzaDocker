interface CheckoutDetails {
  merchantLogin: string;
  outSum: string;
  invId: string;
  description: string;
  encodedReceipt?: string;
  signature: string;
  email?: string;
}

/** Hosted Robokassa checkout with an optional selected payment method. */
export function buildHostedCheckoutUrl(input: CheckoutDetails & {
  isTest: boolean;
  preferredMethod?: 'BankCard';
  returnUrl?: string;
}): string {
  const url = new URL('https://auth.robokassa.ru/Merchant/Index.aspx');
  setCheckoutParams(url, input, 'InvId');
  url.searchParams.set('Encoding', 'utf-8');
  if (input.isTest) url.searchParams.set('IsTest', '1');
  if (input.preferredMethod) url.searchParams.set('IncCurrLabel', input.preferredMethod);
  if (input.returnUrl) {
    url.searchParams.set('SuccessUrl2', input.returnUrl);
    url.searchParams.set('SuccessUrl2Method', 'GET');
    url.searchParams.set('FailUrl2', input.returnUrl);
    url.searchParams.set('FailUrl2Method', 'GET');
  }
  return url.toString();
}

export function buildDirectSbpCheckoutUrl(input: CheckoutDetails & { email: string }): string {
  const url = new URL('https://auth.robokassa.ru/Merchant/Payment/DirectPayment');
  setCheckoutParams(url, input, 'InvoiceID');
  url.searchParams.set('IncCurrLabel', 'SBP');
  return url.toString();
}

function setCheckoutParams(url: URL, input: CheckoutDetails, invoiceKey: 'InvId' | 'InvoiceID') {
  url.searchParams.set('MerchantLogin', input.merchantLogin);
  url.searchParams.set('OutSum', input.outSum);
  url.searchParams.set(invoiceKey, input.invId);
  url.searchParams.set('Description', input.description.slice(0, 100));
  url.searchParams.set('Culture', 'ru');
  // Receipt is URL-encoded before signing, then encoded for URL transport.
  if (input.encodedReceipt) url.searchParams.set('Receipt', input.encodedReceipt);
  url.searchParams.set('SignatureValue', input.signature);
  if (input.email) url.searchParams.set('Email', input.email);
}
