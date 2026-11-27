import { describe, expect, test } from 'vite-plus/test';
import { everyone, people } from '../src/index.ts';

describe('people', () => {
  test('every address is made up', () => {
    for (const person of everyone) expect(person.email).toMatch(/^[a-z]+@example\.com$/);
  });

  test('handles and names are unique', () => {
    expect(new Set(everyone.map((p) => p.handle)).size).toBe(everyone.length);
    expect(new Set(everyone.map((p) => p.name)).size).toBe(everyone.length);
  });

  test('a person reads as tests already expect', () => {
    expect(people.kai).toEqual({
      handle: 'kai',
      name: 'Kai',
      email: 'kai@example.com',
      phone: "Kai's iPhone",
    });
  });
});
