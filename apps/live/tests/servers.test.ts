import { describe, expect, it } from 'vite-plus/test';
import { parseServersArgs } from '../src/servers.ts';

describe('servers CLI argument parsing', () => {
  it('parses basic up and down commands', () => {
    expect(parseServersArgs(['up', 'check-a', 'check-b'])).toEqual({
      command: 'up',
      names: ['check-a', 'check-b'],
      noGoogle: false,
      withMember: false,
      outlook: false,
      todoist: false,
      custom: false,
      federation: false,
      seedEvents: false,
    });
    expect(parseServersArgs(['down', 'check-a']).command).toBe('down');
  });

  it('expands --all to every pre-wiring flag while respecting --no-google', () => {
    expect(parseServersArgs(['up', '--all', '--no-google', 'check-a'])).toEqual({
      command: 'up',
      names: ['check-a'],
      noGoogle: true,
      withMember: true,
      outlook: true,
      todoist: true,
      custom: true,
      federation: true,
      seedEvents: true,
    });
  });

  it('rejects invalid commands or unsafe server names', () => {
    expect(() => parseServersArgs(['status', 'check-a'])).toThrow('usage:');
    expect(() => parseServersArgs(['up'])).toThrow('usage:');
    expect(() => parseServersArgs(['up', 'Bad_Name'])).toThrow('usage:');
  });
});
