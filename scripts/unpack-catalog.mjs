#!/usr/bin/env node
// scripts/unpack-catalog.mjs — Распаковка data/catalog.db.gz → data/catalog.db
// перед сборкой (шаг «build» в package.json; Vercel использует npm run build).
//
// Зачем: сырой файл базы (до 100+ МБ на 53 000 SKU) превышает лимит GitHub
// 100 МБ и раздувает историю репозитория, поэтому в git коммитится только
// сжатая копия data/catalog.db.gz (~10–15 МБ, сжатие ~8x). Сборка (Vercel или
// локальная) распаковывает её обратно — это 1–2 секунды через node:zlib,
// без внешних зависимостей.
//
// Поведение:
//   • data/catalog.db новее .gz  → ничего не делает (локальная копия после db:sync)
//   • .gz есть, .db нет/устарел → распаковывает
//   • обоих файлов нет           → печатает подсказку и выходит с кодом 0
//     (сборка не падает: страницы каталога умеют работать без БД — см.
//     генераторы «VERCEL FIX» в app/catalog, app/[slug], app/analog)
//
// Ручной запуск: npm run db:unpack

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DB = path.join(process.cwd(), 'data', 'catalog.db');
const GZ = DB + '.gz';

function existsAndNewer(a, b) {
  try {
    return fs.statSync(a).mtimeMs >= fs.statSync(b).mtimeMs;
  } catch {
    return false;
  }
}

if (!fs.existsSync(GZ)) {
  if (fs.existsSync(DB)) {
    console.log('[db:unpack] data/catalog.db.gz не найден — используется существующий data/catalog.db');
  } else {
    console.warn(
      '[db:unpack] data/catalog.db и data/catalog.db.gz не найдены.\n' +
      '            Каталог будет пуст: выполните "DATABASE_URL=… npm run db:sync"\n' +
      '            или "git checkout data/catalog.db.gz" перед сборкой.'
    );
  }
  process.exit(0);
}

if (existsAndNewer(DB, GZ)) {
  console.log('[db:unpack] data/catalog.db актуальнее .gz — распаковка не нужна');
  process.exit(0);
}

const t0 = Date.now();
const raw = zlib.gunzipSync(fs.readFileSync(GZ));
fs.writeFileSync(DB, raw);
const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log(
  `[db:unpack] data/catalog.db.gz → data/catalog.db: ` +
    `${(raw.length / 1024 / 1024).toFixed(1)} МБ за ${secs} с`
);
