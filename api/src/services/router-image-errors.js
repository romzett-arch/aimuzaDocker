export function routerImageFailure(status, payload) {
  const error = payload?.error;
  if (status >= 200 && status < 300 && !error) return null;

  const providerCode = Number(error?.code);
  const message = typeof error?.message === 'string' ? error.message : '';
  const limitReached = (status === 402 || providerCode === 402) && /spend(?:ing)? (?:cap|limit)|daily limit/i.test(message);
  return {
    problem: limitReached ? 'PROVIDER_LIMIT_REACHED' : 'GENERATION_FAILED',
    detail: limitReached ? 'RouterAI spending limit reached'
      : Number.isInteger(providerCode) && providerCode >= 400 && providerCode < 600
        ? `RouterAI HTTP ${status}, error code ${providerCode}`
        : `RouterAI HTTP ${status}`,
  };
}
