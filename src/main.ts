/**
 * The board's command line.
 *
 *   board serve                      MCP over HTTP on 127.0.0.1 (BOARD_PORT, 8792 by default)
 *   board stdio                      MCP over stdio, writing as the writer whose token is in BOARD_TOKEN
 *   board writer add <name> [--owner] adds a writer and prints its token once
 *   board writer remove <name>
 *   board writer list
 *
 * The board lives in BOARD_DIR (~/.board by default): a folder only its owner can open.
 */
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { Board, BoardError } from './board.ts';
import { readDataDir, readListenConfig } from './config.ts';
import { createHttp, MCP_PATH } from './http.ts';
import { createServer } from './mcp.ts';
import { watchBoard } from './watch.ts';

const USAGE = `Usage:
  board serve
  board stdio                (BOARD_TOKEN names the writer)
  board writer add <name> [--owner]
  board writer remove <name>
  board writer list`;

function openBoard(): Board {
  // Everything the board writes (the database and SQLite's side files) is readable by its owner only: new files
  // through the umask, and files that were already there (copied or restored, say) are narrowed before use.
  process.umask(0o077);
  const dir = readDataDir(process.env, homedir());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, 'board.db');
  for (const path of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(path)) chmodSync(path, 0o600);
  return new Board({ file });
}

function fail(message: string): never {
  console.error(`board: ${message}`);
  process.exit(1);
}

function main(args: string[]): void {
  const [command = 'serve', ...rest] = args;

  if (command === 'serve') {
    const { host, port } = readListenConfig(process.env);
    const board = openBoard();
    if (board.listWriters().length === 0) {
      console.error('board: no writers yet; add one with `board writer add <name> --owner`.');
    }
    const http = createHttp(board);
    watchBoard(board, http.announce);
    Bun.serve({ hostname: host, port, idleTimeout: 0, fetch: http.fetch });
    console.error(
      `board: listening on http://${host}:${port}${MCP_PATH}; the board's page is at http://${host}:${port}/`,
    );
    return;
  }

  if (command === 'stdio') {
    const board = openBoard();
    const token = process.env.BOARD_TOKEN ?? '';
    if (!board.writerFor(token)) fail('BOARD_TOKEN must hold a writer token.');
    let server: McpServer | undefined;
    watchBoard(board, (uri) => void server?.server.sendResourceUpdated({ uri }).catch(() => {}));
    serveStdio(() => (server = createServer(board, () => board.writerFor(token))), {
      onerror: (error) => console.error(`board: ${error.message}`),
    });
    return;
  }

  if (command === 'writer') {
    const [action, name, ...flags] = rest;
    const board = openBoard();
    try {
      if (action === 'list') {
        for (const writer of board.listWriters()) console.log(writer.owner ? `${writer.name} (owner)` : writer.name);
        return;
      }
      if (action === 'add' && name) {
        const { token } = board.addWriter(name, flags.includes('--owner'));
        console.error(`board: added ${name}. Its token is below; it is shown only this once.`);
        console.log(token);
        return;
      }
      if (action === 'remove' && name) {
        if (!board.removeWriter(name)) fail(`there is no writer named ${name}.`);
        console.error(`board: removed ${name}.`);
        return;
      }
    } catch (error) {
      if (error instanceof BoardError) fail(error.message);
      throw error;
    } finally {
      board.close();
    }
  }

  fail(USAGE);
}

main(process.argv.slice(2));
