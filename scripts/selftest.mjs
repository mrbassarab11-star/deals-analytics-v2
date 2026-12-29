// Проверка без портала: поддельный прокси отдаёт заранее известный набор
// сделок, метрики считаются тем же кодом, что и в приложении, затем
// собирается PDF записки. Запуск: node scripts/selftest.mjs

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";

import { collectMetrics } from "../lib/metrics.js";
import { buildNote } from "../lib/note.js";

const DEALS = [
  { id: 1, begindate: "2026-12-01", closedAt: "2027-01-01", stageId: "NEW", stageSemanticId: "P", amount: 100000, currency: "RUB", sourceId: "WEB", ufCrmDealDirection: "CRM", ufCrmDealRegion: "Москва", assignedById: 1 },
  { id: 2, begindate: "2026-10-01", closedAt: "2027-01-10", stageId: "EXECUTING", stageSemanticId: "P", amount: 200000, currency: "RUB", sourceId: "CALL", ufCrmDealDirection: "1С", ufCrmDealRegion: "Казань", assignedById: 1 },
  { id: 3, begindate: "2026-10-01", closedAt: "2026-10-20", stageId: "WON", stageSemanticId: "S", amount: 300000, currency: "RUB", sourceId: "WEB", ufCrmDealDirection: "CRM", ufCrmDealRegion: "Москва", assignedById: 2 },
  { id: 4, begindate: "2026-10-05", closedAt: "2026-10-25", stageId: "LOSE", stageSemanticId: "F", amount: 400000, currency: "RUB", sourceId: "CALL", ufCrmDealDirection: "1С", ufCrmDealRegion: "Казань", assignedById: 2 },
  { id: 5, begindate: "2026-11-01", closedAt: "2026-11-15", stageId: "WON", stageSemanticId: "S", amount: 100000, currency: "RUB", sourceId: "WEB", ufCrmDealDirection: "Сайт", ufCrmDealRegion: "Казань", assignedById: 1 },
  { id: 6, begindate: "2026-11-20", closedAt: "2027-01-05", stageId: "PREPARATION", stageSemanticId: "P", amount: 500000, currency: "RUB", sourceId: "EMAIL", ufCrmDealDirection: "Сайт", ufCrmDealRegion: "Москва", assignedById: 2 },
].map((deal) => ({ ...deal, ufCrmAnalyticsDate: deal.ufCrmAnalyticsDate ?? deal.begindate }));

const STAGES = { NEW: "Новая", EXECUTING: "В работе", WON: "Сделка успешна", LOSE: "Сделка провалена", PREPARATION: "Подготовка документов" };

// Поддельный портал: агрегаты считает по тому же набору сделок, что отдаёт /deals/search.
const fakePortal = {
  async call(pathname, { method, body } = {}) {
    if (pathname === "/deals/search") {
      const offset = body?.offset ?? 0;
      const limit = body?.limit ?? 50;
      const page = DEALS.slice(offset, offset + limit);
      return { data: page, meta: { hasMore: offset + page.length < DEALS.length } };
    }
    if (pathname === "/deals/aggregate") {
      const filter = body?.filter ?? {};
      const selected = DEALS.filter((deal) => {
        if (filter.stageSemanticId && deal.stageSemanticId !== filter.stageSemanticId) return false;
        if (filter.categoryId !== undefined && filter.categoryId !== 0) return false;
        const range = filter.ufCrmAnalyticsDate;
        if (range?.$gte && deal.ufCrmAnalyticsDate < range.$gte) return false;
        if (range?.$lt && deal.ufCrmAnalyticsDate >= range.$lt) return false;
        return true;
      });
      const groupBy = body?.groupBy;
      const payload = {
        count: selected.length,
        aggregates: { amount: { sum: selected.reduce((s, d) => s + d.amount, 0) } },
        meta: { totalRecords: selected.length, recordsProcessed: selected.length, truncated: false },
      };
      if (groupBy) {
        const groups = new Map();
        for (const deal of selected) {
          const key = deal[groupBy] ?? null;
          const bucket = groups.get(key) ?? { count: 0, sum: 0, key };
          bucket.count += 1;
          bucket.sum += deal.amount;
          groups.set(key, bucket);
        }
        payload.groups = [...groups.values()].map((bucket) => ({
          [groupBy]: bucket.key,
          count: bucket.count,
          aggregates: { amount: { sum: bucket.sum } },
        }));
        payload.meta.groupTotal = payload.groups.length;
      }
      return { data: payload };
    }
    if (pathname === "/statuses/search") {
      return { data: Object.entries(STAGES).map(([statusId, name]) => ({ statusId, name })) };
    }
    if (pathname === "/users/search") {
      const ids = body?.filter?.id?.$in ?? [];
      return { data: ids.map((id) => ({ id, name: `Менеджер ${id}`, lastName: "" })) };
    }
    throw new Error(`неожиданный запрос ${pathname}`);
  },
};

const metrics = await collectMetrics(fakePortal, { from: "2026-07-01", to: "2026-12-26", categoryId: 0, now: new Date("2026-12-25T12:00:00Z") });

assert.equal(metrics.total.count, 6, "всего сделок");
assert.equal(metrics.total.amount, 1_600_000, "сумма воронки");
assert.deepEqual(
  [metrics.semantics.P.count, metrics.semantics.S.count, metrics.semantics.F.count],
  [3, 2, 1],
  "распределение по семантике",
);
assert.equal(metrics.conversion.by_count, 66.7, "конверсия по числу");
assert.equal(metrics.conversion.by_amount, 50, "конверсия по сумме");
assert.equal(metrics.months["2026-10"].won_sum, 300_000, "выиграно за октябрь");
assert.equal(metrics.months["2026-10"].lost_sum, 400_000, "провалено за октябрь");
assert.deepEqual(
  [metrics.aging["0–30"].count, metrics.aging["31–60"].count, metrics.aging["61–90"].count],
  [1, 1, 1],
  "корзины возраста",
);
assert.equal(metrics.quality.matches, true, "строки и агрегаты сходятся");
// WEB: выиграны обе закрытые сделки; CALL: единственная закрытая — провалена.
assert.equal(metrics.sources.find((s) => s.name === "WEB").win_rate_cnt, 100, "winrate источника WEB");
assert.equal(metrics.sources.find((s) => s.name === "CALL").win_rate_cnt, 0, "winrate источника CALL");

console.log("метрики сошлись:", {
  count: metrics.total.count,
  amount: metrics.total.amount,
  conversion: [metrics.conversion.by_count, metrics.conversion.by_amount],
  cycle: metrics.cycle_days,
  aging: metrics.aging,
});

mkdirSync("out", { recursive: true });
const pdf = buildNote(metrics, { portalDomain: "example.bitrix24.ru", generatedAt: new Date("2026-12-25T12:00:00Z") });
assert.ok(pdf.length > 5000, "PDF непустой");
assert.equal(pdf.subarray(0, 5).toString(), "%PDF-", "файл начинается как PDF");
writeFileSync("out/sample-note.pdf", pdf);
console.log(`PDF собран: out/sample-note.pdf (${Math.round(pdf.length / 1024)} КБ)`);
