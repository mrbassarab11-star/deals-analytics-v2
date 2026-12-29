// Контракт периода: границы, валидация, подпись.
// Запуск: node --test scripts/period.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { addDays, parsePeriod, periodLabel, PeriodError } from "../lib/period.js";

const NOW = new Date("2026-12-28T10:00:00Z");

const codeOf = (fn) => {
  try {
    fn();
  } catch (error) {
    return error instanceof PeriodError ? error.code : `not-period-error:${error?.message}`;
  }
  return "no-error";
};

test("без дат — последние 30 дней включительно", () => {
  const period = parsePeriod({}, { now: NOW });
  assert.equal(period.to, "2026-12-28");
  assert.equal(period.from, "2026-11-29");
  assert.equal(period.toExclusive, "2026-12-29");
  assert.equal(period.days, 30);
});

test("только одна дата — ошибка period_pair", () => {
  assert.equal(codeOf(() => parsePeriod({ from: "2026-12-01" }, { now: NOW })), "period_pair");
  assert.equal(codeOf(() => parsePeriod({ to: "2026-12-01" }, { now: NOW })), "period_pair");
});

test("from позже to — ошибка period_order", () => {
  assert.equal(
    codeOf(() => parsePeriod({ from: "2026-12-10", to: "2026-12-01" }, { now: NOW })),
    "period_order",
  );
});

test("больше трёх лет — ошибка period_range", () => {
  assert.equal(
    codeOf(() => parsePeriod({ from: "2020-01-01", to: "2025-01-01" }, { now: NOW })),
    "period_range",
  );
  const threeYears = parsePeriod({ from: "2023-12-28", to: "2026-12-28" }, { now: NOW });
  assert.equal(threeYears.days, 1097);
});

test("несуществующая дата и мусорный формат — ошибки", () => {
  assert.equal(
    codeOf(() => parsePeriod({ from: "2026-02-30", to: "2026-03-01" }, { now: NOW })),
    "period_invalid",
  );
  assert.equal(
    codeOf(() => parsePeriod({ from: "01.12.2026", to: "2026-12-01" }, { now: NOW })),
    "period_format",
  );
});

test("верхняя граница эксклюзивная: последний день входит", () => {
  const period = parsePeriod({ from: "2026-10-01", to: "2026-10-31" }, { now: NOW });
  assert.equal(period.toExclusive, "2026-11-01");
  assert.equal(period.days, 31);
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
});

test("подпись периода — по-русски, с обоими концами", () => {
  const period = parsePeriod({ from: "2026-10-01", to: "2026-10-31" }, { now: NOW });
  assert.equal(periodLabel(period), "1 октября 2026 — 31 октября 2026");
});
