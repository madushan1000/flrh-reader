// Copies the bergamot-translator WASM worker out of node_modules into
// public/bergamot so the static build can serve it from its own origin.
//
// The worker script resolves bergamot-translator-worker.wasm relative to its own
// URL, so all three files must sit together.

import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const require = createRequire(import.meta.url);

const files = [
  'translator-worker.js',
  'bergamot-translator-worker.js',
  'bergamot-translator-worker.wasm',
];

async function main() {
  const pkgDir = dirname(require.resolve('@browsermt/bergamot-translator/package.json'));
  const from = join(pkgDir, 'worker');
  const to = join(root, 'public', 'bergamot');
  await mkdir(to, { recursive: true });

  for (const name of files) {
    const source = join(from, name);
    const target = join(to, name);
    await copyFile(source, target);
  }

  const { version, license } = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
  await writeFile(
    join(to, 'LICENSE'),
    `@browsermt/bergamot-translator ${version}\n` +
      `License: ${license}\n` +
      `https://github.com/browsermt/bergamot-translator\n`,
    'utf8',
  );

  console.log(`synced bergamot-translator ${version} -> public/bergamot`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
