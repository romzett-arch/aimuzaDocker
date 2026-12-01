import crypto from 'crypto';

const STORAGE_SIGNING_SECRET = process.env.JWT_SECRET;

export function signedStorageToken(bucket, filePath, expires) {
  return crypto
    .createHmac('sha256', STORAGE_SIGNING_SECRET)
    .update(`${bucket}\n${filePath}\n${expires}`)
    .digest('base64url');
}

export function isValidSignedStorageRequest(bucket, filePath, query) {
  const expires = Number(query.expires);
  const token = typeof query.token === 'string' ? query.token : '';
  if (!Number.isFinite(expires) || expires <= Math.floor(Date.now() / 1000) || !token) return false;
  const expected = signedStorageToken(bucket, filePath, expires);
  const actualBuffer = Buffer.from(token);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}
