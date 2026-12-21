// Sandbox entrypoint for predicted-crypto-race-02 (Node 22, standard library only).
//
// The make.fun grading sandbox has no network and no secrets, so this file does
// exactly one job: copy the signed PREDICTED.json receipt that sits next to this
// script into /output/PREDICTED.json, where the grader reads it. The live bot
// (node/bot.mjs) runs on the entrant's own machine during the race window.
//
// Paths are resolved relative to this script, never the caller's cwd, so the
// copier works when invoked from any directory. If /output is not writable
// (local test runs), it falls back to ./output under the current directory.
//
// Written in the JavaScript-compatible subset of TypeScript so it runs both
// with `node --experimental-strip-types main.ts` and plain Node 22+ type
// stripping, with no build step and no dependencies.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const source = join(scriptDir, 'PREDICTED.json');

if (!existsSync(source)) {
  console.error(`PREDICTED.json not found next to main.ts (looked in ${scriptDir})`);
  process.exit(1);
}

const candidates = ['/output', resolve(process.cwd(), 'output')];
let copiedTo = null;
let lastError = null;

for (const dir of candidates) {
  try {
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, 'PREDICTED.json');
    copyFileSync(source, dest);
    copiedTo = dest;
    break;
  } catch (err) {
    lastError = err;
  }
}

if (!copiedTo) {
  console.error(`Could not copy PREDICTED.json to /output or ./output: ${lastError?.message}`);
  process.exit(1);
}

console.log(`PREDICTED.json copied: ${source} -> ${copiedTo}`);
