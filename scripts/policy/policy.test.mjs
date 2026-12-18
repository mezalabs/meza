// node --test scripts/policy/policy.test.mjs   (task test:policy)
//
// Every check runs against a small fixture repository (a real git repo in a
// temp dir) that passes, and against variants that each break one rule.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { affects, createContext, gitFreeEnv, runChecks } from './check.mjs';
import { CHECKS } from './checks.mjs';
import { isGoPseudoVersion, parseGoMod, parseImporters, specifierIsPrerelease } from './lib.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VITE6 = '6.4.6(@types/node@24.12.0)(yaml@2.8.3)';

function lockEntry(name, specifier, version) {
  const key = /^[@]/.test(name) ? `'${name}'` : name;
  return `      ${key}:\n        specifier: ${specifier}\n        version: ${version}\n`;
}

function lock(importers) {
  let out = "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n\nimporters:\n\n";
  for (const [importer, groups] of Object.entries(importers)) {
    out += `  ${importer}:\n`;
    for (const [group, deps] of Object.entries(groups)) {
      out += `    ${group}:\n`;
      for (const [name, [spec, version]] of Object.entries(deps)) out += lockEntry(name, spec, version);
    }
    out += '\n';
  }
  return `${out}packages:\n\n  vite@6.4.6:\n    resolution: {integrity: sha512-x}\n`;
}

const DEPENDABOT = `version: 2
updates:
  - package-ecosystem: gomod
    directory: /server
    cooldown:
      default-days: 7
    schedule:
      interval: weekly

  - package-ecosystem: npm
    directory: /client
    cooldown:
      default-days: 7
    ignore:
      - dependency-name: "@capacitor/*"
        update-types: ["version-update:semver-major"]
      - dependency-name: "@capawesome/*"
        update-types: ["version-update:semver-major"]
      - dependency-name: "electron"
        update-types: ["version-update:semver-major"]

  - package-ecosystem: npm
    directory: /scripts/seed
    cooldown:
      default-days: 7
`;

const NPMRC = '# Seven days, in minutes.\nminimum-release-age=10080\nverify-deps-before-run=error\n';

const json = (o) => `${JSON.stringify(o, null, 2)}\n`;

