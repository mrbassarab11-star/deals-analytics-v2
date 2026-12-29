// Сбор и расчёт метрик по сделкам (версия 2).
//
// Отличия от v1:
//  - сквозные фильтры: ответственные, регионы, каналы, месяцы;
//  - месяцы нельзя выразить одним фильтром портала ($or не поддерживается),
//    поэтому выборка режется на непрерывные блоки и агрегаты складываются;
//  - в ответе есть filter_options — полные списки для фильтров за период.

import { addDays } from "./period.js";
import { PortalError } from "./portal.js";

const AGING_BUCKETS = ["0–30", "31–60", "61–90", "90+"];

const pct = (part, whole) => (whole ? Math.round((1000 * part) / whole) / 10 : null);
const avg = (sum, count) => (count ? Math.round(sum / count) : 0);
const dayMs = 86_400_000;
const dayDiff = (a, b) => Math.round((a - b) / dayMs);
const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
};

/** «1, 19, 17» → [1, 19, 17]; пусто → [] */
export function parseList(value, { numeric = false } = {}) {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item).trim())
      .filter(Boolean)
      .map((item) => (numeric ? Number(item) : item))
      .filter((item) => (numeric ? Number.isInteger(item) : true));
  }
  if (value === null || value === undefined) return [];
  return String(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => (numeric ? Number(item) : item))
    .filter((item) => (numeric ? Number.isInteger(item) : true));
}

