// Локальная проверка интерфейса без реального портала: крошечный REST-прокси
// с предсказуемым набором сделок. Запуск: node scripts/mock-portal.mjs [port]
// Приложение направляется сюда через BITRIX_API_BASE_URL=http://127.0.0.1:<port>/v1

import http from "node:http";

const PORT = Number(process.argv[2] || 3110);
const dayMs = 86_400_000;
const iso = (offset) => new Date(Date.now() + offset * dayMs).toISOString().slice(0, 10);

const deal = (row) => ({ ...row, ufCrmAnalyticsDate: row.ufCrmAnalyticsDate ?? row.begindate });

const DEALS = [
  { id: 101, title: "Сегодняшняя сделка", begindate: iso(0), closedAt: null, createdAt: iso(0), stageId: "NEW", stageSemanticId: "P", amount: 123456, currency: "RUB", sourceId: "WEB", assignedById: 1, ufCrmDealDirection: "CRM", ufCrmDealRegion: "Москва" },
  { id: 102, title: "Выиграна на этой неделе", begindate: iso(-10), closedAt: iso(-2), createdAt: iso(-10), stageId: "WON", stageSemanticId: "S", amount: 200000, currency: "RUB", sourceId: "CALL", assignedById: 2, ufCrmDealDirection: "1С", ufCrmDealRegion: "Казань" },
  { id: 103, title: "В работе сорок дней", begindate: iso(-40), closedAt: null, createdAt: iso(-40), stageId: "EXECUTING", stageSemanticId: "P", amount: 50000, currency: "RUB", sourceId: "WEB", assignedById: 1, ufCrmDealDirection: "CRM", ufCrmDealRegion: "Москва" },
  { id: 104, title: "Провал трёхмесячной давности", begindate: iso(-100), closedAt: iso(-90), createdAt: iso(-100), stageId: "LOSE", stageSemanticId: "F", amount: 90000, currency: "RUB", sourceId: "EMAIL", assignedById: 2, ufCrmDealDirection: "Сайт", ufCrmDealRegion: "Казань" },
  { id: 105, title: "Крупная выиграна сегодня", begindate: iso(-5), closedAt: iso(0), createdAt: iso(-5), stageId: "WON", stageSemanticId: "S", amount: 777000, currency: "RUB", sourceId: "WEB", assignedById: 3, ufCrmDealDirection: "CRM", ufCrmDealRegion: "Москва" },
].map(deal);

const STAGES = {
  NEW: "Новая",
  EXECUTING: "В работе",
  WON: "Сделка успешна",
  LOSE: "Сделка провалена",
};

const SOURCES = {
  WEB: "Сайт",
  CALL: "Звонок",
  EMAIL: "Почта",
};

const matches = (deal, filter = {}) => {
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
};

const send = (res, payload) => {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
};

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const pathname = new URL(req.url, "http://localhost").pathname.replace(/^\/v1/, "");
    let payload = {};
    try {
      payload = body ? JSON.parse(body) : {};
    } catch {
      payload = {};
    }
    if (pathname === "/deals/aggregate") {
      const selected = DEALS.filter((deal) => matches(deal, payload.filter));
      const data = {
        count: selected.length,
        aggregates: { amount: { sum: selected.reduce((sum, deal) => sum + deal.amount, 0) } },
        meta: { truncated: false },
      };
      if (payload.groupBy) {
        const groups = new Map();
        for (const deal of selected) {
          const key = deal[payload.groupBy] ?? null;
          const bucket = groups.get(key) ?? { key, count: 0, sum: 0 };
          bucket.count += 1;
          bucket.sum += deal.amount;
          groups.set(key, bucket);
        }
        data.groups = [...groups.values()].map((bucket) => ({
          [payload.groupBy]: bucket.key,
          count: bucket.count,
          aggregates: { amount: { sum: bucket.sum } },
        }));
      }
      return send(res, { data });
    }
    if (pathname === "/deals/search") {
      const selected = DEALS.filter((deal) => matches(deal, payload.filter));
      if (payload.sort?.createdAt === "desc") {
        selected.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      }
      const offset = payload.offset ?? 0;
      const limit = payload.limit ?? 50;
      return send(res, { data: selected.slice(offset, offset + limit), meta: { hasMore: false } });
    }
    if (pathname === "/statuses/search") {
      const entityId = payload.filter?.entityId;
      const book = entityId === "SOURCE" ? SOURCES : STAGES;
      return send(res, { data: Object.entries(book).map(([statusId, name]) => ({ statusId, name })) });
    }
    if (pathname === "/users/search") {
      const ids = payload.filter?.id?.$in ?? [];
      return send(res, { data: ids.map((id) => ({ id, name: "Сотрудник", lastName: `#${id}` })) });
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: pathname } }));
  });
});

server.listen(PORT, () => console.log(`mock portal on ${PORT}`));
