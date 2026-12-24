import { dateLocale } from "../i18n/locale";
import { englishTranslator, type Translator } from "../i18n/translator";

export function formatRelativeTime(
  input: string | Date | number,
  opts: { now?: Date; i18n?: Translator } = {},
): string {
  const { now = new Date(), i18n = englishTranslator } = opts;
  const date = input instanceof Date ? input : new Date(input);
  const diffMs = now.getTime() - date.getTime();
  const diffMinutes = Math.floor(diffMs / 60_000);
  const diffHours = Math.floor(diffMs / 3_600_000);
  const diffDays = Math.floor(diffMs / 86_400_000);

  if (diffMinutes < 1) return i18n.t("time.justNow");
  if (diffMinutes < 60) return i18n.t("time.minutesAgo", { count: diffMinutes });
  if (diffHours < 24) return i18n.t("time.hoursAgo", { count: diffHours });
  if (diffDays < 30) return i18n.t("time.daysAgo", { count: diffDays });
  return date.toLocaleDateString(dateLocale(i18n.locale));
}
