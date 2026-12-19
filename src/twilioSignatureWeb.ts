export type TwilioWebParams = Record<string, string | undefined>;

const encoder = new TextEncoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bufA.length; i += 1) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

/**
 * Computes X-Twilio-Signature (HMAC-SHA1 + Base64) using Web Crypto API.
 * Compatible with Cloudflare Workers and Node.js >= 20 without node:crypto.
 */
export async function computeTwilioSignatureWeb(
  authToken: string,
  url: string,
  params: TwilioWebParams = {}
): Promise<string> {
  const sortedKeys = Object.keys(params).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let payload = url;
  for (const key of sortedKeys) {
    const val = params[key];
    if (val !== undefined) {
      payload += key + val;
    }
  }
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(authToken),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );
  const signature = await globalThis.crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return bytesToBase64(new Uint8Array(signature));
}

/**
 * Verifies X-Twilio-Signature in constant time using Web Crypto API.
 */
export async function verifyTwilioSignatureWeb(
  authToken: string,
  signatureHeader: string | null | undefined,
  url: string,
  params: TwilioWebParams = {}
): Promise<boolean> {
  if (!authToken || !signatureHeader) {
    return false;
  }
  const expected = await computeTwilioSignatureWeb(authToken, url, params);
  return constantTimeEqual(expected, signatureHeader.trim());
}
