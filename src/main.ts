import { readListenConfig } from './config.ts';

const { host, port } = readListenConfig(process.env);
console.error(`board: nothing to serve yet (would listen on http://${host}:${port}/mcp)`);
