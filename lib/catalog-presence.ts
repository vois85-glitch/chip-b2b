// lib/catalog-presence.ts — проверка наличия SKU/брендов во встроенном каталоге.
//
// Зачем: SEO-хабы (/stm32, /ti, /xilinx, /fpga-hub, /obsolete) содержат
// заранее собранные списки «популярных» артикулов и брендов. После миграции
// каталога на SQLite (52 923 SKU) часть артикулов исчезла, а ссылки вели на
// 404/soft-404. Перед рендером хаба отфильтровываем только реально существующие
// позиции (один SELECT по индексу, кэш на процесс).

import { getSqlite } from '@/lib/db';

type BrandInfo = { slug: string; active: boolean };

export type CatalogPresence = {
  skus: Set<string>;
  /** ключи — lowercase имя И lowercase slug бренда */
  brands: Map<string, BrandInfo>;
};

let cache: CatalogPresence | null = null;

export function getCatalogPresence(): CatalogPresence {
  if (cache) return cache;

  const sqlite = getSqlite();

  const skus = new Set<string>();
  for (const row of sqlite.prepare('SELECT sku FROM components').all() as { sku: string }[]) {
    skus.add(row.sku);
  }

  const brands = new Map<string, BrandInfo>();
  for (const row of sqlite
    .prepare('SELECT name, slug, is_active FROM brands')
    .all() as { name: string; slug: string; is_active: number | boolean | null }[]) {
    const info: BrandInfo = { slug: row.slug, active: Boolean(row.is_active) };
    if (row.name) brands.set(String(row.name).trim().toLowerCase(), info);
    if (row.slug) brands.set(String(row.slug).trim().toLowerCase(), info);
  }

  cache = { skus, brands };
  return cache;
}

export function hasSku(sku: string): boolean {
  return getCatalogPresence().skus.has(sku);
}

/** Ссылка на карточку товара (вызывать только для существующих SKU). */
export function componentHref(sku: string): string {
  return `/component/${encodeURIComponent(sku)}`;
}

/**
 * Ссылка на бренд по имени ИЛИ слагу.
 * Активный бренд → /brand/<slug>, иначе → /brands (индекс производителей).
 */
export function brandHrefByName(nameOrSlug: string): string {
  const key = String(nameOrSlug || '').trim().toLowerCase();
  if (!key) return '/brands';
  const info = getCatalogPresence().brands.get(key);
  if (info && info.active && info.slug) {
    return `/brand/${encodeURIComponent(info.slug)}`;
  }
  return '/brands';
}
