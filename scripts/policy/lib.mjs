// Parsers and small helpers for the policy checks. No dependencies: this runs
// before `pnpm install`, from the pre-push hook and from CI.

/**
 * The environment without GIT_* variables. Git hooks export GIT_DIR and
 * GIT_INDEX_FILE, which would point every git command at the repository being
 * pushed rather than at the directory it runs in.
 */
export function gitFreeEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
}

/** Strip one layer of YAML single or double quotes. */
export function unquote(s) {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"'))) {
    return t.slice(1, -1);
  }
  return t;
}

/**
 * The `importers:` section of a pnpm v9 lockfile, which pnpm always writes in
 * the same block layout:
 *
 *   importers:
 *     packages/web:
 *       dependencies:
 *         vite:
 *           specifier: 6.4.6
 *           version: 6.4.6(@types/node@24.12.0)
 *
 * Returns { [importer]: { [dep]: { group, specifier, version } } }.
 */
export function parseImporters(text) {
  const importers = {};
  let inSection = false;
  let importer = null;
  let group = null;
  let dep = null;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    if (/^\S/.test(line)) {
      inSection = line.startsWith('importers:');
      importer = group = dep = null;
      continue;
    }
    if (!inSection) continue;
    let m = /^ {2}(\S.*):$/.exec(line);
    if (m) {
      importer = unquote(m[1]);
      importers[importer] = {};
      group = dep = null;
      continue;
    }
    m = /^ {4}(\S+):$/.exec(line);
    if (m && importer !== null) {
      group = m[1];
      dep = null;
      continue;
    }
    m = /^ {6}(\S.*):$/.exec(line);
    if (m && importer !== null && group) {
      dep = unquote(m[1]);
      importers[importer][dep] = { group };
      continue;
    }
    m = /^ {8}(specifier|version): (.*)$/.exec(line);
    if (m && dep) {
      importers[importer][dep][m[1]] = unquote(m[2]);
    }
  }
  return importers;
}

/** "6.4.6(@types/node@24.12.0)(yaml@2.8.3)" → "6.4.6" */
export function baseVersion(v) {
  return String(v).split('(')[0];
}

/** Major of a version or of a simple specifier (^7.1.2, ~45.0.0, 7.x, >=7). */
export function majorOf(v) {
  const m = /(\d+)/.exec(String(v));
  return m ? Number(m[1]) : null;
}

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(v) {
  const m = SEMVER.exec(String(v).trim());
  if (!m) return null;
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null };
}

/** Every Vite major a lockfile version string binds as a peer: "(vite@6.4.6(...))" → [6]. */
export function vitePeerMajors(version) {
  return [...String(version).matchAll(/\(vite@(\d+)\./g)].map((m) => Number(m[1]));
}

/**
 * A package.json specifier that asks for a prerelease: an explicit
 * prerelease version (^2.0.0-rc.1) or a prerelease dist-tag.
 */
export function specifierIsPrerelease(spec) {
  let s = String(spec).trim();
  if (/^(workspace|link|file|catalog|portal|git\+|github:|https?:)/.test(s)) return false;
  if (s.startsWith('npm:')) s = s.slice(s.lastIndexOf('@') + 1);
  if (/\d+\.\d+\.\d+-[0-9A-Za-z]/.test(s)) return true;
  return /^(next|beta|alpha|canary|rc|dev|nightly|experimental|insiders|preview)$/i.test(s);
}

/** A resolved lockfile version that is a prerelease ("19.0.0-rc.1(...)"). */
export function resolvedIsPrerelease(version) {
  const v = baseVersion(version);
  if (/^(link|file):/.test(v)) return false;
  const p = parseSemver(v);
  return p !== null && p.pre !== null;
}

/**
 * .npmrc → [{ key, value, line, comments }], where comments are the comment
 * lines directly above the entry (no blank line in between).
 */
export function parseNpmrc(text) {
  const entries = [];
  let comments = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (line === '') {
      comments = [];
      return;
    }
    if (line.startsWith('#') || line.startsWith(';')) {
      comments.push(line);
      return;
    }
    const eq = line.indexOf('=');
    if (eq > 0) {
      entries.push({
        key: line.slice(0, eq).trim(),
        value: line.slice(eq + 1).trim(),
        line: i + 1,
        comments,
      });
    }
    comments = [];
  });
  return entries;
}

/** A security advisory id: GHSA-xxxx-xxxx-xxxx, CVE-YYYY-NNNN or GO-YYYY-NNNN. */
export const ADVISORY = /\b(GHSA(?:-[0-9a-z]{4}){3}|CVE-\d{4}-\d{4,}|GO-\d{4}-\d{4,})\b/i;
