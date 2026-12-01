// app/yml/catalog.xml/route.ts — ЛЕГАСИ-URL единого YML-фида → 308 на часть 1.
//
// ИСТОРИЯ: до 2026-12-01 здесь генерировался единый YML-фид на все 50 000
// офферов. Фид вырос до 33.4 МБ и превысил лимит Яндекса на размер файла —
// каталог разбит на 4 части по ~12 500 офферов (< 15 МБ каждая):
//
//   https://www.chip-net.ru/yml/catalog-1.xml   (офферы 1–12 500)
//   https://www.chip-net.ru/yml/catalog-2.xml   (офферы 12 501–25 000)
//   https://www.chip-net.ru/yml/catalog-3.xml   (офферы 25 001–37 500)
//   https://www.chip-net.ru/yml/catalog-4.xml   (офферы 37 501–50 000)
//
// Логика генерации частей: lib/yml-feed.ts (полное дерево категорий в каждой
// части, идентичные shop/currencies/delivery-options, различаются только offers).
//
// Этот маршрут оставлен для обратной совместимости: если робот Яндекса ещё
// ходит по старому URL (зарегистрирован в Вебмастере до разбиения), он получит
// перманентный редирект 308 (Preserve Method, GET) на каталог части 1 и
// продолжит обход уже по частям.
//
// ДЕЙСТВИЕ В ЯНДЕКС.ВЕБМАСТЕРЕ: в «Товары и предложения» замените старый URL
// фида на 4 URL частей (см. выше).

import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
// ISR 30д: редирект статичен, каталог обновляется с новым деплоем.
export const revalidate = 2592000;

export function GET() {
  return NextResponse.redirect('https://www.chip-net.ru/yml/catalog-1.xml', 308);
}
