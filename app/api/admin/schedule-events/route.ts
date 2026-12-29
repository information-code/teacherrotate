import 'server-only'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { hasPerms } from '@/lib/staff-server'
import {
  normalizeEventData, canTransition, ACTIVE_EVENT_STATUSES,
  type ScheduleEventStatus,
} from '@/lib/schedule-event'

/** 人員異動調課：草稿的建立／讀取／更新（migration 049 schedule_event）。
 *  發布（寫課表、導師課、科任配班、配課統計、版本、超鐘點）另有發布 API，不走這裡——
 *  所以這裡永遠不會把狀態改成 published。 */

const PERMS = ['schedule-config', 'schedule-wizard']
const STATUSES: ScheduleEventStatus[] = ['draft', 'coordinating', 'published', 'cancelled']

async function guard() {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  if (!(await hasPerms(user.id, PERMS))) return { error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  return { userId: user.id }
}

/** 資料表還沒建（migration 049 沒跑）時，PostgREST 回「找不到 relation／schema cache」。 */
const tableMissing = (e: { code?: string; message?: string } | null) =>
  Boolean(e && (e.code === '42P01' || e.code === 'PGRST205' || (/schedule_event/.test(e.message ?? '') && /does not exist|schema cache|Could not find/i.test(e.message ?? ''))))
const MISSING_MSG = '資料庫還沒有人員異動的資料表：請先在 Supabase 執行 supabase/migrations/049_schedule_event.sql'

function dbError(e: { code?: string; message?: string }) {
  if (tableMissing(e)) return NextResponse.json({ error: MISSING_MSG, migrationMissing: true }, { status: 503 })
  return NextResponse.json({ error: e.message ?? '資料庫錯誤' }, { status: 500 })
}

/** 時間點比較：資料庫給 "…+00:00"、JS 給 "…Z"，同一時間兩種寫法，不能比字串。 */
const sameInstant = (a: string | null | undefined, b: string | null | undefined) => {
  if (!a || !b) return a === b
  const x = Date.parse(a), y = Date.parse(b)
  return Number.isNaN(x) || Number.isNaN(y) ? a === b : x === y
}

const LIST_COLS = 'id, year, title, status, data, base_generated_at, version_before_id, version_after_id, created_by, created_at, updated_at, published_at, published_by'

/** 清單：?year=115（新的在前，含進行中與歷史）
 *  單筆：?id=<uuid> */
export async function GET(request: NextRequest) {
  const g = await guard()
  if (g.error) return g.error

  const id = request.nextUrl.searchParams.get('id')
  if (id) {
    const { data, error } = await supabaseAdmin.from('schedule_event').select(LIST_COLS).eq('id', id).maybeSingle()
    if (error) return dbError(error)
    if (!data) return NextResponse.json({ error: '找不到這筆異動' }, { status: 404 })
    return NextResponse.json({ ...data, data: normalizeEventData(data.data) })
  }

  const year = Number(request.nextUrl.searchParams.get('year'))
  if (!Number.isInteger(year)) return NextResponse.json({ error: '年度格式錯誤' }, { status: 400 })
  const { data, error } = await supabaseAdmin.from('schedule_event').select(LIST_COLS)
    .eq('year', year).order('created_at', { ascending: false })
  if (error) return dbError(error)

  const ids = Array.from(new Set((data ?? []).flatMap(e => [e.created_by, e.published_by]).filter(Boolean))) as string[]
  const names: Record<string, string> = {}
  if (ids.length) {
    const { data: ps } = await supabaseAdmin.from('profiles').select('id, name').in('id', ids)
    for (const p of ps ?? []) names[p.id] = p.name ?? ''
  }
  return NextResponse.json({ events: (data ?? []).map(e => ({ ...e, data: normalizeEventData(e.data) })), names })
}

/** 建立草稿。body: { year, title }
 *  只有已發布（含定案）的課表才需要人員異動；草稿階段直接調課或重跑排課就好。 */
export async function POST(request: NextRequest) {
  const g = await guard()
  if (g.error) return g.error

  const body = await request.json().catch(() => ({}))
  const year = Number(body?.year)
  if (!Number.isInteger(year)) return NextResponse.json({ error: '年度格式錯誤' }, { status: 400 })
  const title = typeof body?.title === 'string' ? body.title.trim().slice(0, 60) : ''
  if (!title) return NextResponse.json({ error: '請填寫異動名稱（例：某某老師產假）' }, { status: 400 })

  const { data: planRow, error: pe } = await supabaseAdmin.from('schedule_plan').select('plan, generated_at').eq('year', year).maybeSingle()
  if (pe) return dbError(pe)
  const status = (planRow?.plan as { status?: string } | null)?.status
  if (status !== 'published' && status !== 'final') {
    return NextResponse.json({ error: '課表尚未發布：發布前請直接調課或重跑排課，不需要登記人員異動' }, { status: 400 })
  }

  const { data, error } = await supabaseAdmin.from('schedule_event').insert({
    year, title, status: 'draft', data: normalizeEventData({}) as never,
    base_generated_at: planRow?.generated_at ?? null, created_by: g.userId,
  }).select(LIST_COLS).single()
  if (error) {
    if (error.code === '23505') {   // 唯一索引：同年度已有進行中的異動
      const { data: active } = await supabaseAdmin.from('schedule_event').select('id, title, status')
        .eq('year', year).in('status', ACTIVE_EVENT_STATUSES).maybeSingle()
      return NextResponse.json({
        error: `已有一筆進行中的人員異動「${active?.title ?? ''}」：同一時間只能處理一筆，請先發布或取消它，或把這次的人加進同一筆異動`,
        activeId: active?.id ?? null,
      }, { status: 409 })
    }
    return dbError(error)
  }
  return NextResponse.json({ ...data, data: normalizeEventData(data.data) }, { status: 201 })
}

/** 更新草稿。body: { id, expectedUpdatedAt, title?, data?, status? }
 *  expectedUpdatedAt：讀取時拿到的 updated_at，對不上＝有人同時在改這筆（擋下，請重新載入）。
 *  status 只能 draft↔coordinating、未發布→cancelled；發布走發布 API。 */
export async function PATCH(request: NextRequest) {
  const g = await guard()
  if (g.error) return g.error

  const body = await request.json().catch(() => ({}))
  const id = typeof body?.id === 'string' ? body.id : ''
  if (!id) return NextResponse.json({ error: '缺少異動 id' }, { status: 400 })

  const { data: cur, error: ce } = await supabaseAdmin.from('schedule_event').select('id, status, data, updated_at').eq('id', id).maybeSingle()
  if (ce) return dbError(ce)
  if (!cur) return NextResponse.json({ error: '找不到這筆異動' }, { status: 404 })
  const from = cur.status as ScheduleEventStatus
  if (from === 'published' || from === 'cancelled') {
    return NextResponse.json({ error: `這筆異動${from === 'published' ? '已發布' : '已取消'}，不能再修改` }, { status: 400 })
  }
  if (typeof body.expectedUpdatedAt === 'string' && !sameInstant(cur.updated_at, body.expectedUpdatedAt)) {
    return NextResponse.json({ error: '這筆異動在你編輯期間被別人改過了，請重新載入', conflict: true, currentAt: cur.updated_at }, { status: 409 })
  }

  const patch: Record<string, unknown> = {}
  if (body.title !== undefined) {
    const t = typeof body.title === 'string' ? body.title.trim().slice(0, 60) : ''
    if (!t) return NextResponse.json({ error: '異動名稱不能空白' }, { status: 400 })
    patch.title = t
  }
  const prev = normalizeEventData(cur.data)
  const data = body.data !== undefined ? normalizeEventData(body.data) : prev
  if (body.data !== undefined) {
    // 只有發布 API 會寫的欄位一律沿用資料庫的值：發布中途失敗時已建好的待聘帳號 id（重試要沿用）、發布結果、超鐘點紀錄
    const made = new Map(prev.substitutes.filter(s => s.createdId).map(s => [s.ref, s.createdId!]))
    data.substitutes = data.substitutes.map(s => {
      const { createdId: _ignored, ...rest } = s
      return made.has(s.ref) ? { ...rest, createdId: made.get(s.ref)! } : rest
    })
    data.publish = prev.publish
    data.overtime = prev.overtime
    patch.data = data
  }
  if (body.status !== undefined) {
    const to = body.status as ScheduleEventStatus
    if (!STATUSES.includes(to)) return NextResponse.json({ error: '無效的狀態' }, { status: 400 })
    if (to === 'published') return NextResponse.json({ error: '發布請用「協調完畢，發布」' }, { status: 400 })
    if (!canTransition(from, to)) return NextResponse.json({ error: `不能從「${from}」改成「${to}」` }, { status: 400 })
    if (to === 'coordinating' && !data.chosen) return NextResponse.json({ error: '還沒選方案，不能進入協調' }, { status: 400 })
    patch.status = to
  }
  if (!Object.keys(patch).length) return NextResponse.json({ error: '沒有要更新的欄位' }, { status: 400 })
  patch.updated_at = new Date().toISOString()

  // 條件更新：只在 updated_at 還是剛剛讀到的那一刻才寫，避免讀與寫之間被別人搶先
  const { data: upd, error } = await supabaseAdmin.from('schedule_event').update(patch as never)
    .eq('id', id).eq('updated_at', cur.updated_at).select(LIST_COLS).maybeSingle()
  if (error) return dbError(error)
  if (!upd) return NextResponse.json({ error: '這筆異動在你編輯期間被別人改過了，請重新載入', conflict: true }, { status: 409 })
  return NextResponse.json({ ...upd, data: normalizeEventData(upd.data) })
}
