import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const TYPES = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };

const ASSETS = new Map(['ticket.js', 'staff.js', 'style.css'].map((name) => {
  const body = readFileSync(new URL(`../public/${name}`, import.meta.url));
  const version = createHash('sha256').update(body).digest('hex').slice(0, 12);
  return [name, { body, url: `/static/${name}?v=${version}`, type: TYPES[name.split('.').pop()] }];
}));

export const assetUrl = (name) => ASSETS.get(name).url;

/** Serves /static/*. Returns false when the path is not an asset. */
export function serveAsset(req, res, path) {
  const asset = path.startsWith('/static/') && ASSETS.get(path.slice('/static/'.length));
  if (!asset || !['GET', 'HEAD'].includes(req.method)) return false;
  res.writeHead(200, {
    'Content-Type': asset.type,
    'Content-Length': asset.body.length,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : asset.body);
  return true;
}
