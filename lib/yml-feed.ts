// lib/yml-feed.ts — Общий генератор YML-фида (Yandex Market Language), разбитого на части.
//
// ЗАЧЕМ РАЗБИЕНИЕ (2026-12-01): единый /yml/catalog.xml достиг 33.4 МБ —
// больше лимита Яндекса на размер одного файла фида. Каталог разбит на
// 4 части по ~12 500 офферов (~7.9 МБ каждая, запас 47% до лимита 15 МБ).
// Каждая часть — ПОЛНОЦЕННЫЙ валидный YML-документ: то же <shop>, то же
// полное дерево <categories>, тот же набор валют и опций доставки; различаются
// только <offers> (срез по порядку id).
//
// Маршруты (app/yml/catalog-<N>.xml/route.ts, N = 1..YML_PARTS) — тонкие
// обёртки над generateYmlFeedPart(N). Легаси-URL /yml/catalog.xml отдаёт
// 308-редирект на /yml/catalog-1.xml (см. app/yml/catalog.xml/route.ts).
//
// В Яндекс.Вебмастере («Товары и предложения») нужно зарегистрировать все
// 4 URL частей: https://www.chip-net.ru/yml/catalog-{1,2,3,4}.xml
//
// Логика офферов сохранена 1:1 с прежним монолитным роутом (app/yml/catalog.xml
// до 2026-12-01): те же поля, тот же порядок, то же экранирование.
//
// Данные: lib/supabase.ts (PostgREST-слой поверх встроенной SQLite data/catalog.db).
//
// Производительность: стриминг (ReadableStream, порции по 1000 записей),
// ISR-кэширование 30 дней (revalidate в роутах-обёртках).

import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';

const BASE_URL = 'https://www.chip-net.ru';

// ─── Параметры разбиения ─────────────────────────────────────────────────────
//
// YML_MAX_OFFERS         — прежний общий лимит Яндекса на один фид (50 000);
//                          части В СУММЕ покрывают те же первые 50 000 офферов.
// YML_PARTS              — число частей (роуты-каталоги создаются руками).
// YML_OFFERS_PER_PART    — офферов на часть = YML_MAX_OFFERSERS / YML_PARTS.
//
// Контроль размера: при выборке в среднем ~634 байта/оффер часть из 12 500
// офферов занимает ~7.9 МБ. Порог предупреждения — 14.5 МБ на часть:
// если каталог «распухнет» (длинные description и т.п.), в логе сборки
// появится [yml] part N ... EXCEEDS — увеличьте YML_PARTS и добавьте роут.
export const YML_PARTS = 4;
export const YML_MAX_OFFERS = 50000; // суммарный лимит по всем частям (как раньше в одном фиде)
export const YML_OFFERS_PER_PART = YML_MAX_OFFERS / YML_PARTS; // 12500

// Порог предупреждения о размере части (байты, ~14.5 МБ).
const YML_PART_SIZE_WARN_BYTES = 14.5 * 1024 * 1024;

function escapeXml(s: string): string {
  return (s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

type Component = { id: string; sku: string; name: string; brand: string; category: string; description: string; status: string };

async function fetchComponents(offset: number, limit: number): Promise<Component[]> {
  const { data, error } = await supabase
    .from('components')
    .select('id,sku,name,brand,category,description,status')
    .order('id', { ascending: true })
    .range(offset, offset + limit - 1);
  if (error) {
    console.error('[yml] components fetch error:', error.message);
    return [];
  }
  return (data || []) as Component[];
}

async function fetchAllCategories(): Promise<string[]> {
  const { data, error } = await supabase
    .from('categories')
    .select('name')
    .order('name');
  if (error) {
    console.error('[yml] categories fetch error:', error.message);
    return [];
  }
  return (data || []).map((c: { name: string }) => c.name).filter(Boolean);
}

// ─── Пустой YML (fallback при сборке без БД) ────────────────────────────────
//
// VERCEL FIX (как в sitemap-products-1/2/3 и прежнем монолитном yml-роуте):
// сборка без БД не падает — отдаём валидный пустой YML-каталог (маркетплейсы
// получат структуру без офферов; при первом же db:sync + git push данные появятся).
function emptyYmlResponse(): NextResponse {
  const xml =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE yml_catalog SYSTEM "shops.dtd">\n' +
    `<yml_catalog date="${new Date().toISOString()}">\n` +
    '<shop>\n  <name>ChipNet</name>\n  <company>ООО Деловой Партнёр (ChipNet)</company>\n' +
    `  <url>${BASE_URL}</url>\n  <cpa>0</cpa>\n</shop>\n` +
    '<currencies>\n  <currency id="RUB" rate="1"/>\n</currencies>\n' +
    '<categories>\n</categories>\n' +
    '<offers>\n</offers>\n' +
    '</yml_catalog>\n';
  return new NextResponse(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=60, s-maxage=60',
    },
  });
}

