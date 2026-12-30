import 'server-only'
import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { requirePerms, hasPerms, type AdminAccess } from '@/lib/staff-server'
import { isDateStr, OT_DAY_ZH } from '@/lib/overtime'
import { overCapWarning } from '@/lib/overtime-server'
import { analyzeEventOvertime } from '@/lib/schedule-event-server'
import { normalizeEventData, planOtApply } from '@/lib/schedule-event'
import { nativeMovesOf } from '@/lib/schedule-event-publish'
import type { PlacedResult } from '@/lib/schedule-engine'

export const maxDuration = 60   // 分析要讀兩份版本＋全部超鐘點時段；套用要逐筆切段

/** 人員異動發布後的超鐘點調整（設計文件 ④-1）。
 *  GET  ?id=        用版本 v1／v2 重新比對，列出對不上的時段（視窗關掉之後可以再打開）
 *  POST { id, cutoff, items: [{ slotId, next: { weekday, period, class_name, domain } | null }] }
 *       切兩段不原地改：舊時段在分界日結束，新時段從隔天起（過去那幾週的簽到表、清冊不會變）。
 *       next＝null：舊時段結束、不補（請假者）。
 *  POST { id, skip: true }  先略過，之後到超鐘點頁自己處理（記一筆）。 */

const day = (w: number, p: number) => `週${OT_DAY_ZH[w]}第${p}節`

async function loadContext(id: string, access: AdminAccess) {
  const { data: ev } = await supabaseAdmin.from('schedule_event')
    .select('id, year, status, data, published_at, version_before_id, version_after_id').eq('id', id).maybeSingle()
  if (!ev) return { error: '找不到這筆異動' }
  if (ev.status !== 'published') return { error: '這筆異動還沒發布' }
  if (!ev.version_before_id || !ev.version_after_id) return { error: '找不到這筆異動發布前後的版本，沒辦法比對（請到超鐘點頁手動處理）' }
  const { data: vers } = await supabaseAdmin.from('schedule_plan_version').select('id, plan').in('id', [ev.version_before_id, ev.version_after_id])
  const v1 = vers?.find(v => v.id === ev.version_before_id)?.plan as { placed?: PlacedResult[]; homeroom?: Record<string, Record<string, string>> } | undefined
  const v2 = vers?.find(v => v.id === ev.version_after_id)?.plan as typeof v1
  if (!v1?.placed || !v2?.placed) return { error: '發布前後的版本被刪掉了，沒辦法比對（請到超鐘點頁手動處理）' }
  const data = normalizeEventData(ev.data)
  const ctx = await analyzeEventOvertime({
    year: ev.year, access, leaveIds: data.people.filter(p => p.role === 'leave').map(p => p.teacherId),
    oldPlaced: v1.placed, oldHr: v1.homeroom ?? {}, newPlaced: v2.placed, newHr: v2.homeroom ?? {},
    // 待聘代課發布時建了帳號：配班寫的是帳號 id
    nativeMoves: nativeMovesOf(data.reassignments, ref => data.substitutes.find(s => s.ref === ref)?.createdId ?? ref),
  })
  const publishDay = ev.published_at ? new Date(ev.published_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }) : ctx.today
  return { ev, data, ctx, publishDay }
}

export async function GET(request: NextRequest) {
  const auth = await requirePerms(['schedule-config', 'schedule-wizard', 'overtime'])
  if ('error' in auth) return auth.error
  const id = request.nextUrl.searchParams.get('id') ?? ''
  if (!id) return NextResponse.json({ error: '缺少異動 id' }, { status: 400 })
  const r = await loadContext(id, auth.access)
  if ('error' in r) return NextResponse.json({ error: r.error }, { status: 400 })
  return NextResponse.json({
    overtime: r.ctx, cutoff: r.publishDay, done: r.data.overtime,
    canEdit: auth.access.role === 'superadmin' || auth.access.perms.has('overtime'),
  })
}

