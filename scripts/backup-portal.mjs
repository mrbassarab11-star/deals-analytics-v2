// Экспорт данных портала в папку backup/.
// Запуск: node scripts/backup-portal.mjs [папка]
// Читает ключ и адрес прокси из .env (или из переменных окружения).

import { mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPortal } from "../lib/portal.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.resolve(root, process.argv[2] ?? "backup");

/** Простой разбор .env: KEY=VALUE, комментарии и пустые строки пропускаются. */
async function readEnv() {
  const env = { ...process.env };
  try {
    const raw = await readFile(path.join(root, ".env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (!env[key]) env[key] = value;
    }
  } catch {
    // .env нет — берём только окружение
  }
  return env;
}

const DEAL_FIELDS = [
  "id",
  "title",
  "typeId",
  "categoryId",
  "stageId",
  "stageSemanticId",
  "amount",
  "currency",
  "begindate",
  "closedAt",
  "createdAt",
  "updatedAt",
  "assignedById",
  "createdBy",
  "sourceId",
  "sourceDescription",
  "ufCrmAnalyticsDate",
  "ufCrmDealDirection",
  "ufCrmDealRegion",
];

async function fetchAll(portal, pathName, body) {
  const rows = [];
  let offset = 0;
  const pageSize = 500;
  for (;;) {
    const response = await portal.call(pathName, {
      method: "POST",
      body: { ...body, limit: pageSize, offset },
    });
    const batch = response.data ?? [];
    rows.push(...batch);
    offset += batch.length;
    if (!batch.length || !(response.meta?.hasMore ?? false)) break;
  }
  return rows;
}

const csvCell = (value) => {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",;\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

async function main() {
  const env = await readEnv();
  const key = env.BITRIX_API_KEY;
  const baseUrl = env.BITRIX_API_BASE_URL || "https://vibecode.bitrix24.tech/v1";
  if (!key) {
    console.error("Нет BITRIX_API_KEY ни в .env, ни в окружении — экспорт невозможен.");
    process.exit(1);
  }

  const portal = createPortal({ baseUrl, key, log: (line) => console.log(line) });
  await mkdir(outDir, { recursive: true });

  console.log("Читаю сделки…");
  const deals = await fetchAll(portal, "/deals/search", {
    select: DEAL_FIELDS,
    sort: { id: "asc" },
  });
  console.log(`  получено сделок: ${deals.length}`);

  console.log("Читаю пользовательские поля сделок…");
  let userfields = [];
  try {
    const response = await portal.call("/userfields/deals", { method: "GET", params: { limit: 200 } });
    userfields = response.data ?? [];
  } catch (error) {
    console.warn(`  поля не прочитались: ${error.message}`);
  }

  console.log("Читаю справочники (стадии, источники)…");
  const dictionaries = { stages: [], sources: [] };
  try {
    const stages = await portal.call("/statuses/search", {
      method: "POST",
      body: { filter: { entityId: "DEAL_STAGE" }, limit: 200 },
    });
    dictionaries.stages = (stages.data ?? []).map((row) => ({ id: row.statusId, name: row.name }));
  } catch (error) {
    console.warn(`  стадии не прочитались: ${error.message}`);
  }
  try {
    const sources = await portal.call("/statuses/search", {
      method: "POST",
      body: { filter: { entityId: "SOURCE" }, limit: 200 },
    });
    dictionaries.sources = (sources.data ?? []).map((row) => ({ id: row.statusId, name: row.name }));
  } catch (error) {
    console.warn(`  источники не прочитались: ${error.message}`);
  }

  const assignedIds = [...new Set(deals.map((deal) => deal.assignedById).filter(Boolean))];
  let users = [];
  if (assignedIds.length) {
    try {
      const response = await portal.call("/users/search", {
        method: "POST",
        body: { filter: { id: { $in: assignedIds } }, select: ["id", "name", "lastName", "email"], limit: 200 },
      });
      users = (response.data ?? []).map((user) => ({
        id: user.id,
        name: user.name ?? "",
        lastName: user.lastName ?? "",
        email: user.email ?? "",
      }));
    } catch (error) {
      console.warn(`  сотрудники не прочитались: ${error.message}`);
    }
  }

  const totalAmount = deals.reduce((sum, deal) => sum + (Number(deal.amount) || 0), 0);
  const withDate = deals.filter((deal) => deal.ufCrmAnalyticsDate).length;
  const byStage = {};
  for (const deal of deals) byStage[deal.stageId ?? "—"] = (byStage[deal.stageId ?? "—"] ?? 0) + 1;

  const meta = {
    exportedAt: new Date().toISOString(),
    portalDomain: env.BITRIX_PORTAL_DOMAIN ?? null,
    baseUrl,
    deals: deals.length,
    totalAmount,
    currency: deals.find((deal) => deal.currency)?.currency ?? "RUB",
    withAnalyticsDate: withDate,
    withoutAnalyticsDate: deals.length - withDate,
    byStage,
    userfields: userfields.length,
    users: users.length,
  };

  await writeFile(path.join(outDir, "deals.json"), JSON.stringify(deals, null, 2), "utf8");
  await writeFile(path.join(outDir, "userfields.json"), JSON.stringify(userfields, null, 2), "utf8");
  await writeFile(path.join(outDir, "dictionaries.json"), JSON.stringify(dictionaries, null, 2), "utf8");
  await writeFile(path.join(outDir, "users.json"), JSON.stringify(users, null, 2), "utf8");
  await writeFile(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");

  const header = [
    "id",
    "title",
    "amount",
    "currency",
    "stageId",
    "stageSemanticId",
    "categoryId",
    "assignedById",
    "sourceId",
    "begindate",
    "closedAt",
    "createdAt",
    "ufCrmAnalyticsDate",
    "ufCrmDealDirection",
    "ufCrmDealRegion",
  ];
  const csv = [
    header.join(";"),
    ...deals.map((deal) => header.map((field) => csvCell(deal[field])).join(";")),
  ].join("\n");
  await writeFile(path.join(outDir, "deals.csv"), `\uFEFF${csv}`, "utf8");

  console.log("");
  console.log(`Готово. Папка: ${outDir}`);
  console.log(`  сделок: ${meta.deals}, сумма: ${meta.totalAmount} ${meta.currency}`);
  console.log(`  с аналитической датой: ${withDate}, без даты: ${meta.withoutAnalyticsDate}`);
  console.log(`  пользовательских полей: ${userfields.length}, сотрудников: ${users.length}`);
  console.log(`  файлы: deals.json, deals.csv, userfields.json, dictionaries.json, users.json, meta.json`);
}

main().catch((error) => {
  console.error(`Экспорт прерван: ${error.message}`);
  if (error.code) console.error(`  код: ${error.code}`);
  process.exit(1);
});
