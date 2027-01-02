// The repository's machine-checkable policies. Each check is
//   { id, title, paths, always?, run(ctx) → result }
// where result is pass(), fail(...lines) or notRun(reason). `paths` are the
// path prefixes whose change makes the pre-push hook run the check; `always`
// checks run on every push. ctx is built by createContext in check.mjs (from
// the working tree, or from a commit with --ref), and by the tests with
// fixture repositories.
//
// A check fails for anything an agent can fix and says how. NOT RUN is only
// for causes it can't, such as a missing Go toolchain.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ADVISORY,
  baseVersion,
  gitFreeEnv,
  majorOf,
  parseImporters,
  parseNpmrc,
  resolvedIsPrerelease,
  specifierIsPrerelease,
  vitePeerMajors,
} from './lib.mjs';

export const pass = (...details) => ({ status: 'pass', details });
export const fail = (...details) => ({ status: 'fail', details });
export const notRun = (...details) => ({ status: 'not-run', details });

const CLIENT_LOCK = 'client/pnpm-lock.yaml';
const SEED_LOCK = 'scripts/seed/pnpm-lock.yaml';
const NPMRCS = ['client/.npmrc', 'scripts/seed/.npmrc'];
const WORKSPACE_YAMLS = ['client/pnpm-workspace.yaml', 'scripts/seed/pnpm-workspace.yaml'];
const MIN_AGE_MINUTES = 7 * 24 * 60;
const DEP_GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function packageJsonPaths(ctx) {
  return ctx
    .listFiles()
    .filter((f) => /(^|\/)package\.json$/.test(f))
    .filter((f) => f.startsWith('client/') || f.startsWith('scripts/seed/'))
    .filter((f) => !f.includes('node_modules/'));
}

function readJson(ctx, rel) {
  const text = ctx.read(rel);
  return text == null ? null : JSON.parse(text);
}

function lockImporters(ctx, rel) {
  const text = ctx.read(rel);
  return text == null ? null : parseImporters(text);
}

// ─── protobuf / Connect versions ────────────────────────────────────────────

const protoConnect = {
  id: 'proto-connect-versions',
  title: '@bufbuild/protobuf, protoc-gen-es and Connect agree across client/ and scripts/seed',
  paths: [CLIENT_LOCK, SEED_LOCK, 'client/package.json', 'scripts/seed/package.json', 'client/packages/', 'client/gen/'],
  run(ctx) {
    const locks = {};
    for (const rel of [CLIENT_LOCK, SEED_LOCK]) {
      const imp = lockImporters(ctx, rel);
      if (!imp) return fail(`${rel} is missing.`);
      locks[rel] = imp;
    }
    const seen = { protobuf: new Map(), connect: new Map(), protocGenEs: new Map() };
    for (const [rel, importers] of Object.entries(locks)) {
      for (const [importer, deps] of Object.entries(importers)) {
        for (const [name, dep] of Object.entries(deps)) {
          if (!dep.version) continue;
          const where = `${rel} ${importer} ${name}`;
          const v = baseVersion(dep.version);
          if (name === '@bufbuild/protobuf') add(seen.protobuf, v, where);
          else if (name.startsWith('@connectrpc/')) add(seen.connect, v, where);
          else if (name === '@bufbuild/protoc-gen-es') add(seen.protocGenEs, v, where);
        }
      }
    }
    const problems = [];
    if (seen.protobuf.size === 0) problems.push('No importer resolves @bufbuild/protobuf; the check reads the wrong files.');
    if (seen.protobuf.size > 1) {
      problems.push('@bufbuild/protobuf resolves to more than one version:', ...list(seen.protobuf));
    }
    if (seen.connect.size > 1) {
      problems.push('@connectrpc/* packages resolve to more than one version:', ...list(seen.connect));
    }
    const [pb] = seen.protobuf.keys();
    for (const v of seen.protocGenEs.keys()) {
      if (seen.protobuf.size === 1 && v !== pb) {
        problems.push(`@bufbuild/protoc-gen-es is ${v} but @bufbuild/protobuf is ${pb}; they must be the same version.`);
      }
    }
    if (problems.length) {
      return fail(
        ...problems,
        'Fix: move these together in client/ and scripts/seed/ in one change (both lockfiles), then run `task gen`.',
        'Upgrading one side alone breaks the seed type check (scripts/seed/src/lib/rpc.ts) or the generated code.',
      );
    }
    return pass(`protobuf ${pb}${seen.connect.size ? `, connect ${[...seen.connect.keys()][0]}` : ''}`);

    function add(map, v, where) {
      if (!map.has(v)) map.set(v, []);
      map.get(v).push(where);
    }
    function list(map) {
      return [...map].map(([v, wh]) => `  ${v}: ${wh.join(', ')}`);
    }
  },
};

