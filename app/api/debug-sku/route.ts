// app/api/debug-sku/route.ts — ВРЕМЕННЫЙ диагностический эндпоинт (audit 2026-12-01).
// Причина: на Vercel карточки с не-ASCII артикулами (E0510 红色, CК1060) отдают 500,
// локально — 200. Эндпоинт повторяет логику страницы и возвращает текст исключения.
// После диагностики удалить.
import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const url = new URL(req.url);
  const sku = url.searchParams.get('sku') || '';
  const out: Record<string, unknown> = { sku, len: sku.length };

  try {
    const { data, error } = await supabase.from('components').select('*').eq('sku', sku).single();
    out.found = Boolean(data);
    out.error = error?.message || null;
    if (data) {
      out.name = data.name;
      out.category = data.category;
      out.attributesType = typeof data.attributes;
      try {
        const mod = await import('@/lib/component-seo-content');
        out.title = mod.generateComponentTitle(data as any);
      } catch (e: any) {
        out.titleError = String(e?.stack || e);
      }
    }
  } catch (e: any) {
    out.thrown = String(e?.stack || e);
  }

  return NextResponse.json(out, { status: 200 });
}
