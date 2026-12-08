import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  browserLocale,
  isTurkishLanguageTag,
  langParamFor,
  localeOfLanguageTag,
  parseLocale,
  pickLocalized,
  resolveLocale
} from "../lib/architecture/locale";

describe("parseLocale", () => {
  it.each([
    ["en", "en"],
    ["tr", "tr"],
    ["TR", "tr"],
    [" En ", "en"]
  ])("accepts %j as %s", (raw, expected) => {
    expect(parseLocale(raw)).toBe(expected);
  });

  it.each([undefined, null, "", "  ", "de", "tr-TR", "english", "türkçe", 1, {}])("rejects %j", (raw) => {
    expect(parseLocale(raw)).toBeUndefined();
  });
});

describe("isTurkishLanguageTag", () => {
  it.each(["tr", "tr-TR", "TR", "tr_CY", " tr-tr "])("treats %j as Turkish", (tag) => {
    expect(isTurkishLanguageTag(tag)).toBe(true);
  });

  it.each(["en-US", "de", "trv", "tru", "", undefined, null, "xx-tr"])("does not treat %j as Turkish", (tag) => {
    expect(isTurkishLanguageTag(tag)).toBe(false);
  });
});

describe("resolveLocale", () => {
  it("defaults to English with no signals", () => {
    expect(resolveLocale({})).toEqual({ locale: DEFAULT_LOCALE, source: "default" });
    expect(DEFAULT_LOCALE).toBe("en");
  });

  it.each([
    // query > storage > navigator > default
    [{ query: "tr", stored: "en", navigatorLanguage: "en-US" }, { locale: "tr", source: "query" }],
    [{ query: "en", stored: "tr", navigatorLanguage: "tr-TR" }, { locale: "en", source: "query" }],
    [{ query: null, stored: "tr", navigatorLanguage: "en-US" }, { locale: "tr", source: "storage" }],
    [{ query: null, stored: "en", navigatorLanguage: "tr-TR" }, { locale: "en", source: "storage" }],
    [{ query: null, stored: null, navigatorLanguage: "tr-TR" }, { locale: "tr", source: "navigator" }],
    [{ query: null, stored: null, navigatorLanguage: "en-GB" }, { locale: "en", source: "navigator" }],
    [{ query: null, stored: null, navigatorLanguage: "de-DE" }, { locale: "en", source: "default" }]
  ] as const)("resolves %j", (input, expected) => {
    expect(resolveLocale(input)).toEqual(expected);
  });

  it.each([
    [{ query: "fr", stored: "tr" }, { locale: "tr", source: "storage" }],
    [{ query: "", stored: "garbage", navigatorLanguage: "tr" }, { locale: "tr", source: "navigator" }],
    [{ query: "TR-tr", stored: "   ", navigatorLanguage: "trv" }, { locale: "en", source: "default" }]
  ] as const)("skips invalid higher-priority signals in %j", (input, expected) => {
    expect(resolveLocale(input)).toEqual(expected);
  });

  it("uses a stable, page-scoped storage key", () => {
    expect(LOCALE_STORAGE_KEY).toBe("serai.architecture.lang");
  });
});

describe("localeOfLanguageTag", () => {
  it.each([
    ["en", "en"],
    ["en-GB", "en"],
    ["EN_us", "en"],
    ["tr", "tr"],
    ["tr-TR", "tr"]
  ])("maps %j to %s", (tag, locale) => {
    expect(localeOfLanguageTag(tag)).toBe(locale);
  });

  it.each(["de", "eng", "trv", "", null, undefined, 7])("maps %j to nothing", (tag) => {
    expect(localeOfLanguageTag(tag)).toBeUndefined();
  });
});

describe("browserLocale", () => {
  it.each([
    [{ navigatorLanguages: ["de-DE", "tr-TR", "en"], navigatorLanguage: "de-DE" }, "tr"],
    [{ navigatorLanguages: ["fr", "en-US", "tr"], navigatorLanguage: "fr" }, "en"],
    // navigator.languages wins over navigator.language when it names a supported locale…
    [{ navigatorLanguages: ["tr"], navigatorLanguage: "en-US" }, "tr"],
    // …and navigator.language is the fallback when the list names none.
    [{ navigatorLanguages: ["de", "fr"], navigatorLanguage: "tr-TR" }, "tr"],
    [{ navigatorLanguages: [], navigatorLanguage: "en-GB" }, "en"],
    [{ navigatorLanguages: null, navigatorLanguage: "tr" }, "tr"]
  ] as const)("resolves %j to %s", (input, locale) => {
    expect(browserLocale(input)).toBe(locale);
  });

  it("is undefined when the browser names neither language", () => {
    expect(browserLocale({ navigatorLanguages: ["de", "ja"], navigatorLanguage: "de" })).toBeUndefined();
    expect(browserLocale({})).toBeUndefined();
  });
});

describe("resolveLocale with navigator.languages", () => {
  it("consults navigator.languages before navigator.language", () => {
    expect(resolveLocale({ navigatorLanguages: ["de-DE", "tr-TR"], navigatorLanguage: "de-DE" })).toEqual({
      locale: "tr",
      source: "navigator"
    });
  });

  it("still ranks the query and the saved choice above the browser", () => {
    expect(resolveLocale({ query: "en", navigatorLanguages: ["tr"] })).toEqual({ locale: "en", source: "query" });
    expect(resolveLocale({ stored: "en", navigatorLanguages: ["tr"] })).toEqual({ locale: "en", source: "storage" });
  });
});

describe("langParamFor", () => {
  it.each([
    ["tr", "en", "tr"],
    ["en", "tr", "en"],
    ["tr", "tr", null],
    ["en", "en", null]
  ] as const)("writes ?lang only when the choice (%s) differs from the browser's own (%s)", (chosen, browser, expected) => {
    expect(langParamFor(chosen, browser)).toBe(expected);
  });
});

describe("pickLocalized", () => {
  it("returns the requested locale", () => {
    expect(pickLocalized({ en: "Receipts", tr: "Makbuzlar" }, "tr")).toBe("Makbuzlar");
    expect(pickLocalized({ en: "Receipts", tr: "Makbuzlar" }, "en")).toBe("Receipts");
  });

  it.each(["", "   "])("falls back to English when the translation is %j", (tr) => {
    expect(pickLocalized({ en: "Receipts", tr }, "tr")).toBe("Receipts");
  });

  it("returns an empty string for a missing value", () => {
    expect(pickLocalized(undefined, "tr")).toBe("");
  });
});
