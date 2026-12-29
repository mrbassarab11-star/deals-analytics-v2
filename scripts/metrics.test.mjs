// Метрики: KPI по воронке и выигранным, граница периода, последние сделки,
// сверка строк с агрегатом. Запуск: node --test scripts/metrics.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { collectMetrics, collectRecent } from "../lib/metrics.js";

const DEALS = [
  // стартовала до периода, закрыта выигрышем внутри него
  { id: 1, title: "Старая, но закрыта в период", begindate: "2026-08-01", closedAt: "2026-10-05T12:00:00+03:00", stageId: "WON", stageSemanticId: "S", amount: 100000, currency: "RUB", sourceId: "WEB", assignedById: 1, createdAt: "2026-08-01T09:00:00+03:00" },
  // открытая, попала в период началом
  { id: 2, title: "Открытая октября", begindate: "2026-10-15", closedAt: null, stageId: "NEW", stageSemanticId: "P", amount: 200000, currency: "RUB", sourceId: "CALL", assignedById: 2, createdAt: "2026-10-15T10:00:00+03:00" },
  // последний день периода — должен войти
  { id: 3, title: "Последний день", begindate: "2026-10-31", closedAt: null, stageId: "EXECUTING", stageSemanticId: "P", amount: 50000, currency: "RUB", sourceId: "WEB", assignedById: 1, createdAt: "2026-10-31T18:00:00+03:00" },
  // первый день после периода — не должен войти
  { id: 4, title: "Ноябрь", begindate: "2026-11-01", closedAt: null, stageId: "NEW", stageSemanticId: "P", amount: 70000, currency: "RUB", sourceId: "WEB", assignedById: 1, createdAt: "2026-11-01T08:00:00+03:00" },
  // выиграна внутри периода, стартовала внутри
  { id: 5, title: "Выиграна в октябре", begindate: "2026-10-03", closedAt: "2026-10-25T15:00:00+03:00", stageId: "WON", stageSemanticId: "S", amount: 300000, currency: "RUB", sourceId: "CALL", assignedById: 2, createdAt: "2026-10-03T11:00:00+03:00" },
  // провалена в период
  { id: 6, title: "Провалена", begindate: "2026-10-02", closedAt: "2026-10-10T09:00:00+03:00", stageId: "LOSE", stageSemanticId: "F", amount: 40000, currency: "RUB", sourceId: "WEB", assignedById: 1, createdAt: "2026-10-02T12:00:00+03:00" },
].map((deal, index) => ({
  ...deal,
  ufCrmAnalyticsDate: deal.ufCrmAnalyticsDate ?? String(deal.begindate).slice(0, 10),
  ufCrmDealRegion: index % 2 === 0 ? "Москва" : "Казань",
}));

const STAGES = { NEW: "Новая", EXECUTING: "В работе", WON: "Сделка успешна", LOSE: "Сделка провалена" };

function matches(deal, filter) {
  if (filter.stageSemanticId && deal.stageSemanticId !== filter.stageSemanticId) return false;
  if (filter.categoryId !== undefined && filter.categoryId !== 0) return false;
  if (filter.assignedById?.$in && !filter.assignedById.$in.map(Number).includes(Number(deal.assignedById))) return false;
  if (filter.sourceId?.$in && !filter.sourceId.$in.includes(deal.sourceId)) return false;
  if (filter.ufCrmDealRegion?.$in && !filter.ufCrmDealRegion.$in.includes(deal.ufCrmDealRegion)) return false;
  for (const field of ["ufCrmAnalyticsDate", "begindate", "closedAt", "createdAt"]) {
    const range = filter[field];
    if (!range) continue;
    const value = deal[field];
    if (!value) return false;
    if (range.$gte && value < range.$gte) return false;
    if (range.$lt && value >= range.$lt) return false;
  }
  return true;
}

function createFakePortal({ deals = DEALS, truncate = false, dropFromAggregate = 0 } = {}) {
  return {
    async call(pathname, { body } = {}) {
      if (pathname === "/deals/aggregate") {
        const filter = body?.filter ?? {};
        let selected = deals.filter((deal) => matches(deal, filter));
        if (truncate) {
          return { data: { count: 0, aggregates: { amount: { sum: 0 } }, meta: { truncated: true } } };
        }
        if (dropFromAggregate) selected = selected.slice(0, Math.max(0, selected.length - dropFromAggregate));
        const groupBy = body?.groupBy;
        const payload = {
          count: selected.length,
          aggregates: { amount: { sum: selected.reduce((sum, deal) => sum + deal.amount, 0) } },
          meta: { truncated: false },
        };
        if (groupBy) {
          const groups = new Map();
          for (const deal of selected) {
            const key = deal[groupBy] ?? null;
            const bucket = groups.get(key) ?? { key, count: 0, sum: 0 };
            bucket.count += 1;
            bucket.sum += deal.amount;
            groups.set(key, bucket);
          }
          payload.groups = [...groups.values()].map((bucket) => ({
            [groupBy]: bucket.key,
            count: bucket.count,
            aggregates: { amount: { sum: bucket.sum } },
          }));
        }
        return { data: payload };
      }
      if (pathname === "/deals/search") {
        const filter = body?.filter ?? {};
        const selected = deals.filter((deal) => matches(deal, filter));
        if (body?.sort?.createdAt === "desc") {
          selected.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
        }
        const offset = body?.offset ?? 0;
        const limit = body?.limit ?? 50;
        const page = selected.slice(offset, offset + limit);
        return { data: page, meta: { hasMore: offset + page.length < selected.length } };
      }
      if (pathname === "/statuses/search") {
        return { data: Object.entries(STAGES).map(([statusId, name]) => ({ statusId, name })) };
      }
      if (pathname === "/users/search") {
        const ids = body?.filter?.id?.$in ?? [];
        return { data: ids.map((id) => ({ id, name: `Сотрудник ${id}`, lastName: "" })) };
      }
      throw new Error(`неожиданный запрос ${pathname}`);
    },
  };
}

