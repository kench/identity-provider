/**
 * @fileoverview Team IDs: opaque, immutable UUIDs. New teams get a UUIDv7
 * (RFC 9562); version 4 is accepted too. Only the lowercase canonical form is
 * valid, so an ID can't be confused with another path segment in a scope.
 */

import {randomBytes} from 'node:crypto';

const TEAM_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Whether `id` is a team ID: a lowercase UUID of version 4 or 7. */
export function isTeamId(id: string): boolean {
  return TEAM_ID.test(id);
}

/**
 * A new UUIDv7: 48 bits of Unix time in milliseconds, then random bits, with
 * the version and variant set.
 */
export function newTeamId(
  now: number = Date.now(),
  random: (size: number) => Uint8Array = randomBytes,
): string {
  const bytes = new Uint8Array(16);
  bytes.set(random(10), 6);
  let time = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | (bytes[6] & 0x0f);
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}
