// lib/db.ts — Встроенная SQLite-база data/catalog.db (readonly) поверх better-sqlite3.
//
// МИГРАЦИЯ 2026-11-30: ранее — пул подключений к PostgreSQL (Neon) через node-postgres.
// Облачная БД исчерпала месячный лимит 5 GB Public Network Transfer (обход 53 000+
// страниц каталога роботами), поэтому чтение каталога переведено на ЛОКАЛЬНЫЙ файл
// data/catalog.db, упаковываемый в сборку Vercel (outputFileTracingIncludes).
//
// Внешние вызовы в runtime сети больше нет: весь каталог (товары, категории, бренды)
// читается с диска лямбды за единицы миллисекунд.
//
// Файл создаётся скриптом `npm run db:sync` (scripts/sync-neon-to-sqlite.mjs),
// который выгружает таблицы из Neon PostgreSQL, строит индексы, выполняет
// VACUUM/ANALYZE и пишет метаданные типов в служебную таблицу _sqlite_meta.
//
// Совместимость API с прежней версией на pg сохранена 1:1:
//   db.query(text, params)  → { rows, rowCount, fields }
//   queryRows / queryOne / getClient / closePool / db
// lib/supabase.ts (цепочечный PostgREST-совместимый слой) работает без изменений:
// весь диалект PostgreSQL (плейсхолдеры $N, ILIKE, ::int, NULLS FIRST/LAST)
// транслируется в SQLite внутри translateSql().
//
// ВРЕМЕННЫЕ ТИПЫ: файловая система Vercel в runtime доступна только для чтения,
// поэтому база открывается в режиме readonly: true. Запись (заявки, аналитика
// поиска) в БД больше не выполняется — заявки уходят в Telegram (см.
// app/actions/request-action.ts и app/api/cart-submit/route.ts).

import path from 'path';
import fs from 'fs';
import Database from 'better-sqlite3';
import type { Database as SqliteDatabase, Statement } from 'better-sqlite3';

// ─── Путь к файлу БД ─────────────────────────────────────────────────────────
//
// SQLITE_DB_PATH — явный путь (например, для локальной разработки).
// По умолчанию: <process.cwd()>/data/catalog.db — именно этот файл включается в
// serverless-бандл Vercel через outputFileTracingIncludes и читается лямбдой.

const DB_PATH = process.env.SQLITE_DB_PATH
  ? path.resolve(process.env.SQLITE_DB_PATH)
  : path.join(process.cwd(), 'data', 'catalog.db');

// ─── Типы (совместимые с прежним API на pg) ──────────────────────────────────

export type QueryResultRow = Record<string, any>;

export interface QueryResult<T extends QueryResultRow = QueryResultRow> {
  rows: T[];
  rowCount: number;
  fields: never[];
}

// ─── Реестр типов колонок (таблица _sqlite_meta) ─────────────────────────────
//
// Скрипт db:sync сохраняет для каждой колонки её PostgreSQL-тип. По нему при
// чтении восстанавливаются JS-значения, аналогичные тем, что возвращал node-postgres
// для кода проекта:
//   json / array (jsonb, TEXT[])  → JSON.parse (объект / массив)
//   bool                          → Boolean (в SQLite хранится как 0/1)
//   timestamp (timestamptz)       → ISO-строка «2026-11-30T12:00:00.000Z» —
//                                   весь код сайта работает именно со строками
//                                   (updated_at.split('T')[0] в sitemap-static,
//                                   new Date(created_at) в sitemap-recent,
//                                   лексикографические сравнения в admin/demand)
//   uuid / text / integer / real  → без преобразования

type ColumnKind = 'json' | 'array' | 'bool' | 'timestamp';

interface ColumnMeta {
  kind: ColumnKind;
}

let _colMeta: Map<string, ColumnMeta> | null = null;

function loadColumnMeta(db: SqliteDatabase): Map<string, ColumnMeta> {
  if (_colMeta) return _colMeta;
  const meta = new Map<string, ColumnMeta>();
  try {
    const rows = db
      .prepare('SELECT table_name, column_name, kind FROM _sqlite_meta')
      .all() as { table_name: string; column_name: string; kind: string }[];
    for (const r of rows) {
      meta.set(`${r.table_name}.${r.column_name}`, { kind: r.kind as ColumnKind });
    }
  } catch {
    // таблицы _sqlite_meta нет (старый/пустой файл) — конвертация не выполняется
  }
  _colMeta = meta;
  return meta;
}

/** Сброс кэша метаданных (для тестов). */
export function resetColumnMetaCache(): void {
  _colMeta = null;
}