const monthStart = (month) => `${month}-01`;
const monthEnd = (month) => {
  const [year, index] = month.split("-").map(Number);
  const nextMonth = index === 12 ? 1 : index + 1;
  const nextYear = index === 12 ? year + 1 : year;
  return `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
};

/**
 * Режет период на непрерывные блоки по выбранным месяцам.
 * Порт��л не умеет $or, поэтому каждый блок — отдельный запрос.
 * @returns {{from: string, to: string}[]} блоки [from, to)
 */
export function monthRuns(months, from, toExclusive) {
  if (!months?.length) return [{ from, to: toExclusive }];
  const blocks = [];
  for (const month of [...new Set(months)].sort()) {
    const start = monthStart(month);
    const end = monthEnd(month);
    const runFrom = start > from ? start : from;
    const runTo = end < toExclusive ? end : toExclusive;
    if (runFrom < runTo) blocks.push({ from: runFrom, to: runTo });
  }
  blocks.sort((a, b) => a.from.localeCompare(b.from));
  const merged = [];
  for (const block of blocks) {
    const last = merged[merged.length - 1];
    if (last && last.to === block.from) last.to = block.to;
    else merged.push({ ...block });
  }
  return merged;
}

/** Один фильтр портала для одного блока периода. */
export function buildDealFilter(run, { categoryId, managers = [], regions = [], sources = [], stageSemanticId = null } = {}) {
  const filter = { ufCrmAnalyticsDate: { $gte: run.from, $lt: run.to } };
  if (categoryId !== null && categoryId !== undefined) filter.categoryId = categoryId;
  // Пустые значения портал не принимает ($in с "" → CRM_V3_UNSUPPORTED и отказ
  // по нефильтруемому полю), поэтому «Не задан» в фильтр не попадает вовсе.
  const ids = [...new Set((managers ?? []).map(Number).filter((value) => Number.isInteger(value) && value > 0))];
  const clean = (list) =>
    [...new Set((list ?? []).map((value) => String(value ?? "").trim()).filter((value) => value && value !== "__none__"))];
  const regionList = clean(regions);
  const sourceList = clean(sources);
  if (ids.length) filter.assignedById = { $in: ids };
  if (regionList.length) filter.ufCrmDealRegion = { $in: regionList };
  if (sourceList.length) filter.sourceId = { $in: sourceList };
  if (stageSemanticId) filter.stageSemanticId = stageSemanticId;
  return filter;
}

async function aggregate(portal, filter, groupBy) {
  const body = {
    aggregate: [
      { field: "*", function: "count" },
      { field: "amount", function: "sum" },
    ],
    filter,
    ...(groupBy ? { groupBy } : {}),
  };
  const response = await portal.call("/deals/aggregate", { method: "POST", body });
  const payload = response.data ?? {};
  const meta = payload.meta ?? response.meta ?? {};
  if (meta.truncated) {
    throw new PortalError("aggregate_truncated", `агрегат по ${groupBy || "всем сделкам"} обрезан порталом`, 502, {
      code: "AGGREGATE_TRUNCATED",
    });
  }
  const groups = (payload.groups ?? []).map((group) => ({
    key: group[groupBy],
    count: group.count ?? 0,
    amount: group.aggregates?.amount?.sum ?? 0,
  }));
  return { count: payload.count ?? 0, amount: payload.aggregates?.amount?.sum ?? 0, groups };
}

/** Агрегат по всем блокам периода: суммы и группы складываются по ключу. */
async function aggregateRuns(portal, runs, options = {}) {
  const results = [];
  for (const run of runs) {
    results.push(await aggregate(portal, buildDealFilter(run, options), options.groupBy));
  }
  const total = { count: 0, amount: 0, groups: [] };
  const byKey = new Map();
  for (const result of results) {
    total.count += result.count;
    total.amount += result.amount;
    for (const group of result.groups) {
      const key = group.key ?? null;
      const bucket = byKey.get(key) ?? { key, count: 0, amount: 0 };
      bucket.count += group.count;
      bucket.amount += group.amount;
      byKey.set(key, bucket);
    }
  }
  total.groups = [...byKey.values()];
  return total;
}

async function fetchRows(portal, run, { managers = [], regions = [], sources = [], categoryId, maxRows }) {
  const rows = [];
  let offset = 0;
  const pageSize = 500;
  const filter = buildDealFilter(run, { categoryId, managers, regions, sources });
  for (;;) {
    const response = await portal.call("/deals/search", {
      method: "POST",
      body: {
        filter,
        select: [
          "id",
          "title",
          "begindate",
          "closedAt",
          "createdAt",
          "stageId",
          "stageSemanticId",
          "amount",
          "currency",
          "sourceId",
          "ufCrmAnalyticsDate",
          "ufCrmDealDirection",
          "ufCrmDealRegion",
          "assignedById",
        ],
        sort: { id: "asc" },
        limit: pageSize,
        offset,
      },
    });
    const batch = response.data ?? [];
    rows.push(...batch);
    offset += batch.length;
    if (!batch.length || !(response.meta?.hasMore ?? false) || rows.length >= maxRows) break;
  }
  return rows.slice(0, maxRows);
}

async function stageNames(portal) {
  try {
    const response = await portal.call("/statuses/search", {
      method: "POST",
      body: { filter: { entityId: "DEAL_STAGE" }, limit: 100 },
    });
    return new Map((response.data ?? []).map((status) => [status.statusId, status.name]));
  } catch {
    return new Map();
  }
}

async function sourceNames(portal) {
  try {
    const response = await portal.call("/statuses/search", {
      method: "POST",
      body: { filter: { entityId: "SOURCE" }, limit: 100 },
    });
    return new Map((response.data ?? []).map((status) => [status.statusId, status.name]));
  } catch {
    return new Map();
  }
}

async function userNames(portal, ids) {
  if (!ids.length) return new Map();
  try {
    const response = await portal.call("/users/search", {
      method: "POST",
      body: { filter: { id: { $in: ids } }, select: ["id", "name", "lastName"] },
    });
    return new Map(
      (response.data ?? []).map((user) => [user.id, `${user.name ?? ""} ${user.lastName ?? ""}`.trim() || `#${user.id}`]),
    );
  } catch {
    return new Map();
  }
}

const XYZ_X = 0.33;
const XYZ_Y = 0.66;
const XYZ_MIN_MONTHS = 6;

/**
 * ABC-XYZ по каналам поступления заявок (sourceId).
 * ABC — вклад канала в сумму периода: A до 80% накопленной суммы, B до 95%, C — остальное.
 * XYZ — устойчивость по месяцам: коэффициент вариации месячных сумм.
 * Меньше шести месяцев наблюдения — класс не выдаётся, вместо него «мало данных».
 */
