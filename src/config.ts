/** Where the board listens. It answers on the loopback address only. */
export interface ListenConfig {
  host: '127.0.0.1';
  port: number;
}

export const DEFAULT_PORT = 8792;

/** Reads the listen address from the environment; anything but loopback is refused. */
export function readListenConfig(env: Record<string, string | undefined>): ListenConfig {
  const host = env.BOARD_HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error(`BOARD_HOST must be 127.0.0.1, not ${host}.`);
  const raw = env.BOARD_PORT;
  if (raw === undefined || raw === '') return { host, port: DEFAULT_PORT };
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error(`BOARD_PORT must be a port number, not ${raw}.`);
  return { host, port };
}

/** The folder that holds the board: BOARD_DIR, or ~/.board. */
export function readDataDir(env: Record<string, string | undefined>, home: string): string {
  const dir = env.BOARD_DIR;
  if (dir !== undefined && dir !== '') return dir;
  return `${home}/.board`;
}
