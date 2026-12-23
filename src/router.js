import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { serveAsset } from './assets.js';
import { parseDirectory, readJson, wholeNumber } from './config.js';
import { branchOfTicket } from './ids.js';

const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade'];

/** Finds the branch a request belongs to from the URL alone. */
export function branchOfPath(path) {
  const [, first, second, third] = path.split('/');
  if (first === 't' || first === 'staff') return second ?? null;
  if (first === 'ticket') return branchOfTicket(second);
  if (first === 'api' && second === 'ticket') return branchOfTicket(third);
  return null;
}

const forwardable = (headers) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP_BY_HOP.includes(name)));

/** A stateless reverse proxy. Run as many copies as needed; none of them holds any data. */
export function createRouter({ directory, timeoutMs = 10_000 }) {
  let cells = directory;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 256, timeout: 30_000 });

  const fail = (res, status, message, headers) => {
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
    res.end(`${message}\n`);
  };

  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    if (path === '/healthz') return fail(res, 200, 'ok');
    if (serveAsset(req, res, path)) return;
    const cell = cells.get(branchOfPath(path));
    if (!cell) return fail(res, 404, 'Not found');

    const forwardedFor = [req.headers['x-forwarded-for'], req.socket.remoteAddress].filter(Boolean).join(', ');
    const upstream = http.request({
      agent, hostname: cell.hostname, port: cell.port, method: req.method, path: req.url,
      headers: {
        ...forwardable(req.headers),
        ...(req.headers['transfer-encoding'] && { 'transfer-encoding': 'chunked' }),
        'x-forwarded-for': forwardedFor,
      },
    }, (reply) => {
      res.writeHead(reply.statusCode, forwardable(reply.headers));
      reply.pipe(res);
      reply.on('error', () => res.destroy());
    });
    upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => fail(res, 503, 'This branch is temporarily unavailable', { 'Retry-After': '5' }));
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on('close', () => agent.destroy());
  return Object.assign(server, { setDirectory(next) { cells = next; } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.env.DIRECTORY_FILE ?? 'config/directory.json';
  const router = createRouter({ directory: parseDirectory(readJson(file)) });
  router.listen(wholeNumber(process.env, 'PORT', 8080), () => {
    console.log(JSON.stringify({ level: 'info', role: 'router', port: router.address().port }));
  });
  // Move a branch between cells without a restart. A broken file keeps the old directory.
  process.on('SIGHUP', () => {
    try { router.setDirectory(parseDirectory(readJson(file))); console.log('{"level":"info","reloaded":true}'); }
    catch (error) { console.error(JSON.stringify({ level: 'error', reload: error.message })); }
  });
  process.once('SIGTERM', () => { router.close(() => process.exit(0)); router.closeIdleConnections(); });
}