export function computeAbcXyz(rows, { metric = "amount", labels = new Map() } = {}) {
  const byChannel = new Map();
  const months = new Set();
  for (const row of rows) {
    const month = String(row.ufCrmAnalyticsDate ?? row.begindate ?? "").slice(0, 7);
    if (month) months.add(month);
    const key = row.sourceId ?? "__none__";
    let channel = byChannel.get(key);
    if (!channel) {
      channel = { key, count: 0, amount: 0, monthly: new Map() };
      byChannel.set(key, channel);
    }
    const value = Number(row[metric]) || 0;
    channel.count += 1;
    channel.amount += value;
    if (month) channel.monthly.set(month, (channel.monthly.get(month) ?? 0) + value);
  }

  const monthList = [...months].sort();
  const total = [...byChannel.values()].reduce((sum, channel) => sum + channel.amount, 0);
  const reliable = monthList.length >= XYZ_MIN_MONTHS;
  let cumulative = 0;

  const channels = [...byChannel.values()]
    .sort((a, b) => b.amount - a.amount)
    .map((channel) => {
      cumulative += channel.amount;
      const cumulativeShare = total ? (1000 * cumulative) / total / 10 : 0;
      const abc = cumulativeShare <= 80 ? "A" : cumulativeShare <= 95 ? "B" : "C";
      const series = monthList.map((month) => channel.monthly.get(month) ?? 0);
      const mean = series.length ? series.reduce((sum, value) => sum + value, 0) / series.length : 0;
      const variance = series.length
        ? series.reduce((sum, value) => sum + (value - mean) ** 2, 0) / series.length
        : 0;
      const cv = mean ? Math.sqrt(variance) / mean : null;
      const monthsWithSales = series.filter((value) => value > 0).length;
      const xyzReliable = reliable && monthsWithSales >= XYZ_MIN_MONTHS;
      const xyz = !xyzReliable || cv === null ? null : cv < XYZ_X ? "X" : cv < XYZ_Y ? "Y" : "Z";
      return {
        key: channel.key,
        name: labels.get(channel.key) ?? (channel.key === "__none__" ? "Не задан" : channel.key),
        count: channel.count,
        amount: channel.amount,
        share: total ? Math.round((1000 * channel.amount) / total) / 10 : null,
        cumulative: Math.round(cumulativeShare * 10) / 10,
        abc,
        xyz,
        xyz_reliable: xyzReliable,
        cv: cv === null ? null : Math.round(cv * 1000) / 10,
        months_with_sales: monthsWithSales,
      };
    });

  const summary = { A: 0, B: 0, C: 0, X: 0, Y: 0, Z: 0, unreliable: 0 };
  for (const channel of channels) {
    summary[channel.abc] += 1;
    if (channel.xyz) summary[channel.xyz] += 1;
    else summary.unreliable += 1;
  }

  return {
    metric,
    months: monthList.length,
    reliable,
    min_months: XYZ_MIN_MONTHS,
    note: reliable
      ? `XYZ по ${monthList.length} месяцам: X — вариация ниже ${XYZ_X}, Y — ниже ${XYZ_Y}, Z — выше.`
      : `Мало данных: ${monthList.length} мес. из ${XYZ_MIN_MONTHS} нужных — XYZ не рассчитан, показан только ABC.`,
    channels,
    summary,
  };
}

/**
 * @param portal клиент из createPortal()
 * @param options {{ from, to, toExclusive?, categoryId?, managers?: string[], regions?: string[],
 *   sources?: string[], months?: string[], maxRows?: number, now?: Date }}
 */
