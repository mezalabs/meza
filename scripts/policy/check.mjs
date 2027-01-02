#!/usr/bin/env node
// Repository policy checks: the rules a machine can verify, in one place.
// Run by `task check:policy` (on the working tree), by .githooks/pre-push (on
// each pushed commit, scoped to what it changed) and by CI. See --help.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKS } from './checks.mjs';
import { gitFreeEnv } from './lib.mjs';

export { gitFreeEnv };

/**
 * What the checks read. With `ref`, files come from that commit (the pre-push
 * hook passes each pushed commit, so uncommitted edits can't make a push pass
 * and `git push origin other-branch` checks that branch). Without it, from the
 * working tree, for `task check:policy` while you work.
 */
export function createContext(root, { ref = null } = {}) {
  const env = gitFreeEnv();
  const git = (args, opts = {}) =>
    execFileSync('git', args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20, ...opts });
  let sha = null;
  if (ref) {
    try {
      sha = git(['rev-parse', '--verify', '-q', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
    } catch {
      throw new Error(`--ref ${ref}: not a commit`);
    }
  }
  let files = null;
  let fileSet = null;
  // One ls-tree answers "is this file in the commit" for every path.
  const inCommit = (rel) => (fileSet ??= new Set(listFiles())).has(rel);
  const listFiles = () => {
    files ??= git(sha ? ['ls-tree', '-r', '-z', '--name-only', sha] : ['ls-files', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
    return files;
  };
  const inRef = (rel) => {
    try {
      git(['cat-file', '-e', `${sha}:${rel}`]);
      return true;
    } catch {
      return false;
    }
  };
  /** Working tree: tracked and untracked (not ignored) files under `paths` that exist on disk. */
  const listOnDisk = (paths) =>
    [...new Set(git(['ls-files', '-co', '--exclude-standard', '-z', '--', ...paths], { encoding: 'utf8' }).split('\0'))]
      .filter((rel) => rel && existsSync(join(root, rel)));
  const read = (rel) => {
    if (!sha) {
      const p = join(root, rel);
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    }
    return inCommit(rel) ? git(['cat-file', 'blob', `${sha}:${rel}`], { encoding: 'utf8' }) : null;
  };
  return {
    root,
    ref: sha,
    source: sha ? sha.slice(0, 10) : 'working tree',
    read,
    /**
     * read() for many paths at once. From a commit, one `git cat-file --batch`
     * serves them all: a process per file made a check over every client test
     * file take seconds.
     */
    readMany(rels) {
      if (!sha) return rels.map(read);
      const wanted = rels.filter(inCommit);
      const out = new Map();
      if (wanted.length) {
        const buf = git(['cat-file', '--batch'], {
          stdio: ['pipe', 'pipe', 'pipe'],
          input: wanted.map((rel) => `${sha}:${rel}\n`).join('') });
        let at = 0;
        for (const rel of wanted) {
          const eol = buf.indexOf(10, at);
          const size = Number(buf.toString('utf8', at, eol).split(' ')[2]);
          out.set(rel, buf.toString('utf8', eol + 1, eol + 1 + size));
          at = eol + 1 + size + 1;
        }
      }
      return rels.map((rel) => out.get(rel) ?? null);
    },
    listFiles,
    /**
     * The files a check should read, optionally only under `paths`: the
     * commit's, or from the working tree what is on disk, untracked included
     * and deleted files left out.
     */
    listSource: (paths = []) =>
      sha ? listFiles().filter((f) => paths.length === 0 || paths.some((p) => f.startsWith(`${p}/`))) : listOnDisk(paths),
    /** Write `paths` (files or directories) from the source into `dest`. */
    exportTree(paths, dest) {
      if (sha) {
        // The ls-tree Set answers for files at once; only directories need cat-file.
        const present = paths.filter((rel) => inCommit(rel) || inRef(rel));
        if (present.length === 0) return;
        const tar = git(['archive', '--format=tar', sha, '--', ...present]);
        execFileSync('tar', ['-x', '-C', dest], { input: tar, maxBuffer: 256 << 20 });
        return;
      }
      for (const rel of listOnDisk(paths)) {
        const src = join(root, rel);
        mkdirSync(dirname(join(dest, rel)), { recursive: true });
        cpSync(src, join(dest, rel), { dereference: false });
      }
    },
    /** For the local toolchain (node_modules), which is never part of a commit. */
    existsOnDisk: (rel) => existsSync(join(root, rel)),
    hasCommand: (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0,
  };
}

/** Does a changed path fall under one of a check's path prefixes? */
export function affects(check, changed) {
  if (check.always || changed === null) return true;
  return changed.some((f) => check.paths.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p || f.startsWith(`${p}/`))));
}

export async function runChecks(ctx, checks, { changed = null } = {}) {
  const results = [];
  for (const check of checks) {
    if (!affects(check, changed)) {
      results.push({ check, status: 'skip', details: ['no relevant changes'] });
      continue;
    }
    try {
      results.push({ check, ...(await check.run(ctx)) });
    } catch (err) {
      results.push({ check, status: 'fail', details: [`check crashed: ${err.stack ?? err}`] });
    }
  }
  return results;
}

const HELP = `Usage: node scripts/policy/check.mjs [options]   (or: task check:policy -- [options])

The repository's rules, as checks. The pre-push hook runs this script on every
push (each check only when the push touches its files) and CI runs it with
--strict, so a rule here never needs restating in prose. A failing check says
what is wrong and how to fix it.

Each check prints PASS, FAIL (with the fix), NOT RUN (a cause an agent can't
fix, such as no Go toolchain) or SKIP (not affected by the change). Exit 1 on
any FAIL, or on NOT RUN with --strict.

Options:
  --list            name every check and the rule it enforces
  --only a,b        run only these checks
  --skip a,b        run all but these
  --changed FILE    newline-separated paths; checks none of them touch are skipped
  --ref REF         check the files of commit REF instead of the working tree
                    (the pre-push hook passes each pushed commit)
  --strict          a check that could not run fails the run (CI)
  --help            this text

Tests: node --test scripts/policy/policy.test.mjs   (task test:policy)
Checks live in scripts/policy/checks.mjs; change a rule there, with a test.`;

function parseArgs(argv) {
  const opts = { only: null, skip: [], changed: null, ref: null, strict: false, list: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--only') opts.only = val().split(',').filter(Boolean);
    else if (a === '--skip') opts.skip.push(...val().split(',').filter(Boolean));
    else if (a === '--changed') opts.changed = val();
    else if (a === '--ref') opts.ref = val();
    else if (a === '--strict') opts.strict = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a} (see --help)`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  const ids = new Set(CHECKS.map((c) => c.id));
  for (const id of [...(opts.only ?? []), ...opts.skip]) {
    if (!ids.has(id)) throw new Error(`unknown check: ${id} (known: ${[...ids].join(', ')})`);
  }
  if (opts.list) {
    for (const c of CHECKS) console.log(`${c.id.padEnd(24)} ${c.title}`);
    return 0;
  }
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const ctx = createContext(root, { ref: opts.ref });
  const checks = CHECKS.filter((c) => (opts.only ? opts.only.includes(c.id) : true) && !opts.skip.includes(c.id));
  const changed = opts.changed === null ? null : readFileSync(opts.changed, 'utf8').split('\n').filter(Boolean);

  const tty = process.stdout.isTTY;
  const color = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
  const LABEL = {
    pass: color('32', 'PASS   '),
    fail: color('31', 'FAIL   '),
    'not-run': color('33', 'NOT RUN'),
    skip: color('2', 'SKIP   '),
  };
  console.log(`Policy checks (${ctx.source})`);
  const results = await runChecks(ctx, checks, { changed });
  for (const r of results) {
    const head = r.status === 'pass' || r.status === 'skip' ? r.check.id : `${r.check.id}: ${r.check.title}`;
    console.log(`  ${LABEL[r.status]}  ${head}`);
    const show = r.status === 'fail' || r.status === 'not-run' ? r.details : r.details.slice(0, 1);
    if (r.status !== 'skip') for (const d of show) console.log(`             ${d}`);
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(`${count('pass')} passed, ${count('fail')} failed, ${count('not-run')} not run, ${count('skip')} skipped`);
  if (count('fail') > 0) return 1;
  if (opts.strict && count('not-run') > 0) {
    console.log('--strict: a check that could not run is a failure.');
    return 1;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`policy check: ${err.message}`);
      process.exit(2);
    },
  );
}
