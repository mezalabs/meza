#!/usr/bin/env node
// Fails the desktop build when the main or preload bundle could fork-bomb or
// crash the packaged app. Runs after `electron-vite build` (see package.json).
//
// Desktop 0.4.1 shipped a main bundle with the `electron` npm package inlined.
// That package's index.js looks for node_modules/electron/path.txt and, when it
// is missing, runs `process.execPath install.js` with spawnSync. In the packaged
// app process.execPath is Meza itself, so every launch started another Meza,
// without end. The lockfile had bound electron-vite's `vite` peer to Vite 8,
// which electron-vite 5 does not support, and electron-vite's externals were
// lost. Both of those are checked here.

import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const errors = [];

// 1. electron-vite must run on a Vite major its peer range allows.
const electronViteDir = realpathSync(
  path.join(root, 'node_modules', 'electron-vite'),
);
const electronVitePkg = JSON.parse(
  readFileSync(path.join(electronViteDir, 'package.json'), 'utf8'),
);
const viteRange = electronVitePkg.peerDependencies?.vite ?? '';
const allowedMajors = new Set(
  [...viteRange.matchAll(/\^(\d+)\./g)].map((m) => Number(m[1])),
);
const viteVersion = JSON.parse(
  readFileSync(
    createRequire(path.join(electronViteDir, 'package.json')).resolve(
      'vite/package.json',
    ),
    'utf8',
  ),
).version;
const viteMajor = Number(viteVersion.split('.')[0]);
if (allowedMajors.size === 0) {
  errors.push(
    `could not read electron-vite ${electronVitePkg.version}'s vite peer range ("${viteRange}")`,
  );
} else if (!allowedMajors.has(viteMajor)) {
  errors.push(
    `electron-vite ${electronVitePkg.version} resolves vite ${viteVersion}, outside its peer range "${viteRange}". ` +
      'Check its snapshot in client/pnpm-lock.yaml: the `vite` dependency must match the version in its key.',
  );
}
// 2. No bundle may contain the electron npm package, and each must load the
// runtime `electron` module instead.
const forbidden = [
  { re: /downloadElectron/, what: 'downloadElectron (electron npm index.js)' },
  {
    re: /node_modules[\\/]electron[\\/]/,
    what: 'a node_modules/electron/ path',
  },
  { re: /path\.txt/, what: 'path.txt (electron npm index.js)' },
];
const loadsElectron = /from ["']electron["']|require\(["']electron["']\)/;

for (const dir of ['out/main', 'out/preload']) {
  const abs = path.join(root, dir);
  let files;
  try {
    files = readdirSync(abs, { recursive: true }).filter((f) =>
      /\.(c|m)?js$/.test(f),
    );
  } catch {
    errors.push(`${dir} is missing; run electron-vite build first`);
    continue;
  }
  if (files.length === 0) errors.push(`${dir} has no .js files`);
  for (const file of files) {
    const rel = path.join(dir, file);
    const code = readFileSync(path.join(abs, file), 'utf8');
    for (const { re, what } of forbidden) {
      if (re.test(code)) errors.push(`${rel} contains ${what}`);
    }
  }
  const entry = path.join(abs, 'index.js');
  if (
    files.includes('index.js') &&
    !loadsElectron.test(readFileSync(entry, 'utf8'))
  ) {
    errors.push(
      `${dir}/index.js does not import "electron" as an external module`,
    );
  }
}

if (errors.length > 0) {
  console.error('Desktop bundle check failed:');
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(
  `Desktop bundle check passed (electron-vite ${electronVitePkg.version} on vite ${viteVersion}; electron external in main and preload).`,
);
