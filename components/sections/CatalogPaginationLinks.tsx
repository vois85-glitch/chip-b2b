// components/sections/CatalogPaginationLinks.tsx
// Server Component — adds crawlable pagination links from homepage to /catalog/page/N
// This boosts internal linking depth and exposes all paginated catalog pages to crawlers.
//
// FIX 2026-12-01: количество страниц берётся из БД (раньше — хардкод 200,
// при 52 923 товарах это 530 страниц: товары 20 001–52 923 были недостижимы).
// Синхронизировано с app/catalog/page/[page]/page.tsx (PAGE_SIZE = 100, MAX_PAGES = 600).
//
// Примечание: компонент сейчас никуда не импортируется, но поддерживается
// в актуальном состоянии на случай повторного включения на главную.

import Link from 'next/link';
import { supabaseAdmin } from '@/lib/supabase-admin';

const BASE_URL = 'https://www.chip-net.ru';
const PAGE_SIZE = 100; // синхронизировано с app/catalog/page/[page]/page.tsx

// Generate a sparse but comprehensive set of pagination links:
// 1, 2, 3, 4, 5, 10, 20, 30, ..., 100, 110, 120, ..., last
function getPageNumbers(lastPage: number): number[] {
  if (lastPage < 1) return [1];
  const pages: Set<number> = new Set([1, 2, 3, 4, 5]);
  for (let p = 10; p <= lastPage; p += 10) {
    pages.add(p);
  }
  pages.add(lastPage);
  return Array.from(pages).sort((a, b) => a - b);
}

export default async function CatalogPaginationLinks() {
  // Реальное число страниц каталога (52 923 / 100 = 530) — одним COUNT-запросом.
  let total = 0;
  try {
    const { count } = await supabaseAdmin
      .from('components')
      .select('*', { count: 'exact', head: true });
    total = count || 0;
  } catch (e) {
    console.error('[CatalogPaginationLinks] count error:', e);
  }
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE) || 1);
  const pages = getPageNumbers(lastPage);

  const itemListLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: 'Страницы каталога электронных компонентов ChipNet',
    numberOfItems: total,
    itemListElement: pages.map((p, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: `Страница ${p}`,
      url: `${BASE_URL}/catalog/page/${p}`,
    })),
  };

  return (
    <section className="px-4 py-12 bg-[#f5f7f3]" aria-label="Страницы каталога">
      <div className="max-w-7xl mx-auto">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(itemListLd) }}
        />
        <h2 className="text-2xl md:text-3xl font-bold mb-3 text-[#121212] text-center">
          Каталог электронных компонентов
        </h2>
        <p className="text-center text-[#666] mb-8 max-w-2xl mx-auto">
          {total > 0
            ? `${total.toLocaleString('ru-RU')} наименований микросхем, транзисторов, ПЛИС и разъёмов от 70+ мировых производителей.`
            : 'Более 50 000 наименований микросхем, транзисторов, ПЛИС и разъёмов от 70+ мировых производителей.'}
          {' '}
          Выберите страницу каталога для просмотра списка компонентов с актуальным наличием.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          {pages.map((p) => (
            <Link
              key={p}
              href={`/catalog/page/${p}`}
              className="px-3 py-2 text-sm border border-[#e8e8e8] rounded-md bg-white hover:border-[#02a391] hover:text-[#02a391] transition-colors font-medium"
              prefetch={false}
            >
              {p}
            </Link>
          ))}
        </div>
        <div className="text-center mt-6">
          <Link prefetch={false}
            href="/catalog"
            className="inline-flex items-center gap-2 text-[#02a391] hover:text-[#02907f] font-semibold transition-colors"
          >
            Открыть полный каталог с фильтрами
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 8l4 4m0 0l-4 4m4-4H3" />
            </svg>
          </Link>
        </div>
      </div>
    </section>
  );
}
