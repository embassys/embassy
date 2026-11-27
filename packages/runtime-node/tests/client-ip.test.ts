/**
 * Which address rate limits count: the connection's, unless the connection
 * comes from the platform's proxy, and then the one the proxy added.
 */
import { expect, test } from 'vite-plus/test';
import { clientIp } from '../src/client-ip.ts';

test('a public connection is the client, whatever the header says', () => {
  expect(clientIp('203.0.113.9', '198.51.100.1')).toBe('203.0.113.9');
  expect(clientIp('::ffff:203.0.113.9', null)).toBe('203.0.113.9');
  expect(clientIp('2001:db8::1', '198.51.100.1')).toBe('2001:db8::1');
});

test("behind a proxy, the proxy's entry counts, not what the client sent", () => {
  expect(clientIp('10.0.0.5', '203.0.113.9')).toBe('203.0.113.9');
  expect(clientIp('172.20.0.3', '1.2.3.4, 203.0.113.9')).toBe('203.0.113.9');
  expect(clientIp('::ffff:192.168.1.2', '203.0.113.9 ')).toBe('203.0.113.9');
  expect(clientIp('100.64.0.7', '2001:db8::5')).toBe('2001:db8::5');
  expect(clientIp('fd00::2', '203.0.113.9')).toBe('203.0.113.9');
  expect(clientIp('127.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
});

test('without a header, or without a connection address', () => {
  expect(clientIp('10.0.0.5', null)).toBe('10.0.0.5');
  expect(clientIp('10.0.0.5', '')).toBe('10.0.0.5');
  expect(clientIp(undefined, '203.0.113.9')).toBeNull();
  expect(clientIp('172.32.0.1', '203.0.113.9')).toBe('172.32.0.1');
});
