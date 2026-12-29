// Маршруты приложения на поддельном портале: период, KPI, последние сделки,
// снимки по сотруднику, PDF. Запуск: node --test scripts/routes.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

const PORT = 3199;
const BASE_URL = `http://127.0.0.1:${PORT}`;
// Настоящий fetch нужен самому тесту: глобальный ниже подменяется порталом.
const realFetch = globalThis.fetch.bind(globalThis);

const OWNER_DEALS = [
  { id: 1, title: "Сделка владельца", begindate: "2026-10-05", ufCrmAnalyticsDate: "2026-10-05", closedAt: "2026-10-20", createdAt: "2026-10-05T09:00:00+03:00", stageId: "WON", stageSemanticId: "S", amount: 100000, currency: "RUB", sourceId: "WEB", assignedById: 1 },
  { id: 2, title: "В работе", begindate: "2026-10-10", ufCrmAnalyticsDate: "2026-10-10", closedAt: null, createdAt: "2026-10-10T09:00:00+03:00", stageId: "NEW", stageSemanticId: "P", amount: 50000, currency: "RUB", sourceId: "CALL", assignedById: 1 },
];

const USER_DEALS = [
  { id: 10, title: "Сделка сотрудника", begindate: "2026-10-07", ufCrmAnalyticsDate: "2026-10-07", closedAt: null, createdAt: "2026-10-07T09:00:00+03:00", stageId: "EXECUTING", stageSemanticId: "P", amount: 777000, currency: "RUB", sourceId: "WEB", assignedById: 2 },
];

const STAGES = { NEW: "Новая", EXECUTING: "В работе", WON: "Сделка успешна" };

function dealsFor(headers) {
  const auth = headers?.Authorization ?? "";
  return auth.includes("vibe_session_user2") ? USER_DEALS : OWNER_DEALS;
}

function matches(deal, filter) {
  if (filter.id !== undefined && Number(deal.id) !== Number(filter.id)) return false;
  if (filter.stageSemanticId && deal.stageSemanticId !== filter.stageSemanticId) return false;
  if (filter.categoryId !== undefined && filter.categoryId !== 0) return false;
  for (const field of ["ufCrmAnalyticsDate", "begindate", "closedAt", "createdAt"]) {
    const range = filter[field];
    if (!range) continue;
    if (!deal[field]) return false;
    if (range.$gte && deal[field] < range.$gte) return false;
    if (range.$lt && deal[field] >= range.$lt) return false;
  }
  return true;
}

globalThis.fetch = async (url, init = {}) => {
  const pathname = new URL(String(url)).pathname.replace(/^\/v1/, "");
  const body = init.body ? JSON.parse(init.body) : {};
  const deals = dealsFor(init.headers);
  const respond = (payload, meta = {}) =>
    new Response(JSON.stringify({ data: payload, meta }), { status: 200, headers: { "Content-Type": "application/json" } });

  if (pathname === "/deals/aggregate") {
    const filter = body.filter ?? {};
    const selected = deals.filter((deal) => matches(deal, filter));
    const payload = {
      count: selected.length,
      aggregates: { amount: { sum: selected.reduce((sum, deal) => sum + deal.amount, 0) } },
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
      payload.groups = [...groups.values()].map((bucket) => ({
        [body.groupBy]: bucket.key,
        count: bucket.count,
        aggregates: { amount: { sum: bucket.sum } },
      }));
    }
    return respond(payload);
  }
  if (pathname === "/deals/search") {
    const filter = body.filter ?? {};
    const selected = deals.filter((deal) => matches(deal, filter));
    if (body.sort?.createdAt === "desc") {
      selected.sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    }
    const offset = body.offset ?? 0;
    const limit = body.limit ?? 50;
    return respond(selected.slice(offset, offset + limit), { hasMore: offset + limit < selected.length });
  }
  if (pathname === "/statuses/search") {
    return respond(Object.entries(STAGES).map(([statusId, name]) => ({ statusId, name })));
  }
  if (pathname === "/users/search") {
    const ids = body.filter?.id?.$in ?? [];
    return respond(ids.map((id) => ({ id, name: `Сотрудник ${id}`, lastName: "" })));
  }
  return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: pathname } }), { status: 404 });
};

