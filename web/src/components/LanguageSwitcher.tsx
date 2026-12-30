import { useTranslation } from "react-i18next";
import { type Language, SUPPORTED_LANGUAGES } from "../i18n";

/** Compact language toggle for the navbar. */
export default function LanguageSwitcher() {
  const { t, i18n } = useTranslation();
  const current = (
    SUPPORTED_LANGUAGES.includes(i18n.resolvedLanguage as Language)
      ? i18n.resolvedLanguage
      : "en"
  ) as Language;

  return (
    <select
      value={current}
      onChange={(e) => i18n.changeLanguage(e.target.value)}
      aria-label={t("language.label")}
      className="h-10 rounded-md border border-slate-600 bg-slate-800 px-0.5 text-xs text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 sm:h-8 sm:px-2"
    >
      {SUPPORTED_LANGUAGES.map((lng) => (
        <option key={lng} value={lng} lang={lng}>
          {t(`language.${lng}`)}
        </option>
      ))}
    </select>
  );
}
