import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const KEY_LENGTH = 32;

/** scrypt from the standard library: no native addon to build, good enough for this service. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH);
  return ['scrypt', salt.toString('base64'), key.toString('base64')].join('$');
}

/** The hash of a random password nobody knows. Checking against it costs the same as a real check. */
export const DUMMY_HASH = 'scrypt$NqFwOEK8nIsq+je4gV1pVw==$p5ZYEqxmltm30e5l70bgntJrRZSdpfYbLPmAwfq8iaI=';

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, key] = stored.split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}
