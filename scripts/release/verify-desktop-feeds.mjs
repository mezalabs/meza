#!/usr/bin/env node
// Checks the desktop update feeds against the files a release ships, so a
// release can't send installed apps to a file that is missing or differs.
//
//   scripts/release/verify-desktop-feeds.mjs <release-files-dir> <version>
//
// For latest.yml (Windows), latest-mac.yml and latest-linux.yml: the version
// is <version>; every file entry, and the legacy top-level path, names a file
// in the dir whose sha512 and size match; and each feed names what the app on
// that platform installs from (electron-updater picks by name).
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FEEDS = {
  'latest.yml': (v) => [`Meza-${v}-win-x64.exe`],
  'latest-mac.yml': (v) => [`Meza-${v}-mac-x64.zip`, `Meza-${v}-mac-arm64.zip`],
  'latest-linux.yml': (v) => [`Meza-${v}-linux-x86_64.AppImage`],
};

/**
 * Reads the subset of YAML electron-builder writes for a feed: top-level
 * scalars, and `files`, a list of flat maps.
 */
export function parseFeed(text) {
  const feed = { files: [] };
  let inFiles = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const item = /^\s+-\s+(\w+):\s*(.*)$/.exec(raw);
    const nested = /^\s+(\w+):\s*(.*)$/.exec(raw);
    const top = /^(\w+):\s*(.*)$/.exec(raw);
    if (inFiles && item) {
      feed.files.push({ [item[1]]: unquote(item[2]) });
    } else if (inFiles && nested && feed.files.length) {
      feed.files.at(-1)[nested[1]] = unquote(nested[2]);
    } else if (top) {
      inFiles = top[1] === 'files';
      if (!inFiles) feed[top[1]] = unquote(top[2]);
    } else {
      throw new Error(`unexpected line: ${raw}`);
    }
  }
  return feed;
}

function unquote(value) {
  return value.replace(/^(['"])(.*)\1$/, '$2');
}

function sha512(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('base64')))
      .on('error', reject);
  });
}

/** Returns a list of problems; empty when the feeds are good. */
export async function verifyFeeds(dir, version) {
  const problems = [];
  const hashes = new Map();
  const hashOf = (file) => {
    if (!hashes.has(file)) hashes.set(file, sha512(file));
    return hashes.get(file);
  };
  for (const [name, required] of Object.entries(FEEDS)) {
    const feedPath = path.join(dir, name);
    if (!existsSync(feedPath)) {
      problems.push(`${name}: missing`);
      continue;
    }
    let feed;
    try {
      feed = parseFeed(readFileSync(feedPath, 'utf8'));
    } catch (err) {
      problems.push(`${name}: ${err.message}`);
      continue;
    }
    if (feed.version !== version) {
      problems.push(`${name}: version ${feed.version}, expected ${version}`);
    }
    if (!feed.files.length) problems.push(`${name}: no files`);
    const urls = feed.files.map((f) => f.url);
    for (const want of required(version)) {
      if (!urls.includes(want)) problems.push(`${name}: does not offer ${want}`);
    }
    const entries = [...feed.files];
    if (feed.path) entries.push({ url: feed.path, sha512: feed.sha512, legacy: true });
    for (const entry of entries) {
      const where = `${name}: ${entry.url}${entry.legacy ? ' (path)' : ''}`;
      if (!entry.url || path.basename(entry.url) !== entry.url || /\s/.test(entry.url)) {
        problems.push(`${where}: not a plain file name`);
        continue;
      }
      const file = path.join(dir, entry.url);
      if (!existsSync(file)) {
        problems.push(`${where}: no such release file`);
        continue;
      }
      const { size } = statSync(file);
      if (!entry.legacy && Number(entry.size) !== size) {
        problems.push(`${where}: size ${entry.size}, file is ${size}`);
      }
      if (entry.sha512 !== (await hashOf(file))) {
        problems.push(`${where}: sha512 does not match the file`);
      }
    }
  }
  return problems;
}

// Compared as URLs, so a path with spaces, a symlink or Windows still runs it.
if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [dir, version] = process.argv.slice(2);
  if (!version) {
    console.error('usage: verify-desktop-feeds.mjs <release-files-dir> <version>');
    process.exit(2);
  }
  const problems = await verifyFeeds(dir, version);
  for (const p of problems) console.log(`::error::${p}`);
  if (problems.length) process.exit(1);
  console.log(`Update feeds for ${version} match the release files`);
}
