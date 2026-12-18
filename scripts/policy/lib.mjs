// Parsers and small helpers for the policy checks. No dependencies: this runs
// before `pnpm install`, from the pre-push hook and from CI.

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

/** -1, 0 or 1; null when either side isn't a plain version. Prereleases sort first. */
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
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

/**
 * go.mod → [{ path, version, indirect, comment, line, kind }] for every
 * versioned require, and for every replace whose target is a module version
 * (not a local directory).
 */
export function parseGoMod(text) {
  const out = [];
  let block = null;
  text.split('\n').forEach((raw, i) => {
    const hash = raw.indexOf('//');
    const comment = hash >= 0 ? raw.slice(hash + 2).trim() : '';
    const code = (hash >= 0 ? raw.slice(0, hash) : raw).trim();
    if (block) {
      if (code === ')') {
        block = null;
        return;
      }
      if (code) add(block, code, comment, i + 1);
      return;
    }
    const m = /^(require|replace)\s*(\()?\s*(.*)$/.exec(code);
    if (!m) return;
    if (m[2]) {
      block = m[1];
      return;
    }
    add(m[1], m[3], comment, i + 1);
  });
  return out;

  function add(kind, code, comment, line) {
    const indirect = /(^|;)\s*indirect\b/.test(comment);
    if (kind === 'require') {
      const [path, version] = code.split(/\s+/);
      if (path && version) out.push({ kind, path, version, indirect, comment, line });
      return;
    }
    const rhs = code.split('=>')[1];
    if (!rhs) return;
    const [path, version] = rhs.trim().split(/\s+/);
    if (path && version && !path.startsWith('.') && !path.startsWith('/')) {
      out.push({ kind, path, version, indirect: false, comment, line });
    }
  }
}

/** A Go pseudo-version (v0.0.0-20261116191925-e77a43154acb and its variants). */
export function isGoPseudoVersion(v) {
  return /-(?:0\.)?\d{14}-[0-9a-f]{12}(\+incompatible)?$|\.0\.\d{14}-[0-9a-f]{12}(\+incompatible)?$/.test(v);
}

/** Case-encode a module path or version for the module proxy protocol. */
export function goProxyEscape(s) {
  return s.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
}

/**
 * The update entries of a .github/dependabot.yml, as raw text blocks with the
 * fields the checks read. Dependabot's file is hand-written YAML; this reads
 * the block layout used in this repo (two-space indents, `- package-ecosystem`
 * starting each entry).
 */
export function parseDependabot(text) {
  const lines = text.split('\n');
  const entries = [];
  let cur = null;
  for (const line of lines) {
    const m = /^ {2}- package-ecosystem:\s*"?([^"\s]+)"?/.exec(line);
    if (m) {
      cur = { ecosystem: m[1], lines: [] };
      entries.push(cur);
      continue;
    }
    if (cur && /^\S/.test(line)) cur = null;
    if (cur) cur.lines.push(line);
  }
  return entries.map(({ ecosystem, lines: body }) => {
    const text = body.join('\n');
    const dir = /^\s+directory:\s*"?([^"\s]+)"?/m.exec(text);
    const days = [...text.matchAll(/^\s+([a-z-]+-days):\s*(\d+)/gm)].map((d) => ({
      key: d[1],
      value: Number(d[2]),
    }));
    const ignores = [];
    const re = /-\s+dependency-name:\s*"?([^"\n]+?)"?\s*\n(?:\s+versions:[^\n]*\n)?\s+update-types:\s*\[([^\]]*)\]/g;
    for (const ig of text.matchAll(re)) {
      ignores.push({
        name: ig[1].trim(),
        updateTypes: ig[2].split(',').map((t) => unquote(t)),
      });
    }
    return { ecosystem, directory: dir ? dir[1] : null, days, ignores, text };
  });
}
