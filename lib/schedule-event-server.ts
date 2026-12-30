import 'server-only'
import { supabaseAdmin } from './supabase/admin'
import { normalizeScheduleConfig, subjectClassKey } from './scheduling'
import { normalizeConfig as normalizeAllocConfig } from './allocation'
import { makeCourseBuilder, type TeacherCourse } from './overtime-courses'
import { buildSkipSet, type OtHoliday, type OtSkipDate } from './overtime'
import { canManagePlanRow } from './overtime-server'
import type { AdminAccess } from './staff-server'
import type { PlacedResult } from './schedule-engine'
import { todayTW, type OtAffected, type OtContext } from './schedule-event'

/** 人員異動發布後的超鐘點檢查（設計文件 ④-1）。
 *
 *  超鐘點計畫登記的是當時的「星期 × 節次 × 班級 × 科目」，課表變了它不會跟著變。
 *  這裡用發布前、發布後兩份課表各組一次每位老師的週課務，逐格比對：
 *  老師在某個星期節次的課變了（換人、搬走、搬來別的），登記在那一格的超鐘點時段就是「對不上」的。
 *  只看真的變了的格——原本就對不上的舊資料不是這次異動造成的，不在這裡處理。
 *
 *  只回傳還沒結束的計畫裡的時段；要不要切段、切在哪天由前端的分界日決定。 */
