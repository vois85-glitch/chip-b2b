#!/usr/bin/env node
// scripts/sync-neon-to-sqlite.mjs — Выгрузка каталога из Neon PostgreSQL
// во встроенную SQLite-базу data/catalog.db (одна команда: npm run db:sync).
//
// ЧТО ДЕЛАЕТ
//   1. Подключается к DATABASE_URL (Neon; для локальной PG тоже работает).
//   2. Интроспектирует схему public: таблицы, колонки, типы, первичные ключи, индексы.
//   3. Пересоздаёт data/catalog.db «с нуля» (старый файл заменяется целиком):
//        - типы PostgreSQL маппятся на SQLite (uuid/text→TEXT, jsonb→TEXT-JSON,
//          TEXT[]→TEXT-JSON, boolean→INTEGER, timestamptz→TEXT-ISO, numeric→REAL);
//        - служебная таблица _sqlite_meta хранит типы колонок — по ней слой
//          чтения lib/db.ts восстанавливает JS-значения как node-postgres
//          (JSON.parse для jsonb/массивов, Boolean, Date);
//        - btree-индексы PostgreSQL переносятся (gin/trgm и функциональные пропускаются),
//          плюс гарантированные индексы быстрых путей (sku COLLATE NOCASE и др.);
//        - копирование — батчами по 5000 строк keyset-пагинацией по PK;
//        - в конце VACUUM + ANALYZE + PRAGMA journal_mode=DELETE (один файл, без -wal).
//   4. Самопроверка: открывает файл в readonly и прогоняет типовые запросы сайта.
//   5. Печатает статистику: таблицы, строки, индексы, размер файла, тайминги.
//
// ИСПОЛЬЗОВАНИЕ
//   DATABASE_URL='postgresql://…' npm run db:sync          # выгрузка из Neon
//   DATABASE_URL=… npm run db:sync -- --db ./data/test.db  # другой путь
//
// ОБНОВЛЕНИЕ КАТАЛОГА НА ПРОДАКШЕНЕ (Vercel)
//   1) DATABASE_URL='…' npm run db:sync      # обновить data/catalog.db
//   2) git add data/catalog.db && git commit -m "db: sync $(date +%F)" && git push
//   Vercel соберёт новый деплой: каталог, поиск и sitemap получат свежие данные
//   (ISR revalidate = 86400 — обновление разлетается по CDN за сутки; для
//   мгновенного обновления — Redeploy в консоли Vercel).
//
// ВАЖНО: файл > 90 МБ предупреждается — GitHub не принимает файлы > 100 МБ.
// Если такое случится, выгружайте без таблиц requests / search_zero_results:
//   DATABASE_URL=… npm run db:sync -- --tables components,categories,brands

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Client } from 'pg'; // devDependency: работает только на машине синхронизации
import Database from 'better-sqlite3';

// ─── Аргументы ──────────────────────────────────────────────────────────────

function parseArgs() {
  const args = { db: path.join(process.cwd(), 'data', 'catalog.db'), tables: null, quiet: false };
  const rest = process.argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--db') args.db = path.resolve(rest[++i]);
    else if (rest[i] === '--tables') args.tables = rest[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (rest[i] === '--quiet' || rest[i] === '-q') args.quiet = true;
    else if (rest[i] === '--help' || rest[i] === '-h') {
      console.log(fs.readFileSync(new URL(import.meta.url), 'utf8'));
      process.exit(0);
    } else {
      console.error(`Неизвестный аргумент: ${rest[i]} (см. --help)`);
      process.exit(2);
    }
  }
  return args;
}

const OPTS = parseArgs();
const log = (...a) => { if (!OPTS.quiet) console.log(...a); };

// ─── DATABASE_URL: env → .env.local → .env ───────────────────────────────────

function readEnvFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/^DATABASE_URL=(.+)$/m);
    return m ? m[1].trim().replace(/^["']|["']$/g, '') : null;
  } catch {
    return null;
  }
}

