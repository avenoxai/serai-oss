"use client";

import { createContext, useContext } from "react";
import { pickLocalized } from "@/lib/architecture/locale";
import type { Localized, Locale } from "@/lib/architecture/types";
import { UI_STRINGS, type ArchitectureUiStrings } from "@/lib/architecture/ui-strings";

export interface ArchCopy {
  locale: Locale;
  /** Interface chrome in the active locale. */
  s: ArchitectureUiStrings;
  /** Read one locale out of a bilingual content string (English fallback when blank). */
  t: (value: Localized | undefined) => string;
}

export function makeArchCopy(locale: Locale): ArchCopy {
  return { locale, s: UI_STRINGS[locale], t: (value) => pickLocalized(value, locale) };
}

export const ArchCopyContext = createContext<ArchCopy>(makeArchCopy("en"));

export function useArchCopy(): ArchCopy {
  return useContext(ArchCopyContext);
}
