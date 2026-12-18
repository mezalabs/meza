// The repository's machine-checkable policies. Each check is
//   { id, title, paths, always?, network?, run(ctx) → result }
// where result is pass(), fail(...lines) or notRun(reason). `paths` are the
// path prefixes whose change makes the pre-push hook run the check; `always`
// checks run on every push. ctx is built by createContext in check.mjs, and by
// the tests with fixture files.

import {
  ADVISORY,
  baseVersion,
  compareSemver,
  goProxyEscape,
  isGoPseudoVersion,
  majorOf,
  parseDependabot,
  parseGoMod,
  parseImporters,
  parseNpmrc,
  parseSemver,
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
const DEPENDABOT = '.github/dependabot.yml';
const GO_MODS = ['server/go.mod', 'tools/go.mod'];
const MIN_AGE_DAYS = 7;
const MIN_AGE_MINUTES = MIN_AGE_DAYS * 24 * 60;
const DEP_GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function packageJsonPaths(ctx) {
  return ctx
    .listFiles()
    .filter((f) => /(^|\/)package\.json$/.test(f))
    .filter((f) => f.startsWith('client/') || f.startsWith('scripts/seed/'))
    .filter((f) => !f.includes('node_modules/'));
}

function readJson(ctx, rel, fromBase = false) {
  const text = fromBase ? ctx.readBase(rel) : ctx.read(rel);
  if (text == null) return null;
  return JSON.parse(text);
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

export const FLOORS = { electron: 45, capacitor: 7 };
const WEB_VITE_CONFIG = 'client/packages/web/vite.config.ts';

const platformFloors = {
  id: 'platform-floors',
  title: 'Electron 45, Capacitor 7, web build target Safari 14 / iOS 14, Dependabot ignores their majors',
  paths: ['client/package.json', 'client/packages/', CLIENT_LOCK, DEPENDABOT],
  run(ctx) {
    const problems = [];
    const importers = lockImporters(ctx, CLIENT_LOCK) ?? {};

    // Declared and resolved versions.
    let sawElectron = false;
    let sawCapacitor = false;
    for (const rel of packageJsonPaths(ctx)) {
      const pkg = readJson(ctx, rel);
      const importer = rel.startsWith('client/') ? rel.slice('client/'.length).replace(/\/?package\.json$/, '') || '.' : null;
      for (const group of DEP_GROUPS) {
        for (const [name, spec] of Object.entries(pkg?.[group] ?? {})) {
          const floor = floorFor(name);
          if (floor === null) continue;
          if (name === 'electron') sawElectron = true;
          else sawCapacitor = true;
          if (majorOf(spec) !== floor) {
            problems.push(`${rel}: ${name} "${spec}" is not major ${floor}.`);
          }
          const resolved = importer !== null ? importers[importer]?.[name]?.version : null;
          if (resolved && majorOf(baseVersion(resolved)) !== floor) {
            problems.push(`${CLIENT_LOCK} ${importer}: ${name} resolves to ${baseVersion(resolved)}, not major ${floor}.`);
          }
        }
      }
    }
    if (!sawElectron) problems.push('No package.json declares electron; the check reads the wrong files.');
    if (!sawCapacitor) problems.push('No package.json declares @capacitor/*; the check reads the wrong files.');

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

    // Dependabot must not propose the majors.
    const db = ctx.read(DEPENDABOT);
    const client = db && parseDependabot(db).find((e) => e.ecosystem === 'npm' && e.directory === '/client');
    if (!client) {
      problems.push(`${DEPENDABOT}: no npm entry for /client.`);
    } else {
      for (const name of ['@capacitor/*', '@capawesome/*', 'electron']) {
        const ig = client.ignores.find((i) => i.name === name);
        if (!ig?.updateTypes.includes('version-update:semver-major')) {
          problems.push(`${DEPENDABOT}: /client must ignore "${name}" semver-major updates.`);
        }
      }
    }

    if (problems.length) {
      return fail(
        ...problems,
        'These floors are deliberate: Capacitor 7 keeps iOS 14 and Android API 23, Electron 45 sets the oldest macOS (13).',
        'Raise one only in a PR of its own that updates this check (FLOORS in scripts/policy/checks.mjs) and says why.',
      );
    }
    return pass();

    function floorFor(name) {
      if (name === 'electron') return FLOORS.electron;
      if (name.startsWith('@capacitor/') || name.startsWith('@capawesome/')) return FLOORS.capacitor;
      return null;
    }
  },
};

// ─── Release-age guards ─────────────────────────────────────────────────────

const releaseAgeGuards = {
  id: 'release-age-guards',
  title: 'pnpm minimum-release-age ≥ 7 days, exclusions cite an advisory, Dependabot cooldown ≥ 7 days',
  paths: [...NPMRCS, ...WORKSPACE_YAMLS, DEPENDABOT, 'client/package.json', 'scripts/seed/package.json'],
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

    const db = ctx.read(DEPENDABOT);
    if (db == null) {
      problems.push(`${DEPENDABOT} is missing.`);
    } else {
      const entries = parseDependabot(db);
      if (entries.length === 0) problems.push(`${DEPENDABOT}: no update entries found.`);
      for (const e of entries) {
        const where = `${DEPENDABOT} ${e.ecosystem} ${e.directory ?? '(directories)'}`;
        if (!e.days.some((d) => d.key === 'default-days')) problems.push(`${where}: no cooldown.default-days.`);
        for (const d of e.days) {
          if (d.value < MIN_AGE_DAYS) problems.push(`${where}: cooldown ${d.key}: ${d.value}; it must be at least ${MIN_AGE_DAYS}.`);
        }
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

// ─── Go module age ──────────────────────────────────────────────────────────

const goModuleAge = {
  id: 'go-module-age',
  title: 'Go module versions added since the base are stable and at least 7 days old',
  paths: GO_MODS,
  network: true,
  async run(ctx) {
    if (!ctx.base) return notRun('No base commit to compare go.mod against (fetch origin main, or pass --base).');
    const added = [];
    for (const rel of GO_MODS) {
      const head = ctx.read(rel);
      if (head == null) continue;
      const before = new Set((parseGoMod(ctx.readBase(rel) ?? '')).map((r) => `${r.path}@${r.version}`));
      for (const r of parseGoMod(head)) {
        if (!before.has(`${r.path}@${r.version}`)) added.push({ ...r, file: rel });
      }
    }
    if (added.length === 0) return pass('no module versions added or changed');

    const problems = [];
    const notes = [];
    const pending = [];
    for (const r of added) {
      const where = `${r.file}:${r.line} ${r.path} ${r.version}`;
      const advisory = ADVISORY.exec(r.comment);
      if (advisory) {
        notes.push(`${where}: exempt as a security fix (${advisory[1]}).`);
        continue;
      }
      const pseudo = isGoPseudoVersion(r.version);
      const semver = parseSemver(r.version.replace(/\+incompatible$/, ''));
      if (pseudo && !r.indirect) {
        problems.push(`${where}: a direct requirement on a pseudo-version, not a release.`);
      } else if (!pseudo && semver?.pre) {
        problems.push(`${where}: a prerelease; only stable releases are allowed.`);
      }
      pending.push({ r, where });
    }

    let offline = null;
    for (const { r, where } of pending) {
      const url = `${ctx.goProxy}/${goProxyEscape(r.path)}/@v/${goProxyEscape(r.version)}.info`;
      let info;
      try {
        const res = await ctx.fetch(url);
        if (res.status === 404 || res.status === 410) {
          problems.push(`${where}: unknown to the module proxy.`);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        info = await res.json();
      } catch (err) {
        offline = `${url}: ${err.message ?? err}`;
        break;
      }
      const published = new Date(info.Time);
      const ageDays = (ctx.now - published) / 86_400_000;
      if (!(ageDays >= MIN_AGE_DAYS)) {
        problems.push(
          `${where}: published ${info.Time} (${Number.isFinite(ageDays) ? ageDays.toFixed(1) : '?'} days ago); it must be at least ${MIN_AGE_DAYS} days old.`,
        );
      }
    }
    if (problems.length) {
      return fail(
        ...problems,
        'Pick an older release. For a security fix, add the advisory id as a comment on that go.mod line (// GHSA-...).',
        ...notes,
      );
    }
    if (offline) return notRun(`Could not reach the Go module proxy (${offline}); ${pending.length} version(s) unchecked.`);
    return pass(`${added.length} added version(s) checked`, ...notes);
  },
};

// ─── pnpm overrides ─────────────────────────────────────────────────────────

const pnpmOverrides = {
  id: 'pnpm-overrides',
  title: 'pnpm overrides are not removed or lowered compared with the base',
  paths: ['client/package.json', 'scripts/seed/package.json', ...WORKSPACE_YAMLS],
  run(ctx) {
    if (!ctx.base) return notRun('No base commit to compare overrides against (fetch origin main, or pass --base).');
    const problems = [];
    for (const rel of ['client/package.json', 'scripts/seed/package.json']) {
      const before = readJson(ctx, rel, true)?.pnpm?.overrides ?? {};
      const after = readJson(ctx, rel)?.pnpm?.overrides ?? {};
      for (const [key, was] of Object.entries(before)) {
        if (!(key in after)) {
          problems.push(`${rel}: override "${key}": "${was}" was removed.`);
          continue;
        }
        const now = after[key];
        if (now === was) continue;
        const cmp = compareSemver(now, was);
        if (cmp === null) {
          problems.push(`${rel}: override "${key}" changed from "${was}" to "${now}", which is not a plain version.`);
        } else if (cmp < 0) {
          problems.push(`${rel}: override "${key}" lowered from ${was} to ${now}.`);
        }
      }
    }
    if (problems.length) {
      return fail(
        ...problems,
        'Overrides pin transitive packages past known vulnerabilities. Raise them, don\'t remove or lower them.',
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
    for (const rel of files) {
      const isConfig = /(^|\/)vite(st)?\.config\.[mc]?[jt]s$|(^|\/)vitest\.workspace\.[mc]?[jt]s$/.test(rel);
      const isTest = /\.(test|spec)\.[mc]?[jt]sx?$/.test(rel) && !rel.startsWith('client/e2e/');
      if (!isConfig && !isTest) continue;
      const text = ctx.read(rel) ?? '';
      if (isConfig) {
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

// ─── Mobile version files ───────────────────────────────────────────────────

const MOBILE = {
  pkg: 'client/packages/mobile/package.json',
  gradle: 'client/packages/mobile/android/app/build.gradle',
  pbxproj: 'client/packages/mobile/ios/App/App.xcodeproj/project.pbxproj',
};

const mobileVersion = {
  id: 'mobile-version',
  title: 'mobile version agrees: package.json, build.gradle versionName, Xcode MARKETING_VERSION',
  paths: Object.values(MOBILE),
  run(ctx) {
    const version = readJson(ctx, MOBILE.pkg)?.version;
    const gradle = ctx.read(MOBILE.gradle) ?? '';
    const names = [...gradle.matchAll(/versionName\s+"([^"]+)"/g)].map((m) => m[1]);
    const marketing = [...(ctx.read(MOBILE.pbxproj) ?? '').matchAll(/MARKETING_VERSION = "?([^";]+)"?;/g)].map((m) => m[1]);
    const problems = [];
    if (!version) problems.push(`${MOBILE.pkg}: no version.`);
    if (names.length === 0) problems.push(`${MOBILE.gradle}: no versionName.`);
    if (marketing.length === 0) problems.push(`${MOBILE.pbxproj}: no MARKETING_VERSION.`);
    for (const n of names) if (n !== version) problems.push(`${MOBILE.gradle}: versionName "${n}", package.json has ${version}.`);
    for (const m of marketing) if (m !== version) problems.push(`${MOBILE.pbxproj}: MARKETING_VERSION ${m}, package.json has ${version}.`);
    if (problems.length) {
      return fail(...problems, 'package.json is the source of truth; `task release:mobile -- <version>` (or the Release Bump workflow) sets all three.');
    }
    return pass(version);
  },
};

// ─── Go version (existing script) ───────────────────────────────────────────

const goVersion = {
  id: 'go-version',
  title: 'Dockerfiles and tools/go.mod build with server/go.mod\'s Go',
  paths: [...GO_MODS, 'deploy/docker/', 'scripts/check-go-version.sh'],
  run(ctx) {
    const r = ctx.run('bash', ['scripts/check-go-version.sh']);
    const lines = r.output.trim().split('\n').filter(Boolean);
    return r.code === 0 ? pass(...lines) : fail(...lines);
  },
};

// ─── Generated code ─────────────────────────────────────────────────────────

export const GENERATED = ['server/gen', 'client/gen', 'client/packages/core/src/store/permissions.gen.ts'];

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
  slow: true,
  run(ctx) {
    for (const bin of ['buf', 'protoc-gen-es']) {
      if (!ctx.exists(`client/node_modules/.bin/${bin}`)) {
        return notRun(`client/node_modules/.bin/${bin} is missing. Run: (cd client && pnpm install --frozen-lockfile)`);
      }
    }
    if (!ctx.hasCommand('go')) return notRun('go is not on PATH.');
    const dirty = ctx.git(['status', '--porcelain', '--untracked-files=all', '--', ...GENERATED]).trimEnd();
    if (dirty) {
      return notRun(
        'Generated paths have uncommitted changes, so a regeneration couldn\'t be compared. Commit them first:',
        ...dirty.split('\n').map((l) => `  ${l}`),
      );
    }
    const r = ctx.run('bash', ['scripts/gen.sh']);
    if (r.code !== 0) return fail('scripts/gen.sh failed:', ...r.output.trim().split('\n'));
    const changed = ctx.git(['status', '--porcelain', '--untracked-files=all', '--', ...GENERATED]).trimEnd();
    if (changed) {
      return fail(
        'Generated code is out of date. The regenerated files are now in your working tree; review and commit them:',
        ...changed.split('\n').map((l) => `  ${l}`),
        'Never hand-edit server/gen, client/gen or permissions.gen.ts: change proto/ or server/internal/permissions and run `task gen`.',
      );
    }
    return pass();
  },
};

// ─── Branch is on top of main ───────────────────────────────────────────────

const rebased = {
  id: 'rebased',
  title: 'the branch contains the last fetched origin/main',
  paths: [],
  always: true,
  run(ctx) {
    if (!ctx.mainRef) return notRun('No origin/main ref; run `git fetch origin main`.');
    if (ctx.isAncestor(ctx.mainRef, 'HEAD')) return pass();
    return fail(
      `HEAD does not contain ${ctx.mainRef} (as of your last fetch).`,
      'Fix: git fetch origin main && git rebase origin/main',
    );
  },
};

export const CHECKS = [
  protoConnect,
  viteBinding,
  platformFloors,
  releaseAgeGuards,
  goModuleAge,
  pnpmOverrides,
  stableDirectDeps,
  vitestNodeOnly,
  trackedFiles,
  mobileVersion,
  goVersion,
  codegen,
  rebased,
];