export async function POST(request: NextRequest) {
  const auth = await requirePerms(['schedule-config', 'schedule-wizard', 'overtime'])
  if ('error' in auth) return auth.error
  const body = await request.json().catch(() => ({}))
  const id = typeof body?.id === 'string' ? body.id : ''
  if (!id) return NextResponse.json({ error: '缺少異動 id' }, { status: 400 })

  const record = async (ev: { id: string; data: unknown }, info: { skipped: boolean; log: string[] }) => {
    const data = normalizeEventData(ev.data)
    await supabaseAdmin.from('schedule_event').update({
      data: { ...data, overtime: { at: new Date().toISOString(), ...info } } as never, updated_at: new Date().toISOString(),
    }).eq('id', ev.id)
  }

  if (body.skip === true) {
    const { data: ev } = await supabaseAdmin.from('schedule_event').select('id, status, data').eq('id', id).maybeSingle()
    if (!ev || ev.status !== 'published') return NextResponse.json({ error: '這筆異動還沒發布' }, { status: 400 })
    await record(ev, { skipped: true, log: ['先略過，到超鐘點頁自己處理'] })
    return NextResponse.json({ ok: true })
  }

  // 改超鐘點時段要有超鐘點的權限（和超鐘點頁一樣）
  if (!(await hasPerms(auth.access.userId, ['overtime']))) {
    return NextResponse.json({ error: '你沒有「超鐘點」的權限：請按「先略過」，請負責超鐘點的人到超鐘點頁調整' }, { status: 403 })
  }
  const cutoff = String(body.cutoff ?? '')
  if (!isDateStr(cutoff)) return NextResponse.json({ error: '分界日格式錯誤' }, { status: 400 })
  const r = await loadContext(id, auth.access)
  if ('error' in r) return NextResponse.json({ error: r.error }, { status: 400 })
  const decisions = (Array.isArray(body.items) ? body.items : []).map((x: { slotId?: unknown; next?: { weekday?: unknown; period?: unknown } | null }) => ({
    slotId: String(x?.slotId ?? ''),
    next: x?.next ? { weekday: Number(x.next.weekday), period: Number(x.next.period) } : null,
  }))
  const { steps: plans, blocked, problems } = planOtApply(r.ctx, cutoff, decisions)
  if (problems.length) return NextResponse.json({ error: problems.join('；'), problems }, { status: 409 })

  // 寫入：舊時段先收尾，再加新時段
  const log: string[] = []
  const errs: string[] = []
  for (const p of plans) {
    const what = `${p.it.planName}｜${p.it.name} ${day(p.it.weekday, p.it.period)} ${p.it.class_name}${p.it.domain}`
    const { error } = p.notStarted
      ? await supabaseAdmin.from('overtime_slots').delete().eq('id', p.it.slotId)
      : await supabaseAdmin.from('overtime_slots').update({ start_date: p.oldRange![0], end_date: p.oldRange![1] }).eq('id', p.it.slotId)
    if (error) { errs.push(`${what}：${error.message}`); continue }
    if (!p.next) { log.push(`${what} → ${p.notStarted ? '刪除（還沒開始）' : `${cutoff} 結束`}，不補`); continue }
    const { error: e2 } = await supabaseAdmin.from('overtime_slots').insert({
      teacher_row_id: p.it.rowId, weekday: p.next.weekday, period: p.next.period, class_name: p.next.class_name, domain: p.next.domain,
      start_date: p.notStarted ? p.it.start_date : p.newRange![0], end_date: p.notStarted ? p.it.end_date : p.newRange![1],
    })
    if (e2) errs.push(`${what} 新時段沒加進去：${e2.message}（舊時段已經結束，請到超鐘點頁補）`)
    else log.push(`${what} → ${p.notStarted ? '' : `${p.newRange![0]} 起`}改成 ${day(p.next.weekday, p.next.period)} ${p.next.class_name}${p.next.domain}`)
  }
  for (const b of blocked) log.push(`${b.planName}｜${b.name}：別人建的計畫，沒有改（請建立者處理）`)

  // 每週 6 節是軟上限：照樣寫，提醒就好
  const warnings: string[] = []
  const rows = Array.from(new Map(plans.map(p => [p.it.rowId, p.it])).values())
  for (const it of rows) {
    const { data: same } = await supabaseAdmin.from('overtime_teachers').select('id, plan_id')
      .match(it.teacherId ? { teacher_id: it.teacherId } : { name: it.name })
    const ids = (same ?? []).map(x => x.id)
    if (!ids.length) continue
    const [{ data: ss }, { data: ps }] = await Promise.all([
      supabaseAdmin.from('overtime_slots').select('teacher_row_id, start_date, end_date').in('teacher_row_id', ids),
      supabaseAdmin.from('overtime_plans').select('id, start_date, end_date').in('id', Array.from(new Set((same ?? []).map(x => x.plan_id)))),
    ])
    const planOfRow = new Map((same ?? []).map(x => [x.id, (ps ?? []).find(p => p.id === x.plan_id)]))
    const effs = (ss ?? []).flatMap(s => { const p = planOfRow.get(s.teacher_row_id); return p ? [[s.start_date ?? p.start_date, s.end_date ?? p.end_date] as [string, string]] : [] })
    const w = overCapWarning({ name: it.name, category: it.category }, effs)
    if (w) warnings.push(w)
  }

  await record(r.ev, { skipped: false, log: [...log, ...errs.map(e => `⚠ ${e}`), ...warnings.map(w => `⚠ ${w}`)] })
  return NextResponse.json({ ok: errs.length === 0, log, errors: errs, warnings })
}
