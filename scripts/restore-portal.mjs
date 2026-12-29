// Восстановление данных портала из папки backup/ на другом портале.
//
// Пробный прогон (ничего не пишет):  node scripts/restore-portal.mjs
// Запись:                            node scripts/restore-portal.mjs --yes
// Пропустить проставление дат:       node scripts/restore-portal.mjs --yes --skip-dates
//
// Ключ целевого портала берётся из .env этой папки (BITRIX_API_KEY) или окружения.
// Скрипт идемпотентен: сделки с уже существующими названиями пропускаются.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPortal } from "../lib/portal.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const backupDir = path.resolve(root, process.argv.find((arg) => arg.startsWith("--dir="))?.slice(6) ?? "backup");
const WRITE = process.argv.includes("--yes");
const SKIP_DATES = process.argv.includes("--skip-dates");
const BATCH = 50;

const FIELD_SPECS = [
  { fieldName: "UF_CRM_ANALYTICS_DATE", userTypeId: "date", label: "Аналитическая дата" },
  { fieldName: "UF_CRM_DEAL_DIRECTION", userTypeId: "string", label: "Направление" },
  { fieldName: "UF_CRM_DEAL_REGION", userTypeId: "string", label: "Регион" },
];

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
      if (!env[key]) env[key] = trimmed.slice(eq + 1).trim();
    }
  } catch {
    // нет .env — только окружение
  }
  return env;
}

const isoDate = (value) => (value ? `${String(value).slice(0, 10)}T00:00:00+03:00` : null);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson(name, fallback) {
  try {
    return JSON.parse(await readFile(path.join(backupDir, name), "utf8"));
  } catch {
    return fallback;
  }
}

