// scripts/test-catalog-search.mjs — тесты поиска каталога и SEO-пагинации.
// Запуск (из корня репозитория, требуется распакованная data/catalog.db):
//   node --experimental-strip-types scripts/test-catalog-search.mjs
//
// Контекст (2026-12-01, продакшен www.chip-net.ru):
//   1. /catalog?search=FPGA → «Найдено: 0» при 2174 товарах ПЛИС (FPGA):
//      поиск шёл только по sku/name/brand, а «FPGA» встречается только
//      в category («ПЛИС (FPGA)») и description («ПЛИС (FPGA) XC7A35T…»).
//   2. Кириллица: SQLite LIKE нечувствителен к регистру только для ASCII,
//      поэтому «стабилизаторы» не матчили «Стабилизаторы» (ILIKE из
//      PostgreSQL это умел) — нужен LOWER_CI (полный Unicode lowercase).
//   3. /catalog/page/201+ не отвечали (>100 c): рендер грузил все 52 923
//      строки components ради счётчиков категорий; MAX_PAGES=200 закрывал
//      доступ к товарам 20 001–52 923 через SEO-пагинацию.

import { db, translateSql } from '../lib/db.ts';

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

// SQL ровно тот, который генерирует lib/supabase.ts для страницы каталога
// (.eq(category_id) + .or(sku/name/brand/category/description) → AND/OR).
// offset — номер первого параметра OR-цепочки ($offset..$offset+4).
function or5(offset = 1) {
  const fields = ['sku', 'name', 'brand', 'category', 'description'];
  return '(' + fields.map((f, i) => `${f} ILIKE $${offset + i}`).join(' OR ') + ')';
}
const OR5 = or5(1);
const OR3 = '(sku ILIKE $1 OR name ILIKE $2 OR brand ILIKE $3)'; // старый фильтр (до фикса)

async function searchCount(term, orExpr = OR5) {
  const n = orExpr === OR5 ? 5 : 3;
  const params = Array(n).fill(`%${term}%`);
  const res = await db.query(
    `SELECT COUNT(*)::int AS cnt FROM components WHERE ${orExpr}`,
    params
  );
  return res.rows[0].cnt;
}

async function scalar(sql, params = []) {
  const res = await db.query(sql, params);
  return res.rows[0];
}

// ─── 1. translateSql: PostgreSQL → SQLite, ILIKE с учётом значения ───
console.log('\n[1] translateSql (диалект, value-aware ILIKE)');
{
  const t = translateSql('brand ILIKE $1', ['%FPGA%']);
  check('ASCII-паттерн → обычный LIKE (SQLite LIKE нечувствителен к ASCII-регистру)', t === 'brand LIKE ?', t);

  const t2 = translateSql('description ILIKE $1', ['%стабилизаторы%']);
  check('кириллица → LOWER_CI(колонка) LIKE LOWER_CI(?)', t2 === 'LOWER_CI(description) LIKE LOWER_CI(?)', t2);

  const t3 = translateSql('brand NOT ILIKE $1', ['%ПЛИС%']);
  check('NOT ILIKE сохраняется с LOWER_CI', t3 === 'LOWER_CI(brand) NOT LIKE LOWER_CI(?)', t3);

  const t4 = translateSql('(sku ILIKE $1 OR name ILIKE $2)', ['%FPGA%', '%fpga%']);
  check('or-цепочка ASCII → все LIKE без LOWER_CI', t4 === '(sku LIKE ? OR name LIKE ?)', t4);

  const t5 = translateSql('SELECT COUNT(*)::int AS cnt FROM components', []);
  check('::int удаляется', t5 === 'SELECT COUNT(*) AS cnt FROM components', t5);

  const t6 = translateSql('SELECT NOW()', []);
  check("NOW() → datetime('now')", t6 === "SELECT datetime('now')", t6);

  const t7 = translateSql('SELECT id FROM t WHERE a = $1 AND b = $2', ['x', 'y']);
  check('$N → ? (плейсхолдеры)', t7 === 'SELECT id FROM t WHERE a = ? AND b = ?', t7);
}

// ─── 2. Воспроизведение бага: старый 3-колоночный поиск ───
console.log('\n[2] Воспроизведение старого бага (sku/name/brand)');
{
  const c = await searchCount('FPGA', OR3);
  check('старый фильтр: «FPGA» → 0 (баг продакшена подтверждён)', c === 0, `count=${c}`);
}

// ─── 3. Новый поиск: 5 колонок ───
console.log('\n[3] Поиск по 5 колонкам (sku/name/brand/category/description)');
{
  const fpga = await searchCount('FPGA');
  check('«FPGA» → 2174 (все ПЛИС)', fpga === 2174, `count=${fpga}`);

  const fpgaLower = await searchCount('fpga');
  check('«fpga» (нижний регистр, ASCII) → 2174', fpgaLower === 2174, `count=${fpgaLower}`);

  const plis = await searchCount('ПЛИС');
  check('«ПЛИС» → 2174', plis === 2174, `count=${plis}`);

  const st = await searchCount('стабилизаторы');
  check('«стабилизаторы» (кириллица, нижний регистр) → ≥2910 (LOWER_CI)', st >= 2910, `count=${st}`);

  const stCap = await searchCount('Стабилизаторы');
  check('«Стабилизаторы» (с заглавной) → ≥2910', stCap >= 2910, `count=${stCap}`);

  const mk = await searchCount('микроконтроллеры');
  check('«микроконтроллеры» (нижний регистр) → ≥2830', mk >= 2830, `count=${mk}`);

  const none = await searchCount('zzqqxx2026');
  check('мусорный запрос → 0', none === 0, `count=${none}`);
}

