import { assetUrl } from './assets.js';
import { LANGUAGES, MESSAGES } from './i18n.js';

class Html { constructor(text) { this.text = text; } }
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const render = (v) => {
  if (v instanceof Html) return v.text;
  if (Array.isArray(v)) return v.map(render).join('');
  if (v === null || v === undefined || v === false) return '';
  return String(v).replace(/[&<>"']/g, (c) => ENTITIES[c]);
};
/** Escapes every value unless it was itself built with html``. */
export const html = (strings, ...values) =>
  new Html(strings.reduce((out, s, i) => out + render(values[i - 1]) + s));

const NAMES = { de: 'Deutsch', fr: 'Français', it: 'Italiano', en: 'English' };
const minutes = (seconds) => (seconds === null ? null : Math.max(1, Math.ceil(seconds / 60)));

function page({ lang, title, body, script, refresh, query = '' }) {
  const t = MESSAGES[lang];
  return html`<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="${assetUrl('style.css')}">
${refresh && html`<noscript><meta http-equiv="refresh" content="10"></noscript>`}
${script && html`<script src="${assetUrl(script)}" defer></script>`}
</head>
<body>
<main>
${body}
<nav aria-label="${t.language}">${LANGUAGES.map((l) =>
    html`<a href="?${query}lang=${l}" lang="${l}" ${l === lang && html`aria-current="true"`}>${NAMES[l]}</a> `)}</nav>
</main>
</body>
</html>
`.text;
}

export function entryPage({ lang, branch, waiting, requestKey }) {
  const t = MESSAGES[lang];
  return page({ lang, title: branch.name, body: html`
<h1>${branch.name}</h1>
<dl><dt>${t.peopleWaiting}</dt><dd>${waiting}</dd></dl>
<form method="post" action="/t/${branch.id}">
<input type="hidden" name="request" value="${requestKey}">
<button>${t.takeTicket}</button>
</form>` });
}

export function ticketPage({ lang, branch, id, ticket }) {
  const t = MESSAGES[lang];
  const show = (...statuses) =>
    html`data-show="${statuses.join(' ')}" ${!statuses.includes(ticket.status) && html`hidden`}`;
  const wait = minutes(ticket.estimatedWaitSeconds);
  return page({ lang, title: `${ticket.number} · ${branch.name}`, script: 'ticket.js', refresh: true, body: html`
<div data-api="/api/ticket/${id}" data-status="${ticket.status}">
<h1>${branch.name}</h1>
<p>${t.yourNumber}</p>
<p class="number">${ticket.number}</p>
<section ${show('waiting')}>
<dl>
<dt>${t.peopleAhead}</dt><dd data-field="peopleAhead">${ticket.peopleAhead}</dd>
<dt>${t.nowServing}</dt><dd data-field="nowServing">${ticket.nowServing.map((s) => s.number).join(', ') || '–'}</dd>
<dt data-needs="estimatedWait" ${wait === null && html`hidden`}>${t.estimatedWait}</dt>
<dd data-needs="estimatedWait" data-field="estimatedWait" ${wait === null && html`hidden`}>${wait}</dd>
</dl>
<p class="note">${t.stayHint}</p>
</section>
<section role="alert" ${show('called')}>
<p class="turn">${t.yourTurn}</p>
<p class="big">${t.goToCounter} <span data-field="counter">${ticket.counter}</span></p>
<p>${t.comeWithin}: <span data-field="comeWithin">${minutes(ticket.secondsLeft)}</span></p>
</section>
<p class="big" ${show('served')}>${t.served}</p>
<p class="big" ${show('cancelled')}>${t.cancelled}</p>
<p class="big" ${show('no_show')}>${t.noShow}</p>
<p class="big" ${show('expired')}>${t.expired}</p>
<form method="post" action="/api/ticket/${id}/cancel" ${show('waiting', 'called')}>
<button class="quiet">${t.cancel}</button>
</form>
<a class="button" href="/t/${branch.id}" ${show('served', 'cancelled', 'no_show', 'expired')}>${t.newTicket}</a>
</div>
<p class="warn" role="status" data-offline hidden>${t.offline}</p>` });
}

export function messagePage({ lang, message, branch }) {
  const t = MESSAGES[lang];
  return page({ lang, title: t[message], body: html`
<h1>${t[message]}</h1>
${branch && html`<a class="button" href="/t/${branch.id}">${t.newTicket}</a>`}` });
}

export function counterChoicePage({ lang, branch }) {
  const t = MESSAGES[lang];
  return page({ lang, title: `${t.staffTitle} · ${branch.name}`, body: html`
<h1>${branch.name}</h1>
<p>${t.chooseCounter}</p>
${Array.from({ length: branch.counters }, (_, i) =>
    html`<a class="button" href="/staff/${branch.id}?counter=${i + 1}">${t.counter} ${i + 1}</a>`)}` });
}

export function counterPage({ lang, branch, counter, view, stale }) {
  const t = MESSAGES[lang];
  return page({ lang, title: `${t.counter} ${counter} · ${branch.name}`, script: 'staff.js', refresh: true,
    query: `counter=${counter}&`, body: html`
<h1>${branch.name} · ${t.counter} ${counter}</h1>
${stale && html`<p class="warn" role="alert">${t.stale}</p>`}
<p>${t.currentNumber}</p>
<p class="number" data-live="current">${view.current ?? '–'}</p>
<dl><dt>${t.peopleWaiting}</dt><dd data-live="waiting">${view.waiting}</dd></dl>
<form method="post" action="/staff/${branch.id}/next">
<input type="hidden" name="counter" value="${counter}">
<input type="hidden" name="last" value="${view.last}" data-live="last" autocomplete="off">
<button>${t.callNext}</button>
</form>
<p class="warn" role="status" data-offline hidden>${t.offline}</p>` });
}
