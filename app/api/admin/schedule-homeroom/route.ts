import 'server-only'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { hasPerms } from '@/lib/staff-server'

async function checkAdmin(userId: string) {
  return hasPerms(userId, ['schedule-config','schedule-wizard'])
}

/** 讀取某年度全部導師填報。 */
export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!(await hasPerms(user.id, ['schedule-config','schedule-wizard']))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const year = Number(request.nextUrl.searchParams.get('year'))
  if (!Number.isInteger(year)) return NextResponse.json({ error: '年度格式錯誤' }, { status: 400 })
  const { data } = await supabaseAdmin
    .from('schedule_homeroom').select('class_key, teacher_id, cells, confirmed_at').eq('year', year)
  return NextResponse.json(data ?? [])
}

/** 管理動作。body:
 *  { year, classKey, action: 'unconfirm' }         退回導師確認（導師可重新編輯）
 *  { year, classKey, action: 'setCells', cells }   管理者代調導師課（保留確認狀態） */
export async function PATCH(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!(await hasPerms(user.id, ['schedule-config','schedule-wizard']))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const { year, classKey, action, cells } = await request.json()
  if (!Number.isInteger(Number(year)) || !classKey) return NextResponse.json({ error: '參數錯誤' }, { status: 400 })

  if (action === 'unconfirm') {
    const { error } = await supabaseAdmin
      .from('schedule_homeroom')
      .update({ confirmed_at: null, updated_at: new Date().toISOString() })
      .eq('year', Number(year)).eq('class_key', String(classKey))
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  // 撤回發布後重排＝導師要重來：清空填課並取消確認，導師端回到空白重填
  if (action === 'reset') {
    const { error } = await supabaseAdmin
      .from('schedule_homeroom')
      .update({ cells: {}, confirmed_at: null, updated_at: new Date().toISOString() })
      .eq('year', Number(year)).eq('class_key', String(classKey))
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  }

  if (action === 'setCells') {
    if (!cells || typeof cells !== 'object') return NextResponse.json({ error: 'cells 格式錯誤' }, { status: 400 })
    // 一定要 select 回來：update 沒配對到任何一列時 Supabase 不算錯誤，
    // 就這樣回一個 ok，呼叫端以為存好了，導師課其實原封不動——
    // 連鎖調課把科任課搬到導師那一格之後，導師課就這樣被壓在底下看不見。
    const { data, error } = await supabaseAdmin
      .from('schedule_homeroom')
      .update({ cells, updated_at: new Date().toISOString() })
      .eq('year', Number(year)).eq('class_key', String(classKey))
      .select('class_key, cells')
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    if (!data?.length) return NextResponse.json({ error: `找不到 ${classKey} 的導師課資料列，沒有存到` }, { status: 404 })
    return NextResponse.json({ ok: true, cells: data[0].cells })
  }

  return NextResponse.json({ error: '無效的動作' }, { status: 400 })
}
