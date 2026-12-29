// Проверка разметки интерфейса: индикатор пересчёта и кнопка сброса фильтров
// должны реально присутствовать в файле, который отдаётся браузеру.
// Запуск: node --test scripts/ui.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = readFileSync(path.join(root, "public", "index.html"), "utf8");

test("индикатор пересчёта есть в разметке и в логике", () => {
  assert.match(html, /id="busy"/, "плашка состояния");
  assert.match(html, /class="ring"/, "крутящееся кольцо");
  assert.match(html, /id="toast"/, "тост «идёт расчёт» виден при прокрутке");
  assert.match(html, /Пересчёт данных…/, "подпись пересчёта");
  assert.match(html, /Загрузка данных…/, "подпись первой загрузки");
  assert.match(html, /busy-view/, "приглушение содержимого во время расчёта");
  assert.match(html, /inline-busy/, "индикатор по центру до первого ответа");
});

test("индикатор включается startBusy и снимается только stopBusy", () => {
  assert.match(html, /function startBusy\(/, "есть startBusy");
  assert.match(html, /function stopBusy\(/, "есть stopBusy");
  assert.match(html, /getElementById\("toast"\)\.hidden = false/, "тост включается");
  const showCount = (html.match(/getElementById\("busy"\)\.hidden = false/g) ?? []).length;
  const hideCount = (html.match(/getElementById\("busy"\)\.hidden = true/g) ?? []).length;
  assert.equal(showCount, 1, "включение ровно в одном месте");
  assert.equal(hideCount, 1, "выключение ровно в одном месте — внутри stopBusy");
  assert.match(html, /if \(!pending\) stopBusy\(\);/, "на 202 индикатор не снимается");
});

test("ответ 202 не снимает индикатор", () => {
  const branch = html.slice(html.indexOf("if (res.status === 202)"), html.indexOf("if (!res.ok)"));
  assert.ok(branch.length > 0, "ветка 202 найдена");
  assert.doesNotMatch(branch, /stopBusy\(/, "в ветке 202 нет остановки индикатора");
  assert.match(branch, /pending = setTimeout/, "вместо этого планируется следующий опрос");
});

test("кнопка сброса фильтров стоит в ряду фильтров и подсвечена", () => {
  assert.match(html, /id="resetFilters"/, "кнопка существует");
  assert.match(html, /Сбросить фильтры/, "подпись кнопки");
  assert.match(html, /\.btn\.reset\s*\{/, "стиль подсветки кнопки");
  const filtersBlock = html.slice(html.indexOf('class="filters"'), html.indexOf('class="kpis"'));
  assert.ok(filtersBlock.includes("resetFilters"), "кнопка внутри блока фильтров");
  assert.ok(filtersBlock.includes('id="mMonths"'), "рядом с выбором месяцев");
});

test("кнопка сброса включается только при активных фильтрах", () => {
  assert.match(html, /reset\.disabled = items\.length === 0 \|\| state\.loading/, "правило доступности");
  assert.match(html, /id="resetCount"/, "счётчик активных фильтров");
});

test("остатки старой кнопки-ссылки не висят в разметке", () => {
  assert.doesNotMatch(html, /id="reset"/, "старый идентификатор убран");
});
