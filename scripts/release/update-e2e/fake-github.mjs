#!/usr/bin/env node
// Serves a staged desktop release the way github.com serves a published one,
// so an installed Meza, started with
//   --host-resolver-rules="MAP github.com 127.0.0.1:<port>" --ignore-certificate-errors
// finds, downloads and installs it with its own, unmodified update config.
//
// usage: fake-github.mjs <dir with latest*.yml and the files> <tag> <port> <cert.pem> <key.pem> [<slow-flag>]
// Logs each request on stdout, so a test can see what the app fetched.
// While the file <slow-flag> exists, update checks are answered 3s late, so a
// test can watch the "updating" box through the check "Restart to update"
// makes (the app waits 5s for it).
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:https';
import path from 'node:path';

const [dir, tag, port, cert, key, slowFlag] = process.argv.slice(2);
if (!key) {
  console.error('usage: fake-github.mjs <dir> <tag> <port> <cert.pem> <key.pem>');
  process.exit(2);
}
const base = '/mezalabs/meza/releases';

const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>tag:github.com,2008:https://github.com/mezalabs/meza/releases</id>
  <title>Release notes from meza</title>
  <updated>2026-01-01T00:00:00Z</updated>
  <entry>
    <id>tag:github.com,2008:Repository/1/${tag}</id>
    <updated>2026-01-01T00:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com${base}/tag/${tag}"/>
    <title>${tag}</title>
    <content type="html">Staged for the update test</content>
  </entry>
</feed>
`;

createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
  const url = new URL(req.url ?? '/', 'https://github.com');
  console.log(`${req.method} ${url.pathname}`);
  if (slowFlag && existsSync(slowFlag) && !url.pathname.includes('/download/')) {
    await new Promise((r) => setTimeout(r, 3000));
  }
  if (url.pathname === `${base}.atom`) {
    res.writeHead(200, { 'content-type': 'application/atom+xml' }).end(atom);
    return;
  }
  if (url.pathname === `${base}/latest`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ tag_name: tag }));
    return;
  }
  const prefix = `${base}/download/${tag}/`;
  const name = url.pathname.startsWith(prefix)
    ? decodeURIComponent(url.pathname.slice(prefix.length))
    : '';
  const file = path.join(dir, path.basename(name));
  let size = -1;
  try {
    if (name && path.basename(name) === name) size = statSync(file).size;
  } catch {}
  if (size < 0) {
    res.writeHead(404).end('Not Found');
    return;
  }
  // Ranges are how electron-updater fetches differential blocks.
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : size - 1;
    res.writeHead(206, {
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${size}`,
      'accept-ranges': 'bytes',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes' });
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}).listen(Number(port), '127.0.0.1', () => {
  console.log(`serving ${tag} from ${dir} on 127.0.0.1:${port}`);
});
