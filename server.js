// Аналитика сделок Битрикс24: сервер приложения.
// Маршруты:
//   GET  /                      — дашборд (public/index.html)
//   GET  /api/metrics           — срез за период из последнего снимка
//   GET  /api/recent            — последние сделки периода
//   GET  /api/deal?id=…         — карточка одной сделки (для встройки)
//   GET  /api/note              — аналитическая записка в PDF по тому же снимку
//   GET  /api/health            — состояние ключа и снимков
//
// Портал опрашивается ТОЛЬКО в фоне. Посетитель всегда получает последний
// готовый снимок и честную отметку «данные на …» — портал отвечает десятками
// секунд, и запрос, который ждёт его, выглядит как сломанное приложение.
//
// Снимок свой на каждый период и сотрудника: без сессии отдаётся снимок
// владельца ключа с пометкой ownerFallback.

import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPortal, failureText, HTTP_BY_KIND } from "./lib/portal.js";
import { collectMetrics, collectRecent, parseList } from "./lib/metrics.js";
import { buildNote } from "./lib/note.js";
import { parsePeriod, periodLabel, periodShort, PeriodError } from "./lib/period.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// `.env` ищется вверх от файла сервера, а не от рабочего каталога: приложение
// часто запускают из другой папки, и поиск по cwd молча не находит ключ.
function loadEnvUpwards(startDir, maxLevels = 4) {
  const fromEnvironment = new Set(Object.keys(process.env));
  let dir = path.resolve(startDir);
  for (let level = 0; level <= maxLevels; level += 1) {
    const file = path.join(dir, ".env");
    if (existsSync(file)) {
      try {
        for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
          const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
          if (!match || fromEnvironment.has(match[1])) continue;
          process.env[match[1]] = match[2].replace(/^(["'])(.*)\1$/, "$2");
        }
      } catch {
        // нечитаемый файл считаем отсутствующим
      }
      return file;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const KEY_FROM_ENVIRONMENT = Boolean(process.env.BITRIX_API_KEY);
const ENV_FILE = loadEnvUpwards(__dirname);

const PORT = process.env.PORT || 3000;
const BASE = process.env.BITRIX_API_BASE_URL || "";
const KEY = process.env.BITRIX_API_KEY || "";
const PORTAL_DOMAIN = process.env.BITRIX_PORTAL_DOMAIN || "";
const PUBLIC_DIR = path.join(__dirname, "public");
const REFRESH_MS = Number(process.env.REFRESH_MS || 5 * 60_000);
const CATEGORY_ID = process.env.DEALS_CATEGORY_ID ? Number(process.env.DEALS_CATEGORY_ID) : 0;
const MAX_ENTRIES = 80;
const MAX_RECENT = 20;

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// Заголовки безопасности на каждом ответе. Встраивание во фреймы намеренно не
// ограничиваем: приложение открывается и отдельной вкладкой, и в слайдере портала.
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

console.log(
  KEY
    ? `portal key loaded from ${KEY_FROM_ENVIRONMENT ? "the environment" : ENV_FILE}`
    : `NO portal key: ${ENV_FILE ? `${ENV_FILE} has no BITRIX_API_KEY` : "no .env found and none in the environment"}` +
        " — /api/* будет сообщать об отсутствии ключа, приложение остаётся деплоибельным",
);

// ---------------------------------------------------------------------------
// Снимки в памяти
// ---------------------------------------------------------------------------

const entries = new Map();

function trimEntries() {
  while (entries.size > MAX_ENTRIES) {
    let victim = null;
    for (const [key, entry] of entries) {
      if (!entry.building) {
        victim = key;
        break;
      }
    }
    if (!victim) return;
    entries.delete(victim);
  }
}

function entryFor(key) {
  let entry = entries.get(key);
  if (!entry) {
    entry = { data: null, at: 0, checkedAt: 0, error: null, building: false, spec: null, recentError: null };
    entries.set(key, entry);
    trimEntries();
  }
  return entry;
}

function headerValue(req, name) {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

/** Личность посетителя из заголовков шлюза: числовой id и сессия сотрудника. */
function requestUser(req) {
  const rawId = headerValue(req, "x-vibe-user-id");
  const id = rawId && /^\d+$/.test(String(rawId).trim()) ? Number(rawId) : null;
  const session = headerValue(req, "x-vibe-authorization") || null;
  let name = null;
  const encoded = headerValue(req, "x-vibe-user-name-encoded");
  if (encoded) {
    try {
      name = decodeURIComponent(encoded);
    } catch {
      name = encoded;
    }
  }
  return { id, session, name };
}

function portalClient(user) {
  // Сессию сотрудника держим только на сервере и передаём в Authorization;
  // значение в логи не пишем.
  return createPortal({ baseUrl: BASE, key: KEY, session: user?.session ?? null, log: (line) => console.log(line) });
}

async function refreshMetricsEntry(entry, { period, categoryId, user, filters }) {
  if (entry.building) return;
  if (!KEY || !BASE) {
    entry.error = { kind: "no_key", message: "portal env vars are absent" };
    entry.checkedAt = Date.now();
    return;
  }
  entry.building = true;
  const startedAt = Date.now();
  const portal = portalClient(user);
  const userLabel = user?.id ? `user ${user.id}` : "owner";
  try {
    const data = await collectMetrics(portal, {
      from: period.from,
      to: period.to,
      toExclusive: period.toExclusive,
      categoryId,
      managers: filters?.managers ?? [],
      regions: filters?.regions ?? [],
      sources: filters?.sources ?? [],
      months: filters?.months ?? [],
    });
    entry.recentError = null;
    try {
      data.recent = await collectRecent(portal, {
        from: period.from,
        to: period.to,
        toExclusive: period.toExclusive,
        categoryId,
        limit: MAX_RECENT,
        managers: filters?.managers ?? [],
        regions: filters?.regions ?? [],
        sources: filters?.sources ?? [],
        months: filters?.months ?? [],
      });
    } catch (error) {
      data.recent = [];
      entry.recentError = { kind: error.kind || "portal_error", message: error.message };
      console.log(`[recent] ошибка: ${error.message}`);
    }
    entry.data = data;
    entry.at = Date.now();
    entry.error = null;
    console.log(
      `[snapshot ${userLabel} ${period.from}..${period.to}] готов за ${Date.now() - startedAt}ms: ` +
        `${data.total.count} сделок, ${data.kpi.won.count} выиграно по аналитической дате` +
        (data.quality.kpiMatches ? "" : " (строки и агрегаты расходятся)"),
    );
  } catch (error) {
    entry.error = {
      kind: error.kind || "portal_error",
      message: error.message,
      code: error.code ?? null,
      scope: error.scope ?? null,
      userMessage: error.userMessage ?? null,
    };
    console.log(
      `[snapshot ${userLabel}] ошибка: ${entry.error.kind}${entry.error.code ? ` (${entry.error.code})` : ""} — ${error.message}`,
    );
  } finally {
    entry.checkedAt = Date.now();
    entry.building = false;
  }
}

async function refreshDealEntry(entry, { dealId, user }) {
  if (entry.building) return;
  if (!KEY || !BASE) {
    entry.error = { kind: "no_key", message: "portal env vars are absent" };
    entry.checkedAt = Date.now();
    return;
  }
  entry.building = true;
  const portal = portalClient(user);
  try {
    const response = await portal.call("/deals/search", {
      method: "POST",
      body: {
        filter: { id: Number(dealId) },
        select: ["id", "title", "amount", "currency", "stageId", "stageSemanticId", "assignedById", "begindate", "closedAt", "createdAt"],
        limit: 1,
      },
    });
    const row = (response.data ?? [])[0];
    if (!row) {
      entry.data = { deal: null };
      entry.at = Date.now();
      entry.error = null;
      return;
    }
    let stageName = row.stageId ?? "—";
    let assignedBy = row.assignedById ? `#${row.assignedById}` : "—";
    try {
      const statuses = await portal.call("/statuses/search", {
        method: "POST",
        body: { filter: { entityId: "DEAL_STAGE" }, limit: 100 },
      });
      stageName = (statuses.data ?? []).find((status) => status.statusId === row.stageId)?.name ?? stageName;
    } catch {
      // без названия стадии карточка всё равно полезна
    }
    if (row.assignedById) {
      try {
        const users = await portal.call("/users/search", {
          method: "POST",
          body: { filter: { id: { $in: [row.assignedById] } }, select: ["id", "name", "lastName"] },
        });
        const found = (users.data ?? [])[0];
        if (found) assignedBy = `${found.name ?? ""} ${found.lastName ?? ""}`.trim() || assignedBy;
      } catch {
        // ФИО не критично для карточки
      }
    }
    entry.data = {
      deal: {
        id: Number(row.id),
        title: row.title || `Сделка #${row.id}`,
        amount: Number(row.amount) || 0,
        currency: row.currency || "RUB",
        stageId: row.stageId ?? null,
        stage: stageName,
        stageSemanticId: row.stageSemanticId ?? null,
        assignedById: row.assignedById ?? null,
        assignedBy,
        begindate: row.begindate ?? null,
        closedAt: row.closedAt ?? null,
        createdAt: row.createdAt ?? null,
        url: dealUrl(row.id),
      },
    };
    entry.at = Date.now();
    entry.error = null;
  } catch (error) {
    entry.error = {
      kind: error.kind || "portal_error",
      message: error.message,
      code: error.code ?? null,
      scope: error.scope ?? null,
      userMessage: error.userMessage ?? null,
    };
    console.log(`[deal ${dealId}] ошибка: ${entry.error.kind} — ${error.message}`);
  } finally {
    entry.checkedAt = Date.now();
    entry.building = false;
  }
}

function dealUrl(id) {
  if (!PORTAL_DOMAIN) return null;
  return `https://${PORTAL_DOMAIN}/crm/deal/details/${id}/`;
}

function metaBase(entry, extra = {}) {
  return {
    updatedAt: entry.at ? new Date(entry.at).toISOString() : null,
    ageMs: entry.at ? Date.now() - entry.at : null,
    building: entry.building,
    warning: entry.error ? failureText(entry.error) : null,
    portalDomain: PORTAL_DOMAIN || null,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Параметры запроса
// ---------------------------------------------------------------------------

/** placement_options приходит JSON-строкой из портала; сам dealId — из встройки. */
function parsePlacement(url) {
  const raw =
    url.searchParams.get("placement_options") ??
    url.searchParams.get("PLACEMENT_OPTIONS") ??
    url.searchParams.get("placementOptions") ??
    null;
  let options = null;
  let invalid = false;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) options = parsed;
      else invalid = true;
    } catch {
      invalid = true;
    }
  }
  const direct = url.searchParams.get("dealId");
  const candidate = Number(options?.dealId ?? options?.DEAL_ID ?? options?.deal_id ?? direct);
  const dealId = Number.isInteger(candidate) && candidate > 0 ? candidate : null;
  return {
    options,
    invalid,
    dealId,
    source: raw ? (invalid ? "placement_options_invalid" : "placement_options") : direct ? "query" : null,
  };
}

function paramsFor(url, req) {
  const period = parsePeriod({
    from: url.searchParams.get("from"),
    to: url.searchParams.get("to"),
  });
  const rawCategory = url.searchParams.get("categoryId");
  const categoryId = rawCategory === null || rawCategory.trim() === "" ? CATEGORY_ID : Number(rawCategory);
  if (!Number.isInteger(categoryId) || categoryId < 0) {
    throw new PeriodError("category_invalid", "Номер воронки указан неверно.");
  }
  const filters = {
    managers: parseList(url.searchParams.get("managers"), { numeric: true }),
    regions: parseList(url.searchParams.get("regions")),
    sources: parseList(url.searchParams.get("sources")),
    months: parseList(url.searchParams.get("months")).filter((month) => /^\d{4}-\d{2}$/.test(month)),
  };
  return { period, categoryId, user: requestUser(req), placement: parsePlacement(url), filters };
}

/** Ключ снимка: период, воронка, фильтры и сотрудник. */
function snapshotKey(period, categoryId, filters, user) {
  const tail = [filters?.managers, filters?.regions, filters?.sources, filters?.months]
    .map((list) => (list && list.length ? list.join("~") : ""))
    .join("|");
  return `metrics|${period.from}|${period.to}|${categoryId}|${tail}|${user?.id ?? "owner"}`;
}

function placementBrief(placement) {
  return {
    source: placement.source,
    invalid: placement.invalid,
    dealId: placement.dealId,
    keys: placement.options ? Object.keys(placement.options).slice(0, 20) : [],
  };
}

function badRequest(res, error) {
  json(res, 400, { kind: error.code || "bad_request", error: error.message });
}

function json(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(payload));
}

// ---------------------------------------------------------------------------
// Маршруты
// ---------------------------------------------------------------------------

async function serveMetrics(req, res, url) {
  let params;
  try {
    params = paramsFor(url, req);
  } catch (error) {
    badRequest(res, error);
    return;
  }
  const { period, categoryId, user, placement, filters } = params;
  const key = snapshotKey(period, categoryId, filters, user);
  const entry = entryFor(key);
  entry.spec = { type: "metrics", period, categoryId, user, filters };

  const stale = !entry.data || Date.now() - entry.at >= REFRESH_MS;
  if (stale && !entry.building) void refreshMetricsEntry(entry, entry.spec);

  const meta = metaBase(entry, {
    period: { from: period.from, to: period.to },
    periodLabel: periodLabel(period),
    periodShort: periodShort(period),
    days: period.days,
    categoryId,
    filters,
    ownerFallback: !user.id,
    sessionUser: user.id ? { id: user.id, name: user.name } : null,
    placement: placementBrief(placement),
    keyPresent: Boolean(KEY),
  });

  if (entry.data) {
    json(res, 200, { ...entry.data, meta });
    return;
  }
  if (entry.error) {
    json(res, HTTP_BY_KIND[entry.error.kind] || 500, {
      kind: entry.error.kind,
      error: failureText(entry.error),
      code: entry.error.code ?? null,
      meta,
    });
    return;
  }
  json(res, 202, {
    kind: "loading",
    error: "Данные за выбранный период загружаются. Портал отвечает медленно, подождите.",
    meta,
  });
}

async function serveRecent(req, res, url) {
  let params;
  try {
    params = paramsFor(url, req);
  } catch (error) {
    badRequest(res, error);
    return;
  }
  const { period, categoryId, user, placement, filters } = params;
  const key = snapshotKey(period, categoryId, filters, user);
  const entry = entryFor(key);
  entry.spec = entry.spec ?? { type: "metrics", period, categoryId, user, filters };

  const stale = !entry.data || Date.now() - entry.at >= REFRESH_MS;
  if (stale && !entry.building) void refreshMetricsEntry(entry, { period, categoryId, user, filters });

  const meta = metaBase(entry, {
    period: { from: period.from, to: period.to },
    periodLabel: periodLabel(period),
    categoryId,
    filters,
    ownerFallback: !user.id,
    placement: placementBrief(placement),
  });

  const requested = Number(url.searchParams.get("limit") ?? 20);
  const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_RECENT) : 20;

  if (entry.data) {
    const rows = (entry.data.recent ?? []).slice(0, limit).map((deal) => ({ ...deal, url: dealUrl(deal.id) }));
    json(res, 200, { data: rows, limit, meta });
    return;
  }
  if (entry.error) {
    json(res, HTTP_BY_KIND[entry.error.kind] || 500, {
      kind: entry.error.kind,
      error: failureText(entry.error),
      meta,
    });
    return;
  }
  json(res, 202, { kind: "loading", error: "Данные ещё загружаются.", meta });
}

async function serveDeal(req, res, url) {
  const user = requestUser(req);
  const rawId = url.searchParams.get("id") ?? url.searchParams.get("dealId");
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) {
    json(res, 400, { kind: "deal_id_invalid", error: "Не указана сделка: нужен числовой id." });
    return;
  }
  const key = `deal|${id}|${user.id ?? "owner"}`;
  const entry = entryFor(key);
  entry.spec = { type: "deal", dealId: id, user };

  const stale = !entry.data || Date.now() - entry.at >= REFRESH_MS;
  if (stale && !entry.building) void refreshDealEntry(entry, entry.spec);

  const meta = metaBase(entry, {
    dealId: id,
    ownerFallback: !user.id,
    sessionUser: user.id ? { id: user.id, name: user.name } : null,
  });
  if (entry.data) {
    json(res, 200, { deal: entry.data.deal, meta });
    return;
  }
  if (entry.error) {
    json(res, HTTP_BY_KIND[entry.error.kind] || 500, { kind: entry.error.kind, error: failureText(entry.error), meta });
    return;
  }
  json(res, 202, { kind: "loading", error: "Карточка сделки загружается.", meta });
}

async function serveNote(req, res, url) {
  let params;
  try {
    params = paramsFor(url, req);
  } catch (error) {
    badRequest(res, error);
    return;
  }
  const { period, categoryId, user, filters } = params;
  const key = snapshotKey(period, categoryId, filters, user);
  const entry = entryFor(key);
  entry.spec = entry.spec ?? { type: "metrics", period, categoryId, user, filters };

  if (!entry.data) {
    const stale = !entry.building;
    if (stale) void refreshMetricsEntry(entry, entry.spec);
    if (entry.error) {
      json(res, HTTP_BY_KIND[entry.error.kind] || 500, { kind: entry.error.kind, error: failureText(entry.error) });
      return;
    }
    json(res, 202, { kind: "loading", error: "Данные за выбранный период ещё загружаются. Подождите немного." });
    return;
  }
  try {
    const doc = buildNote(entry.data, { portalDomain: PORTAL_DOMAIN });
    const name = `Аналитическая записка по сделкам ${period.from} — ${period.to}.pdf`;
    res.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition":
        `attachment; filename="deals-analytics-${period.from}-${period.to}.pdf"; ` +
        `filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "no-store",
    });
    res.end(doc);
  } catch (error) {
    console.log(`[note] ошибка: ${error.message}`);
    json(res, 500, { error: "Не удалось собрать PDF", detail: error.message });
  }
}

function serveHealth(res) {
  const summary = [...entries.entries()].map(([key, entry]) => ({
    key,
    updatedAt: entry.at ? new Date(entry.at).toISOString() : null,
    building: entry.building,
    error: entry.error?.kind ?? null,
    deals: entry.data?.total?.count ?? null,
    recent: Array.isArray(entry.data?.recent) ? entry.data.recent.length : null,
  }));
  const defaultPeriod = parsePeriod({});
  json(res, 200, {
    keyPresent: Boolean(KEY),
    // Наружу не отдаём путь к файлу на сервере: только вид источника ключа.
    keySource: KEY ? (KEY_FROM_ENVIRONMENT ? "environment" : "env-file") : null,
    baseUrlPresent: Boolean(BASE),
    portalDomain: PORTAL_DOMAIN || null,
    categoryId: CATEGORY_ID,
    refreshMs: REFRESH_MS,
    defaultPeriod,
    snapshots: summary,
  });
}

async function serveStatic(url, res) {
  const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const isDotfile = rel.split("/").some((segment) => segment.startsWith("."));
  const filePath = path.resolve(PUBLIC_DIR, rel);
  const insidePublic = filePath === PUBLIC_DIR || filePath.startsWith(PUBLIC_DIR + path.sep);
  if (isDotfile || !insidePublic) {
    res.writeHead(403, SECURITY_HEADERS).end("Forbidden");
    return;
  }
  try {
    const file = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_BY_EXT[ext] || "application/octet-stream",
      // Страница не должна залипать в кеше браузера: иначе правки интерфейса
      // (индикатор, кнопки) не видны до жёсткого обновления.
      "Cache-Control": ext === ".html" || ext === ".js" || ext === ".css" ? "no-store" : "public, max-age=3600",
      ...SECURITY_HEADERS,
    });
    res.end(file);
  } catch {
    res.writeHead(404, SECURITY_HEADERS).end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, "http://localhost");
  } catch {
    res.writeHead(400).end("Bad request");
    return;
  }
  try {
    if (url.pathname === "/api/metrics") return await serveMetrics(req, res, url);
    if (url.pathname === "/api/recent") return await serveRecent(req, res, url);
    if (url.pathname === "/api/deal") return await serveDeal(req, res, url);
    if (url.pathname === "/api/note" && (req.method === "POST" || req.method === "GET")) {
      return await serveNote(req, res, url);
    }
    if (url.pathname === "/api/health") return serveHealth(res);
    await serveStatic(url, res);
  } catch (error) {
    console.log(`[http] ошибка: ${error.message}`);
    if (!res.headersSent) json(res, 500, { error: "Внутренняя ошибка сервера" });
    else res.end();
  }
});

server.listen(PORT, () => console.log(`listening on ${PORT}`));

export { server };

// Прогреваем снимок владельца за период по умолчанию, чтобы первый посетитель
// увидел данные сразу, а не пустой экран.
const warmPeriod = parsePeriod({});
const warmKey = `metrics|${warmPeriod.from}|${warmPeriod.to}|${CATEGORY_ID}|owner`;
const warmEntry = entryFor(warmKey);
warmEntry.spec = { type: "metrics", period: warmPeriod, categoryId: CATEGORY_ID, user: { id: null, session: null } };
void refreshMetricsEntry(warmEntry, warmEntry.spec);

// Фоновое обновление всех снимков: посетитель никогда не ждёт портал.
setInterval(() => {
  const now = Date.now();
  for (const entry of entries.values()) {
    if (entry.building || !entry.spec) continue;
    if (entry.at && now - entry.at < REFRESH_MS) continue;
    if (entry.spec.type === "metrics") void refreshMetricsEntry(entry, entry.spec);
    else if (entry.spec.type === "deal") void refreshDealEntry(entry, entry.spec);
  }
}, Math.min(REFRESH_MS, 60_000)).unref();