export async function collectMetrics(portal, options = {}) {
  const {
    from,
    to,
    categoryId = 0,
    managers = [],
    regions = [],
    sources = [],
    months = [],
    maxRows = 5000,
    now = new Date(),
  } = options;
  const toExclusive = options.toExclusive || (to ? addDays(to, 1) : null);
  const runs = monthRuns(months, from, toExclusive);
  const scope = { categoryId, managers, regions, sources };

  const totals = await aggregateRuns(portal, runs, scope);
  const openAgg = await aggregateRuns(portal, runs, { ...scope, stageSemanticId: "P" });
  const stagesRaw = await aggregateRuns(portal, runs, { ...scope, groupBy: "stageId" });
  const semanticsRaw = await aggregateRuns(portal, runs, { ...scope, groupBy: "stageSemanticId" });
  const sourcesRaw = await aggregateRuns(portal, runs, { ...scope, groupBy: "sourceId" });
  const directionsRaw = await aggregateRuns(portal, runs, { ...scope, groupBy: "ufCrmDealDirection" });
  const regionsRaw = await aggregateRuns(portal, runs, { ...scope, groupBy: "ufCrmDealRegion" });
  const managersRaw = await aggregateRuns(portal, runs, { ...scope, groupBy: "assignedById" });
  const sourcesWon = await aggregateRuns(portal, runs, { ...scope, stageSemanticId: "S", groupBy: "sourceId" });
  const sourcesLost = await aggregateRuns(portal, runs, { ...scope, stageSemanticId: "F", groupBy: "sourceId" });

  const scopeFree = { categoryId };
  const optionManagers = await aggregateRuns(portal, runs, { ...scopeFree, groupBy: "assignedById" });
  const optionRegions = await aggregateRuns(portal, runs, { ...scopeFree, groupBy: "ufCrmDealRegion" });
  const optionSources = await aggregateRuns(portal, runs, { ...scopeFree, groupBy: "sourceId" });

  const rows = [];
  for (const run of runs) rows.push(...(await fetchRows(portal, run, { ...scope, maxRows })));

  const names = await stageNames(portal);
  const sourceLabels = await sourceNames(portal);
  const managerIds = [...new Set([...managersRaw.groups, ...optionManagers.groups].map((g) => g.key).filter(Boolean))];
  const managersNames = await userNames(portal, managerIds);

  const semantic = { P: { count: 0, amount: 0 }, S: { count: 0, amount: 0 }, F: { count: 0, amount: 0 } };
  for (const group of semanticsRaw.groups) {
    if (!semantic[group.key]) continue;
    semantic[group.key].count = group.count;
    semantic[group.key].amount = group.amount;
  }
  for (const key of Object.keys(semantic)) semantic[key].avg = avg(semantic[key].amount, semantic[key].count);

  const won = rows.filter((r) => r.stageSemanticId === "S");
  const lost = rows.filter((r) => r.stageSemanticId === "F");
  const open = rows.filter((r) => r.stageSemanticId === "P");

  const cycleOf = (list) =>
    list
      .filter((r) => r.begindate && r.closedAt)
      .map((r) => dayDiff(new Date(r.closedAt), new Date(r.begindate)))
      .filter((d) => Number.isFinite(d) && d >= 0);
  const wonCycle = cycleOf(won);
  const lostCycle = cycleOf(lost);

  const aging = Object.fromEntries(AGING_BUCKETS.map((key) => [key, { count: 0, amount: 0 }]));
  for (const deal of open) {
    const stamp = deal.ufCrmAnalyticsDate ?? deal.begindate;
    const days = stamp ? Math.max(0, dayDiff(now, new Date(stamp))) : 0;
    const bucket = days <= 30 ? "0–30" : days <= 60 ? "31–60" : days <= 90 ? "61–90" : "90+";
    aging[bucket].count += 1;
    aging[bucket].amount += Number(deal.amount) || 0;
  }

  const monthsMap = {};
  for (const deal of [...won, ...lost]) {
    const stamp = deal.ufCrmAnalyticsDate ?? deal.begindate;
    if (!stamp) continue;
    const key = String(stamp).slice(0, 7);
    monthsMap[key] ??= { won_cnt: 0, won_sum: 0, lost_cnt: 0, lost_sum: 0 };
    if (deal.stageSemanticId === "S") {
      monthsMap[key].won_cnt += 1;
      monthsMap[key].won_sum += Number(deal.amount) || 0;
    } else {
      monthsMap[key].lost_cnt += 1;
      monthsMap[key].lost_sum += Number(deal.amount) || 0;
    }
  }
  const monthsSorted = Object.fromEntries(Object.entries(monthsMap).sort(([a], [b]) => a.localeCompare(b)));

  const wonBySource = new Map(sourcesWon.groups.map((g) => [g.key, g]));
  const lostBySource = new Map(sourcesLost.groups.map((g) => [g.key, g]));
  const sourcesList = sourcesRaw.groups
    .map((group) => {
      const w = wonBySource.get(group.key) ?? { count: 0, amount: 0 };
      const l = lostBySource.get(group.key) ?? { count: 0, amount: 0 };
      return {
        key: group.key ?? null,
        name: sourceLabels.get(group.key) ?? group.key ?? "Не задан",
        count: group.count,
        amount: group.amount,
        won_cnt: w.count,
        won_sum: w.amount,
        lost_cnt: l.count,
        lost_sum: l.amount,
        closed_cnt: w.count + l.count,
        win_rate_cnt: pct(w.count, w.count + l.count),
        win_rate_sum: pct(w.amount, w.amount + l.amount),
        avg_won: avg(w.amount, w.count),
        share: pct(group.amount, totals.amount),
      };
    })
    .sort((a, b) => b.amount - a.amount);

  const rowsAmount = rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
  const rowsBySemantic = { P: { count: 0, amount: 0 }, S: { count: 0, amount: 0 }, F: { count: 0, amount: 0 } };
  for (const row of rows) {
    const bucket = rowsBySemantic[row.stageSemanticId];
    if (!bucket) continue;
    bucket.count += 1;
    bucket.amount += Number(row.amount) || 0;
  }

  const kpiWarnings = [];
  const checkPart = (label, rowPart, aggPart) => {
    if (rowPart.count !== aggPart.count) {
      kpiWarnings.push(`${label}: ${rowPart.count} строк против ${aggPart.count} в агрегате`);
    } else if (rowPart.amount !== aggPart.amount) {
      kpiWarnings.push(`${label}: сумма строк ${rowPart.amount} против ${aggPart.amount} в агрегате`);
    }
  };
  checkPart("открытые сделки", rowsBySemantic.P, semantic.P);
  checkPart("выигранные", rowsBySemantic.S, semantic.S);
  checkPart("проваленные", rowsBySemantic.F, semantic.F);

  return {
    currency: rows.find((r) => r.currency)?.currency ?? "RUB",
    period: { from, to },
    applied_filters: {
      managers: managers.map(Number),
      regions,
      sources,
      months: [...new Set(months)].sort(),
      runs: runs.map((run) => ({ from: run.from, to: run.to })),
    },
    filter_options: {
      managers: optionManagers.groups
        .map((g) => ({
          value: g.key,
          label: managersNames.get(g.key) ?? `#${g.key}`,
          count: g.count,
        }))
        .filter((item) => item.value !== null && item.value !== undefined && item.value !== "")
        .sort((a, b) => b.count - a.count),
      regions: optionRegions.groups
        .filter((g) => g.key !== null && g.key !== undefined && String(g.key).trim() !== "")
        .map((g) => ({ value: g.key, label: g.key, count: g.count }))
        .sort((a, b) => b.count - a.count),
      sources: optionSources.groups
        .filter((g) => g.key !== null && g.key !== undefined && String(g.key).trim() !== "")
        .map((g) => ({ value: g.key, label: sourceLabels.get(g.key) ?? g.key, count: g.count }))
        .sort((a, b) => b.count - a.count),
    },
    total: { count: totals.count, amount: totals.amount, avg: avg(totals.amount, totals.count) },
    kpi: {
      open: { count: openAgg.count, amount: openAgg.amount, avg: avg(openAgg.amount, openAgg.count) },
      won: { count: semantic.S.count, amount: semantic.S.amount, avg: semantic.S.avg },
    },
    semantics: semantic,
    conversion: {
      by_count: pct(semantic.S.count, semantic.S.count + semantic.F.count),
      by_amount: pct(semantic.S.amount, semantic.S.amount + semantic.F.amount),
      closed_count: semantic.S.count + semantic.F.count,
      closed_amount: semantic.S.amount + semantic.F.amount,
    },
    cycle_days: {
      won_avg: wonCycle.length ? Math.round(wonCycle.reduce((a, b) => a + b, 0) / wonCycle.length) : 0,
      won_median: median(wonCycle),
      lost_avg: lostCycle.length ? Math.round(lostCycle.reduce((a, b) => a + b, 0) / lostCycle.length) : 0,
      lost_median: median(lostCycle),
    },
    stages: stagesRaw.groups
      .map((group) => ({
        id: group.key,
        name: names.get(group.key) ?? group.key,
        count: group.count,
        amount: group.amount,
        share: pct(group.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    sources: sourcesList,
    abc_xyz: computeAbcXyz(rows, { labels: sourceLabels }),
    directions: directionsRaw.groups
      .map((g) => ({
        key: g.key ?? null,
        name: g.key ?? "Не задано",
        count: g.count,
        amount: g.amount,
        share: pct(g.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    regions: regionsRaw.groups
      .map((g) => ({
        key: g.key ?? null,
        name: g.key ?? "Не задан",
        count: g.count,
        amount: g.amount,
        share: pct(g.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    managers: managersRaw.groups
      .map((g) => ({
        key: g.key ?? null,
        name: managersNames.get(g.key) ?? `#${g.key}`,
        count: g.count,
        amount: g.amount,
        avg: avg(g.amount, g.count),
        share: pct(g.amount, totals.amount),
      }))
      .sort((a, b) => b.amount - a.amount),
    months: monthsSorted,
    aging,
    top_losses: lost
      .slice()
      .sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0))
      .slice(0, 5)
      .map((r) => ({
        id: r.id,
        title: r.title || `Сделка #${r.id}`,
        amount: Number(r.amount) || 0,
        stage: names.get(r.stageId) ?? r.stageId,
        closed: String(r.ufCrmAnalyticsDate ?? r.closedAt ?? "").slice(0, 10),
      })),
    top_losses_share: pct(
      lost
        .slice()
        .sort((a, b) => (Number(b.amount) || 0) - (Number(a.amount) || 0))
        .slice(0, 5)
        .reduce((sum, r) => sum + (Number(r.amount) || 0), 0),
      semantic.F.amount,
    ),
    quality: {
      rows: rows.length,
      rowsAmount,
      totalsCount: totals.count,
      totalsAmount: totals.amount,
      matches: rows.length === totals.count && rowsAmount === totals.amount,
      kpiMatches: kpiWarnings.length === 0 && rows.length === totals.count,
      rowsBySemantic,
      warnings: kpiWarnings,
      maxRows,
      rowsCapped: rows.length >= maxRows,
    },
  };
}

/** Последние сделки периода с учётом фильтров: сортировка по дате создания. */
export async function collectRecent(portal, options = {}) {
  const { from, to, categoryId = 0, limit = 20, managers = [], regions = [], sources = [], months = [] } = options;
  const toExclusive = options.toExclusive || (to ? addDays(to, 1) : null);
  const runs = monthRuns(months, from, toExclusive);
  const span = { from: runs[0].from, to: runs[runs.length - 1].to };
  const monthSet = new Set(months);

  const response = await portal.call("/deals/search", {
    method: "POST",
    body: {
      filter: buildDealFilter(span, { categoryId, managers, regions, sources }),
      select: [
        "id",
        "title",
        "amount",
        "currency",
        "stageId",
        "stageSemanticId",
        "assignedById",
        "createdAt",
        "closedAt",
        "begindate",
        "ufCrmAnalyticsDate",
      ],
      sort: { createdAt: "desc" },
      limit: Math.min(Math.max(1, Number(limit) || 20) * 5, 200),
    },
  });
  let rows = response.data ?? [];
  if (monthSet.size) {
    rows = rows.filter((row) => monthSet.has(String(row.ufCrmAnalyticsDate ?? row.begindate ?? "").slice(0, 7)));
  }
  rows = rows.slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)));

  const names = await stageNames(portal);
  const managersNames = await userNames(portal, [...new Set(rows.map((row) => row.assignedById).filter(Boolean))]);

  return rows.map((row) => ({
    id: Number(row.id),
    title: row.title || `Сделка #${row.id}`,
    amount: Number(row.amount) || 0,
    currency: row.currency || "RUB",
    stageId: row.stageId ?? null,
    stage: names.get(row.stageId) ?? row.stageId ?? "—",
    stageSemanticId: row.stageSemanticId ?? null,
    assignedById: row.assignedById ?? null,
    assignedBy: row.assignedById ? managersNames.get(row.assignedById) ?? `#${row.assignedById}` : "—",
    analyticsDate: row.ufCrmAnalyticsDate ?? null,
    createdAt: row.createdAt ?? null,
    closedAt: row.closedAt ?? null,
  }));
}