export async function analyzeEventOvertime(opts: {
  year: number
  access: AdminAccess | null
  leaveIds: string[]
  oldPlaced: PlacedResult[]
  oldHr: Record<string, Record<string, string>>
  newPlaced: PlacedResult[]
  newHr: Record<string, Record<string, string>>
  /** 這次異動的本土語（原班）換人：發布前的週課務用原本的老師、發布後用新的（不管設定已經寫進去了沒） */
  nativeMoves?: { classKey: string; fromTeacherId: string; toTeacherId: string }[]
}): Promise<OtContext> {
  const today = todayTW()
  const [{ data: schRow }, { data: allocCfgRow }, { data: allocRows }, { data: holidays }, { data: skips }] = await Promise.all([
    supabaseAdmin.from('schedule_config').select('config').eq('year', opts.year).maybeSingle(),
    supabaseAdmin.from('allocation_config').select('config').eq('year', opts.year).maybeSingle(),
    supabaseAdmin.from('allocation').select('teacher_id, data').eq('year', opts.year),
    supabaseAdmin.from('holidays').select('date, name, is_holiday'),
    supabaseAdmin.from('overtime_skip_dates').select('id, date, name'),
  ])
  const cfg = normalizeScheduleConfig(schRow?.config)
  const withNative = (side: 'from' | 'to') => {
    if (!opts.nativeMoves?.length) return cfg
    const sct = { ...cfg.subjectClassTeacher }
    for (const m of opts.nativeMoves) {
      const [g, i] = m.classKey.split('-').map(Number)
      sct[subjectClassKey(g, i, '本土語')] = side === 'from' ? m.fromTeacherId : m.toTeacherId
    }
    return { ...cfg, subjectClassTeacher: sct }
  }
  const builder = (config: typeof cfg) => makeCourseBuilder({ config, allocConfig: normalizeAllocConfig(allocCfgRow?.config), allocRows: allocRows ?? [] })
  const before = builder(withNative('from'))(opts.oldPlaced, opts.oldHr)
  const after = builder(withNative('to'))(opts.newPlaced, opts.newHr)
  const at = (list: TeacherCourse[] | undefined) => new Map((list ?? []).map(c => [`${c.weekday}-${c.period}`, `${c.class_name}｜${c.domain}`]))

  // 哪些老師的哪幾格變了
  const changed = new Map<string, Set<string>>()
  for (const tid of Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))) {
    const a = at(before[tid]), b = at(after[tid])
    const cells = new Set<string>()
    for (const k of Array.from(new Set([...Array.from(a.keys()), ...Array.from(b.keys())]))) if (a.get(k) !== b.get(k)) cells.add(k)
    if (cells.size) changed.set(tid, cells)
  }
  const skipDates = Array.from(buildSkipSet((holidays ?? []) as OtHoliday[], (skips ?? []) as OtSkipDate[])).sort()
  if (!changed.size) return { items: [], skipDates, today }

  // 清冊列：系統帳號比 teacher_id；手動列（teacher_id 空）比姓名
  const ids = Array.from(changed.keys()).filter(x => !x.startsWith('tmp:'))
  const { data: profs } = ids.length ? await supabaseAdmin.from('profiles').select('id, name').in('id', ids) : { data: [] }
  const idByName = new Map((profs ?? []).filter(p => p.name).map(p => [p.name as string, p.id]))
  const [{ data: byId }, { data: byName }] = await Promise.all([
    ids.length ? supabaseAdmin.from('overtime_teachers').select('id, plan_id, teacher_id, name, category').in('teacher_id', ids) : Promise.resolve({ data: [] }),
    idByName.size ? supabaseAdmin.from('overtime_teachers').select('id, plan_id, teacher_id, name, category').is('teacher_id', null).in('name', Array.from(idByName.keys())) : Promise.resolve({ data: [] }),
  ])
  const rows = [...(byId ?? []), ...(byName ?? [])] as { id: string; plan_id: string; teacher_id: string | null; name: string; category: string }[]
  if (!rows.length) return { items: [], skipDates, today }
  const planIds = Array.from(new Set(rows.map(r => r.plan_id)))
  const [{ data: plans }, { data: slots }] = await Promise.all([
    supabaseAdmin.from('overtime_plans').select('id, name, start_date, end_date, created_by').in('id', planIds),
    supabaseAdmin.from('overtime_slots').select('id, teacher_row_id, weekday, period, class_name, domain, start_date, end_date').in('teacher_row_id', rows.map(r => r.id)),
  ])
  const planOf = new Map((plans ?? []).map(p => [p.id, p]))
  const rowOf = new Map(rows.map(r => [r.id, r]))
  const personOf = (r: { teacher_id: string | null; name: string }) => r.teacher_id ?? idByName.get(r.name) ?? ''
  const leave = new Set(opts.leaveIds)

  // 同一人（跨計畫）所有時段＋生效區間：挑新節次時要避開
  const busyBy = new Map<string, OtAffected['busy']>()
  for (const s of slots ?? []) {
    const r = rowOf.get(s.teacher_row_id), p = r && planOf.get(r.plan_id)
    if (!r || !p) continue
    const who = personOf(r)
    ;(busyBy.get(who) ?? busyBy.set(who, []).get(who)!).push({
      slotId: s.id, weekday: s.weekday, period: s.period, eff: [s.start_date ?? p.start_date, s.end_date ?? p.end_date],
    })
  }

  const items: OtAffected[] = []
  for (const s of slots ?? []) {
    const r = rowOf.get(s.teacher_row_id), p = r && planOf.get(r.plan_id)
    if (!r || !p) continue
    const who = personOf(r)
    if (!changed.get(who)?.has(`${s.weekday}-${s.period}`)) continue
    const effEnd = s.end_date ?? p.end_date
    if (effEnd < today) continue   // 已經結束的時段不用管
    items.push({
      slotId: s.id, rowId: r.id,
      planId: p.id, planName: p.name, planStart: p.start_date, planEnd: p.end_date,
      canManage: opts.access ? canManagePlanRow(opts.access, p.created_by ?? null) : false,
      teacherId: r.teacher_id, name: r.name, category: r.category, isLeave: leave.has(who),
      weekday: s.weekday, period: s.period, class_name: s.class_name, domain: s.domain,
      start_date: s.start_date, end_date: s.end_date,
      newCourse: (() => { const c = (after[who] ?? []).find(x => x.weekday === s.weekday && x.period === s.period); return c ? `${c.class_name} ${c.domain}` : '' })(),
      candidates: (after[who] ?? []).map(c => ({ weekday: c.weekday, period: c.period, class_name: c.class_name, domain: c.domain })),
      busy: busyBy.get(who) ?? [],
    })
  }
  items.sort((a, b) => a.planName.localeCompare(b.planName) || a.name.localeCompare(b.name) || a.weekday - b.weekday || a.period - b.period)
  return { items, skipDates, today }
}
