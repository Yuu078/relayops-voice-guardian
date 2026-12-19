import { createHmac, timingSafeEqual } from 'node:crypto';

export type TwilioParams = Record<string, string | undefined>;

/**
 * Computes the official Twilio X-Twilio-Signature (HMAC-SHA1 + Base64).
 * Sorts POST parameter keys lexicographically and appends key+value to the exact request URL.
 */
export function computeTwilioSignature(
  authToken: string,
  url: string,
  params: TwilioParams = {}
): string {
  const sortedKeys = Object.keys(params).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let payload = url;
  for (const key of sortedKeys) {
    const val = params[key];
    if (val !== undefined) {
      payload += key + val;
    }
  }
  return createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

/**
 * Verifies X-Twilio-Signature using constant-time byte comparison.
 */
export function verifyTwilioSignature(
  authToken: string,
  signatureHeader: string | undefined,
  url: string,
  params: TwilioParams = {}
): boolean {
  if (!authToken || !signatureHeader) {
    return false;
  }
  const expected = computeTwilioSignature(authToken, url, params);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(signatureHeader.trim(), 'utf8');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, providedBuf);
}
