// Language resolution for serai.run/architecture. Pure: the page passes in whatever the browser
// reports so the precedence is testable without a DOM.
//
// Precedence (first usable signal wins): ?lang= query > saved choice > browser language > English.
// Server rendering always uses English; the client resolves and switches after hydration.

import { LOCALES, type Locale, type Localized } from "./types";

export const DEFAULT_LOCALE: Locale = "en";

/** localStorage key for the visitor's explicit language choice. */
export const LOCALE_STORAGE_KEY = "serai.architecture.lang";

/** Parse an explicit locale code (`en` / `tr`, case- and whitespace-insensitive). */
export function parseLocale(raw: unknown): Locale | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return (LOCALES as readonly string[]).includes(normalized) ? (normalized as Locale) : undefined;
}

/**
 * True when a BCP-47 browser language is Turkish: `tr`, `tr-TR`, `tr_CY`… The primary subtag must
 * be exactly `tr`, so an unrelated three-letter code that merely starts with "tr" does not count.
 */
export function isTurkishLanguageTag(tag: unknown): boolean {
  return typeof tag === "string" && /^tr(?:[-_]|$)/i.test(tag.trim());
}

export type LocaleSource = "query" | "storage" | "navigator" | "default";

/** The supported locale a browser language tag names (`en-GB` → en, `tr_CY` → tr), if any. */
export function localeOfLanguageTag(tag: unknown): Locale | undefined {
  if (isTurkishLanguageTag(tag)) return "tr";
  if (typeof tag === "string" && /^en(?:[-_]|$)/i.test(tag.trim())) return "en";
  return undefined;
}

/**
 * The locale the browser asks for on its own: the first entry of `navigator.languages` that is
 * English or Turkish (so `["de-DE", "tr-TR", "en"]` → tr), else `navigator.language`.
 */
export function browserLocale(input: {
  navigatorLanguages?: readonly (string | null | undefined)[] | null;
  navigatorLanguage?: string | null;
}): Locale | undefined {
  for (const tag of input.navigatorLanguages ?? []) {
    const locale = localeOfLanguageTag(tag);
    if (locale) return locale;
  }
  return localeOfLanguageTag(input.navigatorLanguage);
}

export function resolveLocale(input: {
  query?: string | null;
  stored?: string | null;
  navigatorLanguages?: readonly (string | null | undefined)[] | null;
  navigatorLanguage?: string | null;
}): { locale: Locale; source: LocaleSource } {
  const fromQuery = parseLocale(input.query);
  if (fromQuery) return { locale: fromQuery, source: "query" };
  const fromStorage = parseLocale(input.stored);
  if (fromStorage) return { locale: fromStorage, source: "storage" };
  const fromBrowser = browserLocale(input);
  if (fromBrowser) return { locale: fromBrowser, source: "navigator" };
  return { locale: DEFAULT_LOCALE, source: "default" };
}

/**
 * What `?lang=` should say after the visitor picks a language: the choice when it differs from
 * what their browser would show them anyway, otherwise nothing. A shared link then carries the
 * language only when it matters (a Turkish page sent from an English browser), a visitor who
 * picks their own browser language gets a clean URL, and switching back removes the parameter.
 * The saved choice (localStorage) is what keeps the language across visits either way.
 */
export function langParamFor(chosen: Locale, browserDefault: Locale): Locale | null {
  return chosen === browserDefault ? null : chosen;
}

/**
 * Read one locale out of a bilingual string. Falls back to English when the requested locale is
 * blank, so a half-translated record renders in English instead of as an empty element.
 */
export function pickLocalized(value: Localized | undefined, locale: Locale): string {
  if (!value) return "";
  const preferred = value[locale];
  if (typeof preferred === "string" && preferred.trim().length > 0) return preferred;
  return typeof value.en === "string" ? value.en : "";
}
