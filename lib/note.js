// Аналитическая записка в PDF по тому же снимку, что и дашборд.
// Рисуется своим PDF-писателем (lib/pdf.js): шрифты с кириллицей лежат в
// fonts/ и вшиваются в файл, поэтому внешние пакеты для сборки не нужны.

import path from "node:path";
import { fileURLToPath } from "node:url";

import { PdfDoc } from "./pdf.js";
import { periodLabel } from "./period.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FONTS = path.join(__dirname, "..", "fonts");

const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 46;
const CONTENT = PAGE.width - MARGIN * 2;

const INK = [25, 22, 18];
const MUTED = [123, 114, 102];
const RULE = [216, 207, 190];
const SOFT_RULE = [236, 228, 214];
const ACCENT = [168, 69, 47];
const OLIVE = [92, 122, 61];
const SLATE = [63, 91, 107];
const PAPER_TINT = [247, 242, 232];
const NEUTRAL_BAR = [138, 143, 122];

const nf = (value) => new Intl.NumberFormat("ru-RU").format(Math.round(value ?? 0));
const money = (value) => {
  const v = Math.round(value ?? 0);
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(".", ",")} млн ₽`;
  if (Math.abs(v) >= 100_000) return `${Math.round(v / 1000)} тыс. ₽`;
  return `${nf(v)} ₽`;
};
const pc = (value) => (value === null || value === undefined ? "—" : `${String(value).replace(".", ",")}%`);
const monthLabel = (key) => `${key.slice(5)}.${key.slice(0, 4)}`;

/** Собирает записку и возвращает готовый Buffer с PDF. */
export function buildNote(metrics, { portalDomain = "", generatedAt = new Date() } = {}) {
  const doc = new PdfDoc({
    width: PAGE.width,
    height: PAGE.height,
    fonts: {
      regular: path.join(FONTS, "NotoSans-Regular.ttf"),
      bold: path.join(FONTS, "NotoSans-Bold.ttf"),
      display: path.join(FONTS, "NotoSerif-Bold.ttf"),
    },
  });

  const bottom = PAGE.height - MARGIN - 26;
  let y = MARGIN;

  const ensure = (height) => {
    if (y + height > bottom) {
      doc.addPage();
      y = MARGIN;
    }
  };

  function drawLines(lines, { x = MARGIN, size = 9.5, font = "regular", color = INK, lineHeight = size * 1.45 } = {}) {
    lines.forEach((line, index) => {
      doc.text(line, x, y + index * lineHeight, { size, font, color });
    });
    y += lines.length * lineHeight;
  }

  function h1(title) {
    ensure(46);
    y += 8;
    doc.text(title, MARGIN, y, { size: 15, font: "display", color: INK });
    y += 22;
    doc.line(MARGIN, y, PAGE.width - MARGIN, y, { color: INK, width: 1 });
    y += 12;
  }

  function para(text, { size = 9.5, color = INK, gap = 9 } = {}) {
    const lines = doc.wrap(text, size, CONTENT, "regular");
    ensure(lines.length * size * 1.45 + gap);
    drawLines(lines, { size, color });
    y += gap;
  }

  function callout(title, text) {
    const lines = doc.wrap(text, 9.2, CONTENT - 30, "regular");
    const height = lines.length * 9.2 * 1.45 + 34;
    ensure(height + 8);
    doc.rect(MARGIN, y, CONTENT, height, { fill: PAPER_TINT });
    doc.rect(MARGIN, y, 3, height, { fill: ACCENT });
    doc.text(title.toUpperCase(), MARGIN + 15, y + 9, { size: 8.4, font: "bold", color: ACCENT });
    lines.forEach((line, index) => {
      doc.text(line, MARGIN + 15, y + 24 + index * 9.2 * 1.45, { size: 9.2, font: "regular", color: [61, 55, 47] });
    });
    y += height + 12;
  }

  function kpis(items) {
    const cols = 3;
    const cellWidth = CONTENT / cols;
    const cellHeight = 48;
    const rows = Math.ceil(items.length / cols);
    ensure(rows * cellHeight + 6);
    items.forEach((item, index) => {
      const col = index % cols;
      const row = Math.floor(index / cols);
      const x = MARGIN + col * cellWidth;
      const top = y + row * cellHeight;
      doc.text(item.label.toUpperCase(), x, top, { size: 7.2, font: "regular", color: MUTED });
      doc.text(item.value, x, top + 11, { size: 13, font: "bold", color: INK });
      if (item.note) doc.text(item.note, x, top + 28, { size: 7.2, font: "regular", color: MUTED });
    });
    y += rows * cellHeight + 6;
  }

  function hbars(items, { suffix, color = SLATE } = {}) {
    const labelWidth = 150;
    const valueWidth = 130;
    const barWidth = CONTENT - labelWidth - valueWidth;
    const peak = Math.max(...items.map((item) => item.value), 1);
    const rowHeight = 16;
    ensure(items.length * rowHeight + 8);
    items.forEach((item, index) => {
      const top = y + index * rowHeight;
      const width = Math.max(1.5, (barWidth * item.value) / peak);
      const label = doc.wrap(item.label, 8.2, labelWidth - 8, "regular")[0] ?? "";
      doc.text(label, MARGIN, top + 2, { size: 8.2, font: "regular", color: [61, 55, 47] });
      doc.rect(MARGIN + labelWidth, top + 2, width, 8, { fill: item.color ?? color });
      doc.text(suffix ? suffix(item) : money(item.value), MARGIN + labelWidth + width + 6, top + 2, {
        size: 8,
        font: "regular",
        color: INK,
      });
    });
    y += items.length * rowHeight + 8;
  }

  function groupedBars(series) {
    const height = 118;
    ensure(height + 42);
    const top = y;
    const peak = Math.max(...series.flatMap((item) => [item.won, item.lost]), 1);
    const slot = CONTENT / series.length;
    const barWidth = Math.min(20, slot / 3);
    series.forEach((item, index) => {
      const center = MARGIN + slot * index + slot / 2;
      const wonHeight = (height * item.won) / peak;
      const lostHeight = (height * item.lost) / peak;
      doc.rect(center - barWidth - 3, top + height - wonHeight, barWidth, wonHeight, { fill: OLIVE });
      doc.rect(center + 3, top + height - lostHeight, barWidth, lostHeight, { fill: ACCENT });
      doc.text(item.label, center - slot / 2, top + height + 6, { size: 7.4, font: "regular", color: MUTED });
    });
    doc.line(MARGIN, top + height, MARGIN + CONTENT, top + height, { color: RULE, width: 0.7 });
    y = top + height + 20;
    doc.text("зелёный — выиграно, красный — провалено", MARGIN, y, { size: 7.2, font: "regular", color: MUTED });
    y += 12;
  }

  function table(headers, rows, widths, align = []) {
    const scale = CONTENT / widths.reduce((a, b) => a + b, 0);
    const columns = widths.map((width) => width * scale);
    const headHeight = 16;

    const drawHead = () => {
      let x = MARGIN;
      headers.forEach((header, index) => {
        const text = header.toUpperCase();
        const offset = align[index] === "end" ? columns[index] - 6 - doc.measure(text, 7.2, "bold") : 0;
        doc.text(text, x + offset, y, { size: 7.2, font: "bold", color: MUTED });
        x += columns[index];
      });
      y += headHeight - 5;
      doc.line(MARGIN, y, PAGE.width - MARGIN, y, { color: RULE, width: 0.7 });
      y += 5;
    };

    ensure(40);
    drawHead();
    for (const row of rows) {
      const cells = row.map((cell) => String(cell ?? ""));
      const wrapped = cells.map((cell, index) => doc.wrap(cell, 8.2, columns[index] - 6, "regular"));
      const rowHeight = Math.max(...wrapped.map((lines) => lines.length)) * 8.2 * 1.4 + 5;
      if (y + rowHeight > bottom) {
        doc.addPage();
        y = MARGIN;
        drawHead();
      }
      let x = MARGIN;
      wrapped.forEach((lines, index) => {
        lines.forEach((line, lineIndex) => {
          const width = doc.measure(line, 8.2, "regular");
          const offset = align[index] === "end" ? columns[index] - 6 - width : 0;
          doc.text(line, x + offset, y + lineIndex * 8.2 * 1.4, { size: 8.2, font: "regular", color: INK });
        });
        x += columns[index];
      });
      y += rowHeight;
      doc.line(MARGIN, y - 2, PAGE.width - MARGIN, y - 2, { color: SOFT_RULE, width: 0.5 });
    }
    y += 10;
  }

  const { total, semantics, conversion, cycle_days: cycle } = metrics;
  const periodText = metrics.period?.from ? periodLabel(metrics.period) : "все сделки портала";
  const kpi = metrics.kpi ?? { open: semantics.P, won: semantics.S };

  // ---- обложка ----
  doc.rect(0, 0, PAGE.width, 300, { fill: [27, 24, 20] });
  doc.text("БИТРИКС24 · CRM · СДЕЛКИ", MARGIN, 84, { size: 8, font: "bold", color: [201, 162, 39] });
  doc.text("Аналитика сделок:", MARGIN, 108, { size: 26, font: "display", color: [244, 239, 230] });
  doc.text("где теряется выручка", MARGIN, 146, { size: 26, font: "display", color: [224, 178, 90] });
  doc.text("Аналитическая записка по воронке продаж", MARGIN, 196, { size: 9.6, font: "regular", color: [185, 176, 162] });
  doc.line(MARGIN, 226, MARGIN + 120, 226, { color: [168, 69, 47], width: 2 });

  y = 330;
  doc.text(`Портал: ${portalDomain || "Битрикс24"}`, MARGIN, y, { size: 9.4, font: "regular", color: INK });
  doc.text(`Период: ${periodText}`, MARGIN, y + 16, { size: 9.4, font: "regular", color: INK });
  doc.text(
    `Границы: с ${String(metrics.period?.from ?? "").slice(0, 10)} по ${String(metrics.period?.to ?? "").slice(0, 10)} включительно`,
    MARGIN,
    y + 32,
    { size: 8, font: "regular", color: MUTED },
  );
  doc.text(`Дата формирования: ${generatedAt.toLocaleDateString("ru-RU")}`, MARGIN, y + 48, { size: 9.4, font: "regular", color: INK });
  doc.text(`Валюта: ${metrics.currency}`, MARGIN, y + 64, { size: 9.4, font: "regular", color: INK });
  y += 96;

  // ---- 1. резюме ----
  h1("1. Резюме");
  para(
    `В воронке ${nf(total.count)} сделок на ${money(total.amount)}. Открыто ${nf(semantics.P.count)} на ${money(
      semantics.P.amount,
    )}, закрыто ${nf(conversion.closed_count)}: успешных — ${nf(semantics.S.count)} на ${money(
      semantics.S.amount,
    )}, проваленных — ${nf(semantics.F.count)} на ${money(semantics.F.amount)}.`,
  );
  para(
    `Конверсия по числу закрытых сделок — ${pc(conversion.by_count)}, по сумме — ${pc(conversion.by_amount)}. ` +
      `Средний выигрыш ${money(semantics.S.avg)}, средний провал ${money(semantics.F.avg)}, средний чек по воронке ${money(total.avg)}.`,
  );
  para(
    `Срез построен по полю «Аналитическая дата»: в периоде ${nf(kpi.won.count)} выигранных сделок на ${money(
      kpi.won.amount,
    )}. ` +
      `Средний чек по воронке — ${money(total.avg)}, по выигранным — ${money(kpi.won.avg ?? semantics.S.avg)}.`,
  );
  callout(
    "Главный вывод",
    `Выигрывается много мелких сделок и проигрывается малое число крупных: пять самых дорогих провалов дают ${pc(
      metrics.top_losses_share,
    )} всей суммы потерь. Сделки старше 60 дней: ${nf(
      (metrics.aging["61–90"]?.count ?? 0) + (metrics.aging["90+"]?.count ?? 0),
    )} шт. на ${money(
      (metrics.aging["61–90"]?.amount ?? 0) + (metrics.aging["90+"]?.amount ?? 0),
    )}.`,
  );

  // ---- 2. показатели ----
  h1("2. Ключевые показатели");
  kpis([
    { label: "Сумма открытых", value: money(kpi.open.amount), note: `${nf(kpi.open.count)} шт. в работе` },
    { label: "Выиграно за период", value: money(kpi.won.amount), note: `${nf(kpi.won.count)} шт. по аналитической дате` },
    { label: "Средний чек · воронка", value: money(total.avg), note: `${nf(total.count)} шт.` },
    { label: "Средний чек · выигранные", value: money(kpi.won.avg ?? semantics.S.avg), note: `${nf(kpi.won.count ?? semantics.S.count)} шт.` },
    { label: "Объём воронки", value: money(total.amount), note: `${nf(total.count)} шт.` },
    { label: "Проиграно", value: money(semantics.F.amount), note: `${nf(semantics.F.count)} шт.` },
    { label: "Конверсия", value: `${pc(conversion.by_count)} / ${pc(conversion.by_amount)}`, note: "по числу / по сумме" },
    { label: "Цикл выигранной", value: `${cycle.won_avg} дн.`, note: `медиана ${cycle.won_median} дн.` },
  ]);

  // ---- 3. воронка ----
  h1("3. Воронка по стадиям");
  para("Сумма сделок на каждой стадии; цвет — семантика стадии: работа, успех, провал.");
  hbars(
    metrics.stages.map((stage) => ({
      label: stage.name,
      value: stage.amount,
      color: stage.id === "WON" ? OLIVE : stage.id === "LOSE" || stage.id === "APOLOGY" ? ACCENT : SLATE,
    })),
    { suffix: (item) => `${money(item.value)} · ${nf(metrics.stages.find((stage) => stage.name === item.label)?.count ?? 0)} шт.` },
  );
  table(
    ["Стадия", "Сделок", "Сумма", "Доля"],
    metrics.stages.map((stage) => [stage.name, nf(stage.count), money(stage.amount), pc(stage.share)]),
    [3, 1, 2, 1],
    ["start", "end", "end", "end"],
  );

  // ---- 4. динамика ----
  h1("4. Динамика закрытий");
  const months = Object.entries(metrics.months ?? {});
  if (months.length) {
    para("Выигранные и проваленные сделки по месяцу закрытия.");
    groupedBars(months.map(([key, value]) => ({ label: monthLabel(key), won: value.won_sum, lost: value.lost_sum })));
    table(
      ["Месяц", "Выиграно, шт.", "Выиграно", "Провалено, шт.", "Провалено"],
      months.map(([key, value]) => [
        monthLabel(key),
        nf(value.won_cnt),
        money(value.won_sum),
        nf(value.lost_cnt),
        money(value.lost_sum),
      ]),
      [1.2, 1.1, 1.6, 1.2, 1.6],
      ["start", "end", "end", "end", "end"],
    );
  } else {
    para("За выбранный период закрытых сделок нет — динамику показать нечем.");
  }

  // ---- 5. источники ----
  h1("5. Источники сделок");
  para("Конверсия — по числу закрытых сделок источника: выигранные к выигранным и проваленным.");
  hbars(
    metrics.sources.map((source) => ({ label: source.name, value: source.amount })),
    { suffix: (item) => `${money(item.value)} · ${nf(metrics.sources.find((source) => source.name === item.label)?.count ?? 0)} шт.` },
  );
  table(
    ["Источник", "Сделок", "Сумма", "Winrate", "Выиграно"],
    metrics.sources.map((source) => [
      source.name,
      nf(source.count),
      money(source.amount),
      pc(source.win_rate_cnt),
      money(source.won_sum),
    ]),
    [2.2, 1, 1.6, 1.1, 1.6],
    ["start", "end", "end", "end", "end"],
  );

  // ---- 5a. ABC-XYZ ----
  const abc = metrics.abc_xyz;
  if (abc && abc.channels?.length) {
    h1("5a. ABC-XYZ по каналам заявок");
    para(abc.note || "ABC — вклад канала в сумму, XYZ — устойчивость по месяцам.");
    table(
      ["Канал", "ABC", "XYZ", "Вариация", "Сделок", "Сумма", "Доля"],
      abc.channels.map((channel) => [
        channel.name || channel.key,
        channel.abc,
        channel.xyz ?? "мало данных",
        channel.cv === null || channel.cv === undefined ? "—" : pc(channel.cv),
        nf(channel.count),
        money(channel.amount),
        pc(channel.share),
      ]),
      [2.4, 0.7, 1.1, 1, 0.9, 1.5, 0.9],
      ["start", "center", "center", "end", "end", "end", "end"],
    );
  }

  // ---- 6. направления и регионы ----
  h1("6. Направления и регионы");
  para("Направления — пользовательское поле сделки.");
  hbars(metrics.directions.map((item) => ({ label: item.name, value: item.amount })));
  para("Регионы.");
  hbars(metrics.regions.map((item) => ({ label: item.name, value: item.amount })));

  // ---- 7. ответственные ----
  h1("7. Ответственные");
  table(
    ["Менеджер", "Сделок", "Сумма", "Средний чек", "Доля"],
    metrics.managers.map((item) => [item.name, nf(item.count), money(item.amount), money(item.avg), pc(item.share)]),
    [2.4, 1, 1.7, 1.7, 1],
    ["start", "end", "end", "end", "end"],
  );

  // ---- 8. возраст ----
  h1("8. Возраст открытых сделок");
  hbars(
    ["0–30", "31–60", "61–90", "90+"].map((key) => ({
      label: key === "90+" ? "более 90 дней" : `${key} дней`,
      value: metrics.aging[key]?.amount ?? 0,
      color: key === "0–30" || key === "31–60" ? NEUTRAL_BAR : ACCENT,
    })),
    { suffix: (item) => money(item.value) },
  );

  // ---- 9. потери ----
  h1("9. Крупнейшие потери");
  table(
    ["Сделка", "Сумма", "Стадия", "Закрыта"],
    metrics.top_losses.map((item) => [`#${item.id}`, money(item.amount), item.stage, item.closed]),
    [1.2, 1.8, 1.6, 1.4],
    ["start", "end", "start", "end"],
  );

  // ---- 10. выводы ----
  h1("10. Выводы и рекомендации");
  const recommendations = [
    `Конверсия по сумме (${pc(conversion.by_amount)}) вдвое ниже конверсии по числу (${pc(
      conversion.by_count,
    )}) — теряются крупные сделки. Нужен отдельный контроль сделок дороже среднего чека и обязательный разбор причин проигрыша.`,
    `Средний провал ${money(semantics.F.avg)} против среднего выигрыша ${money(
      semantics.S.avg,
    )}: усилия стоит направлять на качество крупных сделок, а не на их количество.`,
    `Сделки старше 60 дней — ${nf((metrics.aging["61–90"]?.count ?? 0) + (metrics.aging["90+"]?.count ?? 0))} шт. на ${money(
      (metrics.aging["61–90"]?.amount ?? 0) + (metrics.aging["90+"]?.amount ?? 0),
    )}. По каждой нужно решение: реанимация или перевод в провал.`,
    `Цикл выигранной сделки — ${cycle.won_avg} дней при медиане ${cycle.won_median}. Стадии, где сделки стоят дольше этого срока, — первые кандидаты на разбор.`,
    "Проверить заполнение полей: сделки без источника, направления и региона выпадают из срезов и искажают доли.",
  ];
  recommendations.forEach((text, index) => {
    const lines = doc.wrap(text, 9.4, CONTENT - 20, "regular");
    ensure(lines.length * 9.4 * 1.45 + 8);
    doc.text(`${index + 1}.`, MARGIN, y, { size: 9.4, font: "bold", color: ACCENT });
    lines.forEach((line, lineIndex) => {
      doc.text(line, MARGIN + 18, y + lineIndex * 9.4 * 1.45, { size: 9.4, font: "regular", color: INK });
    });
    y += lines.length * 9.4 * 1.45 + 8;
  });
  y += 4;

  // ---- 11. методика ----
  h1("11. Данные и методика");
  table(
    ["Параметр", "Значение"],
    [
      ["Источник данных", "Битрикс24 REST через прокси: /deals, /deals/aggregate, /statuses"],
      ["Портал", portalDomain || "не указан"],
      ["Период", periodText],
      [
        "Границы периода",
        `с ${String(metrics.period?.from ?? "").slice(0, 10)} по ${String(metrics.period?.to ?? "").slice(0, 10)} включительно`,
      ],
      ["Выиграно за период", `${nf(kpi.won.count)} шт. на ${money(kpi.won.amount)} — по дате закрытия`],
      ["Сверка", `${nf(metrics.quality.rows)} строк выгрузки против ${nf(metrics.quality.totalsCount)} в агрегате`],
      ["Конверсия", "выигранные / (выигранные + проваленные)"],
      ["Цикл сделки", "дни от даты начала до даты закрытия"],
    ],
    [1.2, 3.4],
    ["start", "start"],
  );
  if (!metrics.quality.matches) {
    callout(
      "Внимание к данным",
      `Строки и агрегаты портала расходятся: ${nf(metrics.quality.rows)} строк на ${money(
        metrics.quality.rowsAmount,
      )} против ${nf(metrics.quality.totalsCount)} сделок на ${money(
        metrics.quality.totalsAmount,
      )} в агрегате. Срезы взяты из агрегатов, цикл и возраст — из строк.`,
    );
  }

  // ---- колонтитулы ----
  const pageCount = doc.pages.length;
  for (let index = 1; index < pageCount; index += 1) {
    doc.usePage(index);
    doc.text("Аналитика сделок · Битрикс24", MARGIN, PAGE.height - MARGIN + 4, { size: 7.2, font: "regular", color: MUTED });
    const label = `${index} / ${pageCount - 1}`;
    const width = doc.measure(label, 7.2, "regular");
    doc.text(label, PAGE.width - MARGIN - width, PAGE.height - MARGIN + 4, { size: 7.2, font: "regular", color: MUTED });
  }

  return doc.toBuffer();
}
