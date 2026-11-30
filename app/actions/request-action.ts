'use server'

// МИГРАЦИЯ 2026-11-30: заявки больше НЕ сохраняются в базу данных.
// Файловая система Vercel в runtime доступна только для чтения, а встроенная
// SQLite-база каталога (data/catalog.db) открыта в режиме readonly.
// Единственный канал доставки заявки — Telegram-бот @chipnet_leads_bot
// (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID в env Vercel) + строка в логах функции
// (Vercel Logs). Резервная копия всех заявок — сам Telegram-чат менеджеров.

export async function submitRequest(prevState: any, formData: FormData) {
 const companyName = formData.get('company_name') as string
 const inn = formData.get('inn') as string
 const email = formData.get('email') as string
 const phone = formData.get('phone') as string
 const message = formData.get('message') as string
 const bomFileName = formData.get('bom_file_name') as string

 // 1. Отправляем уведомление в Telegram
 const botToken = process.env.TELEGRAM_BOT_TOKEN
 const chatId = process.env.TELEGRAM_CHAT_ID

 const text = `🔥 *НОВАЯ ЗАЯВКА НА ЧИПЫ!*\n\n` +
 `🏢 *Компания:* ${companyName}\n` +
 `🔢 *ИНН:* ${inn}\n` +
 `📧 *Email:* ${email}\n` +
 `📱 *Телефон:* ${phone || 'Не указан'}\n\n` +
 `📝 *Запрос:*\n${message || 'Без комментария'}\n\n` +
 `📎 *BOM-лист:* ${bomFileName || 'Не прикреплен'}`

 if (botToken && chatId) {
   try {
     const resp = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
       method: 'POST',
       headers: { 'Content-Type': 'application/json' },
       body: JSON.stringify({ chat_id: chatId, text: text, parse_mode: 'Markdown' }),
       signal: AbortSignal.timeout(8000),
     })
     if (!resp.ok) {
       console.error('Ошибка отправки в Telegram:', resp.status, await resp.text().catch(() => ''))
       return { success: false, message: 'Произошла ошибка при отправке. Попробуйте позже.' }
     }
     console.log(`[request-action] Заявка отправлена в Telegram: ${companyName} (ИНН ${inn})`)
   } catch (tgError) {
     console.error('Ошибка отправки в Telegram:', tgError)
     return { success: false, message: 'Произошла ошибка при отправке. Попробуйте позже.' }
   }
 } else {
   // Telegram не настроен — фиксируем заявку в логах Vercel, чтобы не потерять лид
   console.error(
     '[request-action] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID не заданы в env — ' +
     'заявка НЕ доставлена. Добавьте их в Project Env на Vercel.'
   )
   console.warn('[request-action] Заявка (недоставлена):', JSON.stringify({ companyName, inn, email, phone, message, bomFileName }))
   return { success: false, message: 'Произошла ошибка при отправке. Попробуйте позже.' }
 }

 // Возвращаем успех (без перезагрузки страницы!)
 return { success: true, message: '✓ Заявка успешно отправлена! Мы свяжемся с вами в ближайшее время.' }
}
