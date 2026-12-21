#!/usr/bin/env node
// Compiles native/share-audio.c to native/out/meza-share-audio, which
// electron-builder.yml puts next to the app's asar on Linux.
//
//   build-share-audio.mjs              with this computer's gcc and headers
//   build-share-audio.mjs --sanitize   ASan + UBSan, to meza-share-audio-asan
//   build-share-audio.mjs --release    in Ubuntu 22.04 (Docker): glibc 2.35
//                                      and libpipewire 0.3.48, the oldest the
//                                      helper runs on; what releases ship
//
// Needs libpipewire-0.3 headers (libpipewire-0.3-dev, pipewire-devel).

import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const native = path.resolve(import.meta.dirname, '../native');
const out = path.join(native, 'out');
mkdirSync(out, { recursive: true });

const mode = process.argv[2] ?? '';
if (!['', '--sanitize', '--release'].includes(mode)) {
  throw new Error('usage: build-share-audio.mjs [--sanitize | --release]');
}

const WARNINGS = ['-std=c11', '-Wall', '-Wextra', '-Werror'];
const HARDENING = [
  '-O2',
  '-D_FORTIFY_SOURCE=2',
  '-fstack-protector-strong',
  '-fPIE',
  '-pie',
  '-Wl,-z,relro,-z,now',
];
const SANITIZE = [
  '-O1',
  '-g',
  '-fno-omit-frame-pointer',
  '-fsanitize=address,undefined',
  '-fno-sanitize-recover=undefined',
];

function gcc(flags, output, cwd = native) {
  const pkg = execFileSync(
    'pkg-config',
    ['--cflags', '--libs', 'libpipewire-0.3'],
    { cwd },
  )
    .toString()
    .trim()
    .split(/\s+/);
  execFileSync(
    'gcc',
    [...WARNINGS, ...flags, '-o', output, 'share-audio.c', ...pkg],
    { cwd, stdio: 'inherit' },
  );
}

if (mode === '--release') {
  // Run as the caller so the output isn't root's.
  const uid = `${process.getuid()}:${process.getgid()}`;
  const script = [
    'set -e',
    'export DEBIAN_FRONTEND=noninteractive',
    'apt-get update -qq',
    'apt-get install -y -qq --no-install-recommends gcc libc6-dev pkg-config libpipewire-0.3-dev >/dev/null',
    `gcc ${[...WARNINGS, ...HARDENING, '-s'].join(' ')} -o out/meza-share-audio share-audio.c $(pkg-config --cflags --libs libpipewire-0.3)`,
    `chown ${uid} out/meza-share-audio`,
  ].join('\n');
  execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '-v',
      `${native}:/src`,
      '-w',
      '/src',
      'ubuntu:22.04',
      'sh',
      '-c',
      script,
    ],
    { stdio: 'inherit' },
  );
} else if (mode === '--sanitize') {
  gcc(SANITIZE, path.join(out, 'meza-share-audio-asan'));
} else {
  gcc([...HARDENING, '-s'], path.join(out, 'meza-share-audio'));
}