// ─── Генератор части фида ────────────────────────────────────────────────────
//
// generateYmlFeedPart(part):
//   part = 1..YML_PARTS; срез офферов [(part-1)·YML_OFFERS_PER_PART, part·K),
//   но не дальше YML_MAX_OFFERS от начала каталога (как раньше).
//   Полное дерево категорий включается в каждую часть (требование YML).
export async function generateYmlFeedPart(part: number): Promise<NextResponse> {
  try {
    if (part < 1 || part > YML_PARTS) {
      return new NextResponse(`[yml] invalid part ${part} (1..${YML_PARTS})`, { status: 404 });
    }

    // 1. Полное дерево категорий (одинаковое во всех частях)
    const categories = await fetchAllCategories();
    const categoryMap = new Map<string, number>();
    categories.forEach((c, i) => categoryMap.set(c, i + 1));

    // 2. Границы среза офферов для этой части
    const partOffset = (part - 1) * YML_OFFERS_PER_PART;
    const partEnd = Math.min(part * YML_OFFERS_PER_PART, YML_MAX_OFFERS);
    const partLimit = partEnd - partOffset;

    // 3. Стримим часть как раньше (порциями по 1000)
    const encoder = new TextEncoder();
    let bytesWritten = 0;

    const stream = new ReadableStream({
      async start(controller) {
        const write = (s: string) => {
          const chunk = s + '\n';
          bytesWritten += Buffer.byteLength(chunk, 'utf8');
          controller.enqueue(encoder.encode(chunk));
        };

        // YML header (идентичен прежнему монолитному фиду)
        write('<?xml version="1.0" encoding="UTF-8"?>');
        write('<!DOCTYPE yml_catalog SYSTEM "shops.dtd">');
        write(`<yml_catalog date="${new Date().toISOString()}">`);
        write('<shop>');
        write(`  <name>${escapeXml('ChipNet')}</name>`);
        write(`  <company>${escapeXml('ООО Деловой Партнёр (ChipNet)')}</company>`);
        write(`  <url>${BASE_URL}</url>`);
        write(`  <platform>Next.js 16</platform>`);
        write(`  <version>1.0</version>`);
        write(`  <agency>ChipNet</agency>`);
        write(`  <email>info@chip-net.ru</email>`);
        write(`  <cpa>0</cpa>`); // 0 = we don't sell via Yandex Market, only display
        write(`  <offers-cpa>0</offers-cpa>`);

        // Currencies
        write('<currencies>');
        write('  <currency id="RUB" rate="1"/>');
        write('  <currency id="USD" rate="CBR"/>');
        write('  <currency id="EUR" rate="CBR"/>');
        write('</currencies>');

        // Categories (полное дерево в каждой части)
        write('<categories>');
        categories.forEach((cat, idx) => {
          write(`  <category id="${idx + 1}">${escapeXml(cat)}</category>`);
        });
        write('</categories>');

        // Delivery options
        write('<delivery-options>');
        write('  <option cost="0" days="1-3"/>'); // Free pickup
        write('  <option cost="500" days="3-7"/>'); // Express
        write('</delivery-options>');

        // Offers — только срез этой части
        write('<offers>');

        const PAGE_SIZE = 1000;
        let offset = partOffset;
        let remaining = partLimit;
        let totalWritten = 0;

        while (remaining > 0) {
          const batch = await fetchComponents(offset, Math.min(PAGE_SIZE, remaining));
          if (!batch || batch.length === 0) break;

          for (const comp of batch) {
            if (remaining <= 0) break;
            const catId = categoryMap.get(comp.category) || categories.length;
            const url = `${BASE_URL}/component/${encodeURIComponent(comp.sku)}`;
            const available = comp.status === 'EOL' ? 'false' : 'true';
            // No fixed price (B2B pricing on request) — use 0 with "На заказ"

            write('  <offer>');
            // id: используем SKU (алфавитно-цифровой, ≤20 символов у большинства;
            // UUID из локальной PG слишком длинный для YML-спецификации)
            write(`    <id>${escapeXml(comp.sku)}</id>`);
            write(`    <url>${escapeXml(url)}</url>`);
            write(`    <name>${escapeXml(comp.name || comp.sku)}</name>`);
            write(`    <vendor>${escapeXml(comp.brand || 'Unknown')}</vendor>`);
            write(`    <vendorCode>${escapeXml(comp.sku)}</vendorCode>`);
            if (comp.description) {
              write(`    <description>${escapeXml(comp.description)}</description>`);
            }
            write(`    <categoryId>${catId}</categoryId>`);
            write(`    <available>${available}</available>`);
            // B2B: price on request, use 1 RUB as placeholder
            write(`    <price>1</price>`);
            write(`    <currencyId>RUB</currencyId>`);
            // Country of origin — Russia for analogs, original for branded
            write(`    <country_of_origin>${escapeXml('Россия / Импорт')}</country_of_origin>`);
            write(`    <sales_notes>${escapeXml('Минимальный заказ от 1 шт. Цена по запросу. B2B-поставки.')}</sales_notes>`);
            // Age rating — components are 0+
            write(`    <age>0</age>`);
            // Store / pickup / delivery
            write(`    <store>true</store>`);
            write(`    <pickup>true</pickup>`);
            write(`    <delivery>true</delivery>`);
            write('  </offer>');
            totalWritten++;
            remaining--;
          }

          offset += batch.length;
          if (batch.length < Math.min(PAGE_SIZE, remaining + batch.length)) break;
        }

        write('</offers>');
        write('</shop>');
        write('</yml_catalog>');

        // Контроль размера части (сборка/лог ISR): предупредить о приближении к 15 МБ
        if (bytesWritten > YML_PART_SIZE_WARN_BYTES) {
          console.error(
            `[yml] part ${part}/${YML_PARTS} is ${(bytesWritten / 1024 / 1024).toFixed(1)} MB — ` +
            `EXCEEDS 14.5 MB warn threshold. Increase YML_PARTS in lib/yml-feed.ts.`
          );
        }

        controller.close();
      },
    });

    return new NextResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': 'application/xml; charset=utf-8',
        'Cache-Control': 'public, max-age=3600, s-maxage=3600',
        'X-Robots-Tag': 'noindex, follow', // Don't index the feed itself
        'X-Feed-Part': `${part}/${YML_PARTS}`,
        'X-Feed-Part-Offers': `${partOffset}-${partEnd}`,
      },
    });
  } catch (e) {
    console.error(`[yml] part ${part} GET error:`, e);
    return emptyYmlResponse();
  }
}