// ─── 4. Комбинированный фильтр: категория + поиск (как на /catalog) ───
console.log('\n[4] Комбинированный фильтр category_id + search');
{
  const { id: catId } = await scalar("SELECT id FROM categories WHERE name = 'ПЛИС (FPGA)' LIMIT 1");
  const res = await db.query(
    `SELECT COUNT(*)::int AS cnt FROM components WHERE category_id = $1 AND ${or5(2)}`,
    [catId, ...Array(5).fill('%XC7%')]
  );
  const cnt = res.rows[0].cnt;
  const inCat = await scalar('SELECT COUNT(*)::int AS cnt FROM components WHERE category_id = $1 AND sku ILIKE $2', [catId, '%XC7%']);
  check(
    'категория ПЛИС + «XC7»: 0 < count ≤ 2174 и не больше прямого SQL по категории',
    cnt > 0 && cnt <= 2174 && cnt === inCat.cnt,
    `count=${cnt}, прямой SQL=${inCat.cnt}`
  );
}

// ─── 5. SEO-пагинация /catalog/page/N (100 на страницу) ───
console.log('\n[5] Глубокая пагинация (страницы 530/531 при 52 923 товарах)');
{
  const t0 = Date.now();
  const p530 = await db.query(
    `SELECT sku FROM components ORDER BY id ASC LIMIT 100 OFFSET $1`,
    [52900]
  );
  const t530 = Date.now() - t0;
  check('страница 530 (offset 52900) → 23 товара', p530.rows.length === 52923 - 52900, `rows=${p530.rows.length}, ${t530} мс`);
  check('страница 530 быстрее 1 с', t530 < 1000, `${t530} мс`);

  const p531 = await db.query(`SELECT sku FROM components ORDER BY id ASC LIMIT 100 OFFSET $1`, [53000]);
  check('страница 531 (за пределами каталога) → 0 товаров', p531.rows.length === 0, `rows=${p531.rows.length}`);
}

// ─── 6. Счётчики сайдбара (RPC-эквивалент) ───
console.log('\n[6] Счётчики категорий/брендов (GROUP BY, как в rpc())');
{
  const cats = await db.query(
    `SELECT category AS k, COUNT(*) AS cnt FROM components ` +
      `WHERE category IS NOT NULL AND category <> '*' AND category <> '' GROUP BY category`,
    []
  );
  const map = Object.fromEntries(cats.rows.map((r) => [r.k, r.cnt]));
  // 37: в таблице categories 38 строк минус служебная «Категории» (0 компонентов)
  check('категорий = 37 (все реальные, как в сайдбаре)', cats.rows.length === 37, `n=${cats.rows.length}`);
  check('«Стабилизаторы» = 2910', map['Стабилизаторы'] === 2910, `${map['Стабилизаторы']}`);
  check('«ПЛИС (FPGA)» = 2174', map['ПЛИС (FPGA)'] === 2174, `${map['ПЛИС (FPGA)']}`);

  const brands = await db.query(
    `SELECT brand AS k, COUNT(*) AS cnt FROM components ` +
      `WHERE brand IS NOT NULL AND brand <> '*' AND brand <> '' GROUP BY brand`,
    []
  );
  const bmap = Object.fromEntries(brands.rows.map((r) => [r.k, r.cnt]));
  check('«Texas Instruments» = 5898', bmap['Texas Instruments'] === 5898, `${bmap['Texas Instruments']}`);
}

// ─── 7. Тайминги (информационно) ───
console.log('\n[7] Тайминги');
{
  const t0 = Date.now();
  await searchCount('стабилизаторы'); // худший случай: 5 колонок × LOWER_CI
  console.log(`  • поиск с кириллицей (count, 5×LOWER_CI на 52 923 строк): ${Date.now() - t0} мс`);

  const t1 = Date.now();
  await searchCount('FPGA'); // ASCII — обычный LIKE
  console.log(`  • поиск ASCII (count, LIKE): ${Date.now() - t1} мс`);

  const t2 = Date.now();
  const all = await db.query('SELECT category, name, sku FROM components', []);
  console.log(`  • ВЫГРУЗКА ВСЕХ строк (старый путь /catalog/page/N): ${all.rows.length} строк за ${Date.now() - t2} мс ← заменена на GROUP BY`);

  const t3 = Date.now();
  await db.query(
    `SELECT category AS k, COUNT(*) AS cnt FROM components WHERE category IS NOT NULL AND category <> '*' AND category <> '' GROUP BY category`,
    []
  );
  console.log(`  • GROUP BY счётчики (новый путь): ${Date.now() - t3} мс`);
}

await db.closePool();

console.log(`\nИтого: ${pass} ✓, ${fail} ✗`);
if (fail > 0) {
  console.log('Провалены:', failures.join('; '));
  process.exit(1);
}
console.log('[OK] все проверки поиска каталога пройдены');
