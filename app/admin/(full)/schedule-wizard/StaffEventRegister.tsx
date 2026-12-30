'use client'

import { useMemo, useState } from 'react'
import { baseForTeacher, type AllocationConfig } from '@/lib/allocation'
import type { PlacedResult } from '@/lib/schedule-engine'
import { newTmpRef, isTmpRef, substituteLabel, isNativeLessonId, type ScheduleEventData, type EventPerson, type EventPersonRole, type EventReassign } from '@/lib/schedule-event'
import { WeekGrid, TeacherSearch, push, fmtH, lessonWhen, slotsOf, slotZh, groupKey, parityClash, redLessonIds, type Group, type CellView, type Tone } from './staff-event-ui'

/* ────────────────────────────────────────────────────────────────────────────
   ① 登記異動：照課務組實際的做法排。
   A 誰請假、誰接職務（職務只做紀錄）
   B 把這幾位老師的課表攤開，每一節都要有處理方法，五種：
     自己上／自己上，但要調課／代課上／代課上，但要調課／再請另一位代課上（請假者的課沒有自己上，改成交給接職務的人）。
     誰上是「某班某科」一起動；「但要調課」只動點的那一節，照那個人的課表和不排課時段，第 ② 步調課候選幫它換時間。
     撞課（同一節兩堂、落在不排課時段）標紅，課務組點紅格處理；紅格都處理完才能下一步。
     只有選了「但要調課」的課會進第 ② 步調課候選。
     本土語（原班）也可以點、可以交給別人上，但時間是鎖課固定的，沒有「但要調課」：撞到別的課就調另一堂。
   C 交給代課的課自動組成「代課的課表」。代課通常是排完才去找的人：有帳號就先選，沒有就用待聘，發布時才建帳號。
   課只在這幾個人之間交，不交給第三位校內老師（學校沒有多的超鐘點可以給）。
   ──────────────────────────────────────────────────────────────────────────── */

export interface RegisterProps {
  data: ScheduleEventData
  upd: (fn: (d: ScheduleEventData) => ScheduleEventData) => void
  editable: boolean
  title: string
  onTitle: (t: string) => void
  groupsByTeacher: Map<string, Group[]>
  groupByKey: Map<string, Group>
  /** 換人後（還沒調課）的課表 */
  evPlaced: PlacedResult[]
  nameOf: (ref: string) => string
  roles: Record<string, { work: string; base: number | null }>
  works: string[]
  allocConfig: AllocationConfig
  allTeachers: { id: string; name: string }[]
  teacherNames: Record<string, string>
  hourlyTeacherIds: string[]
  /** 聘任別是代理的帳號：C 選「已經有帳號的代課」只列代理／鐘點（課不交給第三位校內老師） */
  substituteTeacherIds: string[]
  /** 這位老師課表上的灰格（本土語、不排課） */
  contextCells: (tid: string) => Record<string, CellView[]>
  /** 這位老師不能排的格（不排課＋本土語） */
  blockedSlots: (tid: string) => Set<string>
  hoursBefore: (tid: string) => number
  hoursAfter: (tid: string) => number
  problems: string[]
  canNext: boolean
  busy: boolean
  onNext: () => void
  nextLabel: string
}

const TMP_OPTION = '__tmp__'

