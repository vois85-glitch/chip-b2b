// scripts/test-format-iso-date-edge.mjs — Edge-case test simulating the EXACT
// bug from Vercel logs: a DB row whose `updated_at` is a NUMBER (epoch seconds
// or epoch ms), as could happen if the SQLite column type drifts or a sync
// stores raw numeric timestamps. Verifies formatIsoDate doesn't throw and
// returns valid YYYY-MM-DD, whereas the old .split('T')[0] WOULD have thrown.

import { formatIsoDate } from '../lib/format-date.ts';

// Simulate the row shape that caused the Vercel error:
//   { slug: 'tsc', name: 'TSC', updated_at: 1731768030 }   // numeric!
const numericRow = { slug: 'tsc', name: 'TSC', updated_at: 1731768030 };
const numericRowMs = { slug: 'gb', name: 'GB', updated_at: 1731768030240 };
const nullRow = { slug: 'x', name: 'X', updated_at: null };
const undefinedRow = { slug: 'y', name: 'Y', updated_at: undefined };
const isoRow = { slug: 'z', name: 'Z', updated_at: '2026-11-16T13:39:30.240Z' };

console.log('=== Simulating sitemap-static processing of brand rows ===');
console.log('Each row produces a lastmod — none should throw, all should be YYYY-MM-DD.\n');

const rows = [numericRow, numericRowMs, nullRow, undefinedRow, isoRow];
let allOk = true;
for (const r of rows) {
  // OLD code (would throw on numeric):
  //   const lastmod = r.updated_at ? r.updated_at.split('T')[0] : today;
  // NEW code:
  try {
    const lastmod = formatIsoDate(r.updated_at);
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(lastmod);
    console.log(`  ${ok ? 'OK' : 'FAIL'}  slug=${r.slug.padEnd(4)} updated_at=${typeof r.updated_at === 'number' ? '(number) ' + r.updated_at : JSON.stringify(r.updated_at)}  →  lastmod=${lastmod}`);
    if (!ok) allOk = false;
  } catch (e) {
    console.log(`  FAIL  slug=${r.slug}  THREW: ${e.message}`);
    allOk = false;
  }
}

// Also simulate what would happen with the OLD buggy code on numeric input
console.log('\n=== Sanity check: old buggy pattern on numeric updated_at ===');
const r = numericRow;
try {
  const lastmod = r.updated_at ? r.updated_at.split('T')[0] : 'fallback';
  console.log(`  old code result: ${JSON.stringify(lastmod)}  (no throw — unexpected)`);
} catch (e) {
  console.log(`  old code THREW: ${e.constructor.name}: ${e.message}  ← this was the Vercel error`);
}

console.log(`\n${allOk ? 'PASS: formatIsoDate handles all edge cases.' : 'FAIL: some edge cases broke.'}`);
process.exit(allOk ? 0 : 1);