// ─── One copy of Radix's layer tracking ─────────────────────────────────────

// Each copy of these keeps its own module-level list of what is open. With two,
// menus, dialogs and popovers don't know about each other: closing a dialog
// opened from a menu leaves <body> with pointer-events: none.
const RADIX_SINGLETONS = ['@radix-ui/react-dismissable-layer', '@radix-ui/react-focus-scope'];

const radixSingletons = {
  id: 'radix-singletons',
  title: 'Radix menus, dialogs and popovers share one react-dismissable-layer and one react-focus-scope',
  paths: [CLIENT_LOCK],
  run(ctx) {
    const lock = ctx.read(CLIENT_LOCK);
    if (lock == null) return fail(`${CLIENT_LOCK} is missing.`);
    const found = RADIX_SINGLETONS.map((name) => {
      // Entries of `packages:` and `snapshots:`, such as '@radix-ui/x@1.2.5(react@19.3.1)':
      const entries = lock.matchAll(new RegExp(`^  '${name}@([^'(]+)`, 'gm'));
      return { name, versions: [...new Set([...entries].map((m) => m[1]))] };
    });
    const missing = found.filter((f) => f.versions.length === 0);
    if (missing.length) {
      return fail(`${CLIENT_LOCK} has no ${missing.map((f) => f.name).join(' or ')}; the check reads the wrong entries.`);
    }
    const split = found.filter((f) => f.versions.length > 1);
    if (split.length) {
      return fail(
        ...split.map((f) => `${f.name} resolves to more than one version: ${f.versions.join(', ')}.`),
        'Fix: bump every @radix-ui/* package in client/ together, to releases that depend on the same version.',
      );
    }
    return pass(found.map((f) => `${f.name.replace('@radix-ui/', '')} ${f.versions[0]}`).join(', '));
  },
};

// ─── Vite binding per importer ──────────────────────────────────────────────

// Landing runs Astro, which needs Vite 8. Everything else (root, core, ui,
// web, desktop's electron-vite, Vitest) is on Vite 6.
export const VITE_MAJOR = { 'packages/landing': 8 };
const VITE_DEFAULT_MAJOR = 6;
const VITE_REQUIRED = ['.', 'packages/web', 'packages/desktop', 'packages/landing'];

const viteBinding = {
  id: 'vite-binding',
  title: 'each client importer binds the Vite major it declares (landing 8, the rest 6)',
  paths: [CLIENT_LOCK, 'client/package.json', 'client/packages/'],
  run(ctx) {
    const importers = lockImporters(ctx, CLIENT_LOCK);
    if (!importers) return fail(`${CLIENT_LOCK} is missing.`);
    const problems = [];
    for (const required of VITE_REQUIRED) {
      if (!importers[required]?.vite) problems.push(`${required} no longer has a direct vite dependency.`);
    }
    let vitest = false;
    for (const [importer, deps] of Object.entries(importers)) {
      const want = VITE_MAJOR[importer] ?? VITE_DEFAULT_MAJOR;
      for (const [name, dep] of Object.entries(deps)) {
        if (!dep.version) continue;
        const majors = name === 'vite' ? [majorOf(baseVersion(dep.version))] : vitePeerMajors(dep.version);
        if (name === 'vitest' && majors.length) vitest = true;
        for (const got of majors) {
          if (got !== want) {
            problems.push(`${importer}: ${name} ${baseVersion(dep.version)} is bound to Vite ${got}; expected Vite ${want}.`);
          }
        }
      }
    }
    if (!vitest) problems.push('No importer binds vitest to a Vite peer; the check reads the wrong lockfile layout.');
    if (problems.length) {
      return fail(
        ...problems,
        'A full lock re-resolve can bind electron-vite or Vitest to landing\'s Vite 8, outside their ranges.',
        'Fix: pin the affected package\'s vite peer back (e.g. `pnpm install` after restoring the previous lock entries), not by moving everything to one Vite.',
      );
    }
    return pass();
  },
};

