// Serves the built app (dist/) on the LAN so it can be opened from a phone or
// another machine. Usage:
//   npm run build && node scripts/serve.mjs [--port 8080] [--host 0.0.0.0]

import { networkInterfaces } from 'node:os';
import { createStaticServer, listen } from '../tests/server.mjs';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
};

const port = Number(arg('port', '8080'));
const host = arg('host', '0.0.0.0');

const server = createStaticServer({});
await listen(server, port, host);

const lan = Object.values(networkInterfaces())
  .flat()
  .filter((info) => info && info.family === 'IPv4' && !info.internal)
  .map((info) => info.address);

console.log(`serving ${process.cwd()}/dist`);
console.log(`  local   http://127.0.0.1:${port}/`);
for (const address of lan) console.log(`  network http://${address}:${port}/`);
if (lan.length === 0) console.log('  network (no non-loopback IPv4 address found)');
console.log('press Ctrl-C to stop');
