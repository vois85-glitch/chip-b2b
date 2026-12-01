// middleware.ts — Case-insensitive part number redirect + Admin auth
//
// Three responsibilities:
// 1. /component/{sku} — case-insensitive lookup → 301 redirect to canonical SKU
// 2. /admin/* — HTTP Basic Auth protection (password from env)
// 3. Legacy-URL 301: /catalog?category=X → /catalog/{parent}/{child},
//    /catalog?brand=X и /brand?brand=X → /brand/{slug}
//
// Auth uses HTTP Basic Auth (simple, no DB users needed).
// Password is set in the ADMIN_PASSWORD env var (Vercel Project Env).
//
// МИГРАЦИЯ 2026-11-30: lookups переведены с мёртвого Supabase REST
// (NEXT_PUBLIC_SUPABASE_URL — проект заблокирован, 2×3s timeout на каждый
// запрос) на встроенную SQLite data/catalog.db (readonly, < 5 мс).

export const runtime = 'nodejs'; // требуется для better-sqlite3 в middleware

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { queryOne } from '@/lib/db';

// ============================================================
// SKU lookup cache (existing functionality)
// ============================================================
const skuCache = new Map<string, string | null>();
const CACHE_TTL = 60 * 60 * 1000;

function getCachedSku(lowerSku: string): string | null | undefined {
  const entry = skuCache.get(lowerSku);
  if (entry === undefined) return undefined;
  return entry;
}

function setCachedSku(lowerSku: string, canonicalSku: string | null) {
  skuCache.set(lowerSku, canonicalSku);
  setTimeout(() => skuCache.delete(lowerSku), CACHE_TTL);
}

async function findCanonicalSku(inputSku: string): Promise<string | null> {
  const lowerSku = inputSku.toLowerCase();
  const cached = getCachedSku(lowerSku);
  if (cached !== undefined) return cached;

  try {
    // Точное совпадение без учёта регистра (index: components.sku COLLATE NOCASE)
    const row = await queryOne<{ sku: string }>(
      'SELECT sku FROM components WHERE sku = $1 COLLATE NOCASE LIMIT 1',
      [inputSku]
    );
    if (row) {
      setCachedSku(lowerSku, row.sku);
      return row.sku;
    }

    // Нормализованный вариант (без пробелов/дефисов)
    const normalized = inputSku.replace(/[\s\-_]/g, '').toUpperCase();
    if (normalized !== inputSku.toUpperCase()) {
      const row2 = await queryOne<{ sku: string }>(
        'SELECT sku FROM components WHERE sku = $1 COLLATE NOCASE LIMIT 1',
        [normalized]
      );
      if (row2) {
        setCachedSku(lowerSku, row2.sku);
        return row2.sku;
      }
    }

    setCachedSku(lowerSku, null);
    return null;
  } catch {
    return null;
  }
}

// ============================================================
// HTTP Basic Auth for /admin/*
// ============================================================
const ADMIN_REALM = 'ChipNet Admin';

function checkAuth(authHeader: string | null): boolean {
  if (!authHeader || !authHeader.startsWith('Basic ')) {
    return false;
  }

  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminPassword) {
    // If no password configured, deny all access (fail secure)
    console.error('[admin] ADMIN_PASSWORD not set in env — denying access');
    return false;
  }

  try {
    const decoded = Buffer.from(authHeader.substring(6), 'base64').toString('utf-8');
    const [username, password] = decoded.split(':');
    // Username can be anything; only password matters
    return password === adminPassword;
  } catch {
    return false;
  }
}

function unauthorizedResponse() {
  return new NextResponse('Unauthorized', {
    status: 401,
    headers: {
      'WWW-Authenticate': `Basic realm="${ADMIN_REALM}", charset="UTF-8"`,
    },
  });
}

// ============================================================
// Main middleware
// ============================================================

// ─────────────────────────────────────────────────────────────────────────
// Кэш категорий для 301-редиректа: { name|slug → { parentSlug, slug } | null }
// TTL 1 час. Null = категория не найдена (тоже кэшируем, чтобы не дёргать БД).
// ─────────────────────────────────────────────────────────────────────────
const catChpuCache = new Map<string, { parentSlug: string; slug: string } | null>();
const CAT_CACHE_TTL = 60 * 60 * 1000;

