// app/component-alias/[token]/page.tsx
//
// Vercel ISR не умеет кэшировать страницы, в пути которых есть не-ASCII-символы:
// /component/E0510 红色 отдаёт HTTP 500 (ошибка записи ISR-кэша). Таких артикулов
// в каталоге всего 8, поэтому middleware переписывает их на этот ASCII-маршрут
// (base64url-токен), где страница рендерится динамически (force-dynamic).
//
// Публичный URL и canonical остаются прежними: /component/<SKU>.
// Логика рендеринга и metadata переиспользуется из основного маршрута.

import type { Metadata } from 'next';
import ComponentPage, { generateMetadata as baseGenerateMetadata } from '@/app/component/[...sku]/page';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function decodeToken(token: string): string {
  return Buffer.from(token, 'base64url').toString('utf8');
}

type Props = {
  params: Promise<{ token: string }>;
};

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { token } = await params;
  const sku = decodeToken(token);
  return baseGenerateMetadata({ params: Promise.resolve({ sku: [sku] }) } as never);
}

export default async function AliasPage({ params }: Props) {
  const { token } = await params;
  const sku = decodeToken(token);
  return ComponentPage({ params: Promise.resolve({ sku: [sku] }) } as never);
}