// ─── Синглтон подключения (readonly) ─────────────────────────────────────────

let _db: SqliteDatabase | null = null;

export function getSqlite(): SqliteDatabase {
  if (_db) return _db;
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(
      `[db] SQLite catalog not found: ${DB_PATH}. ` +
      `Run "npm run db:sync" to build data/catalog.db from Neon PostgreSQL ` +
      `(see scripts/sync-neon-to-sqlite.mjs).`
    );
  }
  // readonly: true — файловая система Vercel в runtime недоступна для записи;
  // fileMustExist — файл обязан существовать (иначе лучше явная ошибка, чем «{}»).
  _db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  // Быстрые pragma для чтения: больше кэша страниц — меньше системных вызовов.
  _db.pragma('cache_size = -16000'); // 16 МБ page cache
  _db.pragma('mmap_size = 268435456'); // 256 МБ memory-mapped I/O
  _db.pragma('query_only = true');
  // FIX 2026-12-01: LOWER_CI — пользовательская SQL-функция, полный Unicode-lowercase.
  // Встроенные LOWER()/LIKE в SQLite нечувствительны к регистру ТОЛЬКО для ASCII:
  // после миграции с PostgreSQL (где ILIKE умел кириллицу) поиск «стабилизаторы»
  // перестал матчить «Стабилизаторы». Регистрация функции не трогает файл БД —
  // работает на readonly-соединении.
  _db.function('LOWER_CI', { deterministic: true }, (s: unknown) => {
    if (typeof s === 'string') return s.toLowerCase();
    return (s ?? null) as any;
  });
  return _db;
}

/** Для graceful shutdown / тестов */
export function closeSqlite(): void {
  if (_db) {
    _db.close();
    _db = null;
    _colMeta = null;
  }
}

// ─── Кэш prepared statements ────────────────────────────────────────────────

const _stmtCache = new Map<string, Statement>();
const _STMT_CACHE_MAX = 500;

function getStatement(sql: string): Statement {
  let stmt = _stmtCache.get(sql);
  if (!stmt) {
    if (_stmtCache.size >= _STMT_CACHE_MAX) {
      // простая защита от роста: сбрасываем целиком (ради 500 строк это дёшево)
      _stmtCache.clear(); // сами statements закроются сборщиком мусора
    }
    stmt = getSqlite().prepare(sql);
    _stmtCache.set(sql, stmt);
  }
  return stmt;
}

// ─── Трансляция диалекта PostgreSQL → SQLite ────────────────────────────────
//
// Все запросы сайта генерирует lib/supabase.ts (один источник), поэтому покрываем:
//   $1..$N            → ?            (позиционные плейсхолдеры)
//   ILIKE / NOT ILIKE → LIKE / NOT LIKE. Значение-зависимо (FIX 2026-12-01):
//     • паттерн только из ASCII → обычный LIKE (SQLite LIKE нечувствителен
//       к ASCII-регистру — семантика ILIKE PostgreSQL сохраняется)
//     • паттерн с не-ASCII (кириллица) → LOWER_CI(колонка) LIKE LOWER_CI($N)
//       — полноценная регистронезависимость для Unicode (см. getSqlite)
//   ::int / ::text / ::jsonb / ::uuid / ::numeric и т.п. → убрать (CAST-суффиксы)
//   COUNT(*)::int     → COUNT(*)     (частный случай снятия ::int)
//   NOW()             → datetime('now')
//   NULLS FIRST/LAST  → без изменений (SQLite 3.30+ поддерживает)

const CAST_TYPE_RE =
  '::(int2|int4|int8|smallint|integer|bigint|int|serial|bigserial|smallserial|' +
  'float4|float8|real|double precision|' +
  'text|varchar|character varying|char|character|uuid|json|jsonb|boolean|bool|' +
  'numeric|decimal|date|time|timestamp|timestamptz|timestamp with(out)? time zone)';

