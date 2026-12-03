/**
 * Tells subscribers what changed. On a timer it lets time do its work on the board (pings, leases running out), then
 * reads the record on from where it stopped and announces every resource each new record touches. Reading the record,
 * not this process's own calls, means changes made by another process on the same board are announced too.
 */
import type { Board } from './board.ts';
import { resourcesFor } from './mcp.ts';

export const WATCH_INTERVAL_MS = 1_000;

export function watchBoard(
  board: Board,
  announce: (uri: string) => void,
  intervalMs = WATCH_INTERVAL_MS,
): { stop: () => void; step: () => void } {
  let cursor = board.cursor;
  const step = () => {
    board.tick();
    for (;;) {
      const records = board.recordsAfter(cursor, 500);
      if (records.length === 0) return;
      const uris = new Set(records.flatMap(resourcesFor));
      for (const uri of uris) announce(uri);
      cursor = records.at(-1)?.seq ?? cursor;
    }
  };
  const timer = setInterval(() => {
    try {
      step();
    } catch (error) {
      console.error(`board: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, intervalMs);
  return { stop: () => clearInterval(timer), step };
}