const DATABASE_URL =
  process.env.DATABASE_URL ||
  readEnvFile(path.join(process.cwd(), '.env.local')) ||
  readEnvFile(path.join(process.cwd(), '.env'));

if (!DATABASE_URL) {
  console.error(
    'ОШИБКА: DATABASE_URL не задан.\n' +
    'Укажите строку подключения к Neon PostgreSQL:\n' +
    "  DATABASE_URL='postgresql://user:pass@ep-xxx-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require' npm run db:sync"
  );
  process.exit(1);
}

const isLocalhost = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(DATABASE_URL);

// ─── Маппинг типов PostgreSQL → SQLite ──────────────────────────────────────

/** SQLite-тип колонки + kind для восстановления JS-значений при чтении. */
function mapPgType(dataType, udtName) {
  // udtName: 'jsonb' | '_text' (массив text) | 'uuid' | ...
  if (dataType === 'ARRAY') return { sqlType: 'TEXT', kind: 'array' };
  switch (dataType) {
    case 'jsonb':
    case 'json':
      return { sqlType: 'TEXT', kind: 'json' };
    case 'uuid':
    case 'character varying':
    case 'character':
    case 'text':
    case 'citext':
      return { sqlType: 'TEXT', kind: null };
    case 'boolean':
      return { sqlType: 'INTEGER', kind: 'bool' };
    case 'smallint':
    case 'integer':
    case 'bigint':
    case 'serial':
    case 'bigserial':
      return { sqlType: 'INTEGER', kind: null };
    case 'numeric':
    case 'decimal':
    case 'real':
    case 'double precision':
    case 'money':
      return { sqlType: 'REAL', kind: null };
    case 'timestamp with time zone':
    case 'timestamp without time zone':
      return { sqlType: 'TEXT', kind: 'timestamp' };
    case 'date':
    case 'time':
    case 'time with time zone':
    case 'interval':
      return { sqlType: 'TEXT', kind: null };
    case 'bytea':
      return { sqlType: 'BLOB', kind: null };
    default:
      return { sqlType: 'TEXT', kind: null };
  }
}

/** Значение pg → значение для привязки в better-sqlite3. */
function toSqliteValue(v, kind) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  switch (kind) {
    case 'json':
      return typeof v === 'string' ? v : JSON.stringify(v);
    case 'array':
      return Array.isArray(v) ? JSON.stringify(v) : v;
    case 'bool':
      return v ? 1 : 0;
    default:
      return v;
  }
}

// ─── Гарантированные индексы быстрых путей ───────────────────────────────────
// (создаются дополнительно к перенесённым из PostgreSQL; COLLATE NOCASE —
// чтобы LIKE 'ABC%' и поиск без учёта регистра шли по индексу.
// stock НЕ индексируем: фильтров по stock в коде сайта нет.)

const ENSURED_INDEXES = [
  // components — точечный поиск по SKU (middleware + карточка + поиск)
  "CREATE INDEX IF NOT EXISTS idx_components_sku_nocase ON components(sku COLLATE NOCASE)",
  // поиск по названию (api/search: ilike '%q%')
  "CREATE INDEX IF NOT EXISTS idx_components_name_nocase ON components(name COLLATE NOCASE)",
  // фильтры каталога и бренд-страницы
  'CREATE INDEX IF NOT EXISTS idx_components_brand ON components(brand)',
  'CREATE INDEX IF NOT EXISTS idx_components_category ON components(category)',
  'CREATE INDEX IF NOT EXISTS idx_components_brand_id ON components(brand_id)',
  'CREATE INDEX IF NOT EXISTS idx_components_category_id ON components(category_id)',
  // PopularComponents: .eq('status', 'В производстве')
  'CREATE INDEX IF NOT EXISTS idx_components_status ON components(status)',
  // sitemap-recent: ORDER BY created_at DESC LIMIT 1000
  'CREATE INDEX IF NOT EXISTS idx_components_created_at ON components(created_at DESC)',
  // категории и бренды
  'CREATE INDEX IF NOT EXISTS idx_categories_slug ON categories(slug)',
  'CREATE INDEX IF NOT EXISTS idx_categories_parent_id ON categories(parent_id)',
  'CREATE INDEX IF NOT EXISTS idx_categories_name ON categories(name)',
  'CREATE INDEX IF NOT EXISTS idx_categories_level ON categories(level)',
  'CREATE INDEX IF NOT EXISTS idx_brands_slug ON brands(slug)',
  'CREATE INDEX IF NOT EXISTS idx_brands_name ON brands(name)',
  'CREATE INDEX IF NOT EXISTS idx_brands_is_active ON brands(is_active)',
];