async function resolveCategoryChpu(input: string): Promise<string | null> {
  const key = input.toLowerCase().trim();
  const cached = catChpuCache.get(key);
  if (cached !== undefined) {
    return cached ? `/catalog/${cached.parentSlug}/${cached.slug}` : null;
  }

  try {
    // Сначала по имени (старый формат), потом по slug — без учёта регистра
    let row: { id: string; slug: string; parent_id: string | null; level: number } | null =
      await queryOne('SELECT id, slug, parent_id, level FROM categories WHERE name = $1 LIMIT 1', [input]);
    if (!row) {
      row = await queryOne('SELECT id, slug, parent_id, level FROM categories WHERE slug = $1 LIMIT 1', [input]);
    }

    if (!row || !row.parent_id || row.level !== 2) {
      catChpuCache.set(key, null);
      setTimeout(() => catChpuCache.delete(key), CAT_CACHE_TTL);
      return null;
    }

    const parent = await queryOne<{ slug: string }>(
      'SELECT slug FROM categories WHERE id = $1 AND level = 1 LIMIT 1',
      [row.parent_id]
    );
    if (!parent || !parent.slug) {
      catChpuCache.set(key, null);
      setTimeout(() => catChpuCache.delete(key), CAT_CACHE_TTL);
      return null;
    }

    const result = { parentSlug: parent.slug, slug: row.slug };
    catChpuCache.set(key, result);
    setTimeout(() => catChpuCache.delete(key), CAT_CACHE_TTL);
    return `/catalog/${result.parentSlug}/${result.slug}`;
  } catch {
    return null;
  }
}


// ─────────────────────────────────────────────────────────────────────────
// Кэш брендов для 301-редиректа: { name|slug → slug | null }
// TTL 1 час.
// ─────────────────────────────────────────────────────────────────────────
const brandSlugCache = new Map<string, string | null>();
const BRAND_CACHE_TTL = 60 * 60 * 1000;

