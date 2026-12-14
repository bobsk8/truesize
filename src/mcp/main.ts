// Entry point of the TrueSize MCP server: `node out/mcp.js [--root <project>]`.
// The project defaults to the working directory, which is where agents start it.
import { serveStdio, TrueSizeServer } from './server';

const i = process.argv.indexOf('--root');
const root = i > 0 && process.argv[i + 1] ? process.argv[i + 1] : process.env.TRUESIZE_ROOT || process.cwd();
serveStdio(new TrueSizeServer({ root, cacheFile: process.env.TRUESIZE_CACHE || undefined, stateDir: process.env.TRUESIZE_STATE || undefined }));
process.stderr.write(`[truesize] MCP server ready for ${root}\n`);