process.env.PORT = String(PORT);
process.env.BITRIX_API_KEY = "test-key";
process.env.BITRIX_API_BASE_URL = "https://proxy.test/v1";
process.env.BITRIX_PORTAL_DOMAIN = "portal.test";
process.env.REFRESH_MS = "300000";

const { server } = await import(`../server.js?test=${Date.now()}`);

async function waitFor(check, { timeout = 8000, interval = 50 } = {}) {
  const started = Date.now();
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() - started > timeout) throw new Error("не дождались готовности");
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

async function get(pathname, headers = {}) {
  return realFetch(`${BASE_URL}${pathname}`, { headers });
}

async function metrics(pathname, headers = {}) {
  return waitFor(async () => {
    const response = await get(pathname, headers);
    if (response.status === 202) return null;
    return { response, body: await response.json() };
  });
}

test.after(() => server.close());

test("период и KPI за выбранный диапазон", async () => {
  const { response, body } = await metrics("/api/metrics?from=2026-10-01&to=2026-10-31");
  assert.equal(response.status, 200);
  assert.deepEqual(body.meta.period, { from: "2026-10-01", to: "2026-10-31" });
  assert.equal(body.meta.periodLabel, "1 октября 2026 — 31 октября 2026");
  assert.equal(body.kpi.open.amount, 50000, "сумма открытых");
  assert.equal(body.kpi.won.count, 1, "выиграно по аналитической дате");
  assert.equal(body.total.count, 2, "воронка периода");
  assert.equal(body.total.avg, 75000, "средний чек воронки");
  assert.equal(body.kpi.won.avg, 100000, "средний чек выигранных");
  assert.equal(body.meta.ownerFallback, true, "без сессии — снимок владельца ключа");
});

test("неверный период — 400 с понятным кодом", async () => {
  const one = await get("/api/metrics?from=2026-10-01");
  assert.equal(one.status, 400);
  const body = await one.json();
  assert.equal(body.kind, "period_pair");

  const order = await get("/api/metrics?from=2026-10-31&to=2026-10-01");
  assert.equal(order.status, 400);
  assert.equal((await order.json()).kind, "period_order");

  const range = await get("/api/metrics?from=2020-01-01&to=2025-01-01");
  assert.equal(range.status, 400);
  assert.equal((await range.json()).kind, "period_range");
});

test("последние сделки: поля карточки и рабочая ссылка", async () => {
  const { response, body } = await metrics("/api/recent?limit=20&from=2026-10-01&to=2026-10-31");
  assert.equal(response.status, 200);
  assert.equal(body.data.length, 2);
  assert.equal(body.data[0].title, "В работе");
  assert.equal(body.data[0].stage, "Новая");
  assert.equal(body.data[0].assignedBy, "Сотрудник 1");
  assert.equal(body.data[0].url, "https://portal.test/crm/deal/details/2/");
});

test("снимки по сотруднику: с сессией другой набор, без — пометка", async () => {
  const headers = { "X-Vibe-User-Id": "2", "X-Vibe-Authorization": "Bearer vibe_session_user2" };
  const { body } = await metrics("/api/metrics?from=2026-10-01&to=2026-10-31", headers);
  assert.equal(body.total.amount, 777000, "данные сотрудника по его правам");
  assert.equal(body.meta.ownerFallback, false);
  assert.equal(body.meta.sessionUser.id, 2);
  assert.equal(body.recent[0].title, "Сделка сотрудника");
});

test("карточка сделки для встройки", async () => {
  const { body } = await waitFor(async () => {
    const response = await get("/api/deal?id=2&placement_options=" + encodeURIComponent('{"dealId":2}'));
    if (response.status === 202) return null;
    return { body: await response.json() };
  });
  assert.equal(body.deal.title, "В работе");
  assert.equal(body.deal.url, "https://portal.test/crm/deal/details/2/");
});

test("PDF собирается за выбранный период", async () => {
  const response = await waitFor(async () => {
    const res = await get("/api/note?from=2026-10-01&to=2026-10-31");
    return res.status === 202 ? null : res;
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /application\/pdf/);
  const buffer = Buffer.from(await response.arrayBuffer());
  assert.equal(buffer.subarray(0, 5).toString(), "%PDF-");
  assert.ok(buffer.length > 5000);
});