async function main() {
  const deals = await readJson("deals.json", null);
  const meta = await readJson("meta.json", {});
  const backupUsers = await readJson("users.json", []);
  if (!Array.isArray(deals) || !deals.length) {
    console.error(`В ${backupDir} нет deals.json — сначала выполните экспорт.`);
    process.exit(1);
  }

  const env = await readEnv();
  const key = env.BITRIX_API_KEY;
  const baseUrl = env.BITRIX_API_BASE_URL || "https://vibecode.bitrix24.tech/v1";
  if (!key) {
    console.error("Нет BITRIX_API_KEY — укажите ключ целевого портала в .env или окружении.");
    process.exit(1);
  }

  const portal = createPortal({ baseUrl, key, log: (line) => console.log(line) });

  const me = await portal.call("/users/me", { method: "GET" });
  const myId = me.data?.id ?? me.data?.ID ?? null;

  console.log(`Целевой портал: ${env.BITRIX_PORTAL_DOMAIN ?? baseUrl}`);
  console.log(`Источник: ${backupDir}`);
  console.log(`Сделок в бекапе: ${deals.length}, сумма: ${meta.totalAmount ?? "—"} ${meta.currency ?? ""}`);
  console.log(`Мой id на портале: ${myId ?? "неизвестен"}`);

  // --- ответственные ---
  const userMap = new Map();
  for (const user of backupUsers) {
    let targetId = myId;
    try {
      const byEmail = user.email
        ? await portal.call("/users/search", { method: "POST", body: { filter: { email: user.email }, limit: 5 } })
        : { data: [] };
      const found = (byEmail.data ?? [])[0];
      if (found?.id) {
        targetId = found.id;
      } else {
        const byName = await portal.call("/users/search", {
          method: "POST",
          body: { filter: { lastName: user.lastName || user.name }, limit: 5 },
        });
        const match = (byName.data ?? [])[0];
        if (match?.id) targetId = match.id;
      }
    } catch {
      // остаётся текущий пользователь
    }
    userMap.set(Number(user.id), targetId);
    console.log(`  ответственный #${user.id} ${user.lastName} ${user.name} → #${targetId}`);
  }
  const mapUser = (id) => userMap.get(Number(id)) ?? myId;

  // --- что уже есть на портале ---
  // Сравниваем не только название: у части сделок названия повторяются,
  // поэтому ключ — название + сумма + аналитическая дата.
  const dealKey = (deal) =>
    `${deal.title}|${Number(deal.amount) || 0}|${String(deal.ufCrmAnalyticsDate ?? "").slice(0, 10)}`;
  const existingKeys = new Set();
  let existingCount = 0;
  let offset = 0;
  for (;;) {
    const page = await portal.call("/deals/search", {
      method: "POST",
      body: {
        select: ["id", "title", "amount", "ufCrmAnalyticsDate"],
        limit: 500,
        offset,
        sort: { id: "asc" },
      },
    });
    const rows = page.data ?? [];
    for (const row of rows) {
      if (!row.title) continue;
      existingCount += 1;
      existingKeys.add(dealKey(row));
    }
    offset += rows.length;
    if (!rows.length || !(page.meta?.hasMore ?? false)) break;
  }
  const toCreate = deals.filter((deal) => !existingKeys.has(dealKey(deal)));
  console.log(`Уже на портале: ${existingCount}; к созданию: ${toCreate.length}`);

  // Каких полей не хватает — показываем ещё до записи.
  let userfieldsNow = [];
  try {
    const response = await portal.call("/userfields/deals", { method: "GET", params: { limit: 200 } });
    userfieldsNow = response.data ?? [];
  } catch {
    userfieldsNow = [];
  }
  const knownNow = new Set(userfieldsNow.map((field) => field.fieldName));
  const missingFields = FIELD_SPECS.filter((spec) => !knownNow.has(spec.fieldName)).map((spec) => spec.fieldName);

  if (!WRITE) {
    console.log("");
    console.log("Это пробный прогон — ничего не записано.");
    console.log("Что будет сделано при --yes:");
    console.log(`  1) недостающие поля: ${missingFields.length ? missingFields.join(", ") : "нет, все на месте"}`);
    console.log(`  2) создать сделок: ${toCreate.length} (пачками по ${BATCH})`);
    console.log(`  3) проставить аналитическую дату и дату закрытия: ${SKIP_DATES ? "пропущено (--skip-dates)" : `до ${toCreate.length} обновлений`}`);
    return;
  }

  // --- поля ---
  const userfields = userfieldsNow;
  const known = knownNow;
  for (const spec of FIELD_SPECS) {
    if (known.has(spec.fieldName)) {
      console.log(`Поле ${spec.fieldName} уже есть`);
      continue;
    }
    try {
      await portal.call("/userfields/deals", {
        method: "POST",
        body: {
          fieldName: spec.fieldName,
          userTypeId: spec.userTypeId,
          editFormLabel: { ru: spec.label },
          showFilter: "Y",
          showInList: "Y",
          isSearchable: "Y",
        },
      });
      console.log(`Поле ${spec.fieldName} создано`);
    } catch (error) {
      console.warn(`Поле ${spec.fieldName} создать не удалось: ${error.message} — значения этих полей не восстановятся`);
    }
  }

  // --- создание сделок ---
  const created = [];
  const failures = [];
  for (let index = 0; index < toCreate.length; index += BATCH) {
    const chunk = toCreate.slice(index, index + BATCH);
    const calls = chunk.map((deal, position) => ({
      entity: "deals",
      action: "create",
      params: {
        title: deal.title,
        amount: deal.amount,
        currency: deal.currency || meta.currency || "RUB",
        stageId: deal.stageId,
        categoryId: deal.categoryId ?? 0,
        sourceId: deal.sourceId ?? undefined,
        assignedById: mapUser(deal.assignedById),
        begindate: deal.begindate ? String(deal.begindate).slice(0, 10) : undefined,
        ufCrmDealDirection: deal.ufCrmDealDirection ?? undefined,
        ufCrmDealRegion: deal.ufCrmDealRegion ?? undefined,
        ufCrmAnalyticsDate: isoDate(deal.ufCrmAnalyticsDate) ?? undefined,
        _position: position,
      },
    }));
    try {
      const response = await portal.call("/batch", { method: "POST", body: { calls } });
      const results = response.data?.results ?? response.results ?? {};
      Object.entries(results).forEach(([position, result]) => {
        const deal = chunk[Number(position)];
        if (result?.id && deal) created.push({ oldId: deal.id, newId: result.id, title: deal.title, deal });
      });
      console.log(`  создано ${created.length} из ${toCreate.length}`);
    } catch (error) {
      for (const deal of chunk) failures.push({ id: deal.id, title: deal.title, error: error.message });
      console.warn(`  пачка ${index / BATCH + 1} не прошла: ${error.message}`);
    }
    await sleep(300);
  }

  // --- даты ---
  if (!SKIP_DATES) {
    let done = 0;
    for (const item of created) {
      const body = {};
      const analytics = isoDate(item.deal.ufCrmAnalyticsDate);
      if (analytics) body.ufCrmAnalyticsDate = analytics;
      const closed = item.deal.closedAt ? String(item.deal.closedAt).slice(0, 10) : null;
      if (closed) body.closedAt = `${closed}T00:00:00+03:00`;
      if (!Object.keys(body).length) continue;
      try {
        await portal.call(`/deals/${item.newId}`, { method: "PATCH", body });
      } catch (error) {
        failures.push({ id: item.oldId, title: item.title, error: `дата: ${error.message}` });
      }
      done += 1;
      if (done % 25 === 0) console.log(`  даты проставлены у ${done} из ${created.length}`);
      await sleep(120);
    }
    console.log(`  даты проставлены у ${done}`);
  }

  const log = {
    restoredAt: new Date().toISOString(),
    target: env.BITRIX_PORTAL_DOMAIN ?? baseUrl,
    created: created.length,
    skipped: deals.length - toCreate.length,
    failed: failures.length,
    map: created.map((item) => ({ oldId: item.oldId, newId: item.newId, title: item.title })),
    failures,
  };
  await writeFile(path.join(backupDir, "restore-log.json"), JSON.stringify(log, null, 2), "utf8");

  console.log("");
  console.log(`Готово: создано ${created.length}, пропущено ${deals.length - toCreate.length}, ошибок ${failures.length}`);
  console.log(`Журнал: ${path.join(backupDir, "restore-log.json")}`);
  if (failures.length) {
    console.log("Первые ошибки:");
    for (const failure of failures.slice(0, 5)) console.log(`  #${failure.id} ${failure.title}: ${failure.error}`);
  }
}

main().catch((error) => {
  console.error(`Восстановление прервано: ${error.message}`);
  if (error.code) console.error(`  код: ${error.code}`);
  process.exit(1);
});