// Сигнатура индекса для дедупликации: (таблица, колонки с направлением).
// NULLS FIRST/LAST не учитываем — в переносимых из pg btree-индексах их нет.
function indexSignature(ddl) {
  const m = ddl.match(/^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS [\w]+ ON ([\w"]+)\((.+)\)$/i);
  if (!m) return null;
  const table = m[1].replace(/"/g, '').toLowerCase();
  const cols = m[2]
    .split(',')
    .map((c) =>
      c
        .trim()
        .replace(/"/g, '')
        .replace(/\s+COLLATE\s+NOCASE/i, ' ##NOCASE##') // временный маркер
        .replace(/\s+(ASC|DESC)(\s+NULLS\s+(FIRST|LAST))?$/i, (s, d) => ' ' + d.toUpperCase())
        .replace(/\s+$/g, '')
        .toLowerCase()
    )
    .join(',');
  return `${table}(${cols})`;
}

// ─── Основной сценарий ───────────────────────────────────────────────────────

const T0 = Date.now();

async function main() {
  log(`[db:sync] Источник: ${DATABASE_URL.replace(/:\/\/[^@]*@/, '://***@')}`);
  log(`[db:sync] Приёмник: ${OPTS.db}`);

  const pg = new Client({
    connectionString: DATABASE_URL,
    ...(isLocalhost ? {} : { ssl: { rejectUnauthorized: false } }),
    connectionTimeoutMillis: 30000, // иначе при «молчащем» прокси Neon скрипт виснет бесконечно
    statement_timeout: 120000,
    query_timeout: 120000,
  });
  await pg.connect();
  const { rows: verRows } = await pg.query('SELECT version() AS v');
  log(`[db:sync] Подключено: ${verRows[0].v.split(',')[0]}`);

  // ── 1. Интроспекция таблиц public ──────────────────────────────────────────
  const { rows: tableRows } = await pg.query(
    `SELECT c.relname AS table_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname`
  );
  let tables = tableRows.map((r) => r.table_name);
  if (OPTS.tables) tables = tables.filter((t) => OPTS.tables.includes(t));
  if (tables.length === 0) {
    console.error('ОШИБКА: в схеме public не найдено ни одной таблицы.');
    await pg.end();
    process.exit(1);
  }
  log(`[db:sync] Таблицы (${tables.length}): ${tables.join(', ')}`);

  // ── 2. Колонки и типы ─────────────────────────────────────────────────────
  const { rows: colRows } = await pg.query(
    `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public'
      ORDER BY table_name, ordinal_position`
  );
  const columnsByTable = new Map();
  for (const row of colRows) {
    if (!columnsByTable.has(row.table_name)) columnsByTable.set(row.table_name, []);
    columnsByTable.get(row.table_name).push(row);
  }

  // ── 3. Первичные ключи ────────────────────────────────────────────────────
  const { rows: pkRows } = await pg.query(
    `SELECT tc.table_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name
        AND kcu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public'
      ORDER BY tc.table_name, kcu.ordinal_position`
  );
  const pkByTable = new Map();
  for (const r of pkRows) {
    if (!pkByTable.has(r.table_name)) pkByTable.set(r.table_name, []);
    pkByTable.get(r.table_name).push(r.column_name);
  }

  // ── 4. Индексы PostgreSQL (btree, простые колонки) ────────────────────────
  const { rows: idxRows } = await pg.query(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'`
  );
  const portedIndexes = [];
  const portedUnique = [];
  for (const { indexdef } of idxRows) {
    // CREATE [UNIQUE] INDEX name ON public.table USING btree (col1, "col 2" DESC)
    const m = indexdef.match(
      /^CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?([\w"]+) ON public\.([\w"]+) USING btree \(([^)]+)\)$/
    );
    if (!m) continue; // gin/trgm/partial/expression — не переносим
    const [, unique, name, table, colsRaw] = m;
    const cols = colsRaw
      .split(',')
      .map((c) => c.trim())
      .every((c) => /^"?[a-z_][\w]*"?( (ASC|DESC|NULLS FIRST|NULLS LAST))*$/i.test(c));
    if (!cols) continue; // функциональные/выражения — пропускаем
    if (/stock/i.test(colsRaw)) continue; // фильтров по stock в коде сайта нет
    const sqliteCols = colsRaw
      .split(',')
      .map((c) => c.trim().replace(/\bNULLS (FIRST|LAST)\b/gi, '').replace(/\s+/g, ' ').trim())
      .join(', ');
    const idxName = `pg_${table}_${name.replace(/"/g, '')}`.slice(0, 60);
    const ddl = `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${idxName} ON ${table}(${sqliteCols})`;
    if (unique && unique.trim()) {
      portedUnique.push(ddl); // UNIQUE-ограничения переносим всегда
    } else {
      portedIndexes.push(ddl);
    }
  }
  log(`[db:sync] Индексов PostgreSQL переносится: ${portedUnique.length + portedIndexes.length} (gin/trgm пропущены)`);

  // ── 5. Создаём data/catalog.db заново ────────────────────────────────────
  fs.mkdirSync(path.dirname(OPTS.db), { recursive: true });
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { fs.unlinkSync(OPTS.db + suffix); } catch {}
  }
  const db = new Database(OPTS.db);
  db.pragma('journal_mode = DELETE'); // один файл без -wal/-shm
  db.pragma('synchronous = OFF'); // только на время bulk-загрузки
  db.pragma('foreign_keys = OFF');
  db.pragma('page_size = 8192'); // меньше метаданных страниц на 53K строк

  const rowCounts = {};
  const metaRows = [];
  const BATCH = 5000;

  try {
    db.exec('BEGIN');

    for (const table of tables) {
      const cols = columnsByTable.get(table) || [];
      if (cols.length === 0) continue;

      // 5.1 CREATE TABLE
      const colDefs = cols.map((c) => {
        const { sqlType } = mapPgType(c.data_type, c.udt_name);
        const notNull = c.is_nullable === 'NO' && c.column_default === null ? ' NOT NULL' : '';
        return `"${c.column_name}" ${sqlType}${notNull}`;
      });
      const pk = pkByTable.get(table) || [];
      if (pk.length > 0) colDefs.push(`PRIMARY KEY (${pk.map((c) => `"${c}"`).join(', ')})`);
      db.exec(`CREATE TABLE "${table}" (${colDefs.join(', ')})`);

      // 5.2 копирование keyset-пагинацией по PK
      const kinds = cols.map((c) => ({
        name: c.column_name,
        kind: mapPgType(c.data_type, c.udt_name).kind,
      }));
      for (const c of cols) {
        const kind = mapPgType(c.data_type, c.udt_name).kind;
        if (kind) metaRows.push({ table, column: c.column_name, pg_type: c.data_type, kind });
      }

      const colList = cols.map((c) => `"${c.column_name}"`).join(', ');
      const placeholders = cols.map(() => '?').join(', ');
      const insert = db.prepare(`INSERT INTO "${table}" (${colList}) VALUES (${placeholders})`);
      const insertMany = db.transaction((rowsBatch) => {
        for (const row of rowsBatch) insert.run(...cols.map((c, i) => toSqliteValue(row[c.column_name], kinds[i].kind)));
      });

      let total = 0;
      if (pk.length === 1) {
        // keyset-пагинация: WHERE pk > $last ORDER BY pk LIMIT BATCH
        const pkCol = `"${pk[0]}"`;
        let last = null;
        for (;;) {
          const { rows } = await pg.query(
            last === null
              ? `SELECT ${colList} FROM "${table}" ORDER BY ${pkCol} LIMIT ${BATCH}`
              : `SELECT ${colList} FROM "${table}" WHERE ${pkCol} > $1 ORDER BY ${pkCol} LIMIT ${BATCH}`,
            last === null ? [] : [last]
          );
          if (rows.length === 0) break;
          insertMany(rows);
          total += rows.length;
          last = rows[rows.length - 1][pk[0]];
          if (rows.length < BATCH) break;
        }
      } else {
        // без одиночного PK — OFFSET-пагинация (такие таблицы маленькие)
        for (let offset = 0; ; offset += BATCH) {
          const { rows } = await pg.query(
            `SELECT ${colList} FROM "${table}" OFFSET ${offset} LIMIT ${BATCH}`
          );
          if (rows.length === 0) break;
          insertMany(rows);
          total += rows.length;
          if (rows.length < BATCH) break;
        }
      }
      rowCounts[table] = total;
      log(`[db:sync]   ${table.padEnd(24)} ${String(total).padStart(7)} строк`);
    }

    // 5.3 перенос индексов: сначала гарантированные быстрых путей, затем
    // неповторяющиеся из PostgreSQL + ВСЕ UNIQUE-ограничения. Дубликаты
    // (одинаковая таблица+колонки) не создаются — это экономит десятки МБ
    // на 53K строках.
    const seen = new Map(); // сигнатура → DDL
    for (const ddl of ENSURED_INDEXES) {
      const sig = indexSignature(ddl);
      if (sig) seen.set(sig, ddl);
    }
    const finalDdls = [...ENSURED_INDEXES];
    let dedupSkipped = 0;
    for (const ddl of [...portedIndexes, ...portedUnique]) {
      const sig = indexSignature(ddl);
      if (sig && seen.has(sig)) {
        dedupSkipped++;
        continue; // эквивалент уже создан
      }
      if (sig) seen.set(sig, ddl);
      finalDdls.push(ddl);
    }
    if (dedupSkipped > 0) log(`[db:sync] Дубликатов индексов пропущено: ${dedupSkipped}`);
    for (const ddl of finalDdls) {
      try {
        db.exec(ddl);
      } catch (e) {
        console.warn(`[db:sync]   индекс пропущен (${e.message}): ${ddl.slice(0, 100)}`);
      }
    }

    // 5.4 метаданные типов для слоя чтения lib/db.ts
    db.exec(
      `CREATE TABLE IF NOT EXISTS _sqlite_meta (
         table_name TEXT NOT NULL,
         column_name TEXT NOT NULL,
         pg_type TEXT NOT NULL,
         kind TEXT NOT NULL
       )`
    );
    const metaInsert = db.prepare(
      'INSERT INTO _sqlite_meta (table_name, column_name, pg_type, kind) VALUES (?, ?, ?, ?)'
    );
    const metaTx = db.transaction(() => {
      for (const r of metaRows) metaInsert.run(r.table, r.column, r.pg_type, r.kind);
    });
    metaTx();

    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    console.error('[db:sync] ОШИБКА выгрузки:', e.message);
    db.close();
    try { fs.unlinkSync(OPTS.db); } catch {}
    process.exit(1);
  }

  // 5.5 очистка и статистика
  db.pragma('synchronous = NORMAL');
  db.exec('VACUUM');
  db.exec('ANALYZE');
  db.exec('PRAGMA optimize');
  db.close();

  // 5.6 Сжатая копия для git: data/catalog.db.gz (~10–15 МБ на 53K SKU).
  // Коммитим в репозиторий именно .gz — сырой .db (до 100+ МБ) превышает
  // лимит GitHub 100 МБ и раздувает историю. Сборка распаковывает его
  // скриптом scripts/unpack-catalog.mjs (шаг "build" в package.json).
  const gzPath = OPTS.db + '.gz';
  const gz = zlib.gzipSync(fs.readFileSync(OPTS.db), { level: 9 });
  fs.writeFileSync(gzPath, gz);
  log(`[db:sync] Сжатая копия для git: ${gzPath} (${(gz.length / 1024 / 1024).toFixed(1)} МБ, x${(fs.statSync(OPTS.db).size / gz.length).toFixed(1)})`);
  log(`[db:sync] В git коммитить: data/catalog.db.gz (catalog.db в .gitignore)`);

  // ── 6. Самопроверка: открываем в readonly (как Vercel-лямбда) ─────────────
  const ro = new Database(OPTS.db, { readonly: true, fileMustExist: true });
  try {
    const idxCount = ro.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index'"
    ).get().n;
    const fileSize = fs.statSync(OPTS.db).size;
    const sizeMb = (fileSize / 1024 / 1024).toFixed(1);

    log('');
    log('──────────────────────────────────────────────────────────');
    log(`[db:sync] Готово за ${((Date.now() - T0) / 1000).toFixed(1)} с`);
    const totalRows = Object.values(rowCounts).reduce((a, b) => a + b, 0);
    log(`[db:sync] Строк перенесено: ${totalRows}`);
    for (const [t, n] of Object.entries(rowCounts)) log(`            ${t.padEnd(22)} ${String(n).padStart(7)}`);
    log(`[db:sync] Индексов создано: ${idxCount}`);
    log(`[db:sync] Размер файла: ${sizeMb} МБ`);

    // типовые запросы сайта с таймингом
    const sample = ro.prepare('SELECT sku FROM components ORDER BY sku LIMIT 1').get();
    const sampleSku = sample ? sample.sku : 'STM32F103C8T6';
    const probes = [
      ['карточка по SKU', 'SELECT * FROM components WHERE sku = ? COLLATE NOCASE LIMIT 1', [sampleSku]],
      ['фильтр по бренду', 'SELECT COUNT(*) AS n FROM components WHERE brand = ?', ['Texas Instruments']],
      ['префикс-поиск', 'SELECT sku FROM components WHERE sku LIKE ? LIMIT 20', ['STM32F%']],
      ['счётчик категорий', 'SELECT category, COUNT(*) AS c FROM components GROUP BY category', []],
    ];
    for (const [label, sql, params = []] of probes) {
      try {
        const t = process.hrtime.bigint();
        ro.prepare(sql).all(...params);
        const ms = Number(process.hrtime.bigint() - t) / 1e6;
        log(`[db:sync] self-check: ${label.padEnd(20)} ${ms.toFixed(2)} мс`);
      } catch (e) {
        // нет компонентов (например, только categories/brands) — не страшно
        log(`[db:sync] self-check: ${label.padEnd(20)} пропущен (${e.message.slice(0, 60)})`);
      }
    }
    log('──────────────────────────────────────────────────────────');

    if (fileSize > 90 * 1024 * 1024) {
      log(
        `[db:sync] Файл > 90 МБ — в git коммитится только сжатая копия ` +
        `data/catalog.db.gz (сырой .db игнорируется .gitignore'ом — GitHub ` +
        `не принимает файлы > 100 МБ).`
      );
    }
  } finally {
    ro.close();
  }

  log('');
  log('Следующий шаг: git add data/catalog.db && git commit -m "db: sync" && git push');
  await pg.end();
}

main().catch(async (e) => {
  console.error('[db:sync] ФАТАЛЬНАЯ ОШИБКА:', e.message);
  process.exit(1);
});