function goodFiles() {
  return {
    '.gitignore': 'node_modules/\n',
    'client/package.json': json({
      devDependencies: { '@bufbuild/protoc-gen-es': '2.17.0', vite: '6.4.6', vitest: '^4.1.11' },
      pnpm: { overrides: { 'lodash@<4.18.0': '4.18.0', 'tar@>=7.0.0 <7.5.21': '7.5.21' } },
    }),
    'client/packages/core/package.json': json({
      dependencies: { '@bufbuild/protobuf': '2.17.0', '@connectrpc/connect': '2.3.0' },
    }),
    'client/packages/web/package.json': json({
      dependencies: { '@capacitor/core': '7.6.11' },
      devDependencies: { vite: '6.4.6' },
    }),
    'client/packages/desktop/package.json': json({
      devDependencies: { electron: '45.5.0', 'electron-vite': '^5.0.0', vite: '6.4.6' },
    }),
    'client/packages/landing/package.json': json({ devDependencies: { vite: '8.4.1', astro: '^7.0.0' } }),
    'client/packages/mobile/package.json': json({
      version: '0.4.16',
      dependencies: { '@capacitor/core': '7.6.11', '@capawesome/capacitor-badge': '7.0.1' },
    }),
    'scripts/seed/package.json': json({
      dependencies: { '@bufbuild/protobuf': '2.17.0', '@connectrpc/connect': '2.3.0', '@connectrpc/connect-node': '2.3.0' },
    }),
    'client/pnpm-lock.yaml': lock({
      '.': {
        devDependencies: {
          '@bufbuild/protoc-gen-es': ['2.17.0', '2.17.0(@bufbuild/protobuf@2.17.0)'],
          vite: ['6.4.6', VITE6],
          vitest: ['^4.1.11', `4.1.11(@types/node@24.12.0)(vite@${VITE6})`],
        },
      },
      'packages/core': {
        dependencies: {
          '@bufbuild/protobuf': ['2.17.0', '2.17.0'],
          '@connectrpc/connect': ['2.3.0', '2.3.0(@bufbuild/protobuf@2.17.0)'],
        },
      },
      'packages/web': {
        dependencies: { '@capacitor/core': ['7.6.11', '7.6.11'] },
        devDependencies: { vite: ['6.4.6', VITE6] },
      },
      'packages/desktop': {
        devDependencies: {
          electron: ['45.5.0', '45.5.0'],
          'electron-vite': ['^5.0.0', `5.0.0(vite@${VITE6})`],
          vite: ['6.4.6', VITE6],
        },
      },
      'packages/landing': {
        devDependencies: {
          astro: ['^7.0.0', '7.1.0(vite@8.4.1(@types/node@24.12.0))'],
          vite: ['8.4.1', '8.4.1(@types/node@24.12.0)'],
        },
      },
      'packages/mobile': {
        dependencies: {
          '@capacitor/core': ['7.6.11', '7.6.11'],
          '@capawesome/capacitor-badge': ['7.0.1', '7.0.1(@capacitor/core@7.6.11)'],
        },
      },
    }),
    'scripts/seed/pnpm-lock.yaml': lock({
      '.': {
        dependencies: {
          '@bufbuild/protobuf': ['2.17.0', '2.17.0'],
          '@connectrpc/connect': ['2.3.0', '2.3.0(@bufbuild/protobuf@2.17.0)'],
          '@connectrpc/connect-node': ['2.3.0', '2.3.0(@bufbuild/protobuf@2.17.0)'],
        },
      },
    }),
    'client/packages/web/vite.config.ts':
      "export default {\n  build: {\n    target: [\n      'es2020',\n      'safari14',\n      'ios14',\n    ],\n  },\n};\n",
    'client/vitest.config.ts': "export default { test: { projects: ['packages/*'] } };\n",
    'client/packages/core/src/a.test.ts': "import { test } from 'vitest';\ntest('x', () => {});\n",
    '.github/dependabot.yml': DEPENDABOT,
    'client/.npmrc': NPMRC,
    'scripts/seed/.npmrc': NPMRC,
    'client/packages/mobile/android/app/build.gradle': 'android {\n    defaultConfig {\n        versionCode 4\n        versionName "0.4.16"\n    }\n}\n',
    'client/packages/mobile/ios/App/App.xcodeproj/project.pbxproj':
      '\t\t\t\tMARKETING_VERSION = 0.4.16;\n\t\t\t\tMARKETING_VERSION = 0.4.16;\n',
    'server/go.mod': 'module example.com/server\n\ngo 1.27.4\n\nrequire (\n\texample.com/a v1.0.0\n\texample.com/x v0.1.0 // indirect\n)\n',
    'tools/go.mod': 'module example.com/tools\n\ngo 1.27.4\n',
    'deploy/docker/Dockerfile.go': 'FROM golang:1.27.4-alpine AS build\n',
    'proto/a.proto': 'syntax = "proto3";\n',
    'server/gen/a.proto.txt': 'syntax = "proto3";\n',
    'client/gen/.keep': '',
    'client/packages/core/src/store/permissions.gen.ts': 'export {};\n',
    'scripts/gen.sh': '#!/usr/bin/env bash\nset -e\ncd "$(git rev-parse --show-toplevel)"\ncp proto/a.proto server/gen/a.proto.txt\n',
  };
}

const tmpRoots = [];
after(() => {
  for (const r of tmpRoots) rmSync(r, { recursive: true, force: true });
});

// Fixture git commands must never reach the real repository: drop the GIT_*
// variables a hook exports (GIT_DIR, GIT_INDEX_FILE...) and ignore the user's
// and system config; identity comes from the environment, so nothing is ever
// written to any git config.
const FIXTURE_ENV = {
  ...gitFreeEnv(),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const git = (root, ...args) =>
  execFileSync('git', args, { cwd: root, env: FIXTURE_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, rel);
    if (content === null) {
      rmSync(p, { force: true });
      continue;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

/**
 * A git repo whose first commit (the base) holds goodFiles() + base, and whose
 * working tree (added to the index) then gets `change` on top.
 */
function fixture(change = {}, { base = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'policy-'));
  tmpRoots.push(root);
  git(root, 'init', '-q', '-b', 'main');
  // Refuse to go on unless git now sees the temp dir as its own repository.
  assert.equal(realpathSync(git(root, 'rev-parse', '--show-toplevel').trim()), realpathSync(root));
  write(root, { ...goodFiles(), ...base });
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(join(REPO, 'scripts/check-go-version.sh'), join(root, 'scripts/check-go-version.sh'));
  for (const bin of ['buf', 'protoc-gen-es']) {
    write(root, { [`client/node_modules/.bin/${bin}`]: '#!/bin/sh\n' });
    chmodSync(join(root, `client/node_modules/.bin/${bin}`), 0o755);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  write(root, change);
  git(root, 'add', '-A');
  return root;
}

function commitAll(root, msg) {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', msg);
}

const DAY = 86_400_000;
const NOW = new Date('2026-12-17T12:00:00Z');

function fakeFetch(times) {
  return async (url) => {
    if (times === 'offline') throw new Error('getaddrinfo ENOTFOUND proxy.golang.org');
    const key = Object.keys(times).find((k) => url.endsWith(k));
    if (!key) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ Time: times[key] }) };
  };
}

