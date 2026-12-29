// Сортировка таблиц по клику на заголовок. Общий модуль для интерфейса и тестов:
// клиентская сортировка, портал не опрашивается.
//
// Значения бывают числами, строками, ISO-датами и пустыми. Пустые всегда уходят
// в конец независимо от направления — иначе «—» всплывает наверх и мешает читать.

const collator = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });

const isEmpty = (value) => value === null || value === undefined || value === "" || value === "—";

const toNumber = (value) => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const cleaned = String(value ?? "")
    .replace(/\s|\u00a0/g, "")
    .replace(",", ".")
    .replace(/[^\d.\-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === ".") return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
};

const looksLikeIsoDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value);

/**
 * Сравнивает две строки таблицы по значению колонки.
 * @param {object} left
 * @param {object} right
 * @param {{ key: string, type?: "number"|"text"|"date" }} column
 * @returns {number} отрицательное, ноль или положительное
 */
export function compareRows(left, right, column) {
  const a = left?.[column.key];
  const b = right?.[column.key];
  const aEmpty = isEmpty(a);
  const bEmpty = isEmpty(b);
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  const type = column.type ?? (looksLikeIsoDate(a) || looksLikeIsoDate(b) ? "date" : "text");

  if (type === "number") {
    const na = toNumber(a);
    const nb = toNumber(b);
    if (na === null && nb === null) return 0;
    if (na === null) return 1;
    if (nb === null) return -1;
    return na - nb;
  }
  if (type === "date") {
    return String(a).localeCompare(String(b));
  }
  return collator.compare(String(a), String(b));
}

/**
 * Возвращает новый массив, отсортированный по колонке.
 * @param {object[]} rows
 * @param {{ key: string, type?: string } | null} column  null — исходный порядок
 * @param {"asc"|"desc"} direction
 */
export function sortRows(rows, column, direction = "asc") {
  const list = Array.isArray(rows) ? rows.slice() : [];
  if (!column?.key) return list;
  const sign = direction === "desc" ? -1 : 1;
  return list.sort((left, right) => {
    const result = compareRows(left, right, column);
    // Пустые значения не переворачиваем: они остаются в конце при любом направлении.
    if (result === 1 && isEmpty(left?.[column.key])) return 1;
    if (result === -1 && isEmpty(right?.[column.key])) return -1;
    return result * sign;
  });
}

/**
 * Следующее состояние сортировки для клика по заголовку:
 * первый клик — по возрастанию, второй — по убыванию, третий — исходный порядок.
 */
export function nextSort(current, key) {
  if (!current || current.key !== key) return { key, direction: "asc" };
  if (current.direction === "asc") return { key, direction: "desc" };
  return null;
}
