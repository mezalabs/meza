#!/usr/bin/env node
// Runs the packaged voice key helper the way the app does: it must register
// for raw input, answer, and exit by itself once stdin closes.
//
// Usage: scripts/smoke-voice-keys.mjs <meza-voice-keys.exe>

import { spawn } from 'node:child_process';

const exe = process.argv[2];
if (!exe) throw new Error('usage: smoke-voice-keys.mjs <meza-voice-keys.exe>');

const child = spawn(exe, { stdio: ['pipe', 'pipe', 'inherit'] });
const timer = setTimeout(() => {
  child.kill();
  fail('timed out');
}, 30_000);
let output = '';

function fail(why) {
  console.error(`Voice key helper: ${why}. Output: ${JSON.stringify(output)}`);
  process.exit(1);
}

child.on('error', (err) => fail(err.message));
child.stdout.on('data', (chunk) => {
  output += chunk;
  if (/^char 56 .*\n/m.test(output)) child.stdin.end();
});
child.on('exit', (code) => {
  clearTimeout(timer);
  // 8 is on every layout, but on some only with Shift.
  if (code !== 0) fail(`exited with ${code}`);
  if (!/^ready\r?\n(.*\n)*char 56 56 [01] 0\r?\n/.test(output)) {
    fail('unexpected answer');
  }
  console.log('Voice key helper: registered, answered and exited.');
});
child.stdin.write('watch 16 17 18 86\nchar 56\n');
