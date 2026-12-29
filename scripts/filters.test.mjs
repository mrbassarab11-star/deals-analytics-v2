// Защита фильтров: пустые значения не уходят на портал, «Не задан» не попадает
// в списки выбора, текст ошибки портала доходит до экрана.
// Запуск: node --test scripts/filters.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { buildDealFilter, collectMetrics, parseList } from "../lib/metrics.js";
import { failureText } from "../lib/portal.js";

const RUN = { from: "2026-10-01", to: "2026-11-01" };

test("пустой регион не попадает в фильтр портала", () => {
  const filter = buildDealFilter(RUN, { categoryId: 0, regions: ["", "  ", "Москва"] });
  assert.deepEqual(filter.ufCrmDealRegion, { $in: ["Москва"] });
});

test("если выбран только «Не задан», фильтр по региону не ставится вовсе", () => {
  const filter = buildDealFilter(RUN, { categoryId: 0, regions: ["", "__none__"] });
  assert.equal(filter.ufCrmDealRegion, undefined, "портал не должен получить $in с пустой строкой");
});

test("ответственные приводятся к числам и чиcтятся от мусора", () => {
  const filter = buildDealFilter(RUN, { categoryId: 0, managers: ["1", "", "abc", 0, "17"] });
  assert.deepEqual(filter.assignedById, { $in: [1, 17] });
});

test("каналы без пустых значений и без дублей", () => {
  const filter = buildDealFilter(RUN, { categoryId: 0, sources: ["WEB", "WEB", ""] });
  assert.deepEqual(filter.sourceId, { $in: ["WEB"] });
});

test("parseList отбрасывает нечисловые идентификаторы", () => {
  assert.deepEqual(parseList("1, x, 2", { numeric: true }), [1, 2]);
  assert.deepEqual(parseList("Москва, , Казань"), ["Москва", "Казань"]);
});

test("текст ошибки портала доходит до пользователя", () => {
  const text = failureText({
    kind: "portal_error",
    message: "В DTO EntityTypeDealListDto в поле UF_CRM_DEAL_REGION требуется наличие атрибута Filterable",
  });
  assert.match(text, /Filterable/, "внятная причина отказа вместо общего текста");
});

// --- пустые группы в списках выбора ---

const DEALS = [
  { id: 1, begindate: "2026-10-02", ufCrmAnalyticsDate: "2026-10-02", stageId: "NEW", stageSemanticId: "P", amount: 100000, sourceId: "WEB", assignedById: 1, ufCrmDealRegion: "Москва" },
  { id: 2, begindate: "2026-10-03", ufCrmAnalyticsDate: "2026-10-03", stageId: "NEW", stageSemanticId: "P", amount: 50000, sourceId: "WEB", assignedById: 1, ufCrmDealRegion: "" },
];

function fakePortal(deals) {
  return {
    async call(pathname, { body } = {}) {
      const filter = body?.filter ?? {};
      const matches = (deal) => {
        const range = filter.ufCrmAnalyticsDate ?? {};
        if (range.$gte && deal.ufCrmAnalyticsDate < range.$gte) return false;
        if (range.$lt && deal.ufCrmAnalyticsDate >= range.$lt) return false;
        if (filter.stageSemanticId && deal.stageSemanticId !== filter.stageSemanticId) return false;
        if (filter.assignedById?.$in && !filter.assignedById.$in.includes(deal.assignedById)) return false;
        if (filter.ufCrmDealRegion?.$in && !filter.ufCrmDealRegion.$in.includes(deal.ufCrmDealRegion)) return false;
        if (filter.sourceId?.$in && !filter.sourceId.$in.includes(deal.sourceId)) return false;
        return true;
      };
      if (pathname === "/deals/aggregate") {
        const selected = deals.filter(matches);
        const payload = {
          count: selected.length,
          aggregates: { amount: { sum: selected.reduce((sum, d) => sum + d.amount, 0) } },
          meta: { truncated: false },
        };
        if (body.groupBy) {
          const groups = new Map();
          for (const deal of selected) {
            const key = deal[body.groupBy] ?? null;
            const bucket = groups.get(key) ?? { key, count: 0, sum: 0 };
            bucket.count += 1;
            bucket.sum += deal.amount;
            groups.set(key, bucket);
          }
          payload.groups = [...groups.values()].map((b) => ({
            [body.groupBy]: b.key,
            count: b.count,
            aggregates: { amount: { sum: b.sum } },
          }));
        }
        return { data: payload };
      }
      if (pathname === "/deals/search") return { data: deals.filter(matches), meta: { hasMore: false } };
      if (pathname === "/statuses/search") return { data: [] };
      if (pathname === "/users/search") return { data: [] };
      throw new Error(`unexpected ${pathname}`);
    },
  };
}

test("«Не задан» отсутствует в списках регионов и каналов фильтра", async () => {
  const metrics = await collectMetrics(fakePortal(DEALS), {
    from: "2026-10-01",
    to: "2026-10-31",
    toExclusive: "2026-11-01",
    categoryId: 0,
  });
  assert.deepEqual(metrics.filter_options.regions.map((r) => r.value), ["Москва"]);
  assert.ok(metrics.filter_options.sources.every((s) => s.value), "пустых каналов нет");
});

test("сделка без региона остаётся в общем срезе", async () => {
  const metrics = await collectMetrics(fakePortal(DEALS), {
    from: "2026-10-01",
    to: "2026-10-31",
    toExclusive: "2026-11-01",
    categoryId: 0,
  });
  assert.equal(metrics.total.count, 2, "обе сделки учтены");
  assert.equal(metrics.regions.length, 2, "регион «Не задан» остаётся в срезе региона");
});
