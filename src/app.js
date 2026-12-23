import http from 'node:http';
import { serveAsset } from './assets.js';
import { staffAllowed } from './auth.js';
import { fromAcceptLanguage, LANGUAGES } from './i18n.js';
import { branchOfTicket, newSecret, SECRET } from './ids.js';
import { RateLimiter } from './rate-limit.js';
import * as views from './views.js';

const MAX_BODY = 1024;
const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
    + "img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // Ticket URLs are secrets: never leak them to other sites.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

class HttpError extends Error {
  constructor(status, message, { headers = {}, branch } = {}) {
    super(message);
    Object.assign(this, { status, headers, branch });
  }
}

const ROUTES = [
  ['GET', /^\/t\/([^/]+)$/, 'entry'],
  ['POST', /^\/t\/([^/]+)$/, 'take'],
  ['GET', /^\/ticket\/([^/]+)$/, 'ticket'],
  ['GET', /^\/api\/ticket\/([^/]+)$/, 'ticketJson'],
  ['POST', /^\/api\/ticket\/([^/]+)\/cancel$/, 'cancel'],
  ['GET', /^\/staff\/([^/]+)$/, 'staff'],
  ['POST', /^\/staff\/([^/]+)\/next$/, 'next'],
  ['GET', /^\/staff\/([^/]+)\/stats$/, 'stats'],
  ['GET', /^\/healthz$/, 'health'],
];

function readCookies(req) {
  return Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => {
    const i = c.indexOf('=');
    return [c.slice(0, i).trim(), c.slice(i + 1).trim()];
  }));
}

async function readForm(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'badRequest', { headers: { Connection: 'close' } });
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

/** Browsers say where a form was sent from. Refuse forms sent from other sites. */
function checkSameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  const { origin, host } = req.headers;
  const foreign = site ? !['same-origin', 'none'].includes(site)
    : origin !== undefined && (!URL.canParse(origin) || new URL(origin).host !== host);
  if (foreign) throw new HttpError(403, 'badRequest');
}

/**
 * @param {Map<string, {branch: object, queue: import('./queue.js').Queue}>} branches
 */
