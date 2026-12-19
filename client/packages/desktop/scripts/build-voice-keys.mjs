#!/usr/bin/env node
// Compiles native/voice-keys.c to native/out/meza-voice-keys.exe, which
// electron-builder.yml puts next to the app's asar on Windows.
//
// Windows: MSVC (any Visual Studio or Build Tools with the C++ x64 tools).
// Elsewhere: MinGW-w64, to check that it compiles; releases use MSVC.

import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const native = path.resolve(import.meta.dirname, '../native');
const out = path.join(native, 'out');
const exe = path.join(out, 'meza-voice-keys.exe');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const run = (file, args, cwd = native) =>
  execFileSync(file, args, { cwd, stdio: 'inherit' });

if (process.platform === 'win32') {
  const vswhere = path.join(
    process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    'Microsoft Visual Studio\\Installer\\vswhere.exe',
  );
  const vs = execFileSync(vswhere, [
    '-latest',
    '-products',
    '*',
    '-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property',
    'installationPath',
  ])
    .toString()
    .trim();
  if (!vs) throw new Error('Visual Studio C++ x64 build tools not found');
  // A batch file, so that no path has to survive cmd's quoting rules.
  const batch = path.join(out, 'build.cmd');
  writeFileSync(
    batch,
    [
      '@echo off',
      `call "${vs}\\VC\\Auxiliary\\Build\\vcvars64.bat" >nul || exit /b 1`,
      'cd /d "%~dp0"',
      'rc /nologo /fo voice-keys.res ..\\voice-keys.rc || exit /b 1',
      // Static CRT: no Visual C++ runtime to install.
      'cl /nologo /std:c11 /utf-8 /W4 /O2 /GS /guard:cf /MT /Fe:meza-voice-keys.exe ' +
        '..\\voice-keys.c voice-keys.res user32.lib ' +
        '/link /SUBSYSTEM:WINDOWS /DYNAMICBASE /NXCOMPAT /guard:cf || exit /b 1',
      '',
    ].join('\r\n'),
  );
  run('cmd.exe', ['/d', '/c', 'build.cmd'], out);
} else {
  const prefix = 'x86_64-w64-mingw32-';
  const res = path.join(out, 'voice-keys.res.o');
  run(`${prefix}windres`, ['voice-keys.rc', res]);
  run(`${prefix}gcc`, [
    ...['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-s'],
    ...['-static', '-mwindows', '-o', exe, 'voice-keys.c', res, '-luser32'],
  ]);
}
console.log(`Built ${exe}`);
