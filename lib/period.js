// Период отчёта: разбор, валидация и подпись.
// Даты — календарные (YYYY-MM-DD) без времени. Верхняя граница в фильтре
// портала эксклюзивная, поэтому последний выбранный день входит в расчёт.

export class PeriodError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PeriodError";
    this.code = code;
  }
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS_GENITIVE = [
  "января",
  "февраля",
  "марта",
  "апреля",
  "мая",
  "июня",
  "июля",
  "августа",
  "сентября",
  "октября",
  "ноября",
  "декабря",
];

const dayMs = 86_400_000;

function parseIso(value, field) {
  const match = ISO_DATE.exec(String(value ?? ""));
  if (!match) throw new PeriodError("period_format", `${field}: ожидается дата вида ГГГГ-ММ-ДД`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new PeriodError("period_invalid", `${field}: такой даты нет в календаре`);
  }
  return date;
}

const iso = (date) => date.toISOString().slice(0, 10);

export function addDays(value, days) {
  const date = parseIso(value, "date");
  return iso(new Date(date.getTime() + days * dayMs));
}

function shiftYears(date, years) {
  return new Date(Date.UTC(date.getUTCFullYear() + years, date.getUTCMonth(), date.getUTCDate()));
}

/**
 * Разбирает запрос периода. Обе даты — вместе или ни одной (тогда последние
 * 30 дней). Возвращает включительный `to` и эксклюзивную границу для портала.
 *
 * @param {{ from?: string, to?: string }} input
 * @param {{ now?: Date, defaultDays?: number }} options
 * @returns {{ from: string, to: string, toExclusive: string, days: number, source: string }}
 */
export function parsePeriod(input = {}, { now = new Date(), defaultDays = 30 } = {}) {
  const rawFrom = input.from ?? input.fromDate ?? null;
  const rawTo = input.to ?? input.toDate ?? null;
  const hasFrom = rawFrom !== null && rawFrom !== undefined && String(rawFrom).trim() !== "";
  const hasTo = rawTo !== null && rawTo !== undefined && String(rawTo).trim() !== "";

  if (hasFrom !== hasTo) {
    throw new PeriodError("period_pair", "Укажите обе даты периода: начало и конец.");
  }

  if (!hasFrom) {
    const toDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const fromDate = new Date(toDate.getTime() - (defaultDays - 1) * dayMs);
    const period = { from: iso(fromDate), to: iso(toDate) };
    return finalize(period, "default");
  }

  const fromDate = parseIso(rawFrom, "from");
  const toDate = parseIso(rawTo, "to");
  if (fromDate > toDate) {
    throw new PeriodError("period_order", "Начало периода позже конца — поменяйте даты местами.");
  }
  if (fromDate < shiftYears(toDate, -3)) {
    throw new PeriodError("period_range", "Период не может быть длиннее трёх лет.");
  }
  return finalize({ from: iso(fromDate), to: iso(toDate) }, "custom");
}

function finalize({ from, to }, source) {
  const days = Math.round((parseIso(to, "to").getTime() - parseIso(from, "from").getTime()) / dayMs) + 1;
  return { from, to, toExclusive: addDays(to, 1), days, source };
}

/** Подпись периода: «1 октября 2026 — 31 октября 2026». */
export function periodLabel(period) {
  if (!period?.from || !period?.to) return "";
  const label = (value) => {
    const date = parseIso(value, "date");
    return `${date.getUTCDate()} ${MONTHS_GENITIVE[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
  };
  return `${label(period.from)} — ${label(period.to)}`;
}

/** Короткая подпись для шапки: «01.10.2026 — 31.10.2026 (31 день)». */
export function periodShort(period) {
  const short = (value) => String(value ?? "").split("-").reverse().join(".");
  return `${short(period?.from)} — ${short(period?.to)}`;
}