async function resolveBrandSlug(input: string): Promise<string | null> {
  const key = input.toLowerCase().trim();
  const cached = brandSlugCache.get(key);
  if (cached !== undefined) return cached;

  try {
    // Сначала по имени, потом по slug — без учёта регистра
    let row: { slug: string } | null = await queryOne(
      'SELECT slug FROM brands WHERE name = $1 COLLATE NOCASE LIMIT 1',
      [input]
    );
    if (!row) {
      row = await queryOne('SELECT slug FROM brands WHERE slug = $1 COLLATE NOCASE LIMIT 1', [input]);
    }

    if (row && row.slug) {
      brandSlugCache.set(key, row.slug);
      setTimeout(() => brandSlugCache.delete(key), BRAND_CACHE_TTL);
      return row.slug;
    }

    brandSlugCache.set(key, null);
    setTimeout(() => brandSlugCache.delete(key), BRAND_CACHE_TTL);
    return null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// CDN-кэш массовых маршрутов (2026-12-01, 0 ISR Writes).
// Карточки/даташиты/аналоги рендерятся динамически (force-dynamic), и Next.js
// помечает ответ `private, no-cache` — CDN Vercel его не кэширует. Заголовок,
// выставленный в middleware, попадает в итоговый ответ и включает edge-кэш.
// Внимание: next.config.ts headers() на Vercel игнорируется для динамических
// маршрутов (runtime перезаписывает Cache-Control) — поэтому ставим здесь.
// ─────────────────────────────────────────────────────────────────────────
const CDN_CACHE_CONTROL = 'public, s-maxage=2592000, stale-while-revalidate=86400';
const CDN_CACHED_ROUTES = /^\/(component|component-alias|datasheet|analog)\//;

async function middlewareInner(request: NextRequest): Promise<NextResponse> {
  // ─────────────────────────────────────────────────────────────────────────
  // ✅ HTTP 301 REDIRECT: /catalog?category=<X> → /catalog/<parent>/<child>
  // Старые URL с query-параметрами → новые ЧПУ. true 301 (не 308).
  // Cache: in-memory Map, TTL 1 hour.
  // ─────────────────────────────────────────────────────────────────────────
  if (request.nextUrl.pathname === '/catalog' && request.nextUrl.searchParams.has('category')) {
    const cat = request.nextUrl.searchParams.get('category') || '';
    if (cat) {
      const chpuUrl = await resolveCategoryChpu(cat);
      if (chpuUrl) {
        // Сохраним остальные query-параметры (page, search, brand)
        const q = new URLSearchParams();
        const search = request.nextUrl.searchParams.get('search');
        const brand = request.nextUrl.searchParams.get('brand');
        const page = request.nextUrl.searchParams.get('page');
        if (search) q.set('search', search);
        if (brand) q.set('brand', brand);
        if (page && page !== '1') q.set('page', page);
        const qs = q.toString();
        const target = chpuUrl + (qs ? '?' + qs : '');
        const targetUrl = new URL(target, request.url);
        return NextResponse.redirect(targetUrl, 301);
      }
    }
  }


  // ─────────────────────────────────────────────────────────────────────────
  // ✅ HTTP 301 REDIRECT: /catalog?brand=<X> (без category) → /brand/<slug>
  // Если есть ?category — он обрабатывается выше (redirect на ЧПУ категории с brand в query).
  // Здесь — только чистый brand-filter.
  // ─────────────────────────────────────────────────────────────────────────
  if (request.nextUrl.pathname === '/catalog'
      && !request.nextUrl.searchParams.has('category')
      && request.nextUrl.searchParams.has('brand')) {
    const brandInput = request.nextUrl.searchParams.get('brand') || '';
    if (brandInput) {
      const brandSlug = await resolveBrandSlug(brandInput);
      if (brandSlug) {
        // Сохраним остальные query-параметры (page, search, sort)
        // sort: 2026-10-31 — сортировка работает на /brand/<slug>?sort=…
        const q = new URLSearchParams();
        const search = request.nextUrl.searchParams.get('search');
        const page = request.nextUrl.searchParams.get('page');
        const sort = request.nextUrl.searchParams.get('sort');
        if (search) q.set('search', search);
        if (page && page !== '1') q.set('page', page);
        if (sort) q.set('sort', sort);
        const qs = q.toString();
        const target = `/brand/${brandSlug}${qs ? '?' + qs : ''}`;
        const targetUrl = new URL(target, request.url);
        return NextResponse.redirect(targetUrl, 301);
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // ✅ HTTP 301 REDIRECT: /brand?brand=<X> → /brand/<slug>
  // audit 2026-07-20: старый формат brand-filter не ловился, отдавал 404
  // ─────────────────────────────────────────────────────────────────────────
  if (request.nextUrl.pathname === '/brand' && request.nextUrl.searchParams.has('brand')) {
    const brandInput = request.nextUrl.searchParams.get('brand') || '';
    if (brandInput) {
      const brandSlug = await resolveBrandSlug(brandInput);
      if (brandSlug) {
        const q = new URLSearchParams();
        const search = request.nextUrl.searchParams.get('search');
        const page = request.nextUrl.searchParams.get('page');
        if (search) q.set('search', search);
        if (page && page !== '1') q.set('page', page);
        const qs = q.toString();
        const target = `/brand/${brandSlug}${qs ? '?' + qs : ''}`;
        const targetUrl = new URL(target, request.url);
        return NextResponse.redirect(targetUrl, 301);
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // ✅ HTTP 301 REDIRECT: /catalog?search=<SKU> → /component/<SKU>
  // audit 2026-07-21: если поиск возвращает ровно 1 результат — редирект на canonical SKU
  // убирает 14 NOT_CANONICAL страниц из индекса Яндекса
  // ─────────────────────────────────────────────────────────────────────────
  if (request.nextUrl.pathname === '/catalog' && request.nextUrl.searchParams.has('search')
      && !request.nextUrl.searchParams.has('category')
      && !request.nextUrl.searchParams.has('brand')) {
    const searchInput = request.nextUrl.searchParams.get('search') || '';
    if (searchInput && searchInput.length >= 2 && searchInput.length <= 100) {
      const canonicalSku = await findCanonicalSku(searchInput);
      // Only redirect if the canonical SKU differs from input (means: exact match found)
      // AND we don't have additional pagination params
      const hasOnlyPage = request.nextUrl.searchParams.has('page');
      if (canonicalSku && !hasOnlyPage) {
        const target = `/component/${encodeURIComponent(canonicalSku)}`;
        const targetUrl = new URL(target, request.url);
        return NextResponse.redirect(targetUrl, 301);
      }
    }
  }

  // ─── Сброс кэшированного 308-редиректа /cart → /bom ───
  // Старый permanent redirect закэширован в браузерах.
  // Если нет параметра _nc — делаем 302 на /cart?_nc=1 с no-cache заголовками.
  // Это перебивает любой закэшированный 308.
  if (request.nextUrl.pathname === '/cart' && !request.nextUrl.searchParams.has('_nc')) {
    const url = request.nextUrl.clone();
    url.searchParams.set('_nc', '1');
    const response = NextResponse.redirect(url, 302);
    response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    response.headers.set('Pragma', 'no-cache');
    response.headers.set('Expires', '0');
    return response;
  }
  // При наличии _nc — отдаём страницу с no-cache заголовками
  if (request.nextUrl.pathname === '/cart') {
    const response = NextResponse.next();
    response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    response.headers.set('Pragma', 'no-cache');
    response.headers.set('Expires', '0');
    return response;
  }
  const { pathname } = request.nextUrl;

  // ---------- Admin route protection ----------
  if (pathname.startsWith('/admin')) {
    const authHeader = request.headers.get('authorization');
    if (!checkAuth(authHeader)) {
      return unauthorizedResponse();
    }
    // Auth OK — continue to admin page
    return NextResponse.next();
  }

  // ---------- Case-insensitive SKU redirect ----------
  const componentMatch = pathname.match(/^\/component\/(.+)$/);
  if (!componentMatch) {
    return NextResponse.next();
  }

  // ── Не-ASCII артикулы (китайские/кириллические) ─────────────────────────
  // Vercel ISR не кэширует пути с не-ASCII-символами и отдаёт HTTP 500.
  // Переписываем запрос на ASCII-маршрут /component-alias/<base64url>,
  // который рендерит ту же карточку динамически (force-dynamic).
  // ВАЖНО: pathname приходит percent-encoded (E0510%20%E7%BA%A2%E8%89%B2),
  // поэтому не-ASCII проверяем ПОСЛЕ декодирования.
  let decodedSku = componentMatch[1];
  try {
    decodedSku = decodeURIComponent(componentMatch[1]);
  } catch {
    // оставляем как есть
  }
  if (/[^\u0000-\u007F]/.test(decodedSku)) {
    const token = Buffer.from(decodedSku, 'utf8').toString('base64url');
    const rewriteUrl = request.nextUrl.clone();
    rewriteUrl.pathname = `/component-alias/${token}`;
    return NextResponse.rewrite(rewriteUrl);
  }

  let inputSku = componentMatch[1];
  try {
    inputSku = decodeURIComponent(componentMatch[1]);
  } catch {
    // некорректная percent-последовательность — используем как есть
  }
  if (inputSku.length > 100) {
    return NextResponse.next();
  }

  const canonicalSku = await findCanonicalSku(inputSku);
  if (canonicalSku && canonicalSku !== inputSku) {
    const url = request.nextUrl.clone();
    url.pathname = `/component/${encodeURIComponent(canonicalSku)}`;
    return NextResponse.redirect(url, 301);
  }

  return NextResponse.next();
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const response = await middlewareInner(request);
  if (CDN_CACHED_ROUTES.test(request.nextUrl.pathname)) {
    response.headers.set('Cache-Control', CDN_CACHE_CONTROL);
  }
  return response;
}

export const config = {
  // Run middleware on /component/*, /datasheet/*, /analog/* (CDN Cache-Control),
  // /component-alias/* и /admin/*
  matcher: [
    '/component/:sku*',
    '/component-alias/:token*',
    '/datasheet/:sku*',
    '/analog/:original*',
    '/admin/:path*',
    '/catalog',
    '/brand',
  ],
};
