// Клиент портала: ключ всегда на сервере, сессия сотрудника — только когда есть.
// Запуск: node --test scripts/portal.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { createPortal } from "../lib/portal.js";

function captureFetch() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: { ...(init.headers ?? {}) }, body: init.body });
    return new Response(JSON.stringify({ data: [], meta: { total: 0 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, restore: () => (globalThis.fetch = original) };
}

test("без сессии уходит только X-Api-Key", async () => {
  const { calls, restore } = captureFetch();
  try {
    const portal = createPortal({ baseUrl: "https://proxy.test/v1", key: "app-key" });
    await portal.call("/deals/search", { method: "POST", body: { filter: {} } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["X-Api-Key"], "app-key");
    assert.equal(calls[0].headers.Authorization, undefined);
  } finally {
    restore();
  }
});

test("сессия сотрудника уходит в Authorization рядом с ключом", async () => {
  const { calls, restore } = captureFetch();
  try {
    const portal = createPortal({ baseUrl: "https://proxy.test/v1", key: "app-key", session: "Bearer vibe_session_abc" });
    await portal.call("/deals/search", { method: "POST", body: { filter: {} } });
    assert.equal(calls[0].headers.Authorization, "Bearer vibe_session_abc");
    assert.equal(calls[0].headers["X-Api-Key"], "app-key");
  } finally {
    restore();
  }
});

test("сессия без префикса схемы дополняется Bearer", async () => {
  const { calls, restore } = captureFetch();
  try {
    const portal = createPortal({ baseUrl: "https://proxy.test/v1", key: "app-key", session: "vibe_session_abc" });
    await portal.call("/deals/search");
    assert.equal(calls[0].headers.Authorization, "Bearer vibe_session_abc");
  } finally {
    restore();
  }
});
