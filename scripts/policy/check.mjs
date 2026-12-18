#!/usr/bin/env node
// Repository policy checks: the rules a machine can verify, in one place.
// Run by `task check:policy`, by .githooks/pre-push (scoped to what the push
// changed) and by CI, which passes --strict.
//
//   node scripts/policy/check.mjs [--only a,b] [--skip a,b] [--changed FILE]
//                                 [--base REF] [--strict] [--list]
//
// --changed FILE  newline-separated paths; checks none of them touch are skipped
// --base REF      what "added" and "removed" are measured against
//                 (default: merge-base of HEAD and origin/main)
// --strict        a check that could not run fails the run (CI)
//
// Each check prints PASS, FAIL, NOT RUN (it could not reach a verdict, e.g.
// offline) or SKIP (not affected by the change). Exit 1 on any FAIL, or on
// NOT RUN with --strict.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECKS } from './checks.mjs';

/**
 * The environment without GIT_* variables. Git hooks export GIT_DIR and
 * GIT_INDEX_FILE, which would point every git command at the repository being
 * pushed rather than at `root`; each command here finds its repo from its cwd.
 */
export function gitFreeEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
}

export function createContext(root, { base, fetchImpl = globalThis.fetch, now = new Date() } = {}) {
  const env = gitFreeEnv();
  const git = (args) =>
    execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  const tryGit = (args) => {
    try {
      return git(args).trim();
    } catch {
      return null;
    }
  };
  const mainRef = tryGit(['rev-parse', '--verify', '-q', 'refs/remotes/origin/main']) ? 'origin/main' : null;
  let baseSha = null;
  if (base) baseSha = tryGit(['rev-parse', '--verify', '-q', `${base}^{commit}`]);
  else if (mainRef) baseSha = tryGit(['merge-base', 'HEAD', mainRef]);
  if (base && !baseSha) throw new Error(`--base ${base}: not a commit`);

  let files = null;
  return {
    root,
    base: baseSha,
    mainRef,
    now,
    goProxy: 'https://proxy.golang.org',
    fetch: (url) => fetchImpl(url, { signal: AbortSignal.timeout(10_000) }),
    git,
    read(rel) {
      const p = join(root, rel);
      return existsSync(p) ? readFileSync(p, 'utf8') : null;
    },
    readBase(rel) {
      if (!baseSha) return null;
      return tryGit(['cat-file', '-e', `${baseSha}:${rel}`]) === null ? null : git(['show', `${baseSha}:${rel}`]);
    },
    exists: (rel) => existsSync(join(root, rel)),
    listFiles() {
      files ??= git(['ls-files', '-z']).split('\0').filter(Boolean);
      return files;
    },
    isAncestor: (a, b) => tryGit(['merge-base', '--is-ancestor', a, b]) !== null,
    hasCommand: (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0,
    run(cmd, args) {
      const r = spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', maxBuffer: 64 << 20 });
      return { code: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}` };
    },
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

Each check prints PASS, FAIL, NOT RUN (no verdict, e.g. offline) or SKIP (not
affected by the change). Exit 1 on any FAIL, or on NOT RUN with --strict.

Options:
  --list            name every check and the rule it enforces
  --only a,b        run only these checks
  --skip a,b        run all but these
  --changed FILE    newline-separated paths; checks none of them touch are skipped
  --base REF        compare "added" and "removed" against REF
                    (default: merge-base of HEAD and origin/main)
  --strict          a check that could not run fails the run (CI)
  --help            this text

Tests: node --test scripts/policy/policy.test.mjs   (task test:policy)
Checks live in scripts/policy/checks.mjs; change a rule there, with a test.`;

function parseArgs(argv) {
  const opts = { only: null, skip: [], changed: null, base: null, strict: false, list: false, help: false };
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
    else if (a === '--base') opts.base = val();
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
  const ctx = createContext(root, { base: opts.base });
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
  console.log(`Policy checks (base: ${ctx.base ? ctx.base.slice(0, 10) : 'none'})`);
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
