import { describe, expect, test } from 'bun:test';

import { DEFAULT_PORT, readListenConfig } from '../src/config.ts';

describe('readListenConfig', () => {
  test('listens on loopback at the default port', () => {
    expect(readListenConfig({})).toEqual({ host: '127.0.0.1', port: DEFAULT_PORT });
  });

  test('takes a port from BOARD_PORT', () => {
    expect(readListenConfig({ BOARD_PORT: '9000' }).port).toBe(9000);
  });

  test('refuses any host but loopback', () => {
    expect(() => readListenConfig({ BOARD_HOST: '0.0.0.0' })).toThrow('127.0.0.1');
  });

  test('refuses a port that is not a number', () => {
    expect(() => readListenConfig({ BOARD_PORT: 'abc' })).toThrow('port number');
  });
});
