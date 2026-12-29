import { getAuthUser } from '@/lib/supabase/auth-user'
import { createClient } from '@/lib/supabase/server'
import { getAdminClient } from '@/lib/supabase/admin'
import { redirect } from 'next/navigation'
import { normalizeScheduleConfig, bandOf, classLabel, SCHEDULE_DAYS, withCurrentNames } from '@/lib/scheduling'
import { homeroomBreakdown, normalizeConfig, adoptedReduction, type TeacherAllocation } from '@/lib/allocation'
import ScheduleFillClient from './ScheduleFillClient'

export const dynamic = 'force-dynamic'

/** 班級課表上的固定格（科任課／鎖課），導師不可動。 */
export interface FixedCell {
  subject: string
  teacherName?: string
  kind: 'subject' | 'lock'
  biweekly?: 'odd' | 'even'
}

export default async function ScheduleFillPage() {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) redirect('/login')
  const admin = getAdminClient()

  const { data: settingsRows } = await admin.from('settings').select('value').eq('key', 'preference_year')
  const year = Number(settingsRows?.[0]?.value ?? 115)

  const [{ data: schRow }, { data: planRow }, { data: allocRow }, { data: cfgRow }] = await Promise.all([
    admin.from('schedule_config').select('config').eq('year', year).maybeSingle(),
    admin.from('schedule_plan').select('plan').eq('year', year).maybeSingle(),
    admin.from('allocation').select('data').eq('teacher_id', user.id).eq('year', year).maybeSingle(),
    admin.from('allocation_config').select('config').eq('year', year).maybeSingle(),
  ])
  const config = normalizeScheduleConfig(schRow?.config)
  const plan = (planRow?.plan ?? null) as {
    status?: string
    fillOpen?: boolean
    placed?: { classKey: string; subject: string; teacherName: string; day: number; period: number; size: number; parity: string }[]
  } | null

  // 我是哪一班的導師？
  const classKey = Object.entries(config.classTeacher).find(([, tid]) => tid === user.id)?.[0] ?? null

  const notReady = (msg: string) => (
    <div className="max-w-2xl">
      <h2 className="page-title mb-2">排課選填</h2>
      <div className="card text-sm text-zinc-500 py-8 text-center">{msg}</div>
    </div>
  )
  if (!classKey) return notReady('此功能供班級導師填排自己的課務。您目前未被指定為任何班級的導師（如有疑問請洽教務處）。')
  if (!plan || (plan.status !== 'published' && plan.status !== 'final')) {
    return notReady('導師排課尚未發布。待課務組完成科任課表並發布後，即可在此填排自己的課務。')
  }

  const [g, i] = classKey.split('-').map(Number)
  const grid = config.bands[bandOf(g)]
  const teachable: string[] = []
  for (const d of SCHEDULE_DAYS) for (let p = 1; p <= grid.periodsPerDay; p++) {
    if (grid.teachable[`${d}-${p}`]) teachable.push(`${d}-${p}`)
  }

  // 固定格：科任課＋鎖課。
  // 單雙週課只固定「顯示格」（單週＝起始節、雙週＝次節）；區塊的另一格＝配對格，
  // 開放導師填課（隔週上整塊兩節、扣一節籤，週型與視藝互補）。
  const fixed: Record<string, FixedCell> = {}
  const pairCells: Record<string, 'odd' | 'even'> = {}   // slot → 導師課的週型
  const { data: profs } = await admin.from('profiles').select('id, name').neq('status', 'inactive')
  const nameOf = Object.fromEntries((profs ?? []).map(p => [p.id, p.name ?? '']))
  for (const p of withCurrentNames(plan.placed as never, nameOf) as typeof plan.placed & object[]) {
    if (p.classKey !== classKey) continue
    const bi = p.parity === 'odd' || p.parity === 'even' ? p.parity as 'odd' | 'even' : undefined
    if (bi && p.size === 2) {
      const disp = bi === 'odd' ? p.period : p.period + 1
      const other = bi === 'odd' ? p.period + 1 : p.period
      fixed[`${p.day}-${disp}`] = { subject: p.subject, teacherName: p.teacherName, kind: 'subject', biweekly: bi }
      pairCells[`${p.day}-${other}`] = bi === 'odd' ? 'even' : 'odd'
      continue
    }
    fixed[`${p.day}-${p.period}`] = { subject: p.subject, teacherName: p.teacherName, kind: 'subject', biweekly: bi }
    if (p.size === 2) fixed[`${p.day}-${p.period + 1}`] = { subject: p.subject, teacherName: p.teacherName, kind: 'subject', biweekly: bi }
  }
  const lockTypeMap = Object.fromEntries(config.lockTypes.map(t => [t.id, t]))
  for (const [slot, tid] of Object.entries(config.lockCells[classKey] ?? {})) {
    const t = lockTypeMap[tid]
    fixed[slot] = { subject: t?.subject || t?.label || '鎖課', kind: 'lock' }
  }

  // 我要填的配課節數（依本班年級的採用情境；各年級可不同）
  const allocConfig = normalizeConfig(cfgRow?.config)
  const breakdown: Record<string, number> = { ...homeroomBreakdown(allocRow?.data as TeacherAllocation | null, adoptedReduction(allocConfig.grades[g])) }
  // 只留該年級有開的科目。導師跨年段調動後，配課裡會殘留原年段的科目——例如四年級
  // 導師還留著一年級的「生活 3」。引擎與統計頁早就有這道過濾，排課選填漏了，結果那位
  // 導師要填的節數比班上可填的格數多 3，怎麼填都填不滿、也就送不出。
  {
    const offered = new Set(allocConfig.grades[g].subjects.map(x => x.name))
    for (const k of Object.keys(breakdown)) if (!offered.has(k)) delete breakdown[k]
  }
  // 鎖課已經把配課的某些節數排定了（種子班的國語數學、五年級游泳＝班級活動、
  // 種子班的自主學習）。不扣掉的話導師會被要求再填一次，班上根本沒有那麼多留白，
  // 而且填出來會變成雙倍節數。扣的依據是鎖課的「科目」——與 byHomeroom 無關：
  // byHomeroom 講的是「這節是不是導師本人在上」（游泳是外出上課，所以是否），
  // 但那 2 節仍然佔用班級活動的配課。兩件事不能共用同一個判斷。
  const lockedBySubject: Record<string, { n: number; labels: Set<string> }> = {}
  for (const tid2 of Object.values(config.lockCells[classKey] ?? {})) {
    const t = lockTypeMap[tid2]
    const subj = t?.subject
    if (!subj || (breakdown[subj] ?? 0) <= 0) continue
    breakdown[subj] -= 1
    const e = (lockedBySubject[subj] ??= { n: 0, labels: new Set() })
    e.n++; e.labels.add(t.label || subj)
  }
  for (const [s2, n] of Object.entries(breakdown)) if (n <= 0) delete breakdown[s2]
  const lockedNote = Object.entries(lockedBySubject)
    .map(([subject, e]) => ({ subject, n: e.n, by: Array.from(e.labels).join('、') }))


  const { data: hrRow } = await admin
    .from('schedule_homeroom').select('cells, confirmed_at')
    .eq('year', year).eq('class_key', classKey).maybeSingle()

  // 課務組收回填課期間把科任課搬到導師已填的格子，那一格就被蓋掉了。
  // 不挑出來的話：畫面上只看得到科任課（導師填的那筆看不見），節數卻還在算，
  // 導師會看到「✓ 全部配課已填入」，實際上少排一節，而且永遠不會發現。
  const hrCells = (hrRow?.cells ?? {}) as Record<string, string>
  const stale = Object.entries(hrCells)
    .filter(([slot]) => fixed[slot] || !teachable.includes(slot))
    .map(([slot, subject]) => ({ slot, subject, tookBy: fixed[slot]?.subject ?? '不可排課時段' }))

  return (
    <ScheduleFillClient
      year={year}
      classLabel={classLabel(g, i)}
      periodsPerDay={grid.periodsPerDay}
      teachable={teachable}
      fixed={fixed}
      pairCells={pairCells}
      breakdown={breakdown}
      lockedNote={lockedNote}
      initialCells={hrCells}
      staleCells={stale}
      confirmedAt={hrRow?.confirmed_at ?? null}
      finalized={plan.status === 'final' || plan.fillOpen === false}
      lockMessage={plan.status === 'final' ? '全校課表已發布，排課選填唯讀；如需調整請洽教務處。' : plan.fillOpen === false ? '課務組已收回填課權限（正在進行調課），目前唯讀；重新開放後即可繼續填。' : undefined}
    />
  )
}
