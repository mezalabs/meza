#!/usr/bin/env node
// Writes release versions into the version files, exactly as Release Bump
// does. Release builds made ahead of time on main (prebuilds) run the same
// edits, so the tree they build hashes to the same content key as the
// release commit. Run from the repository root:
//   node scripts/release/bump-versions.mjs [--desktop X.Y.Z] [--mobile X.Y.Z] [--server X.Y.Z]
//   node scripts/release/bump-versions.mjs --next-patch desktop   (prints the version)
import { readFileSync, writeFileSync } from 'node:fs';

const DESKTOP = 'client/packages/desktop/package.json';
const MOBILE = 'client/packages/mobile/package.json';
const GRADLE = 'client/packages/mobile/android/app/build.gradle';
const PBXPROJ = 'client/packages/mobile/ios/App/App.xcodeproj/project.pbxproj';

const read = (path) => readFileSync(path, 'utf8');
const SEMVER = /^\d+\.\d+\.\d+$/;

function replace(path, pattern, value) {
  const text = read(path);
  const next = text.replace(pattern, value);
  if (next === text && !text.includes(value)) throw new Error(`${path}: ${pattern} not found`);
  writeFileSync(path, next);
}

// Edits only the top-level "version" line, so the rest of the file keeps its
// formatting.
function setPackageVersion(path, version) {
  const current = JSON.parse(read(path)).version;
  replace(path, `"version": "${current}"`, `"version": "${version}"`);
  if (JSON.parse(read(path)).version !== version) throw new Error(`${path}: version not updated`);
}

const args = process.argv.slice(2);
if (args[0] === '--next-patch') {
  const [major, minor, patch] = JSON.parse(read(args[1] === 'mobile' ? MOBILE : DESKTOP)).version.split('.').map(Number);
  console.log(`${major}.${minor}.${patch + 1}`);
  process.exit(0);
}
for (let i = 0; i < args.length; i += 2) {
  const [flag, version] = [args[i], args[i + 1]];
  if (!SEMVER.test(version ?? '')) throw new Error(`${flag}: expected X.Y.Z, got ${version}`);
  if (flag === '--desktop') {
    setPackageVersion(DESKTOP, version);
  } else if (flag === '--mobile') {
    setPackageVersion(MOBILE, version);
    replace(GRADLE, /versionName "[^"]*"/g, `versionName "${version}"`);
    replace(PBXPROJ, /MARKETING_VERSION = [^;]*/g, `MARKETING_VERSION = ${version}`);
  } else if (flag === '--server') {
    writeFileSync('server/VERSION', `${version}\n`);
  } else {
    throw new Error(`unknown flag ${flag}`);
  }
  console.log(`Bumped ${flag.slice(2)} to ${version}`);
}