export function createApp({ branches, staffSecret, rateLimit, trustedProxies = 0, secureCookies = true,
  clock = Date.now, log = (entry) => console.error(JSON.stringify(entry)) }) {
  const limiter = new RateLimiter(rateLimit);

  const clientIp = (req) => {
    const hops = [...(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      req.socket.remoteAddress];
    // Only the entries added by our own proxies can be believed; count from the right.
    return hops[Math.max(0, hops.length - 1 - trustedProxies)];
  };

  const cookie = (name, value, path, maxAge) =>
    `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secureCookies ? '; Secure' : ''}`;

  const findBranch = (id) => {
    const found = branches.get(id);
    if (!found) throw new HttpError(404, 'notFound');
    return found;
  };

  const findTicket = (id) => {
    const branchId = branchOfTicket(id);
    if (!branchId) throw new HttpError(404, 'notFound');
    return findBranch(branchId);
  };

  const findStaffBranch = (req, id) => {
    const found = findBranch(id);
    if (!staffAllowed(req.headers.authorization, staffSecret, id)) {
      throw new HttpError(401, 'badRequest',
        { headers: { 'WWW-Authenticate': `Basic realm="TapTicket ${id}", charset="UTF-8"` } });
    }
    return found;
  };

  const parseCounter = (value, branch) => {
    const counter = /^\d{1,2}$/.test(value ?? '') ? Number(value) : 0;
    if (counter < 1 || counter > branch.counters) throw new HttpError(400, 'badRequest');
    return counter;
  };

  const redirect = (location, headers) => ({ status: 303, headers: { Location: location, ...headers } });
  const json = (body) => ({ json: body });

  const activeTicket = (cookies, { branch, queue }, now) =>
    (branchOfTicket(cookies.ticket) === branch.id && queue.isActive(cookies.ticket, now) ? cookies.ticket : null);

  const handlers = {
    entry({ param, cookies, now, lang }) {
      const found = findBranch(param);
      const ticket = activeTicket(cookies, found, now);
      if (ticket) return redirect(`/ticket/${ticket}`);
      const { branch, queue } = found;
      return { html: views.entryPage({
        lang: lang(branch), branch, waiting: queue.waitingCount(now), requestKey: newSecret(),
      }) };
    },

    async take({ req, param, cookies, now }) {
      const found = findBranch(param);
      const requestKey = (await readForm(req)).get('request') ?? '';
      if (!SECRET.test(requestKey)) throw new HttpError(400, 'badRequest');
      const { branch, queue } = found;
      let id = activeTicket(cookies, found, now);
      if (!id) {
        // Keyed per branch, because mobile networks put many people behind one address.
        if (!queue.hasRequest(requestKey) && !limiter.allow(`${branch.id} ${clientIp(req)}`, now)) {
          throw new HttpError(429, 'tooMany', { headers: { 'Retry-After': limiter.secondsUntilReset(now) } });
        }
        id = queue.issue(requestKey, now);
      }
      return redirect(`/ticket/${id}`, { 'Set-Cookie': cookie('ticket', id, `/t/${branch.id}`, 86400) });
    },

    ticket({ param, now, lang }) {
      const { branch, queue } = findTicket(param);
      const ticket = queue.view(param, now);
      if (!ticket) throw new HttpError(404, 'expired', { branch });
      return { html: views.ticketPage({ lang: lang(branch), branch, id: param, ticket }) };
    },

    ticketJson({ param, now }) {
      const ticket = findTicket(param).queue.view(param, now);
      return ticket ? json(ticket) : { status: 404, json: { error: 'not_found' } };
    },

    cancel({ param, now }) {
      findTicket(param).queue.cancel(param, now);
      return redirect(`/ticket/${param}`);
    },

    staff({ req, param, query, now, lang }) {
      const { branch, queue } = findStaffBranch(req, param);
      if (!query.has('counter')) return { html: views.counterChoicePage({ lang: lang(branch), branch }) };
      const counter = parseCounter(query.get('counter'), branch);
      return { html: views.counterPage({
        lang: lang(branch), branch, counter, view: queue.counterView(counter, now), stale: query.has('stale'),
      }) };
    },

    async next({ req, param, now }) {
      const { branch, queue } = findStaffBranch(req, param);
      const form = await readForm(req);
      const counter = parseCounter(form.get('counter'), branch);
      const last = form.get('last') ?? '';
      if (!/^\d{1,9}$/.test(last)) throw new HttpError(400, 'badRequest');
      const result = queue.callNext(counter, Number(last), now);
      return redirect(`/staff/${branch.id}?counter=${counter}${result === 'stale' ? '&stale=1' : ''}`);
    },

    stats({ req, param, now }) {
      return json(findStaffBranch(req, param).queue.stats(now));
    },

    // Touches a database, so a cell that lost its disk reports itself as unhealthy.
    health({ now }) {
      branches.values().next().value.queue.waitingCount(now);
      return json({ ok: true, branches: branches.size });
    },
  };

  async function respond(req, url) {
    const cookies = readCookies(req);
    const chosen = url.searchParams.get('lang');
    const setLanguage = LANGUAGES.includes(chosen);
    const lang = (branch) => (setLanguage ? chosen : null)
      ?? (LANGUAGES.includes(cookies.lang) ? cookies.lang : null)
      ?? fromAcceptLanguage(req.headers['accept-language']) ?? branch?.language ?? 'en';
    let result;
    try {
      const matches = ROUTES.map(([method, pattern, name]) => ({ method, name, match: pattern.exec(url.pathname) }))
        .filter((r) => r.match);
      if (matches.length === 0) throw new HttpError(404, 'notFound');
      const method = req.method === 'HEAD' ? 'GET' : req.method;
      const route = matches.find((r) => r.method === method);
      if (!route) throw new HttpError(405, 'badRequest', { headers: { Allow: matches.map((r) => r.method).join(', ') } });
      if (method === 'POST') checkSameOrigin(req);
      result = await handlers[route.name]({ req, param: route.match[1], query: url.searchParams, cookies, now: clock(), lang });
    } catch (error) {
      const known = error instanceof HttpError;
      // The path is left out on purpose: it can contain a ticket id.
      if (!known) log({ level: 'error', method: req.method, error: error.stack });
      const { status, message, headers, branch } = known ? error : { status: 500, message: 'serverError' };
      result = { status, headers, html: views.messagePage({ lang: lang(branch), message, branch }) };
    }
    if (setLanguage) {
      const others = result.headers?.['Set-Cookie'];
      result.headers = { ...result.headers, 'Set-Cookie': [others, cookie('lang', chosen, '/', 31536000)].filter(Boolean) };
    }
    return result;
  }

  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (serveAsset(req, res, path)) return;
    const url = new URL('http://localhost');
    url.pathname = path;
    url.search = req.url.slice(path.length);
    const { status = 200, headers, html, json: data } = await respond(req, url);
    const body = data === undefined ? html ?? '' : JSON.stringify(data);
    res.writeHead(status, {
      ...HEADERS,
      'Content-Type': data === undefined ? 'text/html; charset=utf-8' : 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...headers,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  // Longer than the router keeps idle connections, so it never reuses one we are closing.
  server.keepAliveTimeout = 65_000;
  return server;
}
