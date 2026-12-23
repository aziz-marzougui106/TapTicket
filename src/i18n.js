import { readFileSync } from 'node:fs';

export const LANGUAGES = ['de', 'fr', 'it', 'en'];

export const MESSAGES = Object.fromEntries(LANGUAGES.map((lang) => [
  lang, JSON.parse(readFileSync(new URL(`../locales/${lang}.json`, import.meta.url), 'utf8')),
]));

/** Best supported language in an Accept-Language header, or null. */
export function fromAcceptLanguage(header = '') {
  return header.split(',')
    .map((part) => {
      const [tag, ...params] = part.trim().toLowerCase().split(';');
      const q = params.map((s) => s.trim()).find((s) => s.startsWith('q='));
      return { lang: tag.split('-')[0], q: q ? Number(q.slice(2)) : 1 };
    })
    .filter(({ lang, q }) => LANGUAGES.includes(lang) && q > 0)
    .sort((a, b) => b.q - a.q)[0]?.lang ?? null;
}
