import { parse } from "csv-parse/sync";
import { randomInt } from "node:crypto";
import { parseRotation } from "./rotation.mjs";

export const defaultSchedule = {
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "18:00",
  timezone: "Europe/Moscow",
  interval: 12,
  domainCap: 0,
};
export function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}
export function email(value) {
  const result = String(value || "")
    .trim()
    .toLowerCase();
  requireValue(
    !/[\x00-\x20\x7f"()\[\]\\:]/.test(result),
    "Введите один email без имени и комментариев",
  );
  requireValue(
    result.length <= 254 &&
      /^[^\s@<>;,]+@[^\s@<>;,]+\.[^\s@<>;,]+$/.test(result),
    "Некорректный email",
  );
  return result;
}
export function parseContacts(csv) {
  requireValue(
    typeof csv === "string" && Buffer.byteLength(csv) <= 25_000_000,
    "CSV: максимум 25 МБ",
  );
  const first = csv.replace(/^\uFEFF/, "").split(/\r?\n/)[0];
  const delimiter = first.includes(";")
    ? ";"
    : first.includes("\t")
      ? "\t"
      : ",";
  const rows = parse(csv, {
    bom: true,
    delimiter,
    skip_empty_lines: true,
    max_record_size: 200_000,
  });
  requireValue(
    rows.length > 1 && rows.length <= 10001,
    "CSV: от 1 до 10 000 контактов",
  );
  const headers = rows.shift().map((h) => h.trim());
  requireValue(
    headers.every(
      (h) => h && !["__proto__", "prototype", "constructor"].includes(h),
    ) && new Set(headers).size === headers.length,
    "Проверьте названия столбцов: пустые или повторяющиеся",
  );
  const emailColumn = headers.find((h) => h.toLowerCase() === "email");
  requireValue(emailColumn, "Нужен столбец email");
  const seen = new Set();
  const contacts = [];
  const errors = [];
  rows.forEach((values, idx) => {
    try {
      const fields = Object.fromEntries(headers.map((h, i) => [h, values[i]]));
      const address = email(fields[emailColumn]);
      requireValue(!seen.has(address), "Повторный email");
      seen.add(address);
      fields.email = address;
      contacts.push({ email: address, fields });
    } catch (e) {
      errors.push({ row: idx + 2, error: e.message });
    }
  });
  return { headers, contacts, errors, steps: inferSteps(headers) };
}
export function inferSteps(headers) {
  return headers
    .filter((h) => /^Письмо\s+\d+$/.test(h))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
    .map((h, i) => ({
      subject: i
        ? ""
        : headers.includes("Тема цепочки")
          ? "{{Тема цепочки}}"
          : "",
      body: `{{${h}}}`,
      delay: i ? 3 : 0,
    }));
}
export function render(
  template,
  fields = {},
  sender = {},
  used = new Set(),
  options = {},
) {
  const variables = {
    ...fields,
    "Имя Отправителя": sender.name,
    "Фамилия Отправителя": sender.surname,
    "Email Отправителя": sender.email,
    "Подпись Отправителя": sender.signature,
  };
  let budget = 400_000;
  const expand = (text, stack = [], validating = false) => {
    requireValue(
      (budget -= String(text).length) >= 0,
      "Письмо слишком большое",
    );
    const evaluate = (nodes) => {
      const value = nodes
        .map((node) => {
          if (typeof node === "string") return node;
          if (node.alternatives) {
            if (validating) {
              const values = node.alternatives.map((alt) =>
                evaluate(alt).trim(),
              );
              requireValue(
                values.every(Boolean),
                "Ротация фраз: варианты должны быть непустыми",
              );
              return values.reduce((a, b) => (a.length >= b.length ? a : b));
            }
            const index = (options.choose || randomInt)(
              node.alternatives.length,
            );
            requireValue(
              Number.isInteger(index) &&
                index >= 0 &&
                index < node.alternatives.length,
              "Ротация фраз: неверный выбор варианта",
            );
            return evaluate(node.alternatives[index]).trim();
          }
          let key = node.variable,
            fallback;
          if (
            options.fallbacks &&
            !Object.hasOwn(variables, key) &&
            key.includes(" ?? ")
          ) {
            const split = key.indexOf(" ?? ");
            const field = key.slice(0, split).trim();
            const value = key.slice(split + 4).trim();
            requireValue(
              /^[\p{L}\p{N}_][\p{L}\p{N} _.\-]{0,63}$/u.test(field) &&
                !/ Отправителя$/i.test(field),
              "Выберите переменную получателя для запасного текста",
            );
            requireValue(
              value && value.length <= 240 && !/[{}<>\r\n]/.test(value),
              "Запасной текст: одна строка до 240 символов",
            );
            key = field;
            fallback = value;
          }
          requireValue(
            stack.length < 8 && !stack.includes(key),
            `Переменные: цикл ${key}`,
          );
          if (
            !Object.hasOwn(variables, key) ||
            variables[key] === undefined ||
            !String(variables[key]).trim()
          ) {
            if (fallback !== undefined) {
              if (!validating || options.validateOnly) {
                options.fallbacks.add(key);
                used.add(key);
              }
              return fallback;
            }
            throw Object.assign(new Error(`Не заполнена переменная: ${key}`), {
              missingVariable: key,
            });
          }
          if (!validating || options.validateOnly) used.add(key);
          if (options.literalVariables) return String(variables[key]);
          return expand(variables[key], [...stack, key], validating);
        })
        .join("");
      if (validating) options.check?.(value);
      return value;
    };
    const result = evaluate(parseRotation(String(text), options.html));
    if (validating) options.check?.(result);
    requireValue(result.length <= 200_000, "Письмо слишком большое");
    return result;
  };
  const validated = expand(template, [], true);
  if (options.validateOnly) return validated;
  budget = 400_000;
  const result = expand(template);
  requireValue(result.length <= 200_000, "Письмо слишком большое");
  return result;
}
export function validateSchedule(s) {
  requireValue(
    s &&
      Array.isArray(s.days) &&
      s.days.length &&
      s.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6),
    "Выберите дни отправки",
  );
  requireValue(
    /^([01]\d|2[0-3]):[0-5]\d$/.test(s.start) &&
      /^([01]\d|2[0-3]):[0-5]\d$/.test(s.end) &&
      s.start < s.end,
    "Рабочее окно: начало должно быть раньше конца",
  );
  requireValue(
    Number.isInteger(s.interval) && s.interval >= 1 && s.interval <= 1440,
    "Интервал: 1–1440 минут",
  );
  new Intl.DateTimeFormat("en", { timeZone: s.timezone }).format();
  const { domainCap = 0 } = s;
  requireValue(
    Number.isInteger(domainCap) && domainCap >= 0 && domainCap <= 1000,
    "Лимит на домен: целое число от 0 до 1000",
  );
  return { ...s, domainCap };
}
export function inWindow(date, s) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: s.timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return (
    s.days.includes(
      ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday),
    ) &&
    `${parts.hour}:${parts.minute}` >= s.start &&
    `${parts.hour}:${parts.minute}` < s.end
  );
}
export const escapeHTML = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
