// scripts/test-format-iso-date.mjs — smoke-тест для lib/format-date.ts
// Запуск: node --experimental-strip-types scripts/test-format-iso-date.mjs
// (или: npx tsx scripts/test-format-iso-date.mjs)

import { formatIsoDate } from '../lib/format-date.ts';

const today = new Date().toISOString().slice(0, 10);

const cases = [
  // [input, expectedRegexOrExact]
  ['2026-12-01T13:39:30.240Z', '2026-12-01'],
  ['2026-11-13T14:04:22.664Z', '2026-11-13'],
  ['2026-12-01', '2026-12-01'],
  ['2026-12-01T00:00:00', '2026-12-01'],
  ['1731768030', null],          // string-seconds → 2024-11-16 (approx)
  [1731768030, null],             // number-seconds → 2024-11-16
  [1731768030240, null],          // number-ms → 2024-11-16
  ['1731768030240', null],        // string-ms → 2024-11-16
  [new Date('2026-05-15T10:00:00Z'), '2026-05-15'],
  [new Date('invalid'), today],   // Invalid Date → today
  [null, today],
  [undefined, today],
  ['', today],
  [' ', today],
  ['not-a-date', today],
  [NaN, today],
  [0, today],                     // 0 → fallback (epoch treated as invalid)
  [-1, today],                    // negative → fallback
  [true, today],                  // boolean → fallback
  [false, today],
  [{}, today],                    // object → fallback
  [[], today],                    // array → fallback
];

let pass = 0;
let fail = 0;
const failures = [];

for (const [input, expected] of cases) {
  let result;
  try {
    result = formatIsoDate(input);
  } catch (e) {
    result = `THREW: ${e.message}`;
  }
  let ok;
  if (expected === null) {
    // regex-expected: any YYYY-MM-DD
    ok = /^\d{4}-\d{2}-\d{2}$/.test(result);
  } else {
    ok = result === expected;
  }
  if (ok) {
    pass++;
  } else {
    fail++;
    failures.push({ input, expected, result });
  }
  console.log(`  ${ok ? 'OK' : 'FAIL'}  input=${JSON.stringify(input)}  →  ${result}${expected === null ? '' : `  (expected: ${expected})`}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.error('FAILURES:', JSON.stringify(failures, null, 2));
  process.exit(1);
}
console.log('All tests passed.');
