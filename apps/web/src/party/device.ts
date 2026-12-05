import { readItem, writeItem } from '../app/storage';

const KEY = 'wp.deviceId';
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Stable per browser profile. Matches the join contract `[A-Za-z0-9_-]{1,64}`
 * (003 §5): seats are keyed on user, and the device id tells a rejoin from a
 * second device.
 */
export function deviceId(): string {
  const existing = readItem(KEY);
  if (existing && /^[A-Za-z0-9_-]{1,64}$/.test(existing)) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(22));
  const id = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
  writeItem(KEY, id);
  return id;
}

/**
 * "Chrome on Mac": shown only to this same user in the hand-off prompt
 * (003 §5). ≤ 40 characters, no '|'.
 */
export function deviceLabel(userAgent = navigator.userAgent): string {
  const browser =
    /Edg\//.test(userAgent) ? 'Edge'
    : /Firefox\//.test(userAgent) ? 'Firefox'
    : /Chrome\//.test(userAgent) ? 'Chrome'
    : /Safari\//.test(userAgent) ? 'Safari'
    : 'Browser';
  const os =
    /iPhone|iPad/.test(userAgent) ? 'iOS'
    : /Android/.test(userAgent) ? 'Android'
    : /Mac OS X/.test(userAgent) ? 'Mac'
    : /Windows/.test(userAgent) ? 'Windows'
    : /Linux/.test(userAgent) ? 'Linux'
    : 'this device';
  return `${browser} on ${os}`;
}
