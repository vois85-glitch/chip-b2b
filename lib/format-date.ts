// lib/format-date.ts — Безопасное приведение значения БД к дате в формате YYYY-MM-DD.
//
// Проблема (Vercel logs, релиз 2026-12-01):
//   [sitemap-static] categories fetch error: TypeError: a.updated_at.split is not a function
//   [sitemap-static] brands fetch error:      TypeError: n.updated_at.split is not a function
//
// Причина: колонки `updated_at` / `created_at` в разных состояниях БД могут
// приходить из SQLite как число (Unix-секунды или Unix-миллисекунды), а не как
// ISO-строка. Прямой вызов `.split('T')[0]` на числе бросает TypeError и ломает
// весь sitemap. Даже когда lib/db.ts корректно конвертирует timestamp → ISO
// (через реестр _sqlite_meta), остаётся риск дрейфа: ISR-кэш от прежней сборки,
// частичная миграция, ручной INSERT в SQLite и т.п.
//
// Решение: единая функция `formatIsoDate(val)`, корректно обрабатывающая любой
// тип значения и никогда не бросающая исключение. Используется во всех sitemap-
// и YML-роутах вместо прямого `.split('T')[0]` или `new Date(x).toISOString()`.
//
// Контракт:
//   • ISO-строка "2026-12-01T..."      → "2026-12-01"
//   • число < 1e12 (Unix-секунды)      → new Date(val * 1000) → ISO → "YYYY-MM-DD"
//   • число >= 1e12 (Unix-миллисекунды)→ new Date(val)        → ISO → "YYYY-MM-DD"
//   • строка-число "1731768030"        → как число выше
//   • Date                              → toISOString().slice(0,10)
//   • null / undefined / NaN / "" / Invalid Date → сегодняшняя дата (new Date())
//   • любой другой тип / мусор         → сегодняшняя дата
//
// Функция — pure, без side-effects, детерминирована по своим аргументам
// (кроме fallback на текущую дату). Безопасна для SSR/ISR.

const MS_THRESHOLD = 1e12; // граница между секундами и миллисекундами (2001-09-09 в ms)

/**
 * Привести произвольное значение к дате в формате YYYY-MM-DD.
 * Никогда не бросает исключение — невалидные значения дают сегодняшнюю дату.
 *
 * @param val значение колонки БД (string | number | Date | null | undefined | …)
 * @returns строка "YYYY-MM-DD"
 */
export function formatIsoDate(val: unknown): string {
  // Быстрый путь: валидная ISO-строка (как хранит lib/db.ts после конвертации).
  if (typeof val === 'string') {
    const s = val.trim();
    if (!s) return todayIso();
    // Чистая ISO-строка: берём первые 10 символов "YYYY-MM-DD".
    // Проверяем, что это похоже на дату (YYYY-MM-DD или YYYY-MM-DDT...).
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
      return s.slice(0, 10);
    }
    // Строка-число (напр., "1731768030") — обрабатываем как число ниже.
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s);
      return fromNumber(n);
    }
    // Любая другая строка — попытка распарсить через Date.
    const d = new Date(s);
    return isValidDate(d) ? d.toISOString().slice(0, 10) : todayIso();
  }

  if (typeof val === 'number') {
    return fromNumber(val);
  }

  if (val instanceof Date) {
    return isValidDate(val) ? val.toISOString().slice(0, 10) : todayIso();
  }

  // null / undefined / boolean / объект / прочее → fallback
  return todayIso();
}

function fromNumber(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return todayIso();
  // n < 1e12 → секунды; иначе — миллисекунды.
  const ms = n < MS_THRESHOLD ? n * 1000 : n;
  const d = new Date(ms);
  return isValidDate(d) ? d.toISOString().slice(0, 10) : todayIso();
}

function isValidDate(d: Date): boolean {
  return d instanceof Date && !isNaN(d.getTime());
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}
