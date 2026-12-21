import { useEffect, useMemo, useState } from "react";
import {
  getLoadedTranslation,
  isLanguage,
  loadTranslation,
  sourceTranslation,
  type Language,
  type Translate,
} from "@/i18n/language";
import { pageFields } from "./knowledge-page-fields";

/** Only a supported page language awaiting its catalog needs a loading state. */
export function useKnowledgeTranslation(
  markdown: string,
): Translate | undefined {
  const tag = useMemo(() => pageFields(markdown).language, [markdown]);
  const language = isLanguage(tag) ? tag : sourceTranslation.language;
  const [resolved, setResolved] = useState<{
    language: Language;
    t: Translate;
  }>();
  const pageT =
    getLoadedTranslation(language)?.t ??
    (resolved?.language === language ? resolved.t : undefined);

  useEffect(() => {
    if (pageT) return;
    let active = true;
    void loadTranslation(language)
      .catch(() => sourceTranslation)
      .then(({ t }) => {
        if (active) setResolved({ language, t });
      });
    return () => {
      active = false;
    };
  }, [language, pageT]);
  return pageT;
}
