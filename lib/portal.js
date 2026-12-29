// Клиент REST-прокси Битрикс24. Ключ живёт только здесь, на сервере.
// Заголовок ключа — X-Api-Key (контракт платформы), ключ берётся из окружения.

export class PortalError extends Error {
  constructor(kind, message, status, extra = {}) {
    super(message);
    this.name = "PortalError";
    this.kind = kind;
    this.status = status ?? null;
    this.code = extra.code ?? null;
    this.scope = extra.scope ?? null;
    this.userMessage = extra.userMessage ?? null;
  }
}

const KIND_BY_CODE = new Map([
  ["MISSING_API_KEY", "no_key"],
  ["TOKEN_MISSING", "no_portal_access"],
  ["INVALID_SESSION", "session"],
  ["TOKEN_EXPIRED", "session"],
  ["SESSION_APP_MISMATCH", "session_mismatch"],
  ["SCOPE_DENIED", "scope_denied"],
  ["WRITE_BLOCKED_READONLY_KEY", "read_only_key"],
  ["BITRIX_ACCESS_DENIED", "access_denied"],
  ["B24_TARIFF_RESTRICTION", "tariff"],
  ["AGGREGATE_TRUNCATED", "aggregate_truncated"],
]);

const TEXT_BY_KIND = {
  no_key: "Приложение запущено без ключа приложения — данные портала недоступны.",
  timeout: "Портал отвечает дольше обычного, данные ещё не обновились. Он под нагрузкой — попробуйте через несколько минут.",
  unreachable: "Не удалось связаться с порталом. Похоже на временный сбой сети.",
  rate_limited: "Слишком много запросов к порталу. Данные обновятся через несколько минут.",
  denied: "Ключ приложения больше не действует: он отозван, истёк или недействителен.",
  no_portal_access: "У ключа приложения нет действующего подключения к порталу Битрикс24. Причина видна на странице ключа в кабинете VibeCode; иногда доступ должен выдать администратор портала. Переподключать Битрикс24 не нужно: у приложения свой ключ.",
  scope_denied: "Ключу приложения не хватает права на эти данные.",
  read_only_key: "Ключ приложения открыт только на чтение, поэтому запись не выполнена.",
  session: "Откройте приложение заново из Битрикс24.",
  session_mismatch: "Приложение настроено с ключом другого приложения — сообщите его владельцу.",
  access_denied: "Битрикс24 отказал в доступе: у сотрудника, от имени которого работает приложение, нет прав на эти данные.",
  tariff: "Тариф портала Битрикс24 не включает эту возможность.",
  forbidden: "Платформа VibeCode отказала в доступе к данным портала.",
  portal_error: "Портал вернул ошибку при запросе данных.",
  aggregate_truncated:
    "Портал вернул обрезанный агрегат: он не покрывает всю выборку, поэтому цифры по нему считать нельзя.",
};

export const HTTP_BY_KIND = {
  no_key: 503,
  timeout: 504,
  unreachable: 504,
  rate_limited: 429,
  portal_error: 502,
  denied: 403,
  no_portal_access: 403,
  scope_denied: 403,
  read_only_key: 403,
  session: 401,
  session_mismatch: 403,
  access_denied: 403,
  tariff: 403,
  forbidden: 403,
  aggregate_truncated: 502,
};

export function failureText(error) {
  if (error?.userMessage) return error.userMessage;
  if (error?.kind === "scope_denied" && error.scope) {
    return `Ключу приложения не хватает права «${error.scope}».`;
  }
  const base = TEXT_BY_KIND[error?.kind] || TEXT_BY_KIND.portal_error;
  const detail = typeof error?.message === "string" ? error.message.trim() : "";
  if (!detail || detail === base || /^portal_error_\d+$/.test(detail)) return base;
  return error?.kind === "portal_error" ? `${base} ${detail}` : base;
}

function toPortalError(status, data) {
  const nested = data?.error && typeof data.error === "object" ? data.error : {};
  const code = nested.code ?? data?.code ?? null;
  const message = nested.message ?? (typeof data?.error === "string" ? data.error : null) ?? `portal_error_${status}`;
  const details = nested.details ?? data?.details ?? {};
  const userMessage = [nested.userMessage, data?.userMessage].find((v) => typeof v === "string" && v.trim()) ?? null;
  const kind =
    status === 429
      ? "rate_limited"
      : KIND_BY_CODE.get(code) ?? (status === 401 ? "denied" : status === 403 ? "forbidden" : "portal_error");
  const scopeMatch = /(?:'|")([\w:-]+(?:\.[\w:-]+)*)(?:'|")/.exec(message);
  return new PortalError(kind, message, status, {
    code,
    userMessage,
    scope: kind === "scope_denied" ? details.requiredScope ?? scopeMatch?.[1] ?? null : null,
  });
}

/**
 * Возвращает клиент портала. Пути — относительно базы, например "/deals".
 * Ответ — тело ответа прокси: payload в поле data, служебное в meta.
 */
function authorizationValue(session) {
  const value = String(session ?? "").trim();
  if (!value) return null;
  // Сессия приходит из заголовка шлюза как «Bearer vibe_session_…», но если
  // пришла без схемы — дополняем её, а не портим запрос.
  return /^[A-Za-z][\w-]*\s+/.test(value) ? value : `Bearer ${value}`;
}

export function createPortal({ baseUrl, key, session = null, timeoutMs = 180_000, log = () => {} }) {
  const authorization = authorizationValue(session);
  async function call(pathname, { method = "GET", body } = {}) {
    if (!key || !baseUrl) throw new PortalError("no_key", "portal env vars are absent");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    let response;
    try {
      response = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: {
          "X-Api-Key": key,
          ...(authorization ? { Authorization: authorization } : {}),
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      const kind = error?.name === "AbortError" ? "timeout" : "unreachable";
      throw new PortalError(kind, `${pathname} ${kind} after ${Date.now() - startedAt}ms`);
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    if (!response.ok) throw toPortalError(response.status, data);
    log(`[portal] ${pathname} -> ${response.status} in ${Date.now() - startedAt}ms`);
    return data ?? {};
  }

  return { call, baseUrl, key };
}
