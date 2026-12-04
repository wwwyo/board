import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';

/**
 * The ui-sdk skill in .agents/skills is a copy of the one @ui-sdk/core ships, so it describes the version installed
 * here. When the package changes, copy the skill again.
 */
const vendored = new URL('../.agents/skills/ui-sdk/', import.meta.url).pathname;
const installed = new URL('../node_modules/@ui-sdk/core/skills/ui-sdk/', import.meta.url).pathname;

function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath.slice(root.length)}/${entry.name}`.replace(/^\//, ''))
    .sort();
}

describe('the ui-sdk skill', () => {
  test('matches the one the installed UI SDK ships', () => {
    const shipped = files(installed);
    expect(files(vendored).filter((file) => file !== 'LICENSE')).toEqual(shipped);
    for (const file of shipped) {
      expect(readFileSync(`${vendored}${file}`, 'utf8')).toBe(readFileSync(`${installed}${file}`, 'utf8'));
    }
  });
});