async function check(id, root, { base = 'HEAD', fetchTimes = {}, ctxPatch = {} } = {}) {
  const c = CHECKS.find((x) => x.id === id);
  assert.ok(c, `no check ${id}`);
  const ctx = { ...createContext(root, { base, now: NOW, fetchImpl: fakeFetch(fetchTimes) }), hasCommand: () => true, ...ctxPatch };
  const [r] = await runChecks(ctx, [c]);
  return r;
}

function expectStatus(r, status, pattern) {
  assert.equal(r.status, status, `${r.check.id}: expected ${status}, got ${r.status}\n${r.details.join('\n')}`);
  if (pattern) assert.match(r.details.join('\n'), pattern);
}

const editJson = (rel, fn) => {
  const o = JSON.parse(goodFiles()[rel]);
  fn(o);
  return { [rel]: json(o) };
};

// ─── The good fixture passes every check ────────────────────────────────────

// ─── The suite never touches the repository it runs in ──────────────────────

// Git exports GIT_DIR and GIT_INDEX_FILE to hooks, and the pre-push hook runs
// this suite. Once, the fixtures' git commands followed those variables into
// the real repository: `git init` there set core.bare = true in the shared
// config, and commits, refs and identity config landed in it too. This runs
// the whole suite again with the variables pointing at a decoy repository and
// requires every byte of the decoy's .git to be unchanged.

