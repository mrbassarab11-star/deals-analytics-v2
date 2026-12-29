// Сортировка таблиц: сравнение чисел, строк, дат и пустых значений.
// Запуск: node --test scripts/sort.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { compareRows, nextSort, sortRows } from "../public/sort.js";

const rows = [
  { name: "Сайт", amount: 300000, date: "2026-05-01" },
  { name: "Звонок", amount: 1200000, date: "2026-01-15" },
  { name: "Почта", amount: null, date: "2026-11-30" },
];

test("числа сортируются как числа, пустые — в конец", () => {
  const asc = sortRows(rows, { key: "amount", type: "number" }, "asc");
  assert.deepEqual(asc.map((r) => r.name), ["Сайт", "Звонок", "Почта"]);

  const desc = sortRows(rows, { key: "amount", type: "number" }, "desc");
  assert.deepEqual(desc.map((r) => r.name), ["Звонок", "Сайт", "Почта"], "пустое значение остаётся последним");
});

test("строки сортируются по локали ru", () => {
  const sorted = sortRows(rows, { key: "name", type: "text" }, "asc");
  assert.deepEqual(sorted.map((r) => r.name), ["Звонок", "Почта", "Сайт"]);
});

test("даты сортируются по ISO-строке", () => {
  const sorted = sortRows(rows, { key: "date", type: "date" }, "asc");
  assert.deepEqual(sorted.map((r) => r.date), ["2026-01-15", "2026-05-01", "2026-11-30"]);
});

test("деньги в строках с пробелами и знаками разбираются", () => {
  assert.ok(compareRows({ v: "1 200 000 ₽" }, { v: "300 000 ₽" }, { key: "v", type: "number" }) > 0);
});

test("тип определяется сам: ISO-дата и текст без подсказки", () => {
  assert.ok(compareRows({ v: "2026-02-01" }, { v: "2026-01-01" }, { key: "v" }) > 0);
  assert.ok(compareRows({ v: "б" }, { v: "а" }, { key: "v" }) > 0);
});

test("клик по заголовку: по возрастанию, по убыванию, исходный порядок", () => {
  assert.deepEqual(nextSort(null, "amount"), { key: "amount", direction: "asc" });
  assert.deepEqual(nextSort({ key: "amount", direction: "asc" }, "amount"), { key: "amount", direction: "desc" });
  assert.equal(nextSort({ key: "amount", direction: "desc" }, "amount"), null);
  assert.deepEqual(nextSort({ key: "amount", direction: "desc" }, "name"), { key: "name", direction: "asc" });
});

test("исходный массив не меняется", () => {
  const original = rows.map((r) => r.name);
  sortRows(rows, { key: "amount", type: "number" }, "asc");
  assert.deepEqual(rows.map((r) => r.name), original);
});
