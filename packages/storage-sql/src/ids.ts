/**
 * Row IDs made by the server, not the database: UUIDv7 (RFC 9562), whose
 * first 48 bits are the time in milliseconds, so IDs sort by when they were
 * made. Within one millisecond the next 12 bits count up from a random
 * start (RFC 9562's method 1), so IDs this process makes keep their order
 * even then; IDs made elsewhere in the same millisecond have no order between
 * them. Rows made before the server made IDs keep their random UUIDv4 IDs.
 */

let lastMs = -1;
let counter = 0;

/** A new UUIDv7, later than every one this process made before. */
export function uuidv7(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const ms = Date.now();
  if (ms > lastMs) {
    lastMs = ms;
    // A random start in the lower half leaves room to count up.
    counter = ((bytes[6]! << 8) | bytes[7]!) & 0x7ff;
  } else if (counter < 0xfff) {
    counter += 1;
  } else {
    // Out of numbers for this millisecond: borrow the next one.
    lastMs += 1;
    counter = 0;
  }
  let time = lastMs;
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = 0x70 | (counter >> 8);
  bytes[7] = counter & 0xff;
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