/** path → sha256 of every file under dir, read without git. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[p.slice(dir.length)] = createHash('sha256').update(readFileSync(p)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

const IN_DECOY_RUN = process.env.POLICY_TEST_DECOY_CHILD === '1';

describe('the suite leaves the repository it runs in alone', { skip: IN_DECOY_RUN && 'already inside the decoy run' }, () => {
  for (const withWorkTree of [false, true]) {
    test(`GIT_DIR and GIT_INDEX_FILE${withWorkTree ? ' and GIT_WORK_TREE' : ''} point at a decoy`, () => {
      const decoy = mkdtempSync(join(tmpdir(), 'policy-decoy-'));
      tmpRoots.push(decoy);
      git(decoy, 'init', '-q');
      write(decoy, { 'README.md': 'decoy\n' });
      git(decoy, 'add', '-A');
      git(decoy, 'commit', '-q', '-m', 'decoy');
      git(decoy, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      const gitDir = join(decoy, '.git');
      assert.equal(git(decoy, 'config', '--bool', 'core.bare').trim(), 'false');
      const before = snapshot(gitDir);
      assert.ok(before['/index'] && before['/config'], 'decoy has an index and a config');

      // NODE_TEST_CONTEXT would make the child report to this runner over its
      // internal protocol instead of printing TAP.
      const { NODE_TEST_CONTEXT: _, ...outer } = gitFreeEnv();
      const env = {
        ...outer,
        POLICY_TEST_DECOY_CHILD: '1',
        GIT_DIR: gitDir,
        GIT_INDEX_FILE: join(gitDir, 'index'),
        ...(withWorkTree ? { GIT_WORK_TREE: decoy } : {}),
      };
      const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', fileURLToPath(import.meta.url)], {
        cwd: REPO,
        env,
        encoding: 'utf8',
      });

      assert.equal(readFileSync(join(gitDir, 'config'), 'utf8').match(/bare = (\w+)/)?.[1], 'false', 'core.bare changed');
      assert.deepEqual(snapshot(gitDir), before, "the decoy's .git changed (config, refs, index or objects)");
      assert.equal(r.status, 0, `the suite failed under a decoy GIT_DIR:\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /# pass [1-9]/, 'the child run ran tests');
    });
  }
});

test('the good fixture passes every check', async () => {
  const root = fixture();
  git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  for (const c of CHECKS) {
    const r = await check(c.id, root);
    expectStatus(r, 'pass');
  }
});

test('the real repository parses: every check finds what it looks for', async () => {
  // Guards against a parser silently matching nothing on the real files.
  const ctx = createContext(REPO, {});
  for (const c of CHECKS.filter((x) => !['codegen', 'go-module-age', 'rebased', 'pnpm-overrides', 'go-version'].includes(x.id))) {
    const [r] = await runChecks(ctx, [c]);
    assert.notEqual(r.status, 'not-run', `${c.id}: ${r.details.join('\n')}`);
    assert.doesNotMatch(r.details.join('\n'), /reads the wrong|no .* found|is missing/, c.id);
  }
});

// ─── One test block per check: each broken rule fails ───────────────────────

describe('proto-connect-versions', () => {
  test('client and seed on different Connect versions', async () => {
    const files = goodFiles();
    const r = await check('proto-connect-versions', fixture({
      'client/pnpm-lock.yaml': files['client/pnpm-lock.yaml'].replace('version: 2.3.0(@bufbuild', 'version: 2.1.1(@bufbuild'),
    }));
    expectStatus(r, 'fail', /@connectrpc\/\* packages resolve to more than one version/);
  });
  test('protobuf differs between lockfiles', async () => {
    const files = goodFiles();
    const r = await check('proto-connect-versions', fixture({
      'scripts/seed/pnpm-lock.yaml': files['scripts/seed/pnpm-lock.yaml'].replace("version: 2.17.0\n", 'version: 2.18.0\n'),
    }));
    expectStatus(r, 'fail', /@bufbuild\/protobuf resolves to more than one version/);
  });
  test('protoc-gen-es differs from protobuf', async () => {
    const files = goodFiles();
    const r = await check('proto-connect-versions', fixture({
      'client/pnpm-lock.yaml': files['client/pnpm-lock.yaml'].replace('version: 2.17.0(@bufbuild/protobuf@2.17.0)', 'version: 2.16.0(@bufbuild/protobuf@2.17.0)'),
    }));
    expectStatus(r, 'fail', /protoc-gen-es is 2.16.0 but @bufbuild\/protobuf is 2.17.0/);
  });
});

describe('vite-binding', () => {
  test('vitest bound to Vite 8', async () => {
    const files = goodFiles();
    const r = await check('vite-binding', fixture({
      'client/pnpm-lock.yaml': files['client/pnpm-lock.yaml'].replace(`4.1.11(@types/node@24.12.0)(vite@${VITE6})`, '4.1.11(@types/node@24.12.0)(vite@8.4.1(@types/node@24.12.0))'),
    }));
    expectStatus(r, 'fail', /\.: vitest 4\.1\.11 is bound to Vite 8; expected Vite 6/);
  });
  test('landing moved to Vite 6', async () => {
    const files = goodFiles();
    const r = await check('vite-binding', fixture({
      'client/pnpm-lock.yaml': files['client/pnpm-lock.yaml'].replace("version: 8.4.1(@types/node@24.12.0)\n", `version: ${VITE6}\n`),
    }));
    expectStatus(r, 'fail', /packages\/landing: vite 6\.4\.6 is bound to Vite 6; expected Vite 8/);
  });
  test('desktop electron-vite on Vite 8', async () => {
    const files = goodFiles();
    const r = await check('vite-binding', fixture({
      'client/pnpm-lock.yaml': files['client/pnpm-lock.yaml'].replace(`5.0.0(vite@${VITE6})`, '5.0.0(vite@8.4.1)'),
    }));
    expectStatus(r, 'fail', /packages\/desktop: electron-vite/);
  });
});

describe('platform-floors', () => {
  test('electron raised to 46', async () => {
    const r = await check('platform-floors', fixture(editJson('client/packages/desktop/package.json', (p) => {
      p.devDependencies.electron = '46.0.0';
    })));
    expectStatus(r, 'fail', /electron "46\.0\.0" is not major 45/);
  });
  test('a Capacitor plugin on 8', async () => {
    const r = await check('platform-floors', fixture(editJson('client/packages/mobile/package.json', (p) => {
      p.dependencies['@capacitor/haptics'] = '^8.0.0';
    })));
    expectStatus(r, 'fail', /@capacitor\/haptics "\^8\.0\.0" is not major 7/);
  });
  test('resolved Capacitor 8 behind a 7 specifier', async () => {
    const files = goodFiles();
    const r = await check('platform-floors', fixture({
      'client/pnpm-lock.yaml': files['client/pnpm-lock.yaml'].replace(/(packages\/web:\n {4}dependencies:\n {6}'@capacitor\/core':\n {8}specifier: 7\.6\.11\n {8}version: )7\.6\.11/, '$18.0.0'),
    }));
    expectStatus(r, 'fail', /packages\/web: @capacitor\/core resolves to 8\.0\.0/);
  });
  test('web build target raised to Safari 16', async () => {
    const files = goodFiles();
    const r = await check('platform-floors', fixture({
      'client/packages/web/vite.config.ts': files['client/packages/web/vite.config.ts'].replace("'safari14'", "'safari16'"),
    }));
    expectStatus(r, 'fail', /lacks 'safari14'[\s\S]*has 'safari16'/);
  });
  test('Dependabot no longer ignores electron majors', async () => {
    const r = await check('platform-floors', fixture({
      '.github/dependabot.yml': DEPENDABOT.replace('      - dependency-name: "electron"\n        update-types: ["version-update:semver-major"]\n', ''),
    }));
    expectStatus(r, 'fail', /must ignore "electron" semver-major/);
  });
});

describe('release-age-guards', () => {
  test('minimum-release-age lowered', async () => {
    const r = await check('release-age-guards', fixture({ 'client/.npmrc': NPMRC.replace('10080', '1440') }));
    expectStatus(r, 'fail', /client\/\.npmrc:2: minimum-release-age=1440/);
  });
  test('minimum-release-age removed', async () => {
    const r = await check('release-age-guards', fixture({ 'scripts/seed/.npmrc': 'verify-deps-before-run=error\n' }));
    expectStatus(r, 'fail', /scripts\/seed\/\.npmrc: minimum-release-age is not set/);
  });
  test('an exclusion without an advisory', async () => {
    const r = await check('release-age-guards', fixture({
      'client/.npmrc': `${NPMRC}\n# needed for the build\nminimum-release-age-exclude[]=left-pad\n`,
    }));
    expectStatus(r, 'fail', /minimum-release-age-exclude\[\]=left-pad has no advisory/);
  });
  test('an exclusion citing its advisory passes', async () => {
    const r = await check('release-age-guards', fixture({
      'client/.npmrc': `${NPMRC}\n# GHSA-abcd-efgh-2345: fixed in 7.5.22\nminimum-release-age-exclude[]=tar\n`,
    }));
    expectStatus(r, 'pass');
  });
  test('Dependabot cooldown below 7 days', async () => {
    const r = await check('release-age-guards', fixture({ '.github/dependabot.yml': DEPENDABOT.replace('default-days: 7\n    schedule', 'default-days: 3\n    schedule') }));
    expectStatus(r, 'fail', /gomod \/server: cooldown default-days: 3/);
  });
  test('Dependabot entry without a cooldown', async () => {
    const r = await check('release-age-guards', fixture({
      '.github/dependabot.yml': `${DEPENDABOT}\n  - package-ecosystem: github-actions\n    directory: /\n    schedule:\n      interval: weekly\n`,
    }));
    expectStatus(r, 'fail', /github-actions \/: no cooldown\.default-days/);
  });
  test('release age set in pnpm-workspace.yaml', async () => {
    const r = await check('release-age-guards', fixture({ 'client/pnpm-workspace.yaml': 'packages:\n  - packages/*\nminimumReleaseAge: 60\n' }));
    expectStatus(r, 'fail', /pnpm-workspace\.yaml: sets minimumReleaseAge/);
  });
});

describe('go-module-age', () => {
  const ADDED = 'module example.com/server\n\ngo 1.27.4\n\nrequire (\n\texample.com/a v1.0.0\n\texample.com/New v1.2.0\n\texample.com/x v0.1.0 // indirect\n)\n';
  const info = (days) => ({ 'example.com/!new/@v/v1.2.0.info': new Date(NOW - days * DAY).toISOString() });

  test('a module added 30 days after release passes', async () => {
    expectStatus(await check('go-module-age', fixture({ 'server/go.mod': ADDED }), { fetchTimes: info(30) }), 'pass', /1 added/);
  });
  test('a module released 2 days ago fails', async () => {
    const r = await check('go-module-age', fixture({ 'server/go.mod': ADDED }), { fetchTimes: info(2) });
    expectStatus(r, 'fail', /example\.com\/New v1\.2\.0: published .* \(2\.0 days ago\)/);
  });
  test('a fresh module with an advisory comment passes as a security fix', async () => {
    const r = await check('go-module-age', fixture({ 'server/go.mod': ADDED.replace('v1.2.0', 'v1.2.0 // GO-2026-4321') }), { fetchTimes: info(1) });
    expectStatus(r, 'pass', /GO-2026-4321/);
  });
  test('a prerelease fails', async () => {
    const r = await check('go-module-age', fixture({ 'server/go.mod': ADDED.replace('v1.2.0', 'v1.3.0-rc.1') }), {
      fetchTimes: { 'v1.3.0-rc.1.info': new Date(NOW - 30 * DAY).toISOString() },
    });
    expectStatus(r, 'fail', /a prerelease/);
  });
  test('a direct pseudo-version fails, an indirect one is allowed', async () => {
    const pseudo = 'v0.0.0-20261116191925-e77a43154acb';
    const times = { [`${pseudo}.info`]: new Date(NOW - 30 * DAY).toISOString() };
    expectStatus(await check('go-module-age', fixture({ 'server/go.mod': ADDED.replace('v1.2.0', pseudo) }), { fetchTimes: times }), 'fail', /pseudo-version/);
    expectStatus(
      await check('go-module-age', fixture({ 'server/go.mod': ADDED.replace('v1.2.0', `${pseudo} // indirect`) }), { fetchTimes: times }),
      'pass',
    );
  });
  test('offline is not run, not a pass', async () => {
    expectStatus(await check('go-module-age', fixture({ 'server/go.mod': ADDED }), { fetchTimes: 'offline' }), 'not-run', /Could not reach the Go module proxy/);
  });
  test('no base is not run', async () => {
    const root = fixture({ 'server/go.mod': ADDED });
    const r = await check('go-module-age', root, { base: null });
    expectStatus(r, 'not-run', /No base commit/);
  });
});

describe('pnpm-overrides', () => {
  test('an override removed', async () => {
    const r = await check('pnpm-overrides', fixture(editJson('client/package.json', (p) => {
      delete p.pnpm.overrides['lodash@<4.18.0'];
    })));
    expectStatus(r, 'fail', /override "lodash@<4\.18\.0": "4\.18\.0" was removed/);
  });
  test('an override lowered', async () => {
    const r = await check('pnpm-overrides', fixture(editJson('client/package.json', (p) => {
      p.pnpm.overrides['tar@>=7.0.0 <7.5.21'] = '7.5.20';
    })));
    expectStatus(r, 'fail', /lowered from 7\.5\.21 to 7\.5\.20/);
  });
  test('an override replaced by a range', async () => {
    const r = await check('pnpm-overrides', fixture(editJson('client/package.json', (p) => {
      p.pnpm.overrides['tar@>=7.0.0 <7.5.21'] = '^7.0.0';
    })));
    expectStatus(r, 'fail', /not a plain version/);
  });
  test('raising or adding an override passes', async () => {
    const r = await check('pnpm-overrides', fixture(editJson('client/package.json', (p) => {
      p.pnpm.overrides['tar@>=7.0.0 <7.5.21'] = '7.5.30';
      p.pnpm.overrides['minimist@<1.2.8'] = '1.2.8';
    })));
    expectStatus(r, 'pass');
  });
});

describe('stable-direct-deps', () => {
  test('a prerelease specifier', async () => {
    const r = await check('stable-direct-deps', fixture(editJson('client/packages/core/package.json', (p) => {
      p.dependencies.react = '^20.0.0-rc.1';
    })));
    expectStatus(r, 'fail', /dependencies\.react is "\^20\.0\.0-rc\.1"/);
  });
  test('a prerelease dist-tag', async () => {
    const r = await check('stable-direct-deps', fixture(editJson('scripts/seed/package.json', (p) => {
      p.dependencies.pg = 'next';
    })));
    expectStatus(r, 'fail', /dependencies\.pg is "next"/);
  });
  test('a prerelease resolved in the lockfile', async () => {
    const files = goodFiles();
    const r = await check('stable-direct-deps', fixture({
      'scripts/seed/pnpm-lock.yaml': files['scripts/seed/pnpm-lock.yaml'].replace("version: 2.17.0\n", 'version: 2.18.0-beta.2\n'),
    }));
    expectStatus(r, 'fail', /@bufbuild\/protobuf resolves to 2\.18\.0-beta\.2/);
  });
});

describe('vitest-node-only', () => {
  test('jsdom added', async () => {
    const r = await check('vitest-node-only', fixture(editJson('client/packages/web/package.json', (p) => {
      p.devDependencies.jsdom = '^26.0.0';
    })));
    expectStatus(r, 'fail', /devDependencies\.jsdom/);
  });
  test('Testing Library added', async () => {
    const r = await check('vitest-node-only', fixture(editJson('client/package.json', (p) => {
      p.devDependencies['@testing-library/react'] = '^16.0.0';
    })));
    expectStatus(r, 'fail', /@testing-library\/react/);
  });
  test('a config switching the environment', async () => {
    const r = await check('vitest-node-only', fixture({ 'client/vitest.config.ts': "export default { test: { environment: 'happy-dom' } };\n" }));
    expectStatus(r, 'fail', /test environment 'happy-dom'/);
  });
  test('a per-file environment comment', async () => {
    const r = await check('vitest-node-only', fixture({ 'client/packages/core/src/a.test.ts': '// @vitest-environment jsdom\n' }));
    expectStatus(r, 'fail', /@vitest-environment jsdom/);
  });
});

describe('tracked-files', () => {
  test('a .pi/ plan', async () => {
    expectStatus(await check('tracked-files', fixture({ '.pi/plans/x.md': '# plan\n' })), 'fail', /\.pi\/plans\/x\.md: local working area/);
  });
  test('tmp/ scratch output', async () => {
    expectStatus(await check('tracked-files', fixture({ 'tmp/scorecard.json': '{}\n' })), 'fail', /tmp\/scorecard\.json/);
  });
  test('a .env file', async () => {
    expectStatus(await check('tracked-files', fixture({ '.env': 'X=1\n' })), 'fail', /\.env: looks like a credential/);
  });
  test('a nested .env.production', async () => {
    expectStatus(await check('tracked-files', fixture({ 'client/packages/web/.env.production': 'X=1\n' })), 'fail', /\.env\.production/);
  });
  test('a private key', async () => {
    expectStatus(await check('tracked-files', fixture({ 'deploy/tls/server.key': 'x\n' })), 'fail', /server\.key/);
  });
  test('an .npmrc with a token', async () => {
    expectStatus(await check('tracked-files', fixture({ 'client/.npmrc': `${NPMRC}//registry.npmjs.org/:_authToken=abc\n` })), 'fail', /registry credential/);
  });
  test('.env.example is fine', async () => {
    expectStatus(await check('tracked-files', fixture({ '.env.example': 'X=\n' })), 'pass');
  });
});

describe('mobile-version', () => {
  test('build.gradle behind package.json', async () => {
    const files = goodFiles();
    const r = await check('mobile-version', fixture({
      'client/packages/mobile/android/app/build.gradle': files['client/packages/mobile/android/app/build.gradle'].replace('0.4.16', '0.4.15'),
    }));
    expectStatus(r, 'fail', /versionName "0\.4\.15", package\.json has 0\.4\.16/);
  });
  test('one Xcode configuration behind', async () => {
    const r = await check('mobile-version', fixture({
      'client/packages/mobile/ios/App/App.xcodeproj/project.pbxproj': '\t\t\t\tMARKETING_VERSION = 0.4.16;\n\t\t\t\tMARKETING_VERSION = 0.4.12;\n',
    }));
    expectStatus(r, 'fail', /MARKETING_VERSION 0\.4\.12/);
  });
});

describe('go-version', () => {
  test('a Dockerfile on another Go', async () => {
    const r = await check('go-version', fixture({ 'deploy/docker/Dockerfile.go': 'FROM golang:1.26.1-alpine AS build\n' }));
    expectStatus(r, 'fail', /golang:1\.26\.1-alpine, want golang:1\.27\.4/);
  });
  test('tools/go.mod on another Go', async () => {
    const r = await check('go-version', fixture({ 'tools/go.mod': 'module example.com/tools\n\ngo 1.26.0\n' }));
    expectStatus(r, 'fail', /tools\/go\.mod: go 1\.26\.0/);
  });
});

describe('codegen', () => {
  test('committed output older than the source', async () => {
    const root = fixture();
    write(root, { 'proto/a.proto': 'syntax = "proto3";\nmessage A {}\n' });
    commitAll(root, 'change proto only');
    const r = await check('codegen', root);
    expectStatus(r, 'fail', /Generated code is out of date[\s\S]*server\/gen\/a\.proto\.txt/);
  });
  test('a hand-edited generated file', async () => {
    const root = fixture();
    write(root, { 'server/gen/a.proto.txt': 'edited\n' });
    commitAll(root, 'hand edit');
    expectStatus(await check('codegen', root), 'fail', /out of date/);
  });
  test('uncommitted changes under generated paths: not run', async () => {
    const root = fixture();
    write(root, { 'server/gen/a.proto.txt': 'wip\n' });
    expectStatus(await check('codegen', root), 'not-run', /uncommitted changes/);
  });
  test('missing buf: not run', async () => {
    const root = fixture();
    rmSync(join(root, 'client/node_modules/.bin/buf'));
    expectStatus(await check('codegen', root), 'not-run', /pnpm install --frozen-lockfile/);
  });
  test('gen.sh failing fails', async () => {
    const root = fixture({ 'scripts/gen.sh': '#!/usr/bin/env bash\necho boom >&2\nexit 1\n' });
    git(root, 'commit', '-qm', 'broken gen');
    expectStatus(await check('codegen', root), 'fail', /scripts\/gen\.sh failed:[\s\S]*boom/);
  });
});

describe('rebased', () => {
  test('behind origin/main', async () => {
    const root = fixture();
    git(root, 'commit', '-q', '--allow-empty', '-m', 'work');
    git(root, 'checkout', '-q', '-b', 'other', 'HEAD~1');
    write(root, { 'README.md': 'x\n' });
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'main moved');
    git(root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    git(root, 'checkout', '-q', 'main');
    expectStatus(await check('rebased', root), 'fail', /git rebase origin\/main/);
  });
  test('no origin/main: not run', async () => {
    expectStatus(await check('rebased', fixture()), 'not-run');
  });
});

// ─── Runner and parsers ─────────────────────────────────────────────────────

test('scoping: a check runs only when the push touches its paths', () => {
  const vite = CHECKS.find((c) => c.id === 'vite-binding');
  const tracked = CHECKS.find((c) => c.id === 'tracked-files');
  assert.equal(affects(vite, ['client/pnpm-lock.yaml']), true);
  assert.equal(affects(vite, ['server/main.go']), false);
  assert.equal(affects(vite, null), true);
  assert.equal(affects(tracked, []), true);
  const codegen = CHECKS.find((c) => c.id === 'codegen');
  assert.equal(affects(codegen, ['server/go.mod']), true);
  assert.equal(affects(codegen, ['server/go.modx']), false);
});

test('every check declares where it applies', () => {
  for (const c of CHECKS) {
    assert.ok(c.always || c.paths.length > 0, `${c.id} has no paths and is not always-on`);
  }
});

test('parseImporters reads quoted names and peer suffixes', () => {
  const imp = parseImporters(
    "importers:\n\n  .:\n    devDependencies:\n      '@a/b':\n        specifier: ^1.0.0\n        version: 1.2.3(x@1.0.0)\n\npackages:\n\n  '@a/b@1.2.3':\n    resolution: {}\n",
  );
  assert.deepEqual(imp, { '.': { '@a/b': { group: 'devDependencies', specifier: '^1.0.0', version: '1.2.3(x@1.0.0)' } } });
});

test('parseGoMod reads blocks, single lines, comments and replaces', () => {
  const mods = parseGoMod(
    'module m\n\nrequire a.com/x v1.0.0 // GHSA-aaaa-bbbb-cccc\n\nrequire (\n\tb.com/y v2.0.0 // indirect\n)\n\nreplace c.com/z => d.com/z v1.1.0\nreplace e.com/w => ../w\n',
  );
  assert.deepEqual(
    mods.map((m) => [m.kind, m.path, m.version, m.indirect]),
    [
      ['require', 'a.com/x', 'v1.0.0', false],
      ['require', 'b.com/y', 'v2.0.0', true],
      ['replace', 'd.com/z', 'v1.1.0', false],
    ],
  );
});

test('prerelease and pseudo-version detection', () => {
  assert.equal(specifierIsPrerelease('^1.0.0'), false);
  assert.equal(specifierIsPrerelease('workspace:*'), false);
  assert.equal(specifierIsPrerelease('npm:foo@1.0.0-beta.1'), true);
  assert.equal(isGoPseudoVersion('v0.0.0-20261116191925-e77a43154acb'), true);
  assert.equal(isGoPseudoVersion('v1.2.4-0.20261116191925-e77a43154acb'), true);
  assert.equal(isGoPseudoVersion('v1.3.0-rc.1'), false);
});

test('--help explains how to run the checks; an unknown flag points to it', () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), 'check.mjs');
  const help = spawnSync(process.execPath, [cli, '--help'], { cwd: REPO, env: gitFreeEnv(), encoding: 'utf8' });
  assert.equal(help.status, 0);
  for (const want of [/pre-push hook/, /--list/, /--strict/, /task check:policy/]) assert.match(help.stdout, want);
  const bad = spawnSync(process.execPath, [cli, '--bogus'], { cwd: REPO, env: gitFreeEnv(), encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /unknown argument: --bogus \(see --help\)/);
});
