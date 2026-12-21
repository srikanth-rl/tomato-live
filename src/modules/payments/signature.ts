import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../errors.js';

const invalid = (message: string) => new AppError(401, 'INVALID_SIGNATURE', message);

export function sign(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}

export function verifySignature(header: string | undefined, rawBody: string, secret: string, toleranceSec: number) {
  if (!header) throw invalid('Missing X-Signature header');
  let t: number | undefined;
  const candidates: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't') t = Number(v);
    else if (k === 'v1' && v) candidates.push(v);
  }
  if (!t || !Number.isInteger(t) || !candidates.length) throw invalid('Malformed X-Signature header');
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) throw invalid('Signature timestamp outside tolerance');

  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const ok = candidates.some((c) => {
    const got = Buffer.from(c, 'hex');
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!ok) throw invalid('Signature does not match payload');
  return { t, signature: expected.toString('hex') };
}
