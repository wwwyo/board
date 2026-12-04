/**
 * The board's page (src/ui/): one HTML file with its script and styles inside, built by Bun when it is first asked
 * for. The same file is served at / to a browser and as the board's MCP App to chats that show them.
 */
import { createHash } from 'node:crypto';

const ENTRY = new URL('./ui/index.html', import.meta.url).pathname;

export interface Page {
  html: string;
  /** Hashes of the page's inline scripts, for its Content-Security-Policy. */
  scriptHashes: string[];
}

let built: Promise<Page> | undefined;

/** The page, built once per process. */
export function loadPage(): Promise<Page> {
  built ??= buildPage().catch((error: unknown) => {
    built = undefined;
    throw error;
  });
  return built;
}

async function buildPage(): Promise<Page> {
  const result = await Bun.build({
    entrypoints: [ENTRY],
    target: 'browser',
    compile: true,
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const output = result.outputs.find((file) => file.path.endsWith('.html'));
  if (!result.success || !output) {
    throw new Error(`The board's page did not build: ${result.logs.map(String).join('\n')}`);
  }
  const html = await output.text();
  return { html, scriptHashes: inlineScripts(html).map(sha256) };
}

function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1] ?? '');
}

function sha256(text: string): string {
  return `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
}

/**
 * What the page may do in a browser: run its own scripts, talk to this board, and nothing else. It may not be put in
 * another page's frame.
 */
export function pagePolicy(page: Page): string {
  return [
    "default-src 'none'",
    `script-src ${page.scriptHashes.join(' ')}`,
    "style-src 'unsafe-inline'",
    'img-src data:',
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}