const PERIOD = { from: "2026-10-01", to: "2026-10-31", toExclusive: "2026-11-01" };

test("KPI: открытые, выигранные по closedAt, средний чек воронки и выигранных", async () => {
  const metrics = await collectMetrics(createFakePortal(), { ...PERIOD, categoryId: 0, now: new Date("2026-10-31T12:00:00Z") });

  assert.equal(metrics.kpi.open.count, 2, "открытых сделок периода");
  assert.equal(metrics.kpi.open.amount, 250000, "сумма открытых");
  assert.equal(metrics.total.count, 4, "воронка периода по аналитической дате");
  assert.equal(metrics.total.amount, 590000, "сумма воронки");
  assert.equal(metrics.total.avg, 147500, "средний чек воронки");
  assert.equal(metrics.kpi.won.count, 1, "выиграно за период по аналитической дате");
  assert.equal(metrics.kpi.won.amount, 300000, "сумма выигранных по аналитической дате");
  assert.equal(metrics.kpi.won.avg, 300000, "средний чек выигранных");
});

test("последний день периода входит, первый день после — нет", async () => {
  const metrics = await collectMetrics(createFakePortal(), { ...PERIOD, categoryId: 0 });
  assert.ok(metrics.stages.some((stage) => stage.id === "EXECUTING" && stage.count === 1), "сделка последнего дня учтена");
  assert.ok(!metrics.stages.some((stage) => stage.count === 2 && stage.id === "NEW"), "ноябрьская сделка не добавлена в октябрь");
});

test("обрезанный агрегат — ошибка, а не данные", async () => {
  await assert.rejects(
    () => collectMetrics(createFakePortal({ truncate: true }), { ...PERIOD, categoryId: 0 }),
    (error) => error.kind === "aggregate_truncated",
  );
});

test("расхождение строк и агрегата видно в quality", async () => {
  const metrics = await collectMetrics(createFakePortal({ dropFromAggregate: 1 }), { ...PERIOD, categoryId: 0 });
  assert.equal(metrics.quality.kpiMatches, false);
  assert.ok(metrics.quality.warnings.length > 0, "есть человекочитаемое предупреждение");
});

test("фильтр по ответственному сужает выборку и суммы", async () => {
  const all = await collectMetrics(createFakePortal(), { ...PERIOD, categoryId: 0 });
  const onlyFirst = await collectMetrics(createFakePortal(), { ...PERIOD, categoryId: 0, managers: [1] });
  assert.equal(all.total.count, 4);
  assert.ok(onlyFirst.total.count < all.total.count, "сделок стало меньше");
  assert.equal(onlyFirst.total.count, 2, "у сотрудника 1 две сделки периода");
  assert.deepEqual(onlyFirst.applied_filters.managers, [1]);
});

test("фильтр по каналу и региону работают вместе", async () => {
  const metrics = await collectMetrics(createFakePortal(), {
    ...PERIOD,
    categoryId: 0,
    sources: ["WEB"],
    regions: ["Москва"],
  });
  assert.ok(metrics.total.count > 0);
  assert.ok(
    metrics.sources.every((source) => source.name === "WEB"),
    "в срезе только выбранный канал",
  );
  assert.deepEqual(metrics.applied_filters.sources, ["WEB"]);
  assert.deepEqual(metrics.applied_filters.regions, ["Москва"]);
});

test("фильтр по месяцу режет период одним блоком и не теряет суммы", async () => {
  const metrics = await collectMetrics(createFakePortal(), {
    from: "2026-10-01",
    to: "2026-12-31",
    toExclusive: "2027-01-01",
    categoryId: 0,
    months: ["2026-10"],
  });
  assert.equal(metrics.total.count, 4, "в октябре четыре сделки");
  assert.equal(metrics.applied_filters.runs.length, 1, "один непрерывный блок");
  assert.deepEqual(metrics.applied_filters.months, ["2026-10"]);
});

test("два несмежных месяца дают два запроса и суммируются", async () => {
  const metrics = await collectMetrics(createFakePortal(), {
    from: "2026-10-01",
    to: "2026-12-31",
    toExclusive: "2027-01-01",
    categoryId: 0,
    months: ["2026-10", "2026-12"],
  });
  assert.equal(metrics.applied_filters.runs.length, 2, "октябрь и декабрь — отдельные блоки");
  assert.equal(metrics.total.count, 4, "декабрьских сделок в наборе нет, сумма та же");
});

test("filter_options не сужается выбором фильтров", async () => {
  const metrics = await collectMetrics(createFakePortal(), { ...PERIOD, categoryId: 0, managers: [1] });
  const managerValues = metrics.filter_options.managers.map((item) => Number(item.value)).sort();
  assert.deepEqual(managerValues, [1, 2], "оба ответственных остаются в списке");
  assert.ok(metrics.filter_options.sources.length >= 2, "каналы тоже не выпадают");
});

test("последние сделки: сортировка по createdAt desc и поля карточки", async () => {
  const recent = await collectRecent(createFakePortal(), { ...PERIOD, categoryId: 0, limit: 20 });
  assert.equal(recent.length, 4);
  assert.deepEqual(recent.map((deal) => deal.id), [3, 2, 5, 6]);
  const first = recent[0];
  assert.equal(first.title, "Последний день");
  assert.equal(first.stage, "В работе");
  assert.equal(first.assignedBy, "Сотрудник 1");
  assert.equal(first.amount, 50000);
  assert.equal(first.createdAt, "2026-10-31T18:00:00+03:00");
});