export default function StaffEventRegister(p: RegisterProps) {
  const { data, upd, editable, groupsByTeacher, groupByKey, evPlaced, nameOf, roles, allocConfig } = p
  const [sel, setSel] = useState<{ key: string; lessonId: string } | null>(null)   // 點選中的那一節（和它的某班某科）

  const leaves = data.people.filter(x => x.role === 'leave')
  const keepers = data.people.filter(x => x.role !== 'leave')   // 接職務的人（舊資料的「其他」也當這一類）
  const subs = data.substitutes
  const isBucket = (ref: string) => subs.some(s => s.ref === ref)
  const subName = (ref: string) => isTmpRef(ref) ? `${substituteLabel(subs, ref)}（待聘）` : nameOf(ref)
  const whoOf = (ref: string) => isBucket(ref) ? subName(ref) : nameOf(ref)
  const destOf = (g: Group) => data.reassignments.find(r => groupKey(r.classKey, r.subject, r.fromTeacherId) === g.key)?.toRef ?? null
  const inEvent = new Set([...data.people.map(x => x.teacherId), ...subs.map(s => s.ref)])
  const moving = new Set(data.moveLessons)
  const evById = useMemo(() => new Map(evPlaced.map(l => [l.id, l])), [evPlaced])
  const groupOfLesson = useMemo(() => {
    const m = new Map<string, Group>()
    groupByKey.forEach(g => g.lessons.forEach(l => m.set(l.id, g)))
    return m
  }, [groupByKey])
  const ownIds = (tid: string) => new Set((groupsByTeacher.get(tid) ?? []).flatMap(g => g.lessons.map(l => l.id)))

  /** 沒有代課就先開一位（待聘）；回傳第一位代課的 ref。 */
  function ensureBucket(d: ScheduleEventData): [ScheduleEventData, string] {
    if (d.substitutes.length) return [d, d.substitutes[0].ref]
    const ref = newTmpRef()
    return [{ ...d, substitutes: [...d.substitutes, { ref, name: '', employmentType: 'substitute' }] }, ref]
  }
  /** 改了某班某科給誰上，那幾節原本選的「調課」一起取消（撞課情況變了，重新看紅格）。 */
  const dropMoves = (d: ScheduleEventData, gs: Group[]): ScheduleEventData => {
    const ids = new Set(gs.flatMap(g => g.lessons.map(l => l.id)))
    return d.moveLessons.some(id => ids.has(id)) ? { ...d, moveLessons: d.moveLessons.filter(id => !ids.has(id)) } : d
  }
  const assign = (d: ScheduleEventData, gs: Group[], to: string | null): ScheduleEventData => {
    const keys = new Set(gs.map(g => g.key))
    const rest = d.reassignments.filter(x => !keys.has(groupKey(x.classKey, x.subject, x.fromTeacherId)))
    const add = to ? gs.map(g => ({ classKey: g.classKey, subject: g.subject, fromTeacherId: g.teacherId, toRef: to })) : []
    return dropMoves({ ...d, reassignments: [...rest, ...add] }, gs)
  }

  const workOf = (tid: string) => roles[tid]?.work ?? ''
  /** 接職務的人接誰的職務：選過、而且那個人還在這次異動裡就用它，否則第一位請假者。 */
  const replacesOf = (x: EventPerson, people: EventPerson[] = data.people): string | undefined => {
    if (x.replaces && x.replaces !== x.teacherId && people.some(y => y.teacherId === x.replaces)) return x.replaces
    return people.find(y => y.role === 'leave' && y.teacherId !== x.teacherId)?.teacherId
  }
  /** 職務異動紀錄照人自動產生：原職務＝系統裡的職務；接職務的人的新職務＝他接的那個人的職務（科任接科任、導師接導師）；
   *  請假者記請假原因（沒填＝請假）。系統沒有職務資料時才用手填的。 */
  function withRc(d: ScheduleEventData): ScheduleEventData {
    const roleChanges = d.people.map(x => {
      const old = d.roleChanges.find(r => r.teacherId === x.teacherId)
      const fromWork = workOf(x.teacherId) || old?.fromWork || ''
      if (x.role === 'leave') return { teacherId: x.teacherId, fromWork, toWork: old?.toWork || '請假', startDate: old?.startDate ?? '' }
      const rep = replacesOf(x, d.people)
      return { teacherId: x.teacherId, fromWork, toWork: (rep ? workOf(rep) : '') || old?.toWork || '', startDate: old?.startDate ?? '' }
    }).filter(r => r.toWork)
    return { ...d, roleChanges }
  }
  const rcView = useMemo(() => withRc(data).roleChanges,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [data.people, data.roleChanges, roles])
  const rcOf = (tid: string) => rcView.find(r => r.teacherId === tid)

  function addPerson(id: string, role: EventPersonRole) {
    upd(d => {
      let next: ScheduleEventData = { ...d, people: [...d.people, { teacherId: id, role }] }
      const gs = groupsByTeacher.get(id) ?? []
      if (role === 'leave' && gs.length) {
        // 請假者的課預設交給代課；要交給接職務的人，再點那門課改
        const [n2, ref] = ensureBucket(next)
        const have = new Set(n2.reassignments.map(r => groupKey(r.classKey, r.subject, r.fromTeacherId)))
        const add: EventReassign[] = gs.filter(g => !have.has(g.key)).map(g => ({ classKey: g.classKey, subject: g.subject, fromTeacherId: id, toRef: ref }))
        next = { ...n2, reassignments: [...n2.reassignments, ...add] }
      }
      return withRc(next)
    })
  }
  function removePerson(id: string) {
    upd(d => {
      const leaveIds = new Set(d.people.filter(x => x.role === 'leave' && x.teacherId !== id).map(x => x.teacherId))
      let next: ScheduleEventData = { ...d, people: d.people.filter(x => x.teacherId !== id), roleChanges: d.roleChanges.filter(r => r.teacherId !== id) }
      const rest = next.reassignments.filter(r => r.fromTeacherId !== id && r.toRef !== id)
      // 交給這個人的課：請假者的退回給代課，其他人的退回自己上
      const back = d.reassignments.filter(r => r.toRef === id && leaveIds.has(r.fromTeacherId))
      next = { ...next, reassignments: rest }
      if (back.length) {
        const [n2, ref] = ensureBucket(next)
        next = { ...n2, reassignments: [...n2.reassignments, ...back.map(r => ({ ...r, toRef: ref }))] }
      }
      // 這個人的課、交給這個人的課：調課一起取消
      const touched = Array.from(groupByKey.values()).filter(g => g.teacherId === id || d.reassignments.some(r => r.toRef === id && groupKey(r.classKey, r.subject, r.fromTeacherId) === g.key))
      return withRc(dropMoves(next, touched))
    })
    if (sel && sel.key.endsWith(`|${id}`)) setSel(null)
  }
  const setDest = (g: Group, to: string | null) => upd(d => assign(d, [g], to))
  const giveOut = (g: Group, bucket?: string) => upd(d => { const [n2, first] = ensureBucket(d); return assign(n2, [g], bucket ?? first) })
  const toNewBucket = (g: Group) => upd(d => {
    const ref = newTmpRef()
    return assign({ ...d, substitutes: [...d.substitutes, { ref, name: '', employmentType: 'substitute' }] }, [g], ref)
  })
  /** 「某某上，但要調課」：這門課交給 to 上（null＝自己上；''＝第一位代課，沒有就先開一位），再把點的那一節交給調課候選換時間。 */
  const setMove = (g: Group, lessonId: string, to: string | null) => upd(d => {
    let next: ScheduleEventData
    if (to === '') { const [n2, ref] = ensureBucket(d); next = assign(n2, [g], ref) } else next = assign(d, [g], to)
    return { ...next, moveLessons: [...next.moveLessons.filter(x => x !== lessonId), lessonId] }
  })
  function bindBucket(ref: string, choice: string) {
    upd(d => {
      const cur = d.substitutes.find(x => x.ref === ref)
      if (!cur) return d
      const nr = choice === TMP_OPTION ? newTmpRef() : choice
      const entry = choice === TMP_OPTION
        ? { ref: nr, name: '', employmentType: cur.employmentType }
        : { ref: nr, name: p.teacherNames[nr] ?? '', employmentType: p.hourlyTeacherIds.includes(nr) ? 'hourly' as const : 'substitute' as const }
      return {
        ...d,
        substitutes: d.substitutes.map(x => x.ref === ref ? entry : x),
        reassignments: d.reassignments.map(r => r.toRef === ref ? { ...r, toRef: nr } : r),
      }
    })
  }
  function removeBucket(ref: string) {
    upd(d => {
      const others = d.substitutes.filter(x => x.ref !== ref)
      const to = others[0]?.ref
      return {
        ...d, substitutes: others,
        reassignments: to ? d.reassignments.map(r => r.toRef === ref ? { ...r, toRef: to } : r) : d.reassignments.filter(r => r.toRef !== ref),
      }
    })
  }
  const setRc = (tid: string, patch: Partial<{ toWork: string; startDate: string }>) => upd(d => {
    const base = withRc(d)
    const cur = base.roleChanges.find(r => r.teacherId === tid) ?? { teacherId: tid, fromWork: workOf(tid), toWork: '', startDate: '' }
    return { ...base, roleChanges: [...base.roleChanges.filter(r => r.teacherId !== tid), { ...cur, ...patch }] }
  })
  const setReplaces = (tid: string, rep: string) => upd(d => withRc({ ...d, people: d.people.map(x => x.teacherId === tid ? { ...x, replaces: rep } : x) }))

  /** 這個人換人後課表上的紅格（選了調課的課不算）。 */
  const redCache = new Map<string, Set<string>>()
  const redOf = (tid: string) => {
    let s = redCache.get(tid)
    if (!s) { s = redLessonIds(evPlaced, tid, p.blockedSlots(tid), ownIds(tid), moving); redCache.set(tid, s) }
    return s
  }
  /** 紅格的原因：同一節還有哪幾堂、或是落在哪個不排課時段。 */
  function whyRed(l: PlacedResult): string[] {
    const tid = l.teacherId, out: string[] = []
    const blocked = p.blockedSlots(tid), ctx = p.contextCells(tid), own = ownIds(tid)
    for (const s of slotsOf(l)) {
      if (!own.has(l.id) && blocked.has(s)) {
        const c = ctx[s]?.find(x => x.tone === 'native' || x.tone === 'blocked')
        out.push(c?.tone === 'native' ? `${slotZh(s)}${whoOf(tid)}有本土語課（${c.text}）` : `${slotZh(s)}是${whoOf(tid)}的不排課時段${c?.sub ? `（${c.sub}）` : ''}`)
        continue
      }
      const os = evPlaced.filter(x => x.id !== l.id && !moving.has(x.id) && (x.teacherId === tid || x.coTeacherId === tid) && slotsOf(x).includes(s) && parityClash(x.parity, l.parity))
      if (os.length) out.push(`${slotZh(s)}${whoOf(tid)}同時有 ${[l, ...os].map(x => `${x.classLabel}${x.subject}`).join('、')}`)
    }
    return Array.from(new Set(out))
  }

  const lessonSub = (l: PlacedResult, extra?: string) =>
    [extra, l.coTeacherName ? `協同 ${l.coTeacherName}` : '', l.parity === 'odd' ? '單週' : l.parity === 'even' ? '雙週' : ''].filter(Boolean).join('・') || undefined
  const cellOf = (l: PlacedResult, g: Group, tone: Tone, extra?: string): CellView => {
    const ev = evById.get(l.id) ?? l
    const red = !moving.has(l.id) && redOf(ev.teacherId).has(l.id)
    return {
      text: `${l.classLabel}${l.subject}`,
      // 調課的課寫清楚還是誰上（例：姿君交給代課的英語選了調課＝代課上、換時間，不是姿君上）
      sub: lessonSub(l, moving.has(l.id) ? `調課・${ev.teacherId === g.teacherId && !isBucket(ev.teacherId) ? '自己' : whoOf(ev.teacherId)}上` : extra),
      tone: moving.has(l.id) ? 'moved' : red ? 'conflict' : tone,
      onClick: () => setSel({ key: g.key, lessonId: l.id }), selected: sel?.lessonId === l.id,
    }
  }

  /** B 的課表：這個人原本的課（標上交給誰）＋別人交給他的課。 */
  function personCells(tid: string, isLeave: boolean): Record<string, CellView[]> {
    const m: Record<string, CellView[]> = {}
    for (const [s, cs] of Object.entries(p.contextCells(tid))) for (const c of cs) push(m, s, c)
    for (const g of groupsByTeacher.get(tid) ?? []) {
      const dest = destOf(g)
      let tone: Tone = 'normal', extra: string | undefined
      if (!dest) { tone = isLeave ? 'pending' : 'normal'; extra = isLeave ? '還沒指定' : undefined }
      else if (isBucket(dest)) { tone = 'out'; extra = `→${subName(dest)}` }
      else { tone = 'received'; extra = `→${nameOf(dest)}` }
      for (const l of g.lessons) for (const s of slotsOf(l)) push(m, s, cellOf(l, g, tone, extra))
    }
    for (const r of data.reassignments.filter(x => x.toRef === tid)) {
      const g = groupByKey.get(groupKey(r.classKey, r.subject, r.fromTeacherId)); if (!g) continue
      for (const l of g.lessons) for (const s of slotsOf(l)) push(m, s, cellOf(l, g, 'received', `←${nameOf(r.fromTeacherId)}`))
    }
    return m
  }
  /** C 的課表：代課換人後的課（有帳號的連他原本的課一起看）。 */
  function bucketCells(ref: string): { cells: Record<string, CellView[]>; clashes: string[] } {
    const m: Record<string, CellView[]> = {}
    if (!isTmpRef(ref)) for (const [s, cs] of Object.entries(p.contextCells(ref))) for (const c of cs) push(m, s, c)
    const bad = redOf(ref)
    const bySlot = new Map<string, string[]>()
    for (const l of evPlaced) {
      if (l.teacherId !== ref && l.coTeacherId !== ref) continue
      if (moving.has(l.id)) continue   // 選了調課的課時間還沒定，不畫在代課的課表上（第 ② 步調課候選才決定搬到哪）
      const g = groupOfLesson.get(l.id)
      const from = g && g.teacherId !== ref ? g.teacherId : null
      for (const s of slotsOf(l)) {
        if (g && from) push(m, s, cellOf(l, g, 'received', `←${nameOf(from)}`))
        else push(m, s, { text: `${l.classLabel}${l.subject}`, sub: lessonSub(l, '原本的課'), tone: bad.has(l.id) ? 'conflict' : 'normal' })
        if (bad.has(l.id)) bySlot.set(s, [...(bySlot.get(s) ?? []), `${l.classLabel}${l.subject}`])
      }
    }
    const clashes = Array.from(bySlot.entries()).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([s, ls]) => `${slotZh(s)}：${Array.from(new Set(ls)).join('、')}`)
    return { cells: m, clashes }
  }
  /** C 的摘要：科目 → 年級 → 節數（拿去找代課用）。 */
  function bucketSummary(ref: string): string {
    const by = new Map<string, Map<number, number>>()
    for (const r of data.reassignments.filter(x => x.toRef === ref)) {
      const g = groupByKey.get(groupKey(r.classKey, r.subject, r.fromTeacherId)); if (!g) continue
      const grade = Number(g.classKey.split('-')[0])
      const m = by.get(g.subject) ?? new Map<number, number>()
      m.set(grade, (m.get(grade) ?? 0) + g.hours); by.set(g.subject, m)
    }
    return Array.from(by.entries()).map(([subj, m]) =>
      `${subj} ${Array.from(m.entries()).sort((a, b) => a[0] - b[0]).map(([gr, h]) => `${gr}年 ${fmtH(h)} 節`).join('、')}`).join('；')
  }

  const selGroup = sel ? groupByKey.get(sel.key) ?? null : null
  const selLesson = sel && selGroup ? selGroup.lessons.find(l => l.id === sel.lessonId) ?? null : null
  const selOwner = selGroup ? data.people.find(x => x.teacherId === selGroup.teacherId) ?? null : null
  const pickable = p.allTeachers.filter(t => !inEvent.has(t.id))
  const pickOptions = pickable.map(t => ({ id: t.id, name: t.name, hint: workOf(t.id) }))
  const subAccounts = pickable.filter(t => p.substituteTeacherIds.includes(t.id) || p.hourlyTeacherIds.includes(t.id))
  const baseOf = (tid: string) => {
    const rc = rcOf(tid)
    return rc?.toWork ? baseForTeacher(allocConfig, rc.toWork, null) : roles[tid]?.base ?? null
  }

  return (
    <div className="space-y-4">
      <div className="card flex items-center gap-2 max-w-3xl">
        <span className="text-sm font-medium shrink-0">異動名稱</span>
        <input value={p.title} onChange={e => p.onTitle(e.target.value)} disabled={!editable} className="input text-sm py-1" maxLength={60} />
      </div>

      {/* ── A 誰請假、誰接職務 ── */}
      <div className="card space-y-3 max-w-5xl">
        <div className="text-sm font-medium">A. 誰請假、誰接職務 <span className="text-xs font-normal text-zinc-500">職務由系統帶入：接職務的人就接請假老師的職務（科任接科任、導師接導師）。只做紀錄，不改輪動資料；起日之後「輪動分數按在職時間」會用到</span></div>
        <datalist id="staff-event-works">{p.works.map(w => <option key={w} value={w} />)}</datalist>
        {([['leave', '請假的老師'], ['successor', '接職務的老師']] as const).map(([role, label]) => {
          const list = role === 'leave' ? leaves : keepers
          return (
            <div key={role} className="space-y-1">
              <div className="text-xs font-medium text-zinc-600">{label}</div>
              {list.map(x => {
                const rc = rcOf(x.teacherId)
                const work = workOf(x.teacherId)
                const dateCell = (
                  <>
                    <span className="text-zinc-500">起日</span>
                    <input type="date" value={rc?.startDate ?? ''} disabled={!editable} onChange={e => setRc(x.teacherId, { startDate: e.target.value })} className="input text-xs py-0.5 w-36" />
                    {!rc?.startDate && <span className="text-zinc-400">（空白＝發布日）</span>}
                  </>
                )
                const workText = <span className={work ? 'text-zinc-600' : 'text-zinc-400'}>{work || '（系統沒有職務資料）'}</span>
                if (role === 'leave') return (
                  <div key={x.teacherId} className="flex items-center gap-2 text-xs flex-wrap">
                    <span className="w-20 text-zinc-800 font-medium">{nameOf(x.teacherId)}</span>
                    {workText}
                    <span className="text-zinc-400">・</span>
                    <span className="text-zinc-500">請假原因</span>
                    <input value={rc?.toWork === '請假' ? '' : rc?.toWork ?? ''} disabled={!editable} onChange={e => setRc(x.teacherId, { toWork: e.target.value || '請假' })} placeholder="例：產假（可不填）" className="input text-xs py-0.5 w-36" />
                    {dateCell}
                    {editable && <button onClick={() => removePerson(x.teacherId)} className="ml-auto text-zinc-400 hover:text-red-600" title="移出這次異動">✕</button>}
                  </div>
                )
                const rep = replacesOf(x)
                const cands = data.people.filter(y => y.teacherId !== x.teacherId)   // 請假者，或鏈上另一位接職務的人
                const newWork = rep ? workOf(rep) : ''
                const base = rc?.toWork ? baseForTeacher(allocConfig, rc.toWork, null) : null
                return (
                  <div key={x.teacherId} className="flex items-center gap-2 text-xs flex-wrap">
                    <span className="w-20 text-zinc-800 font-medium">{nameOf(x.teacherId)}</span>
                    {workText}
                    <span className="text-zinc-400">→ 接</span>
                    {editable && (cands.length > 1 || (cands.length === 1 && !rep))
                      ? <select value={rep ?? ''} onChange={e => { if (e.target.value) setReplaces(x.teacherId, e.target.value) }} className="input text-xs py-0.5 w-28">
                          {!rep && <option value="">（選）</option>}
                          {cands.map(y => <option key={y.teacherId} value={y.teacherId}>{nameOf(y.teacherId)}</option>)}
                        </select>
                      : <span className="text-zinc-800">{rep ? nameOf(rep) : '（先加入請假的老師）'}</span>}
                    <span className="text-zinc-400">的職務：</span>
                    {rep && !newWork
                      ? <input value={rc?.toWork ?? ''} disabled={!editable} onChange={e => setRc(x.teacherId, { toWork: e.target.value })} list="staff-event-works" placeholder="系統沒有資料，請填" className="input text-xs py-0.5 w-32" />
                      : <span className="font-medium text-zinc-800">{newWork || '—'}</span>}
                    {dateCell}
                    {base !== null && <span className="text-zinc-400">新職務基本 {base} 節</span>}
                    {editable && <button onClick={() => removePerson(x.teacherId)} className="ml-auto text-zinc-400 hover:text-red-600" title="移出這次異動">✕</button>}
                  </div>
                )
              })}
              {editable && (
                <TeacherSearch options={pickOptions} placeholder={`＋ 加入${label}（打字搜尋姓名或職務）`} onPick={id => addPerson(id, role)} />
              )}
            </div>
          )
        })}
      </div>

      {/* ── B 攤開課表 ── */}
      {data.people.length > 0 && (
        <div className="card space-y-3">
          <div className="text-sm font-medium">B. 攤開課表分課 <span className="text-xs font-normal text-zinc-500">點課表上的課，選這一節誰上：自己上、代課上、再請另一位代課上；自己上、代課上都可以加「但要調課」（換時間）。請假者的課預設交給代課；接職務的人沒點的課就是自己上。撞課標紅，紅格都處理完才能下一步。</span></div>
          <div className="flex flex-wrap gap-3 items-start">
            {[...leaves, ...keepers].map(x => {
              const isLeave = x.role === 'leave'
              const before = p.hoursBefore(x.teacherId), after = p.hoursAfter(x.teacherId)
              const pending = isLeave ? (groupsByTeacher.get(x.teacherId) ?? []).filter(g => !destOf(g)).length : 0
              const base = isLeave ? null : baseOf(x.teacherId)
              const diff = base !== null ? after - base : 0
              const rc = rcOf(x.teacherId)
              return (
                <WeekGrid key={x.teacherId} wide
                  title={<>{nameOf(x.teacherId)} <span className="px-1 rounded-sm border border-zinc-200 bg-zinc-50 text-zinc-500 font-normal">{isLeave ? '請假' : rc?.toWork ? `接職務：${rc.toWork}` : '接職務'}</span></>}
                  sub={isLeave
                    ? <>課表 {fmtH(before)} 節 → {fmtH(after)} 節{pending > 0 && <span className="text-red-600 ml-1">還有 {pending} 門沒指定</span>}</>
                    : <>留 <b className="text-zinc-700">{fmtH(after)}</b> 節{base !== null && <>／應授 {base}</>}{diff > 0 && <span className="text-amber-700 ml-1">多 {fmtH(diff)} 節（超鐘點）</span>}{diff < 0 && <span className="text-amber-700 ml-1">少 {fmtH(-diff)} 節</span>}</>}
                  cells={personCells(x.teacherId, isLeave)} />
              )
            })}
          </div>

          {/* 點選中的那一節：選怎麼處理（自己上／交給代課／調課） */}
          {selGroup && selLesson && selOwner && (() => {
            const g = selGroup, l = selLesson
            const native = isNativeLessonId(l.id)   // 本土語：時間固定，只能換人
            const dest = destOf(g), mv = moving.has(l.id)
            const teacherNow = evById.get(l.id)?.teacherId ?? g.teacherId
            const why = mv ? [] : whyRed(evById.get(l.id) ?? l)
            const btn = (on: boolean) => `btn text-xs py-0.5 ${on ? 'btn-primary' : 'btn-secondary'}`
            const same = (groupsByTeacher.get(g.teacherId) ?? []).filter(x => x.subject === g.subject)
            const to0 = subs[0]?.ref
            const batchDone = Boolean(to0) && same.every(x => destOf(x) === to0 && !x.lessons.some(y => moving.has(y.id)))
            return (
              <div className="border border-zinc-300 rounded-sm bg-zinc-50 p-2 text-xs space-y-1.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium text-zinc-800">{g.classLabel} {g.subject} {lessonWhen(l)}</span>
                  <span className="text-zinc-500">同班同科 {fmtH(g.hours)} 節：{g.lessons.map(lessonWhen).join('、')}{g.co.length ? `・協同 ${g.co.join('、')}（換人後外師不變）` : ''}</span>
                  <span className="text-zinc-400">原本：{nameOf(g.teacherId)}</span>
                  <button onClick={() => setSel(null)} className="ml-auto text-zinc-400 hover:text-zinc-700">✕</button>
                </div>
                {why.map((t, i) => <div key={i} className="text-red-700">✗ 撞課：{t}</div>)}
                {editable && (() => {
                  // 五種：自己上／自己上，但要調課／代課上／代課上，但要調課／再請另一位代課上（請假者的課沒有「自己上」，改成交給接職務的人）
                  const whos: { key: string; to: string | null; label: string }[] = []
                  if (selOwner.role !== 'leave') whos.push({ key: 'self', to: null, label: '自己' })
                  for (const k of keepers.filter(k => k.teacherId !== g.teacherId)) whos.push({ key: k.teacherId, to: k.teacherId, label: nameOf(k.teacherId) })
                  if (!subs.length) whos.push({ key: 'sub', to: '', label: '代課' })
                  else for (const s of subs) whos.push({ key: s.ref, to: s.ref, label: isTmpRef(s.ref) ? substituteLabel(subs, s.ref) : nameOf(s.ref) })
                  return (
                    <div className="flex items-center gap-x-3 gap-y-1.5 flex-wrap">
                      {whos.map(w => {
                        const cur = w.to === null ? !dest : w.to !== '' && dest === w.to
                        return (
                          <span key={w.key} className="inline-flex gap-1">
                            <button onClick={() => w.to === '' ? giveOut(g) : setDest(g, w.to)} className={btn(cur && !mv)}>{w.label}上</button>
                            {!native && <button onClick={() => setMove(g, l.id, w.to)} className={btn(cur && mv)}>{w.label}上，但要調課</button>}
                          </span>
                        )
                      })}
                      <button onClick={() => toNewBucket(g)} className={btn(false)}>再請另一位代課上</button>
                      {same.length >= 2 && (
                        <button onClick={() => upd(d => { const [n2, ref] = ensureBucket(d); return assign(n2, same, ref) })} disabled={batchDone}
                          className="btn btn-secondary text-xs py-0.5 ml-2 disabled:opacity-40">
                          {nameOf(g.teacherId)}的{g.subject} {same.length} 班全部交給{to0 ? ` ${subName(to0)}` : '代課'}
                        </button>
                      )}
                    </div>
                  )
                })()}
                <div className="text-zinc-500">
                  {native
                    ? why.length
                      ? <>本土語的時間是鎖課固定的，不能調課：請點同一節的另一堂課，選「…上，但要調課」把那一堂換走；或把這班本土語改給別人上。</>
                      : <>本土語的時間是鎖課固定的，不能調課，只能換人上（同班 {g.lessons.length} 節一起動）；撞到別的課時，調另一堂。</>
                    : mv
                    ? <>{whoOf(teacherNow)}上，但要調課：② 調課候選照 {whoOf(teacherNow)} 的課表和不排課時段，幫這一節找別的時間，並列出要協調的老師。</>
                    : why.length
                      ? <>這一節撞課，要處理才能下一步：改成別人上、再請另一位代課上，或選「…上，但要調課」。</>
                      : <>誰上：同班同科 {g.lessons.length} 節一起動。「但要調課」：只動這一節的時間。</>}
                </div>
              </div>
            )
          })()}
          <p className="text-[11px] text-zinc-400">白底＝自己上；黃底＝交給接職務的人（或接來的）；虛線＝交給代課；<span className="text-red-600">紅框＝撞課（同一節兩堂，或落在不排課時段），點它處理</span>；<span className="text-sky-700">藍框＝「但要調課」：照格子上寫的人上，② 調課候選換時間</span>；灰＝不排課（語別本土語場次也是灰的）。原班本土語可以點、可以換人，但時間不能動。</p>
        </div>
      )}

      {/* ── C 要找代課的課 ── */}
      {(subs.length > 0 || data.reassignments.length > 0) && (
        <div className="card space-y-3">
          <div className="text-sm font-medium">C. 要找代課的課 <span className="text-xs font-normal text-zinc-500">B 交給代課的課自動排在這裡，就是要去找的代課的課表。還沒找到人就用「待聘」，發布時才建帳號，之後到白名單填 email 轉正。</span></div>
          {subs.length === 0 && <p className="text-xs text-zinc-400">還沒有交給代課的課。</p>}
          <div className="flex flex-wrap gap-4 items-start">
            {subs.map(s => {
              const { cells, clashes } = bucketCells(s.ref)
              const recvH = data.reassignments.filter(r => r.toRef === s.ref).reduce((t, r) => t + (groupByKey.get(groupKey(r.classKey, r.subject, r.fromTeacherId))?.hours ?? 0), 0)
              const summary = bucketSummary(s.ref)
              return (
                <div key={s.ref} className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-xs flex-wrap">
                    <span className="font-medium text-zinc-800">{isTmpRef(s.ref) ? substituteLabel(subs, s.ref) : nameOf(s.ref)}</span>
                    <select value={isTmpRef(s.ref) ? TMP_OPTION : s.ref} disabled={!editable} onChange={e => bindBucket(s.ref, e.target.value)} className="input text-xs py-0.5 w-44">
                      <option value={TMP_OPTION}>待聘（發布時建帳號）</option>
                      {!isTmpRef(s.ref) && <option value={s.ref}>{nameOf(s.ref)}</option>}
                      {subAccounts.map(t => <option key={t.id} value={t.id}>{t.name}（{p.hourlyTeacherIds.includes(t.id) ? '鐘點' : '代理'}）</option>)}
                    </select>
                    {isTmpRef(s.ref) && <>
                      <input value={s.name} disabled={!editable} onChange={e => upd(d => ({ ...d, substitutes: d.substitutes.map(x => x.ref === s.ref ? { ...x, name: e.target.value } : x) }))}
                        placeholder="名字（可空白）" className="input text-xs py-0.5 w-32" maxLength={40} />
                      <select value={s.employmentType} disabled={!editable} onChange={e => upd(d => ({ ...d, substitutes: d.substitutes.map(x => x.ref === s.ref ? { ...x, employmentType: e.target.value === 'hourly' ? 'hourly' : 'substitute' } : x) }))}
                        className="input text-xs py-0.5 w-20">
                        <option value="substitute">代理</option>
                        <option value="hourly">鐘點</option>
                      </select>
                    </>}
                    {editable && (subs.length > 1 || recvH === 0) && <button onClick={() => removeBucket(s.ref)} className="text-zinc-400 hover:text-red-600" title={subs.length > 1 ? '拿掉這位，他的課併給另一位代課' : '拿掉'}>✕</button>}
                  </div>
                  <div className="text-xs text-zinc-600">{recvH > 0 ? <>接 <b>{fmtH(recvH)}</b> 節：{summary}{(() => { const mv = evPlaced.filter(l => moving.has(l.id) && l.teacherId === s.ref); return mv.length > 0 && <span className="text-zinc-400">（{mv.map(l => `${l.classLabel}${l.subject}`).join('、')} 選了調課，時間第 ② 步調課候選決定，課表上先不畫）</span> })()}</> : <span className="text-zinc-400">還沒有課（沒有課的待聘代課不會建帳號）</span>}</div>
                  <WeekGrid wide title={subName(s.ref)} sub={isTmpRef(s.ref) ? undefined : `原本 ${fmtH(p.hoursBefore(s.ref))} 節`} cells={cells} />
                  {clashes.length > 0 && (
                    <div className="text-xs text-red-700 space-y-0.5 max-w-[540px]">
                      {clashes.map((c, i) => <div key={i}>✗ {c}</div>)}
                      <div className="text-zinc-500">同一節只能上一堂：點紅色的格子，改成再找一位代課或調課。</div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
          {editable && subs.length > 0 && (
            <button onClick={() => upd(d => ({ ...d, substitutes: [...d.substitutes, { ref: newTmpRef(), name: '', employmentType: 'substitute' }] }))} className="btn btn-secondary text-xs py-0.5">
              ＋ 再找一位代課（拆開找：到 B 點課，選交給哪一位）
            </button>
          )}
        </div>
      )}

      <div className="flex items-center gap-2">
        {p.problems.length > 0 && <div className="text-xs text-red-600 space-y-0.5">{p.problems.map((x, i) => <div key={i}>・{x}</div>)}</div>}
        <button onClick={p.onNext} disabled={!p.canNext || p.busy} className="btn btn-primary text-sm ml-auto">{p.nextLabel}</button>
      </div>
    </div>
  )
}