// ─── Platform floors ────────────────────────────────────────────────────────

// The oldest OS versions the apps support. Capacitor 7 is what keeps iOS 14
// and Android API 24 buildable, so its major is part of the floor. Electron
// isn't pinned here: its majors carry security fixes, and nothing in the repo
// states the macOS floor separately from Electron's own.
export const FLOORS = { ios: '14.0', android: 24, capacitor: 7 };
const WEB_VITE_CONFIG = 'client/packages/web/vite.config.ts';
const PBXPROJ = 'client/packages/mobile/ios/App/App.xcodeproj/project.pbxproj';
const ANDROID_VARS = 'client/packages/mobile/android/variables.gradle';

const platformFloors = {
  id: 'platform-floors',
  title: 'iOS 14 and Android API 24 floors: web build target, Xcode deployment target, minSdkVersion, Capacitor 7',
  paths: ['client/package.json', 'client/packages/', CLIENT_LOCK],
  run(ctx) {
    const problems = [];

    // The web bundle is also the mobile app; its target keeps iOS 14.
    const vite = ctx.read(WEB_VITE_CONFIG);
    const target = vite && /build:\s*\{[\s\S]*?target:\s*\[([\s\S]*?)\]/.exec(vite);
    if (!target) {
      problems.push(`${WEB_VITE_CONFIG}: no build.target array found.`);
    } else {
      const entries = [...target[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const want of ['safari14', 'ios14']) {
        if (!entries.includes(want)) problems.push(`${WEB_VITE_CONFIG}: build.target lacks '${want}'.`);
      }
      for (const e of entries) {
        if (/^(safari|ios)\d+/.test(e) && !['safari14', 'ios14'].includes(e)) {
          problems.push(`${WEB_VITE_CONFIG}: build.target has '${e}'; the floor is safari14 / ios14.`);
        }
      }
    }

    const ios = [...(ctx.read(PBXPROJ) ?? '').matchAll(/IPHONEOS_DEPLOYMENT_TARGET = "?([\d.]+)"?;/g)].map((m) => m[1]);
    if (ios.length === 0) problems.push(`${PBXPROJ}: no IPHONEOS_DEPLOYMENT_TARGET.`);
    for (const v of ios) {
      if (v !== FLOORS.ios) problems.push(`${PBXPROJ}: IPHONEOS_DEPLOYMENT_TARGET = ${v}; the floor is ${FLOORS.ios}.`);
    }

    const minSdk = /minSdkVersion\s*=\s*(\d+)/.exec(ctx.read(ANDROID_VARS) ?? '');
    if (!minSdk) problems.push(`${ANDROID_VARS}: no minSdkVersion.`);
    else if (Number(minSdk[1]) !== FLOORS.android) {
      problems.push(`${ANDROID_VARS}: minSdkVersion = ${minSdk[1]}; the floor is ${FLOORS.android}.`);
    }

    // Capacitor and its plugins, declared and resolved.
    const importers = lockImporters(ctx, CLIENT_LOCK) ?? {};
    let sawCapacitor = false;
    for (const rel of packageJsonPaths(ctx)) {
      const pkg = readJson(ctx, rel);
      const importer = rel.startsWith('client/') ? rel.slice('client/'.length).replace(/\/?package\.json$/, '') || '.' : null;
      for (const group of DEP_GROUPS) {
        for (const [name, spec] of Object.entries(pkg?.[group] ?? {})) {
          if (!name.startsWith('@capacitor/') && !name.startsWith('@capawesome/')) continue;
          sawCapacitor = true;
          if (majorOf(spec) !== FLOORS.capacitor) problems.push(`${rel}: ${name} "${spec}" is not major ${FLOORS.capacitor}.`);
          const resolved = importer !== null ? importers[importer]?.[name]?.version : null;
          if (resolved && majorOf(baseVersion(resolved)) !== FLOORS.capacitor) {
            problems.push(`${CLIENT_LOCK} ${importer}: ${name} resolves to ${baseVersion(resolved)}, not major ${FLOORS.capacitor}.`);
          }
        }
      }
    }
    if (!sawCapacitor) problems.push('No package.json declares @capacitor/*; the check reads the wrong files.');

    if (problems.length) {
      return fail(
        ...problems,
        'Fix: put these back. The floors are deliberate (iOS 14, Android API 24, which Capacitor 7 supports); raising one is a decision for its own PR, made by changing FLOORS in scripts/policy/checks.mjs.',
      );
    }
    return pass();
  },
};

// ─── Release-age guards ─────────────────────────────────────────────────────

const releaseAgeGuards = {
  id: 'release-age-guards',
  title: 'pnpm minimum-release-age is at least 7 days, and each exclusion cites an advisory',
  paths: [...NPMRCS, ...WORKSPACE_YAMLS, 'client/package.json', 'scripts/seed/package.json'],
  run(ctx) {
    const problems = [];
    for (const rel of NPMRCS) {
      const text = ctx.read(rel);
      if (text == null) {
        problems.push(`${rel} is missing.`);
        continue;
      }
      const entries = parseNpmrc(text);
      const ages = entries.filter((e) => e.key === 'minimum-release-age');
      if (ages.length === 0) problems.push(`${rel}: minimum-release-age is not set.`);
      for (const e of ages) {
        if (!/^\d+$/.test(e.value) || Number(e.value) < MIN_AGE_MINUTES) {
          problems.push(`${rel}:${e.line}: minimum-release-age=${e.value}; it must be at least ${MIN_AGE_MINUTES} (7 days).`);
        }
      }
      for (const e of entries.filter((x) => x.key.startsWith('minimum-release-age-exclude'))) {
        if (!e.comments.some((c) => ADVISORY.test(c))) {
          problems.push(
            `${rel}:${e.line}: ${e.key}=${e.value} has no advisory. Put a comment directly above it naming the GHSA/CVE it fixes.`,
          );
        }
      }
    }
    // pnpm also reads these settings from pnpm-workspace.yaml and package.json.
    for (const rel of WORKSPACE_YAMLS) {
      const text = ctx.read(rel);
      if (text && /^\s*minimumReleaseAge(Exclude)?\s*:/m.test(text)) {
        problems.push(`${rel}: sets minimumReleaseAge*; keep release-age settings in .npmrc, where this check reads them.`);
      }
    }
    for (const rel of ['client/package.json', 'scripts/seed/package.json']) {
      const pnpm = readJson(ctx, rel)?.pnpm ?? {};
      for (const k of Object.keys(pnpm)) {
        if (/^minimumReleaseAge/.test(k)) problems.push(`${rel}: pnpm.${k} is set; keep release-age settings in .npmrc.`);
      }
    }
    if (problems.length) {
      return fail(
        ...problems,
        'New versions must be at least 7 days old. A security fix may be excluded, one package per line, with its advisory in a comment above; never lower the age.',
      );
    }
    return pass();
  },
};

// ─── Stable direct dependencies ─────────────────────────────────────────────

const stableDirectDeps = {
  id: 'stable-direct-deps',
  title: 'no direct dependency is a prerelease (declared or resolved)',
  paths: ['client/package.json', 'client/packages/', 'client/gen/', 'client/e2e/', CLIENT_LOCK, 'scripts/seed/package.json', SEED_LOCK],
  run(ctx) {
    const problems = [];
    for (const rel of packageJsonPaths(ctx)) {
      const pkg = readJson(ctx, rel);
      for (const group of DEP_GROUPS) {
        for (const [name, spec] of Object.entries(pkg?.[group] ?? {})) {
          if (specifierIsPrerelease(spec)) problems.push(`${rel}: ${group}.${name} is "${spec}", a prerelease.`);
        }
      }
    }
    for (const rel of [CLIENT_LOCK, SEED_LOCK]) {
      for (const [importer, deps] of Object.entries(lockImporters(ctx, rel) ?? {})) {
        for (const [name, dep] of Object.entries(deps)) {
          if (dep.version && resolvedIsPrerelease(dep.version)) {
            problems.push(`${rel} ${importer}: ${name} resolves to ${baseVersion(dep.version)}, a prerelease.`);
          }
        }
      }
    }
    if (problems.length) return fail(...problems, 'Direct dependencies must be stable releases.');
    return pass();
  },
};

// ─── Vitest stays in node ───────────────────────────────────────────────────

const DOM_PACKAGES = /^(jsdom|happy-dom|@happy-dom\/.*|@testing-library\/.*|@vitest\/browser.*)$/;

const vitestNodeOnly = {
  id: 'vitest-node-only',
  title: 'client tests run in node: no DOM environment or Testing Library',
  paths: ['client/'],
  run(ctx) {
    const problems = [];
    for (const rel of packageJsonPaths(ctx)) {
      const pkg = readJson(ctx, rel);
      for (const group of DEP_GROUPS) {
        for (const name of Object.keys(pkg?.[group] ?? {})) {
          if (DOM_PACKAGES.test(name)) problems.push(`${rel}: ${group}.${name}.`);
        }
      }
    }
    const files = ctx.listFiles().filter((f) => f.startsWith('client/') && /\.(m?[jt]sx?)$/.test(f));
    const isConfig = (rel) => /(^|\/)vite(st)?\.config\.[mc]?[jt]s$|(^|\/)vitest\.workspace\.[mc]?[jt]s$/.test(rel);
    const isTest = (rel) => /\.(test|spec)\.[mc]?[jt]sx?$/.test(rel) && !rel.startsWith('client/e2e/');
    const wanted = files.filter((rel) => isConfig(rel) || isTest(rel));
    const texts = ctx.readMany(wanted);
    for (const [i, rel] of wanted.entries()) {
      const text = texts[i] ?? '';
      if (isConfig(rel)) {
        for (const m of text.matchAll(/environment\s*:\s*['"]([^'"]+)['"]/g)) {
          if (m[1] !== 'node') problems.push(`${rel}: test environment '${m[1]}'.`);
        }
        if (/browser\s*:\s*\{[^}]*enabled\s*:\s*true/.test(text)) problems.push(`${rel}: Vitest browser mode.`);
      }
      for (const m of text.matchAll(/@vitest-environment\s+(\S+)/g)) {
        if (m[1] !== 'node') problems.push(`${rel}: @vitest-environment ${m[1]}.`);
      }
    }
    if (problems.length) {
      return fail(
        ...problems,
        'Client tests run in node only; test pure functions rather than components. Adding a DOM environment is a deliberate scope decision: change this check in its own PR.',
      );
    }
    return pass();
  },
};

// ─── Tracked files ──────────────────────────────────────────────────────────

const SECRET_FILE = [
  /(^|\/)\.env(\.[^/]*)?$/,
  /\.(pem|key|p12|pfx|jks|keystore|p8|mobileprovision|ppk)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)(google-services\.json|GoogleService-Info\.plist|\.netrc|\.pgpass|credentials\.json|service-account[^/]*\.json)$/,
];
const SECRET_OK = /\.(example|sample|template)$/;

const trackedFiles = {
  id: 'tracked-files',
  title: 'no local working files (.pi/, tmp/) or credentials are tracked',
  paths: [],
  always: true,
  run(ctx) {
    const problems = [];
    for (const f of ctx.listFiles()) {
      if (/(^|\/)\.pi\//.test(f) || f.startsWith('tmp/')) {
        problems.push(`${f}: local working area (.pi/ and tmp/ hold plans, reviews and scratch output).`);
      } else if (SECRET_FILE.some((re) => re.test(f)) && !SECRET_OK.test(f)) {
        problems.push(`${f}: looks like a credential or environment file.`);
      } else if (/(^|\/)\.npmrc$/.test(f) && /_auth(Token)?\s*=|_password\s*=/.test(ctx.read(f) ?? '')) {
        problems.push(`${f}: contains a registry credential.`);
      }
    }
    if (problems.length) {
      return fail(...problems, 'Fix: `git rm --cached <file>` (and rotate any credential that was pushed). Reports and plans go in the PR description.');
    }
    return pass();
  },
};

// ─── Go version ─────────────────────────────────────────────────────────────

const goVersion = {
  id: 'go-version',
  title: "Dockerfiles and tools/go.mod build with server/go.mod's Go",
  paths: ['server/go.mod', 'tools/go.mod', 'deploy/docker/'],
  run(ctx) {
    const goDirective = (rel) => /^go\s+(\S+)/m.exec(ctx.read(rel) ?? '')?.[1] ?? null;
    const want = goDirective('server/go.mod');
    if (!want) return fail('server/go.mod has no go directive.');
    const problems = [];
    const tools = goDirective('tools/go.mod');
    if (tools !== want) problems.push(`tools/go.mod: go ${tools}, want ${want} (server/go.mod).`);
    let found = 0;
    for (const rel of ctx.listFiles().filter((f) => /^deploy\/docker\/Dockerfile[^/]*$/.test(f))) {
      (ctx.read(rel) ?? '').split('\n').forEach((line, i) => {
        // FROM [--platform=...] golang:<tag>[@sha256:...] [AS name]
        const m = /^FROM\s.*golang:([^@\s]+)/.exec(line);
        if (!m) return;
        found++;
        if (m[1].split('-')[0] !== want) problems.push(`${rel}:${i + 1}: golang:${m[1]}, want golang:${want}-* (server/go.mod).`);
      });
    }
    if (found === 0) problems.push('No golang images found in deploy/docker/Dockerfile*.');
    if (problems.length) return fail(...problems, `Fix: build with Go ${want} everywhere, or change server/go.mod.`);
    return pass(`Go ${want} in server/go.mod, tools/go.mod and ${found} Dockerfile stage(s)`);
  },
};

// ─── gofmt ──────────────────────────────────────────────────────────────────

const GO_MODULES = ['server', 'tools'];
const NO_GO = 'go is not on PATH; install the Go version in server/go.mod.';

const goFormat = {
  id: 'gofmt',
  title: 'Go code in server/ and tools/ is gofmt-formatted',
  paths: GO_MODULES.map((m) => `${m}/`),
  run(ctx) {
    if (!ctx.hasCommand('go')) return notRun(NO_GO);
    const files = ctx.listSource(GO_MODULES).filter((f) => f.endsWith('.go'));
    if (files.length === 0) return fail('No .go files under server/ or tools/; the check reads the wrong files.');
    // The working tree is formatted in place; a commit is exported first.
    const tmp = ctx.ref ? mkdtempSync(join(tmpdir(), 'policy-gofmt-')) : null;
    try {
      if (tmp) ctx.exportTree([...files, 'server/go.mod'], tmp);
      const dir = tmp ?? ctx.root;
      // `go env GOROOT` inside server/ follows go.mod's toolchain; a bare
      // gofmt on PATH may be an older Go that formats differently.
      const goroot = spawnSync('go', ['env', 'GOROOT'], { cwd: join(dir, 'server'), encoding: 'utf8' });
      if (goroot.status !== 0) return notRun(`go env GOROOT failed: ${(goroot.stderr ?? '').trim()}`);
      const r = spawnSync(join(goroot.stdout.trim(), 'bin', 'gofmt'), ['-l', ...files], { cwd: dir, encoding: 'utf8' });
      if (r.status !== 0) return fail('gofmt failed:', ...`${r.stderr ?? ''}${r.error?.message ?? ''}`.trim().split('\n'));
      const drift = r.stdout.trim().split('\n').filter(Boolean);
      if (drift.length) {
        return fail(
          'Not gofmt-formatted:',
          ...drift.map((f) => `  ${f}`),
          'Fix: (cd server && "$(go env GOROOT)/bin/gofmt" -w . ../tools), and commit the result.',
        );
      }
      return pass(`${files.length} files`);
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  },
};

// ─── Shell pitfalls ─────────────────────────────────────────────────────────

const shellFiles = (ctx) =>
  ctx.listSource().filter((f) => (f.endsWith('.sh') || f.startsWith('.githooks/')) && !/(^|\/)(Pods|node_modules)\//.test(f));

/** Script lines with comments blanked, so line numbers still match. */
const codeLines = (text) => text.split('\n').map((l) => l.replace(/(^|\s)#.*$/, ''));

/**
 * Lines of a `set -u` script that expand an array assigned =() without the
 * ${x[@]+...} guard. macOS ships Bash 3.2, which treats "${x[@]}" of an empty
 * array as unbound under set -u (#604); Bash 4.4+ doesn't, so Linux and CI
 * never notice. Deliberately simple: it ignores control flow, so an expansion
 * only reached once the array is non-empty is flagged too (the guard is free),
 * and arrays filled by read -a, mapfile or $(...) are not tracked.
 */
export function bareEmptyArrayExpansions(text) {
  const lines = codeLines(text);
  if (!lines.some((l) => /^\s*set\s+(-[a-zA-Z]*u|-o\s+nounset)/.test(l))) return [];
  const empty = new Set();
  for (const l of lines) for (const m of l.matchAll(/(?<![\w$])([A-Za-z_]\w*)=\(\s*\)/g)) empty.add(m[1]);
  const found = [];
  lines.forEach((l, i) => {
    for (const m of l.matchAll(/\$\{([A-Za-z_]\w*)\[([@*])\]\}/g)) {
      const [, name, sub] = m;
      if (!empty.has(name)) continue;
      // Guarded: ${x[@]+"${x[@]}"} (or :+, or [*]).
      if (new RegExp(`\\$\\{${name}\\[[@*]\\]:?\\+"?$`).test(l.slice(0, m.index))) continue;
      found.push({ line: i + 1, name, sub });
    }
  });
  return found;
}

/**
 * Lines of a pipefail script that pipe a command into grep -q. grep exits at
 * the first match; a writer still writing then dies of SIGPIPE, and pipefail
 * turns the match into a failure. echo and printf write once, before grep can
 * match, so they are left alone. A sourced library (stack-lib.sh) inherits
 * pipefail from its caller but doesn't set it, so it isn't checked.
 */
export function grepQuietPipes(text) {
  const lines = codeLines(text);
  if (!lines.some((l) => /^\s*set\s+-[a-zA-Z]*o\s+pipefail/.test(l))) return [];
  const found = [];
  lines.forEach((l, i) => {
    for (const m of l.matchAll(/([^|;&(`]*)(?<!\|)\|(?!\|)\s*grep\s+(?:[^|;&]*\s)?(?:-[a-zA-Z]*q[a-zA-Z]*|--quiet|--silent)\b/g)) {
      if (/^\s*(?:if\s+|!\s+|then\s+|do\s+)*(echo|printf)\b/.test(m[1])) continue;
      found.push({ line: i + 1 });
    }
  });
  return found;
}

const shellPitfalls = {
  id: 'shell-pitfalls',
  title: 'shell scripts: arrays assigned =() expand as ${x[@]+"${x[@]}"} under set -u; no `cmd | grep -q` under pipefail',
  paths: [],
  always: true,
  run(ctx) {
    const files = shellFiles(ctx);
    const arrays = [];
    const pipes = [];
    ctx.readMany(files).forEach((text, i) => {
      for (const { line, name, sub } of bareEmptyArrayExpansions(text ?? '')) {
        arrays.push(`${files[i]}:${line}: \${${name}[${sub}]} of ${name}=(), unbound when empty on macOS's Bash 3.2.`);
      }
      for (const { line } of grepQuietPipes(text ?? '')) {
        pipes.push(`${files[i]}:${line}: a pipe into grep -q under pipefail fails when the writer gets SIGPIPE.`);
      }
    });
    const problems = [];
    if (arrays.length) {
      problems.push(...arrays, 'Fix: write ${x[@]+"${x[@]}"} (or ${x[*]+"${x[*]}"}), which expands to nothing for an empty array.');
    }
    if (pipes.length) {
      problems.push(...pipes, 'Fix: capture the output first, e.g. out="$(cmd)"; [[ -n "$out" ]], or grep -q ... <<<"$out".');
    }
    return problems.length ? fail(...problems) : pass(`${files.length} scripts`);
  },
};

// ─── Generated code ─────────────────────────────────────────────────────────

export const GENERATED = ['server/gen', 'client/gen', 'client/packages/core/src/store/permissions.gen.ts'];
// What scripts/gen.sh reads and writes: protos, the server module (its Go
// plugins and the permissions generator) and the generated trees.
const GEN_INPUTS = ['proto', 'scripts/gen.sh', 'server', 'client/gen', 'client/packages/core/src/store/permissions.gen.ts'];

const codegen = {
  id: 'codegen',
  title: '`task gen` output matches what is committed (server/gen, client/gen, permissions.gen.ts)',
  paths: [
    'proto/',
    'scripts/gen.sh',
    'server/gen/',
    'client/gen/',
    'client/packages/core/src/store/permissions.gen.ts',
    'server/internal/permissions/',
    'server/go.mod',
    'client/package.json',
    CLIENT_LOCK,
  ],
  run(ctx) {
    for (const bin of ['buf', 'protoc-gen-es']) {
      if (!ctx.existsOnDisk(`client/node_modules/.bin/${bin}`)) {
        return fail(`client/node_modules/.bin/${bin} is missing. Fix: (cd client && pnpm install --frozen-lockfile)`);
      }
    }
    if (!ctx.hasCommand('go')) return notRun(NO_GO);

    // Generate in a throwaway copy of the sources (the pushed commit's, or the
    // working tree's), never in the working tree: gen.sh empties the output
    // trees first, and a failed run would leave them deleted.
    const tmp = mkdtempSync(join(tmpdir(), 'policy-codegen-'));
    try {
      ctx.exportTree(GEN_INPUTS, tmp);
      mkdirSync(join(tmp, 'client'), { recursive: true });
      symlinkSync(join(ctx.root, 'client', 'node_modules'), join(tmp, 'client', 'node_modules'));
      const env = {
        ...gitFreeEnv(),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'policy',
        GIT_AUTHOR_EMAIL: 'policy@localhost',
        GIT_COMMITTER_NAME: 'policy',
        GIT_COMMITTER_EMAIL: 'policy@localhost',
      };
      const sh = (cmd, args) => {
        const r = spawnSync(cmd, args, { cwd: tmp, env, encoding: 'utf8', maxBuffer: 64 << 20 });
        return { code: r.status ?? 1, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}` };
      };
      for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '--no-verify', '-m', 'sources']]) {
        if (args[0] === 'add') writeFileSync(join(tmp, '.git', 'info', 'exclude'), 'client/node_modules\n');
        const r = sh('git', args);
        if (r.code !== 0) return fail(`Setting up the scratch copy failed (git ${args[0]}):`, ...r.output.trim().split('\n'));
      }
      const r = sh('bash', ['scripts/gen.sh']);
      if (r.code !== 0) {
        return fail(
          'scripts/gen.sh failed (in a scratch copy; your working tree is untouched):',
          ...r.output.trim().split('\n'),
          'Fix: make `task gen` succeed, then commit what it writes.',
        );
      }
      const changed = sh('git', ['status', '--porcelain', '--untracked-files=all', '--', ...GENERATED]).output.trimEnd();
      if (changed) {
        return fail(
          'Generated code is out of date:',
          ...changed.split('\n').map((l) => `  ${l}`),
          'Fix: run `task gen` and commit the result. Never hand-edit server/gen, client/gen or permissions.gen.ts; change proto/ or server/internal/permissions instead.',
        );
      }
      return pass();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
};

export const CHECKS = [
  codegen,
  trackedFiles,
  releaseAgeGuards,
  protoConnect,
  radixSingletons,
  platformFloors,
  goVersion,
  vitestNodeOnly,
  stableDirectDeps,
  viteBinding,
  goFormat,
  shellPitfalls,
];