export function translateSql(sql: string, params?: readonly any[]): string {
  let out = sql;
  // ILIKE — с учётом значения паттерна (см. комментарий к блоку выше).
  // Заменяем ДО конверсии $N → ?, пока номера плейсхолдеров видны.
  out = out.replace(/([\w"]+)\s+(NOT\s+)?ILIKE\s+\$(\d+)/g, (_m, field, notOp, num) => {
    const v = params ? params[Number(num) - 1] : undefined;
    const asciiOnly = typeof v === 'string' && v.length > 0 && !/[^\x00-\x7F]/.test(v);
    const notSql = notOp ? 'NOT ' : '';
    if (asciiOnly) {
      // SQLite LIKE уже нечувствителен к ASCII-регистру — перевод 1:1, быстро.
      return `${field} ${notSql}LIKE $${num}`;
    }
    return `LOWER_CI(${field}) ${notSql}LIKE LOWER_CI($${num})`;
  });
  // Страховка: ILIKE без $N-плейсхолдера (в проекте не встречается) → просто LIKE.
  out = out.replace(/\bILIKE\b/g, 'LIKE');
  out = out.replace(/\$(\d+)/g, '?'); // $1 → ?
  out = out.replace(new RegExp(CAST_TYPE_RE, 'gi'), ''); // ::type → ''
  out = out.replace(/\bNOW\(\)/gi, "datetime('now')");
  return out;
}

// ─── Конвертация параметров привязки ─────────────────────────────────────────
//
// better-sqlite3 принимает только null / number / string / bigint / Buffer.
// node-postgres дополнительно принимает boolean / Date / массивы / объекты —
// приводим их к тому, что понимает SQLite (совместимо с типами колонок pg).

export function convertParam(v: any): any {
  if (v === undefined) return null;
  if (v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return JSON.stringify(v);
  if (typeof v === 'object') return JSON.stringify(v); // jsonb-параметры
  return v;
}

// ─── Конвертация строк результата к типам node-postgres ─────────────────────

/** Извлечь имя таблицы из SELECT ... FROM <table> (JOIN-ов в проекте нет). */
function parseTableName(sql: string): string | null {
  const m = sql.match(/\bfrom\s+"?([a-z_][\w]*)"?\s/i);
  return m ? m[1].toLowerCase() : null;
}

function convertRow(table: string | null, row: any, meta: Map<string, ColumnMeta>): any {
  if (!table || !row || typeof row !== 'object') return row;
  for (const key of Object.keys(row)) {
    const info = meta.get(`${table}.${key}`);
    if (!info) continue;
    const v = row[key];
    if (v === null || v === undefined) continue;
    switch (info.kind) {
      case 'json':
      case 'array':
        if (typeof v === 'string') {
          try {
            row[key] = JSON.parse(v);
          } catch {
            row[key] = info.kind === 'array' ? [] : {};
          }
        }
        break;
      case 'bool':
        row[key] = Boolean(v);
        break;
      case 'timestamp':
        // ISO-строка хранится как есть — см. комментарий к реестру выше
        break;
    }
  }
  return row;
}

// ─── Публичный API (1:1 с прежней версией на pg) ─────────────────────────────

/**
 * Выполнить SQL-запрос (в диалекте PostgreSQL) с параметрами.
 * Возвращает { rows, rowCount, fields } — как node-postgres.
 */
export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: readonly any[]
): Promise<QueryResult<T>> {
  const sqlite = getSqlite();
  // params передаются в translateSql: перевод ILIKE зависит от значения паттерна
  const sql = translateSql(text, params);
  const bound = (params ?? []).map(convertParam);
  const stmt = getStatement(sql);
  const rawRows = stmt.all(...bound) as any[];
  const table = parseTableName(text);
  const meta = loadColumnMeta(sqlite);
  const rows = rawRows.map((r) => convertRow(table, r, meta)) as T[];
  return { rows, rowCount: rows.length, fields: [] };
}

/**
 * Выполнить SQL-запрос и вернуть только строки.
 */
export async function queryRows<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: readonly any[]
): Promise<T[]> {
  const result = await query<T>(text, params);
  return result.rows;
}

/**
 * Выполнить SQL-запрос и вернуть первую строку (или null).
 */
export async function queryOne<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: readonly any[]
): Promise<T | null> {
  const rows = await queryRows<T>(text, params);
  return rows[0] || null;
}

/**
 * Клиент транзакций. База открывается в readonly — записи нет.
 * Оставлено для совместимости сигнатур прежнего lib/db.ts.
 */
export async function getClient(): Promise<never> {
  throw new Error(
    '[db] getClient() недоступен: встроенная SQLite-база открыта в режиме readonly ' +
    '(файловая система Vercel в runtime только для чтения). Заявки отправляются ' +
    'в Telegram, обновление каталога — через npm run db:sync + git push.'
  );
}

// Для graceful shutdown
export async function closePool(): Promise<void> {
  closeSqlite();
}

// Главный экспорт — drop-in совместим с прежним lib/db.ts
export const db = {
  query,
  queryRows,
  queryOne,
  getClient,
  closePool,
  /** Путь к файлу базы (для диагностики). */
  get path() {
    return DB_PATH;
  },
};
