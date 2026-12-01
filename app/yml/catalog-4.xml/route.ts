// app/yml/catalog-4.xml/route.ts — YML feed, часть 4 из 4
//
// Единый фид /yml/catalog.xml (33.4 МБ) превышал лимит Яндекса на файл —
// каталог разбит на 4 части по ~12 500 офферов (~7.9 МБ каждая).
// Логика генерации: lib/yml-feed.ts (общая для всех частей).
// Зарегистрируйте в Яндекс.Вебмастере все 4 части: /yml/catalog-{1,2,3,4}.xml
//
// Часть 4: офферы 37 501–50 000 (срез по порядку id; суммарный лимит всех
// частей — 50 000, как и прежний лимит единого фида).

import { generateYmlFeedPart } from '@/lib/yml-feed';

export const runtime = 'nodejs';
// ISR 30д: каталог обновляется вместе с data/catalog.db (npm run db:sync + git push),
// новый деплой сам сбрасывает кэш; междеплойные регенерации почти не нужны.
export const revalidate = 2592000;

export async function GET() {
  return generateYmlFeedPart(4);
}
