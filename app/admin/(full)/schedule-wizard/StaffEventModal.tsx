'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { SCHEDULE_DAYS, DAY_LABEL, DEFAULT_PERIODS, OFF_CATEGORY_LABEL, type ScheduleConfig } from '@/lib/scheduling'
import { baseForTeacher, type AllocationConfig } from '@/lib/allocation'
import {
  assembleEngineInput, EventRepair,
  type AssembleArgs, type PlacedResult, type RepairConflict, type RepairOption, type RepairSearchResult, type RepairReassign,
} from '@/lib/schedule-engine'
import {
  normalizeEventData, emptyEventData, newTmpRef, isTmpRef, EVENT_STATUS_LABEL, ACTIVE_EVENT_STATUSES,
  type ScheduleEventData, type ScheduleEventStatus, type EventPersonRole, type EventReassign,
} from '@/lib/schedule-event'
import type { HomeroomRow } from './OverviewAdjust'
import type { RepairRequest } from './event-repair.worker'
import { PublishFlow, OvertimePanel, type Published } from './StaffEventPublish'
import type { OtContext } from '@/lib/schedule-event'

/* ────────────────────────────────────────────────────────────────────────────
   人員異動調課（發布後）：① 登記異動 → ② 撞課清單 → ③ 候選方案 → ④ 協調與發布。
   規格：docs/人員異動調課功能設計計畫.md。原則：硬規則與權重「必須」級不碰、只動分數，
   多個方案給課務組去協調。協調期間全校照舊看正式課表（不收回），草稿只存在 schedule_event。
   ──────────────────────────────────────────────────────────────────────────── */

interface EventRow {
  id: string; year: number; title: string; status: ScheduleEventStatus; data: ScheduleEventData
  base_generated_at: string | null; created_at: string; updated_at: string; published_at: string | null; created_by: string | null
  version_before_id?: string | null; version_after_id?: string | null
}
export interface StaffEventPreset { classKey: string; subject: string; toTeacherId: string }
type NativeCell = { slot: string; main: string; sub: string }

interface Props {
  open: boolean
  onClose: () => void
  onPublished?: () => void   // 這次打開視窗期間發布過：關閉時要重新載入整頁（課表換了）
  year: number
  placed: PlacedResult[]                 // 正式課表
  planGeneratedAt: string | null
  homeroomRows: HomeroomRow[]
  config: ScheduleConfig
  assembleArgs: Omit<AssembleArgs, 'teacherNames' | 'hourlyTeacherIds' | 'substituteTeacherIds' | 'extraTeacherIds'>
  teacherNames: Record<string, string>
  hourlyTeacherIds: string[]
  substituteTeacherIds: string[]
  roles: Record<string, { work: string; base: number | null }>   // 本學年度職務（輪動資料）
  works: string[]                                                  // 職務名稱清單（輸入建議）
  allocConfig: AllocationConfig
  nativeByTeacher: Map<string, NativeCell[]>
  preset?: StaffEventPreset | null
  onPresetConsumed?: () => void
}

const ROLE_LABEL: Record<EventPersonRole, string> = { leave: '請假', successor: '接替職務', other: '其他' }
const PERIODS = Array.from({ length: DEFAULT_PERIODS }, (_, i) => i + 1)
const DAY_ZH = ['', '一', '二', '三', '四', '五']
const slotZh = (s: string) => { const [d, p] = s.split('-'); return `週${DAY_ZH[Number(d)]}第${p}節` }
const slotsOf = (l: { day: number; period: number; size: number }) => l.size === 2 ? [`${l.day}-${l.period}`, `${l.day}-${l.period + 1}`] : [`${l.day}-${l.period}`]
const hoursOf = (l: { size: number; parity: string }) => l.size * (l.parity === 'weekly' ? 1 : 0.5)
const fmtH = (n: number) => (Math.round(n * 2) / 2).toString()
const lessonWhen = (l: { day: number; period: number; size: number; parity: string }) =>
  `週${DAY_ZH[l.day]}${l.size === 2 ? `${l.period}-${l.period + 1}` : l.period}${l.parity === 'odd' ? '（單週）' : l.parity === 'even' ? '（雙週）' : ''}`
const groupKey = (classKey: string, subject: string, teacherId: string) => `${classKey}|${subject}|${teacherId}`

/** 某班某科（某位老師上的）：去向表的一列。 */
interface Group { key: string; classKey: string; classLabel: string; subject: string; teacherId: string; lessons: PlacedResult[]; hours: number; co: string[] }

// ── 週課表小格 ──
type Tone = 'normal' | 'conflict' | 'received' | 'moved' | 'gone' | 'native' | 'blocked' | 'hr' | 'hrMoved' | 'lock'
interface CellView { text: string; sub?: string; tone: Tone }
const TONE: Record<Tone, string> = {
  normal: 'bg-white text-zinc-700 border-zinc-200',
  conflict: 'bg-red-50 text-red-700 border-red-500 ring-2 ring-red-400',
  received: 'bg-amber-50 text-amber-800 border-amber-300',
  moved: 'bg-sky-50 text-sky-800 border-sky-400 ring-2 ring-sky-300',
  gone: 'bg-zinc-50 text-zinc-400 border-dashed border-zinc-300 line-through',
  native: 'bg-zinc-100 text-zinc-500 border-zinc-200',
  blocked: 'bg-zinc-100 text-zinc-400 border-zinc-200',
  hr: 'bg-violet-50 text-violet-700 border-violet-200',
  hrMoved: 'bg-violet-100 text-violet-800 border-violet-400 ring-2 ring-violet-300',
  lock: 'bg-zinc-100 text-zinc-500 border-zinc-200',
}
function WeekGrid({ title, sub, cells }: { title: string; sub?: string; cells: Record<string, CellView[]> }) {
  return (
    <div className="bg-white border border-zinc-200 rounded-sm p-2 w-max">
      <div className="text-xs font-medium text-zinc-700 mb-1">{title}{sub && <span className="font-normal text-zinc-400 ml-1">{sub}</span>}</div>
      <table className="border-collapse text-[10px] leading-tight">
        <thead>
          <tr><th className="w-4" />{SCHEDULE_DAYS.map(d => <th key={d} className="font-normal text-zinc-400 px-0.5">{DAY_LABEL[d].slice(1)}</th>)}</tr>
        </thead>
        <tbody>
          {PERIODS.map(p => (
            <tr key={p}>
              <td className="text-zinc-400 pr-0.5 text-right">{p}</td>
              {SCHEDULE_DAYS.map(d => {
                const cs = cells[`${d}-${p}`] ?? []
                return (
                  <td key={d} className="p-px align-top">
                    <div className="w-[78px] min-h-[30px] flex flex-col gap-px">
                      {cs.length === 0 && <div className="flex-1 border border-zinc-100 rounded-sm" />}
                      {cs.map((c, i) => (
                        <div key={i} className={`border rounded-sm px-1 py-0.5 ${TONE[c.tone]}`} title={[c.text, c.sub].filter(Boolean).join('｜')}>
                          <div className="truncate">{c.text}</div>
                          {c.sub && <div className="truncate opacity-70">{c.sub}</div>}
                        </div>
                      ))}
                    </div>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
const push = (m: Record<string, CellView[]>, slot: string, c: CellView) => { (m[slot] ??= []).push(c) }

export default function StaffEventModal(props: Props) {
  const { open, onClose, year, placed, homeroomRows, config, teacherNames, roles, works, allocConfig, nativeByTeacher } = props
  const [list, setList] = useState<EventRow[] | null>(null)
  const [names, setNames] = useState<Record<string, string>>({})
  const [ev, setEv] = useState<EventRow | null>(null)
  const [title, setTitle] = useState('')
  const [data, setData] = useState<ScheduleEventData>(emptyEventData())
  const [dirty, setDirty] = useState(false)
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [migrationMissing, setMigrationMissing] = useState(false)
  const editable = ev?.status === 'draft'

  // ── 載入：同年度進行中的那一筆（最多一筆）直接打開；沒有就顯示建立表單＋歷史 ──
  async function loadList(): Promise<EventRow[] | null> {
    setErr('')
    const res = await fetch(`/api/admin/schedule-events?year=${year}`).catch(() => null)
    const d = await res?.json().catch(() => ({})) ?? {}
    if (!res?.ok) { setErr(d.error ?? '讀取人員異動失敗'); setMigrationMissing(Boolean(d.migrationMissing)); setList([]); return null }
    setList(d.events ?? []); setNames(d.names ?? {})
    return d.events ?? []
  }
  function openEvent(e: EventRow) {
    setEv(e); setTitle(e.title); setData(normalizeEventData(e.data)); setDirty(false)
    setStep(e.status === 'coordinating' || e.status === 'published' ? 4 : 1)
    setOt(null); setOtLog(null)
  }
  async function reloadEvent(id: string): Promise<EventRow | null> {
    const res = await fetch(`/api/admin/schedule-events?id=${id}`).catch(() => null)
    const d = await res?.json().catch(() => ({})) ?? {}
    if (!res?.ok) { setErr(d.error ?? '讀取異動失敗'); return null }
    openEvent(d as EventRow)
    return d as EventRow
  }
  // ── 發布後：超鐘點視窗 ──
  const [publishedNow, setPublishedNow] = useState(false)
  const [pubResult, setPubResult] = useState<Published | null>(null)
  const [ot, setOt] = useState<{ ctx: OtContext; cutoff: string } | null>(null)
  const [otLog, setOtLog] = useState<string[] | null>(null)
  const [otBusy, setOtBusy] = useState(false)
  async function openOvertime(id: string) {
    setOtBusy(true); setErr('')
    try {
      const res = await fetch(`/api/admin/schedule-events/overtime?id=${id}`)
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(d.error ?? '讀取超鐘點失敗'); return }
      setOt({ ctx: d.overtime as OtContext, cutoff: String(d.cutoff ?? '') })
    } finally { setOtBusy(false) }
  }
  useEffect(() => {
    if (!open) return
    let alive = true
    void (async () => {
      const evs = await loadList()
      if (!alive || !evs) return
      const active = evs.find(e => ACTIVE_EVENT_STATUSES.includes(e.status))
      if (active) openEvent(active)
      else { setEv(null); setData(emptyEventData()); setDirty(false); setStep(1) }
    })()
    setPublishedNow(false); setPubResult(null); setOt(null); setOtLog(null)
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, year])

  const upd = (fn: (d: ScheduleEventData) => ScheduleEventData) => { setData(d => fn(d)); setDirty(true) }

  async function createEvent() {
    if (!newTitle.trim()) { setErr('請填寫異動名稱（例：某某老師產假）'); return }
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/admin/schedule-events', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year, title: newTitle.trim() }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) {
        setErr(d.error ?? '建立失敗')
        if (d.activeId) { const evs = await loadList(); const a = evs?.find(x => x.id === d.activeId); if (a) openEvent(a) }
        return
      }
      setNewTitle('')
      openEvent(d as EventRow)
      void loadList()
    } finally { setBusy(false) }
  }

  /** 存草稿（可順便改狀態）。成功回傳新的那一筆。 */
  async function save(extra: { status?: ScheduleEventStatus; data?: ScheduleEventData } = {}): Promise<EventRow | null> {
    if (!ev) return null
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/admin/schedule-events', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: ev.id, expectedUpdatedAt: ev.updated_at, title: title.trim() || ev.title, data: extra.data ?? data, ...(extra.status ? { status: extra.status } : {}) }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(d.error ?? '儲存失敗'); return null }
      const row = d as EventRow
      setEv(row); setTitle(row.title); setData(normalizeEventData(row.data)); setDirty(false)
      return row
    } finally { setBusy(false) }
  }

  async function cancelEvent() {
    if (!ev || !confirm(`取消「${ev.title}」？\n\n正式課表完全不會動，這筆異動會留在歷史紀錄裡（已取消）。`)) return
    const row = await save({ status: 'cancelled' })
    if (row) { setEv(null); setData(emptyEventData()); void loadList() }
  }

  function close() {
    if (dirty && ev && editable && confirm('這筆異動有未儲存的變更，要先儲存嗎？\n\n按「確定」儲存後關閉；按「取消」直接關閉（變更捨棄）。')) {
      void save().then(() => onClose())
      return
    }
    workerRef.current?.terminate(); workerRef.current = null
    if (publishedNow && props.onPublished) { props.onPublished(); return }
    onClose()
  }

  // ── 換人用的名字與名單：待聘代課用暫時代號（發布時才建帳號） ──
  const subs = data.substitutes
  const subsKey = JSON.stringify(subs.map(s => [s.ref, s.name, s.employmentType]))
  const evNames = useMemo(() => ({
    ...teacherNames,
    ...Object.fromEntries(subs.filter(s => isTmpRef(s.ref)).map(s => [s.ref, `${s.name || '待聘代課'}（待聘）`])),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [teacherNames, subsKey])
  const nameOf = (ref: string) => evNames[ref] ?? '？'
  /** 給引擎的名字：方案文字是「英語（某某）」，待聘不再加括號，免得括號套兩層。 */
  const engineNames = useMemo(() => ({
    ...teacherNames,
    ...Object.fromEntries(subs.filter(s => isTmpRef(s.ref)).map(s => [s.ref, s.name.trim() || '待聘代課'])),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [teacherNames, subsKey])
  const tmpRefs = useMemo(() => subs.filter(s => isTmpRef(s.ref)).map(s => s.ref), [subs])

  /** 換人後的引擎輸入：接課的人（含原本沒有科任課的、待聘代課）都要算出不排課／本土語時段。 */
  const eventInput = useMemo(() => {
    if (!open) return null
    const hourly = [...props.hourlyTeacherIds, ...subs.filter(s => isTmpRef(s.ref) && s.employmentType === 'hourly').map(s => s.ref)]
    const substitute = [...props.substituteTeacherIds, ...subs.filter(s => isTmpRef(s.ref) && s.employmentType === 'substitute').map(s => s.ref)]
    return assembleEngineInput({
      ...props.assembleArgs, teacherNames: engineNames, hourlyTeacherIds: hourly, substituteTeacherIds: substitute,
      extraTeacherIds: [...Object.keys(teacherNames), ...subs.map(s => s.ref)],
    }).input
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, props.assembleArgs, engineNames, subsKey])

  // ── 某班某科分組（去向表的列） ──
  const groupsByTeacher = useMemo(() => {
    const m = new Map<string, Group[]>()
    const byKey = new Map<string, Group>()
    for (const l of placed) {
      const k = groupKey(l.classKey, l.subject, l.teacherId)
      let g = byKey.get(k)
      if (!g) {
        g = { key: k, classKey: l.classKey, classLabel: l.classLabel, subject: l.subject, teacherId: l.teacherId, lessons: [], hours: 0, co: [] }
        byKey.set(k, g); m.set(l.teacherId, [...(m.get(l.teacherId) ?? []), g])
      }
      g.lessons.push(l); g.hours += hoursOf(l)
      if (l.coTeacherName && !g.co.includes(l.coTeacherName)) g.co.push(l.coTeacherName)
    }
    for (const gs of Array.from(m.values())) gs.sort((a, b) => a.classKey.localeCompare(b.classKey, undefined, { numeric: true }) || a.subject.localeCompare(b.subject, 'zh-Hant'))
    return m
  }, [placed])
  const groupByKey = useMemo(() => { const m = new Map<string, Group>(); groupsByTeacher.forEach(gs => gs.forEach(g => m.set(g.key, g))); return m }, [groupsByTeacher])
  const reassignOf = (g: Group) => data.reassignments.find(r => groupKey(r.classKey, r.subject, r.fromTeacherId) === g.key)

  /** 換人後的課表（還沒調課）：撞課清單畫課表用。 */
  const evPlaced = useMemo(() => placed.map(l => {
    const r = data.reassignments.find(x => x.classKey === l.classKey && x.subject === l.subject && x.fromTeacherId === l.teacherId)
    return r ? { ...l, teacherId: r.toRef, teacherName: nameOf(r.toRef) } : l
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [placed, data.reassignments, evNames])

  const hoursBefore = (tid: string) => (groupsByTeacher.get(tid) ?? []).reduce((s, g) => s + g.hours, 0)
  const hoursAfter = (tid: string) => {
    let h = hoursBefore(tid)
    for (const r of data.reassignments) {
      const g = groupByKey.get(groupKey(r.classKey, r.subject, r.fromTeacherId)); if (!g) continue
      if (r.fromTeacherId === tid) h -= g.hours
      if (r.toRef === tid) h += g.hours
    }
    return h
  }

  /** ① 立刻標紅：給了某人，結果落在他的不排課／本土語時段；同格已有課（撞課）標黃，第 ② 步處理。 */
  function hitsFor(toRef: string, g: Group): { red: string[]; amber: string[] } {
    const red: string[] = [], amber: string[] = []
    if (!eventInput) return { red, amber }
    const blocked = new Set(eventInput.teacherBlocked[toRef] ?? [])
    const fixed = new Set(eventInput.teacherFixed[toRef] ?? [])
    for (const l of g.lessons) for (const s of slotsOf(l)) {
      if (fixed.has(s)) { red.push(`${slotZh(s)} ${nameOf(toRef)} 有本土語課`); continue }
      if (blocked.has(s)) {
        const po = config.personalOff.find(p => p.teacherId === toRef && p.mode !== 'on' && p.slots.includes(s))
        red.push(`${slotZh(s)} 是 ${nameOf(toRef)} 的不排課時段${po ? `（${po.note || OFF_CATEGORY_LABEL[po.category]}）` : ''}`)
        continue
      }
      const other = evPlaced.find(x => x.id !== l.id && (x.teacherId === toRef || x.coTeacherId === toRef) && slotsOf(x).includes(s)
        && !(x.parity !== 'weekly' && l.parity !== 'weekly' && x.parity !== l.parity))
      if (other) amber.push(`${slotZh(s)} ${nameOf(toRef)} 已有 ${other.classLabel}${other.subject}（撞課，第 ② 步處理）`)
    }
    return { red: Array.from(new Set(red)), amber: Array.from(new Set(amber)) }
  }

  // ── ① 的驗證：請假者的課都要有去向、去向要是這次異動裡的人 ──
  const validRefs = useMemo(() => new Set([...data.people.map(p => p.teacherId), ...subs.map(s => s.ref)]), [data.people, subs])
  const step1Problems = useMemo(() => {
    const out: string[] = []
    if (!data.people.some(p => p.role === 'leave')) out.push('還沒選請假的老師')
    for (const p of data.people.filter(x => x.role === 'leave')) {
      const miss = (groupsByTeacher.get(p.teacherId) ?? []).filter(g => !reassignOf(g))
      if (miss.length) out.push(`${nameOf(p.teacherId)} 還有 ${miss.length} 門課沒選去向：${miss.map(g => g.classLabel + g.subject).join('、')}`)
    }
    const leaving = new Set(data.people.filter(x => x.role === 'leave').map(x => x.teacherId))
    const ckLabel = (ck: string) => placed.find(l => l.classKey === ck)?.classLabel ?? ck
    for (const r of data.reassignments) {
      if (!validRefs.has(r.toRef)) out.push(`${ckLabel(r.classKey)}${r.subject} 的去向不在這次異動的名單裡`)
      else if (leaving.has(r.toRef)) out.push(`${ckLabel(r.classKey)}${r.subject} 交給了請假的 ${nameOf(r.toRef)}`)
    }
    if (subs.some(s => isTmpRef(s.ref) && !s.name.trim())) out.push('待聘代課要填名字（還沒找到人可以先填「待聘英語代課」）')
    if (!data.reassignments.length) out.push('還沒有任何換人')
    return out
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, groupsByTeacher, validRefs, evNames])

  // ── ② 撞課清單：換人套進正式課表 ──
  const hrCells = useMemo(() => Object.fromEntries(homeroomRows.map(r => [r.class_key, r.cells ?? {}])), [homeroomRows])
  const engineReassign = useMemo<RepairReassign[]>(() => data.reassignments
    .filter(r => validRefs.has(r.toRef))
    .map(r => ({ classKey: r.classKey, subject: r.subject, fromTeacherId: r.fromTeacherId, toTeacherId: r.toRef, toTeacherName: engineNames[r.toRef] ?? '？' })),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [data.reassignments, validRefs, engineNames])
  const repairKey = JSON.stringify([engineReassign, subsKey])
  const [repair, setRepair] = useState<{ key: string; conflicts: RepairConflict[]; heldIds: string[]; noMove: RepairOption | null; error?: string } | null>(null)
  const [repairBusy, setRepairBusy] = useState(false)
  useEffect(() => {
    if (!open || !eventInput || (step !== 2 && step !== 3) || repair?.key === repairKey || !engineReassign.length) return
    setRepairBusy(true)
    const t = setTimeout(() => {
      try {
        const r = new EventRepair({ input: eventInput, placed, hrCells, classTeacher: config.classTeacher, reassign: engineReassign, noCoordinate: tmpRefs })
        const ev0 = r.clean ? r.evaluate([]) : null
        setRepair({ key: repairKey, conflicts: r.conflicts, heldIds: r.heldLessonIds, noMove: ev0 && ev0.ok ? ev0.option : null })
      } catch (e) {
        setRepair({ key: repairKey, conflicts: [], heldIds: [], noMove: null, error: e instanceof Error ? e.message : String(e) })
      } finally { setRepairBusy(false) }
    }, 30)
    return () => clearTimeout(t)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, repairKey, eventInput])
  const conflictIds = useMemo(() => new Set((repair?.conflicts ?? []).flatMap(c => c.lessonIds)), [repair])

  // ── ③ 找方案（Web Worker） ──
  const workerRef = useRef<Worker | null>(null)
  useEffect(() => () => workerRef.current?.terminate(), [])
  const searchKey = JSON.stringify([repairKey, data.exclusions])
  const [search, setSearch] = useState<{ key: string; running: boolean; found: number; ms: number; result: RepairSearchResult | null; error?: string } | null>(null)
  const [pick, setPick] = useState<string | null>(null)
  function runSearch() {
    if (!eventInput) return
    workerRef.current?.terminate()
    const w = new Worker(new URL('./event-repair.worker.ts', import.meta.url))
    workerRef.current = w
    const key = searchKey
    setSearch({ key, running: true, found: 0, ms: 0, result: null }); setPick(null)
    w.onmessage = (e: MessageEvent<{ type: string; found?: number; elapsedMs?: number; result?: RepairSearchResult; error?: string }>) => {
      const m = e.data
      if (m.type === 'progress') setSearch(s => s && s.key === key ? { ...s, found: m.found ?? s.found, ms: m.elapsedMs ?? s.ms } : s)
      else {
        setSearch(s => s && s.key === key ? { ...s, running: false, result: m.result ?? null, error: m.error, ms: m.result?.elapsedMs ?? s.ms, found: m.result?.found ?? s.found } : s)
        if (m.result?.options[0]) setPick(m.result.options[0].key)
        w.terminate(); if (workerRef.current === w) workerRef.current = null
      }
    }
    const req: RepairRequest = { input: eventInput, placed, hrCells, classTeacher: config.classTeacher, reassign: engineReassign, noCoordinate: tmpRefs, exclusions: data.exclusions, timeMs: 20000, limit: 5 }
    w.postMessage(req)
  }
  function stopSearch() {
    workerRef.current?.terminate(); workerRef.current = null
    setSearch(s => s ? { ...s, running: false, error: '已停止（還沒找完）' } : s)
  }
  useEffect(() => {
    if (step === 3 && repair?.key === repairKey && repair.conflicts.length && search?.key !== searchKey) runSearch()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, repair, searchKey])

  /** 這個方案的完整列表（含「另一邊最好的」若不在前 5 名）。 */
  const optionList = useMemo(() => {
    const r = search?.result
    if (!r) return [] as { opt: RepairOption; extra: boolean }[]
    const out = r.options.map(opt => ({ opt, extra: false }))
    for (const sd of r.sides) if (sd.best && !out.some(x => x.opt.key === sd.best!.key)) out.push({ opt: sd.best, extra: true })
    return out
  }, [search])
  const picked = optionList.find(x => x.opt.key === pick)?.opt ?? null

  async function adopt(opt: RepairOption) {
    const chosen = { moves: opt.moves, hrMoves: opt.hrMoves, softDelta: opt.softDelta, coordinate: opt.coordinate.map(p => p.teacherId), desc: opt.lines.join('\n') }
    const row = await save({ status: 'coordinating', data: { ...data, chosen, checklist: {} } })
    if (row) setStep(4)
  }
  async function backToDraft() {
    if (!confirm('回到登記中，重新選方案？\n\n目前選的方案和協調勾選會清掉。')) return
    const row = await save({ status: 'draft', data: { ...data, chosen: null, checklist: {} } })
    if (row) setStep(3)
  }
  async function toggleCheck(tid: string) {
    const next = { ...data, checklist: { ...data.checklist, [tid]: !data.checklist[tid] } }
    setData(next)
    await save({ data: next })
  }

  // ── 預覽：方案套用前後的課表 ──
  const lessonById = useMemo(() => new Map(evPlaced.map(l => [l.id, l])), [evPlaced])
  function teacherCells(tid: string, list: PlacedResult[], opts: { highlight?: Map<string, Tone>; showBlocked?: boolean } = {}): Record<string, CellView[]> {
    const m: Record<string, CellView[]> = {}
    for (const l of list) {
      if (l.teacherId !== tid && l.coTeacherId !== tid) continue
      const tone = opts.highlight?.get(l.id) ?? 'normal'
      const sub = l.coTeacherId ? (l.teacherId === tid ? `協同 ${l.coTeacherName ?? ''}` : `協同（${l.teacherName}）`) : l.parity === 'odd' ? '單週' : l.parity === 'even' ? '雙週' : undefined
      for (const s of slotsOf(l)) push(m, s, { text: `${l.classLabel}${l.subject}`, sub, tone })
    }
    for (const n of nativeByTeacher.get(tid) ?? []) push(m, n.slot, { text: n.main, sub: n.sub, tone: 'native' })
    if (opts.showBlocked && eventInput) {
      const fixed = new Set(eventInput.teacherFixed[tid] ?? [])
      for (const s of eventInput.teacherBlocked[tid] ?? []) {
        if (fixed.has(s) || m[s]?.some(c => c.tone === 'native')) continue
        const po = config.personalOff.find(p => p.teacherId === tid && p.mode !== 'on' && p.slots.includes(s))
        push(m, s, { text: '不排課', sub: po ? (po.note || OFF_CATEGORY_LABEL[po.category]) : undefined, tone: 'blocked' })
      }
    }
    return m
  }
  function classCells(ck: string, list: PlacedResult[], hr: Record<string, string>, opts: { highlight?: Map<string, Tone>; hrTone?: Map<string, Tone> } = {}): Record<string, CellView[]> {
    const m: Record<string, CellView[]> = {}
    const occ = new Set<string>()
    for (const l of list) {
      if (l.classKey !== ck) continue
      const tone = opts.highlight?.get(l.id) ?? 'normal'
      for (const s of slotsOf(l)) { occ.add(s); push(m, s, { text: l.subject, sub: l.teacherName + (l.parity === 'odd' ? '・單週' : l.parity === 'even' ? '・雙週' : ''), tone }) }
    }
    for (const [s, subj] of Object.entries(eventInput?.lockedCells[ck] ?? {})) push(m, s, { text: subj, sub: '鎖課', tone: 'lock' })
    for (const [s, subj] of Object.entries(hr)) {
      const isPair = occ.has(s) && list.some(l => l.classKey === ck && l.parity !== 'weekly' && slotsOf(l).includes(s))
      if (occ.has(s) && !isPair) continue   // 被科任課蓋住的舊資料：看不見
      push(m, s, { text: subj, sub: isPair ? '導師課（另一週）' : '導師課', tone: opts.hrTone?.get(s) ?? 'hr' })
    }
    return m
  }
  const applyMoves = (list: PlacedResult[], opt: RepairOption) => {
    const mv = new Map(opt.moves.map(m => [m.id, m]))
    return list.map(l => { const m = mv.get(l.id); return m ? { ...l, day: m.day, period: m.period } : l })
  }
  const applyHr = (ck: string, opt: RepairOption) => {
    const hr = { ...(hrCells[ck] ?? {}) }
    const ms = opt.hrMoves.filter(h => h.classKey === ck)
    for (const h of ms) delete hr[h.from]
    for (const h of ms) hr[h.to] = h.subject
    return hr
  }

  const allTeachers = useMemo(() => Object.entries(teacherNames).filter(([, n]) => n).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')), [teacherNames])
  const classLabelOf = (ck: string) => eventInput?.classes.find(c => c.classKey === ck)?.label ?? ck

  // ── 換授課老師被擋下時帶過來的那一筆：加進這次異動 ──
  const presetDone = useRef(false)
  useEffect(() => {
    const ps = props.preset
    if (!open || !ps || presetDone.current || !ev || ev.status !== 'draft') return
    presetDone.current = true
    const owners = Array.from(new Set(placed.filter(l => l.classKey === ps.classKey && l.subject === ps.subject).map(l => l.teacherId)))
    if (owners.length === 1) {
      const from = owners[0]
      upd(d => {
        const people = [...d.people]
        if (!people.some(p => p.teacherId === from)) people.push({ teacherId: from, role: 'other' })
        if (!people.some(p => p.teacherId === ps.toTeacherId) && !d.substitutes.some(s => s.ref === ps.toTeacherId)) people.push({ teacherId: ps.toTeacherId, role: 'other' })
        const reassignments = d.reassignments.filter(r => groupKey(r.classKey, r.subject, r.fromTeacherId) !== groupKey(ps.classKey, ps.subject, from))
        reassignments.push({ classKey: ps.classKey, subject: ps.subject, fromTeacherId: from, toRef: ps.toTeacherId })
        return { ...d, people, reassignments }
      })
    }
    props.onPresetConsumed?.()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ev, props.preset])
  useEffect(() => {
    if (open && props.preset && list && !list.some(e => ACTIVE_EVENT_STATUSES.includes(e.status)) && !newTitle) {
      const ps = props.preset
      setNewTitle(`${classLabelOf(ps.classKey)}${ps.subject} 換人（${teacherNames[ps.toTeacherId] ?? ''}）`)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, list, props.preset])

  if (!open) return null

  // ══════════════════ 畫面 ══════════════════
  const stale = ev && ACTIVE_EVENT_STATUSES.includes(ev.status) && props.planGeneratedAt && ev.base_generated_at && Date.parse(ev.base_generated_at) !== Date.parse(props.planGeneratedAt)
  const STEPS: { n: 1 | 2 | 3 | 4; label: string }[] = [{ n: 1, label: '登記異動' }, { n: 2, label: '撞課清單' }, { n: 3, label: '候選方案' }, { n: 4, label: '協調與發布' }]
  const canGo = (n: 1 | 2 | 3 | 4) => {
    if (!ev) return false
    if (ev.status === 'coordinating' || ev.status === 'published') return n === 4
    if (n === 1) return true
    if (step1Problems.length) return false
    if (n === 2) return true
    if (n === 3) return Boolean(repair?.key === repairKey && repair.conflicts.length)
    return false
  }
  async function go(n: 1 | 2 | 3 | 4) {
    if (!canGo(n)) return
    if (dirty && editable) { const row = await save(); if (!row) return }
    setStep(n)
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-stretch justify-center p-3" onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
      <div className="bg-zinc-50 rounded-sm shadow-xl w-full max-w-[1800px] flex flex-col overflow-hidden">
        {/* 標題列 */}
        <div className="px-4 py-2 border-b border-zinc-200 bg-white flex items-center gap-3 flex-none flex-wrap">
          <span className="font-medium text-sm">👥 人員異動調課</span>
          {ev && <span className="text-xs text-zinc-500">{ev.title}<span className="ml-1 px-1 rounded-sm border border-zinc-200 bg-zinc-50">{EVENT_STATUS_LABEL[ev.status]}</span></span>}
          {ev && (
            <span className="flex items-center gap-1 ml-2">
              {STEPS.map(s => (
                <button key={s.n} onClick={() => go(s.n)} disabled={!canGo(s.n) || busy}
                  className={`text-xs px-2 py-0.5 rounded-sm border ${step === s.n ? 'bg-zinc-800 text-white border-zinc-800' : 'bg-white text-zinc-600 border-zinc-300 disabled:opacity-40'}`}>
                  {'①②③④'[s.n - 1]} {s.label}
                </button>
              ))}
            </span>
          )}
          <span className="ml-auto flex items-center gap-2">
            {busy && <span className="text-xs text-zinc-400">處理中…</span>}
            {err && <span className="text-xs text-red-600 max-w-md truncate" title={err}>⚠ {err}</span>}
            {ev && editable && dirty && <button onClick={() => save()} disabled={busy} className="btn btn-secondary text-xs py-0.5">💾 儲存草稿</button>}
            {ev && ev.status !== 'published' && ev.status !== 'cancelled' && <button onClick={cancelEvent} disabled={busy} className="btn btn-danger text-xs py-0.5">取消這次異動</button>}
            <button onClick={close} className="btn btn-secondary text-xs py-0.5">關閉</button>
          </span>
        </div>
        {stale && (
          <div className="px-4 py-1 text-xs bg-amber-50 text-amber-800 border-b border-amber-200">
            ⚠ 正式課表在這筆異動登記之後被改過：撞課與方案一律用<b>目前的正式課表</b>重新計算，發布時也會再檢查一次。
          </div>
        )}

        <div className="flex-1 overflow-auto p-4">
          {/* ── 起始：建立／歷史 ── */}
          {!ev && (
            <div className="max-w-2xl space-y-4">
              {migrationMissing ? (
                <div className="card text-sm text-red-700">{err}</div>
              ) : (
                <div className="card space-y-2">
                  <div className="text-sm font-medium">登記一筆人員異動</div>
                  <p className="text-xs text-zinc-500">
                    課表已發布後有老師請假、接替職務或新來代課時用：登記誰的課交給誰，系統找出撞到的課，並在<b>不碰硬規則與「必須」級權重</b>的前提下列出幾個調課方案，讓你去協調。
                    協調期間全校照舊看目前的課表；確認協調完畢後才發布。
                  </p>
                  <div className="flex gap-2">
                    <input value={newTitle} onChange={e => setNewTitle(e.target.value)} placeholder="異動名稱，例：某某老師產假" className="input text-sm" maxLength={60} />
                    <button onClick={createEvent} disabled={busy || list === null} className="btn btn-primary text-sm shrink-0">建立</button>
                  </div>
                </div>
              )}
              {list && list.length > 0 && (
                <div className="card space-y-1">
                  <div className="text-sm font-medium mb-1">歷史紀錄</div>
                  {list.map(e => (
                    <div key={e.id} className="text-xs flex items-center gap-2 border-b border-zinc-100 py-1">
                      <span className="text-zinc-800">{e.title}</span>
                      <span className="px-1 rounded-sm border border-zinc-200 bg-zinc-50 text-zinc-500">{EVENT_STATUS_LABEL[e.status]}</span>
                      <span className="text-zinc-400 ml-auto">{new Date(e.published_at ?? e.created_at).toLocaleDateString('zh-TW')}{e.created_by && names[e.created_by] ? `・${names[e.created_by]}` : ''}</span>
                      {ACTIVE_EVENT_STATUSES.includes(e.status) && <button onClick={() => openEvent(e)} className="btn btn-secondary text-xs py-0">打開</button>}
                      {e.status === 'published' && <button onClick={() => openEvent(e)} className="btn btn-secondary text-xs py-0">查看{e.data.overtime ? '' : '（超鐘點未處理）'}</button>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ── ① 登記異動 ── */}
          {ev && step === 1 && (
            <div className="space-y-4 max-w-5xl">
              <div className="card space-y-3">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium shrink-0">異動名稱</span>
                  <input value={title} onChange={e => { setTitle(e.target.value); setDirty(true) }} disabled={!editable} className="input text-sm py-1" maxLength={60} />
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {(['leave', 'successor', 'other'] as EventPersonRole[]).map(role => (
                    <div key={role} className="border border-zinc-200 rounded-sm p-2 space-y-1">
                      <div className="text-xs font-medium text-zinc-600">{role === 'leave' ? '請假的老師' : role === 'successor' ? '接替職務的校內老師' : '其他（他們的課也要列進去向表）'}</div>
                      {data.people.filter(p => p.role === role).map(p => (
                        <div key={p.teacherId} className="flex items-center gap-1 text-xs">
                          <span className="text-zinc-800">{nameOf(p.teacherId)}</span>
                          {roles[p.teacherId]?.work && <span className="text-zinc-400">（{roles[p.teacherId].work}）</span>}
                          {editable && <button onClick={() => upd(d => ({ ...d, people: d.people.filter(x => x.teacherId !== p.teacherId), reassignments: d.reassignments.filter(r => r.fromTeacherId !== p.teacherId && r.toRef !== p.teacherId), roleChanges: d.roleChanges.filter(r => r.teacherId !== p.teacherId) }))}
                            className="ml-auto text-zinc-400 hover:text-red-600">✕</button>}
                        </div>
                      ))}
                      {editable && (
                        <select value="" onChange={e => { const id = e.target.value; if (id) upd(d => ({ ...d, people: [...d.people, { teacherId: id, role }] })) }} className="input text-xs py-0.5">
                          <option value="">＋ 加入…</option>
                          {allTeachers.filter(t => !data.people.some(p => p.teacherId === t.id) && !subs.some(s => s.ref === t.id)).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                        </select>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* 代課 */}
              <div className="card space-y-2">
                <div className="text-sm font-medium">代課</div>
                <p className="text-xs text-zinc-500">還沒找到人就先加「待聘代課」，發布時才建立待聘帳號（之後找到人再轉正）；中途取消就不會留下多餘帳號。不用設可到校時段——找代課就是找能配合這些時間的人。</p>
                {subs.map(s => (
                  <div key={s.ref} className="flex items-center gap-2 text-xs">
                    {isTmpRef(s.ref) ? (
                      <>
                        <input value={s.name} disabled={!editable} onChange={e => upd(d => ({ ...d, substitutes: d.substitutes.map(x => x.ref === s.ref ? { ...x, name: e.target.value } : x) }))}
                          placeholder="名字（或「待聘英語代課」）" className="input text-xs py-0.5 w-56" maxLength={40} />
                        <select value={s.employmentType} disabled={!editable} onChange={e => upd(d => ({ ...d, substitutes: d.substitutes.map(x => x.ref === s.ref ? { ...x, employmentType: e.target.value === 'hourly' ? 'hourly' : 'substitute' } : x) }))}
                          className="input text-xs py-0.5 w-24">
                          <option value="substitute">代理</option>
                          <option value="hourly">鐘點</option>
                        </select>
                        <span className="text-zinc-400">待聘（發布時建帳號）</span>
                      </>
                    ) : <span className="text-zinc-800">{nameOf(s.ref)}<span className="text-zinc-400 ml-1">（校內老師）</span></span>}
                    <span className="text-zinc-500">接 {fmtH(hoursAfter(s.ref))} 節</span>
                    {editable && <button onClick={() => upd(d => ({ ...d, substitutes: d.substitutes.filter(x => x.ref !== s.ref), reassignments: d.reassignments.filter(r => r.toRef !== s.ref) }))} className="text-zinc-400 hover:text-red-600">✕</button>}
                  </div>
                ))}
                {editable && (
                  <div className="flex items-center gap-2">
                    <button onClick={() => upd(d => ({ ...d, substitutes: [...d.substitutes, { ref: newTmpRef(), name: '', employmentType: 'substitute' }] }))} className="btn btn-secondary text-xs py-0.5">＋ 待聘代課</button>
                    <select value="" onChange={e => { const id = e.target.value; if (id) upd(d => ({ ...d, substitutes: [...d.substitutes, { ref: id, name: teacherNames[id] ?? '', employmentType: props.hourlyTeacherIds.includes(id) ? 'hourly' : 'substitute' }] })) }} className="input text-xs py-0.5 w-56">
                      <option value="">＋ 校內老師當代課…</option>
                      {allTeachers.filter(t => !data.people.some(p => p.teacherId === t.id) && !subs.some(s => s.ref === t.id)).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </div>
                )}
              </div>

              {/* 職務異動（只記錄） */}
              {data.people.some(p => p.role !== 'other') && (
                <div className="card space-y-2">
                  <div className="text-sm font-medium">職務異動 <span className="text-xs font-normal text-zinc-500">只做紀錄，不改輪動資料（要跟學校討論；之後「輪動分數按在職時間」會用到起日）</span></div>
                  <datalist id="staff-event-works">{works.map(w => <option key={w} value={w} />)}</datalist>
                  {data.people.filter(p => p.role !== 'other').map(p => {
                    const rc = data.roleChanges.find(r => r.teacherId === p.teacherId)
                    const fromWork = rc?.fromWork ?? roles[p.teacherId]?.work ?? ''
                    const setRc = (patch: Partial<{ fromWork: string; toWork: string; startDate: string }>) => upd(d => {
                      const cur = d.roleChanges.find(r => r.teacherId === p.teacherId) ?? { teacherId: p.teacherId, fromWork, toWork: '', startDate: '' }
                      return { ...d, roleChanges: [...d.roleChanges.filter(r => r.teacherId !== p.teacherId), { ...cur, ...patch }] }
                    })
                    const newBase = rc?.toWork ? baseForTeacher(allocConfig, rc.toWork, null) : null
                    return (
                      <div key={p.teacherId} className="flex items-center gap-2 text-xs flex-wrap">
                        <span className="w-20 text-zinc-800">{nameOf(p.teacherId)}</span>
                        <input value={fromWork} disabled={!editable} onChange={e => setRc({ fromWork: e.target.value })} list="staff-event-works" placeholder="原職務" className="input text-xs py-0.5 w-40" />
                        <span className="text-zinc-400">→</span>
                        <input value={rc?.toWork ?? ''} disabled={!editable} onChange={e => setRc({ toWork: e.target.value })} list="staff-event-works" placeholder={p.role === 'leave' ? '例：產假' : '例：課發組長'} className="input text-xs py-0.5 w-40" />
                        <span className="text-zinc-500">起日</span>
                        <input type="date" value={rc?.startDate ?? ''} disabled={!editable} onChange={e => setRc({ startDate: e.target.value })} className="input text-xs py-0.5 w-36" />
                        <span className="text-zinc-400">{rc?.startDate ? '' : '（空白＝發布日）'}{newBase !== null ? `新職務基本 ${newBase} 節` : ''}</span>
                      </div>
                    )
                  })}
                </div>
              )}

              {/* 課的去向 */}
              <div className="card space-y-3">
                <div className="text-sm font-medium">課的去向 <span className="text-xs font-normal text-zinc-500">單位是「某班某科」：同班同科的每一節都跟著同一位老師。請假者的每一門課都要選；其他人沒選＝不變。有外師協同的課，換人後外師不變。</span></div>
                {data.people.length === 0 && <p className="text-xs text-zinc-400">先在上面加入請假的老師與接替的老師。</p>}
                {data.people.map(p => {
                  const gs = groupsByTeacher.get(p.teacherId) ?? []
                  const native = nativeByTeacher.get(p.teacherId)?.length ?? 0
                  const role = roles[p.teacherId]
                  const rc = data.roleChanges.find(r => r.teacherId === p.teacherId)
                  const newBase = rc?.toWork ? baseForTeacher(allocConfig, rc.toWork, null) : null
                  // 請假的人不收課；校內代課可能同時也在人員名單裡，去重
                  const dests = Array.from(new Set([
                    ...data.people.filter(x => x.teacherId !== p.teacherId && x.role !== 'leave').map(x => x.teacherId),
                    ...subs.map(s => s.ref).filter(r => r !== p.teacherId),
                  ]))
                  return (
                    <div key={p.teacherId} className="border border-zinc-200 rounded-sm">
                      <div className="px-2 py-1 bg-zinc-50 border-b border-zinc-200 text-xs flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-zinc-800">{nameOf(p.teacherId)}</span>
                        <span className="px-1 rounded-sm border border-zinc-200 bg-white text-zinc-500">{ROLE_LABEL[p.role]}</span>
                        <span className="text-zinc-600">課表上的科任課 {fmtH(hoursBefore(p.teacherId))} 節 → 換人後 <b>{fmtH(hoursAfter(p.teacherId))}</b> 節</span>
                        {native > 0 && <span className="text-zinc-400">（另有本土語 {native} 節，鎖課不在這裡換）</span>}
                        {role && <span className="text-zinc-400">｜{role.work}{role.base !== null ? `・基本 ${role.base} 節` : ''}</span>}
                        {rc?.toWork && <span className="text-zinc-500">→ {rc.toWork}{newBase !== null ? `・基本 ${newBase} 節` : ''}</span>}
                      </div>
                      {gs.length === 0 && <div className="px-2 py-1 text-xs text-zinc-400">課表上沒有科任課。</div>}
                      {gs.map(g => {
                        const r = reassignOf(g)
                        const hits = r ? hitsFor(r.toRef, g) : { red: [], amber: [] }
                        const required = p.role === 'leave'
                        return (
                          <div key={g.key} className="px-2 py-1 text-xs flex items-start gap-2 border-b border-zinc-100 last:border-b-0">
                            <span className="w-28 text-zinc-800">{g.classLabel} {g.subject}</span>
                            <span className="w-10 text-zinc-500">{fmtH(g.hours)} 節</span>
                            <span className="w-44 text-zinc-500">{g.lessons.map(lessonWhen).join('、')}{g.co.length ? `・協同 ${g.co.join('、')}` : ''}</span>
                            <select value={r?.toRef ?? ''} disabled={!editable} onChange={e => {
                              const to = e.target.value
                              upd(d => {
                                const rest = d.reassignments.filter(x => groupKey(x.classKey, x.subject, x.fromTeacherId) !== g.key)
                                const add: EventReassign[] = to ? [{ classKey: g.classKey, subject: g.subject, fromTeacherId: g.teacherId, toRef: to }] : []
                                return { ...d, reassignments: [...rest, ...add] }
                              })
                            }} className={`input text-xs py-0.5 w-48 ${required && !r ? 'border-red-400' : ''} ${hits.red.length ? 'border-red-500 bg-red-50' : ''}`}>
                              <option value="">{required ? '（請選擇去向）' : '不變（自己上）'}</option>
                              {dests.map(d => <option key={d} value={d}>{nameOf(d)}</option>)}
                            </select>
                            <span className="flex-1 space-y-0.5">
                              {hits.red.map((h, i) => <div key={i} className="text-red-600">✗ {h}</div>)}
                              {hits.amber.map((h, i) => <div key={i} className="text-amber-700">⚠ {h}</div>)}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
              </div>

              <div className="flex items-center gap-2">
                {step1Problems.length > 0 && <div className="text-xs text-red-600 space-y-0.5">{step1Problems.map((x, i) => <div key={i}>・{x}</div>)}</div>}
                <button onClick={() => go(2)} disabled={!canGo(2) || busy} className="btn btn-primary text-sm ml-auto">下一步：撞課清單 →</button>
              </div>
            </div>
          )}

          {/* ── ② 撞課清單 ── */}
          {ev && step === 2 && (
            <div className="space-y-4">
              {(repairBusy || repair?.key !== repairKey) && <div className="text-sm text-zinc-500">計算中…（把換人套進正式課表，逐堂檢查）</div>}
              {repair?.key === repairKey && !repairBusy && (
                <>
                  {repair.error && <div className="card text-sm text-red-700">計算失敗：{repair.error}</div>}
                  {repair.conflicts.length > 0 ? (
                    <div className="card space-y-1 border-red-200">
                      <div className="text-sm font-medium text-red-700">🔴 必須處理（{repair.conflicts.length}）：不解決就不能發布</div>
                      {repair.conflicts.map((c, i) => (
                        <div key={i} className="text-xs text-red-700">・{c.kind === 'must' ? '換人後新出現的必須級違規：' : ''}{c.text}</div>
                      ))}
                      <p className="text-xs text-zinc-500 pt-1">撞到的兩堂課兩邊都會試著搬；下一步列出方案，並標出搬哪一邊比較省。</p>
                    </div>
                  ) : !repair.error && (
                    <div className="card text-sm text-green-700 space-y-1">
                      <div>✓ 換人後沒有撞課，也沒有新增必須級違規——不需要調課。</div>
                      {repair.noMove && <div className="text-xs text-zinc-500">分數變化 {repair.noMove.softDelta >= 0 ? '+' : ''}{repair.noMove.softDelta}（只會讓分數變差的不擋發布）</div>}
                    </div>
                  )}
                  <div className="flex flex-wrap gap-3 items-start">
                    {Array.from(new Set([...data.people.map(p => p.teacherId), ...subs.map(s => s.ref)])).filter(tid => evPlaced.some(l => l.teacherId === tid || l.coTeacherId === tid)).map(tid => {
                      const hl = new Map<string, Tone>()
                      for (const l of evPlaced) {
                        if (l.teacherId !== tid) continue
                        if (conflictIds.has(l.id)) hl.set(l.id, 'conflict')
                        else if (data.reassignments.some(r => r.toRef === tid && r.classKey === l.classKey && r.subject === l.subject)) hl.set(l.id, 'received')
                      }
                      for (const id of Array.from(conflictIds)) { const l = lessonById.get(id); if (l && l.teacherId === tid) hl.set(id, 'conflict') }
                      return <WeekGrid key={tid} title={nameOf(tid)} sub={`換人後 ${fmtH(hoursAfter(tid))} 節`} cells={teacherCells(tid, evPlaced, { highlight: hl, showBlocked: true })} />
                    })}
                  </div>
                  <p className="text-[11px] text-zinc-400">紅框＝撞課或落在不排課時段；黃底＝這次接來的課；灰＝不排課／本土語。</p>
                  <div className="flex items-center gap-2">
                    <button onClick={() => setStep(1)} className="btn btn-secondary text-sm">← 回去改換人</button>
                    {repair.conflicts.length > 0
                      ? <button onClick={() => go(3)} disabled={!canGo(3) || busy} className="btn btn-primary text-sm ml-auto">下一步：找方案 →</button>
                      : repair.noMove && editable && (
                        <button onClick={() => adopt(repair.noMove!)} disabled={busy} className="btn btn-primary text-sm ml-auto">不用調課，進入協調與發布 →</button>
                      )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* ── ③ 候選方案 ── */}
          {ev && step === 3 && (
            <div className="flex gap-4 items-start">
              <div className="w-[520px] flex-none space-y-3">
                <div className="card space-y-2 p-3">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">候選方案</span>
                    <span className="text-xs text-zinc-500">排序：要協調的人少 → 動的格數少 → 分數好</span>
                    {search?.running
                      ? <button onClick={stopSearch} className="btn btn-secondary text-xs py-0 ml-auto">停止</button>
                      : <button onClick={runSearch} disabled={!eventInput} className="btn btn-secondary text-xs py-0 ml-auto">重新找</button>}
                  </div>
                  {search?.running && <div className="text-xs text-zinc-500">搜尋中…已找到 {search.found} 個合法調法（{Math.round(search.ms / 1000)} 秒）</div>}
                  {search && !search.running && search.result && (
                    <div className="text-xs text-zinc-500">
                      {search.result.complete ? '搜完' : '時間到'}・{Math.round(search.result.elapsedMs / 1000)} 秒・合法調法 {search.result.found} 個
                      {search.result.reason && <div className="text-red-600">{search.result.reason}</div>}
                    </div>
                  )}
                  {search?.error && <div className="text-xs text-red-600">{search.error}</div>}
                  {search?.result && search.result.sides.length > 1 && (
                    <div className="text-xs bg-zinc-50 border border-zinc-200 rounded-sm px-2 py-1 space-y-0.5">
                      <div className="text-zinc-600">搬哪一邊比較省：</div>
                      {search.result.sides.map((sd, i) => (
                        <div key={i} className="text-zinc-700">
                          ・搬 {sd.heldIds.map(id => { const l = lessonById.get(id); return l ? `${l.classLabel}${l.subject}（${lessonWhen(l)}）` : id }).join('＋')}：
                          {sd.best ? `最少協調 ${sd.best.coordinate.length} 人、動 ${sd.best.cells} 格（分數 ${sd.best.softDelta >= 0 ? '+' : ''}${sd.best.softDelta}）`
                            : sd.worseThan ? `比前 5 名都差（要協調 ${sd.worseThan.coordinate} 人以上，或同人數動超過 ${sd.worseThan.cells} 格）` : '找不到'}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                {/* 不要動的標記 */}
                {(data.exclusions.lessonIds.length + data.exclusions.teacherIds.length + data.exclusions.classKeys.length) > 0 && (
                  <div className="card p-3 space-y-1">
                    <div className="text-xs font-medium text-zinc-700">協調不成、標記不要動的（重新找方案時一律不搬）</div>
                    <div className="flex flex-wrap gap-1">
                      {data.exclusions.teacherIds.map(t => <Chip key={t} text={`👤 ${nameOf(t)}`} onX={editable ? () => upd(d => ({ ...d, exclusions: { ...d.exclusions, teacherIds: d.exclusions.teacherIds.filter(x => x !== t) } })) : undefined} />)}
                      {data.exclusions.classKeys.map(c => <Chip key={c} text={`🏫 ${classLabelOf(c)}`} onX={editable ? () => upd(d => ({ ...d, exclusions: { ...d.exclusions, classKeys: d.exclusions.classKeys.filter(x => x !== c) } })) : undefined} />)}
                      {data.exclusions.lessonIds.map(id => { const l = lessonById.get(id); return <Chip key={id} text={`📘 ${l ? `${l.classLabel}${l.subject} ${lessonWhen(l)}` : '（已不在課表）'}`} onX={editable ? () => upd(d => ({ ...d, exclusions: { ...d.exclusions, lessonIds: d.exclusions.lessonIds.filter(x => x !== id) } })) : undefined} /> })}
                    </div>
                    {search?.key !== searchKey && !search?.running && <button onClick={runSearch} className="btn btn-primary text-xs py-0.5">依標記重新找方案</button>}
                  </div>
                )}
                {optionList.map(({ opt, extra }, i) => (
                  <div key={opt.key} onClick={() => setPick(opt.key)}
                    className={`card p-3 space-y-1 cursor-pointer ${pick === opt.key ? 'border-zinc-800 ring-1 ring-zinc-800' : 'hover:border-zinc-400'}`}>
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-medium text-zinc-800">{extra ? '另一邊最好的' : `方案 ${i + 1}`}</span>
                      <span className="text-zinc-600">協調 <b>{opt.coordinate.length}</b> 人・動 <b>{opt.cells}</b> 格・分數 <b className={opt.softDelta > 0 ? 'text-amber-700' : 'text-green-700'}>{opt.softDelta >= 0 ? '+' : ''}{opt.softDelta}</b></span>
                      {editable && <button onClick={e => { e.stopPropagation(); void adopt(opt) }} disabled={busy} className="btn btn-primary text-xs py-0 ml-auto">採用這個方案</button>}
                    </div>
                    <div className="text-xs text-zinc-700 space-y-0.5">{opt.lines.map((ln, k) => <div key={k}>・{ln}</div>)}</div>
                    <div className="text-xs text-zinc-500">要協調：{opt.coordinate.length ? opt.coordinate.map(p => p.name).join('、') : '（不用找人，只動代課自己的課）'}</div>
                    {opt.breakdown.length > 0 && <div className="text-[11px] text-zinc-400">分數：{opt.breakdown.slice(0, 4).map(b => `${b.label} ${b.delta > 0 ? '+' : ''}${b.delta}`).join('・')}</div>}
                    {opt.warnings.map((w, k) => <div key={k} className="text-[11px] text-amber-700">⚠ {w}</div>)}
                  </div>
                ))}
              </div>

              {/* 預覽：要協調的人前後對照 */}
              <div className="flex-1 min-w-0 space-y-3">
                {!picked && <p className="text-sm text-zinc-400">{search?.running ? '找到方案後會顯示在這裡。' : '點左邊的方案看前後對照。'}</p>}
                {picked && (() => {
                  const after = applyMoves(evPlaced, picked)
                  const movedIds = new Set(picked.moves.map(m => m.id))
                  const hlBefore = new Map<string, Tone>(Array.from(movedIds).map(id => [id, 'gone' as Tone]))
                  for (const id of Array.from(conflictIds)) if (!movedIds.has(id)) hlBefore.set(id, 'conflict')
                  const hlAfter = new Map<string, Tone>(Array.from(movedIds).map(id => [id, 'moved' as Tone]))
                  const hrClasses = Array.from(new Set(picked.hrMoves.map(h => h.classKey)))
                  const hrTeacherOf = (ck: string) => config.classTeacher[ck] ?? ''
                  const teacherIds = Array.from(new Set([
                    ...picked.moves.flatMap(m => { const l = lessonById.get(m.id); return l ? [l.teacherId, l.coTeacherId].filter(Boolean) as string[] : [] }),
                  ]))
                  return (
                    <>
                      <div className="text-xs text-zinc-500">課務組拿去找人協調用：每位要協調的人前後對照（虛線＝搬走、藍框＝搬來、紫框＝導師課跟著搬）。協調不成就按「不要動」，再重新找方案。</div>
                      {teacherIds.map(tid => {
                        const isNew = tmpRefs.includes(tid)
                        const moves = picked.moves.filter(m => { const l = lessonById.get(m.id); return l && (l.teacherId === tid || l.coTeacherId === tid) })
                        return (
                          <div key={tid} className="space-y-1">
                            <div className="text-xs flex items-center gap-2 flex-wrap">
                              <span className="font-medium text-zinc-800">{nameOf(tid)}</span>
                              {isNew && <span className="text-zinc-400">（這次的代課，不用協調）</span>}
                              {moves.map(m => { const l = lessonById.get(m.id)!; return (
                                <span key={m.id} className="text-zinc-500">
                                  {l.classLabel}{l.subject} {lessonWhen(l)} → {lessonWhen({ ...l, day: m.day, period: m.period })}
                                  {editable && <button onClick={() => upd(d => ({ ...d, exclusions: { ...d.exclusions, lessonIds: Array.from(new Set([...d.exclusions.lessonIds, m.id])) } }))} className="ml-1 text-[11px] text-rose-600 hover:underline">這堂不要動</button>}
                                </span>
                              ) })}
                              {editable && !isNew && <button onClick={() => upd(d => ({ ...d, exclusions: { ...d.exclusions, teacherIds: Array.from(new Set([...d.exclusions.teacherIds, tid])) } }))} className="text-[11px] text-rose-600 hover:underline">這個人不要動</button>}
                            </div>
                            <div className="flex gap-2 flex-wrap items-start">
                              <WeekGrid title="調整前" cells={teacherCells(tid, evPlaced, { highlight: hlBefore })} />
                              <WeekGrid title="調整後" cells={teacherCells(tid, after, { highlight: hlAfter })} />
                            </div>
                          </div>
                        )
                      })}
                      {hrClasses.map(ck => {
                        const hrBefore = hrCells[ck] ?? {}
                        const hrAfter = applyHr(ck, picked)
                        const toneAfter = new Map<string, Tone>(picked.hrMoves.filter(h => h.classKey === ck).map(h => [h.to, 'hrMoved' as Tone]))
                        const toneBefore = new Map<string, Tone>(picked.hrMoves.filter(h => h.classKey === ck).map(h => [h.from, 'gone' as Tone]))
                        const ht = hrTeacherOf(ck)
                        return (
                          <div key={ck} className="space-y-1">
                            <div className="text-xs flex items-center gap-2 flex-wrap">
                              <span className="font-medium text-zinc-800">{classLabelOf(ck)} 導師 {ht ? nameOf(ht) : ''}</span>
                              {picked.hrMoves.filter(h => h.classKey === ck).map((h, k) => <span key={k} className="text-zinc-500">導師課「{h.subject}」{slotZh(h.from)} → {slotZh(h.to)}{h.pair ? '（另一週）' : ''}</span>)}
                              {editable && <button onClick={() => upd(d => ({ ...d, exclusions: { ...d.exclusions, classKeys: Array.from(new Set([...d.exclusions.classKeys, ck])) } }))} className="text-[11px] text-rose-600 hover:underline">這班不要動</button>}
                              {editable && ht && <button onClick={() => upd(d => ({ ...d, exclusions: { ...d.exclusions, teacherIds: Array.from(new Set([...d.exclusions.teacherIds, ht])) } }))} className="text-[11px] text-rose-600 hover:underline">導師不要動</button>}
                            </div>
                            <div className="flex gap-2 flex-wrap items-start">
                              <WeekGrid title="調整前" cells={classCells(ck, evPlaced, hrBefore, { highlight: hlBefore, hrTone: toneBefore })} />
                              <WeekGrid title="調整後" cells={classCells(ck, after, hrAfter, { highlight: hlAfter, hrTone: toneAfter })} />
                            </div>
                          </div>
                        )
                      })}
                    </>
                  )
                })()}
              </div>
            </div>
          )}

          {/* ── ④ 協調與發布 ── */}
          {ev && step === 4 && (
            <div className="max-w-3xl space-y-4">
              {!data.chosen ? <div className="card text-sm text-zinc-500">還沒選方案。</div> : (
                <>
                  <div className="card space-y-2">
                    <div className="text-sm font-medium">採用的方案 <span className="text-xs font-normal text-zinc-500">分數 {data.chosen.softDelta >= 0 ? '+' : ''}{data.chosen.softDelta}</span></div>
                    <div className="text-xs text-zinc-700 space-y-0.5">{data.chosen.desc ? data.chosen.desc.split('\n').map((ln, k) => <div key={k}>・{ln}</div>) : <div>（不需要調課，只換人）</div>}</div>
                  </div>
                  <div className="card space-y-2">
                    <div className="text-sm font-medium">要協調的人 <span className="text-xs font-normal text-zinc-500">勾選只是提醒你自己，沒勾完也可以發布（會再問一次）</span></div>
                    {data.chosen.coordinate.length === 0 && <div className="text-xs text-zinc-400">不用找人協調。</div>}
                    {data.chosen.coordinate.map(tid => (
                      <label key={tid} className="flex items-center gap-2 text-sm cursor-pointer">
                        <input type="checkbox" checked={Boolean(data.checklist[tid])} onChange={() => void toggleCheck(tid)} disabled={busy || ev.status !== 'coordinating'} />
                        <span>{nameOf(tid)}</span>
                        {data.checklist[tid] && <span className="text-xs text-green-600">已協調</span>}
                      </label>
                    ))}
                  </div>
                  {ev.status === 'coordinating' && (
                    <>
                      <PublishFlow
                        eventId={ev.id} updatedAt={ev.updated_at} baseAt={ev.base_generated_at} year={year} data={data}
                        eventInput={eventInput} classTeacher={config.classTeacher} reassign={engineReassign} noCoordinate={tmpRefs}
                        nameOf={nameOf}
                        onBackToDraft={() => void backToDraft()}
                        onError={() => void reloadEvent(ev.id)}
                        onPublished={r => {
                          setPublishedNow(true); setPubResult(r)
                          void reloadEvent(ev.id).then(() => {
                            setPubResult(r)
                            if (r.overtime?.items.length) setOt({ ctx: r.overtime, cutoff: r.overtime.today })
                          })
                          void loadList()
                        }}
                      />
                      <p className="text-xs text-zinc-400">協調期間全校照舊看目前的課表；這份草稿只有課務組看得到。發布時會再用當下的正式課表檢查一次方案。</p>
                    </>
                  )}
                </>
              )}
              {ev.status === 'published' && (
                <div className="space-y-3">
                  <div className="card space-y-1 border-green-200">
                    <div className="text-sm font-medium text-green-700">✓ 已發布{ev.published_at ? `（${new Date(ev.published_at).toLocaleString('zh-TW')}）` : ''}</div>
                    <div className="text-xs text-zinc-600">新課表已生效；發布前、後的課表都在版本紀錄裡（標「人員異動」、加星號）。</div>
                    {pubResult && <div className="text-xs text-zinc-600">版本 #{pubResult.versionBefore ?? '?'} → #{pubResult.versionAfter ?? '?'}</div>}
                    {(data.publish?.accounts.length ?? 0) > 0 && <div className="text-xs text-zinc-600">建立的待聘帳號：{data.publish!.accounts.map(a => a.name).join('、')}（到白名單填真實 email 即可轉正）</div>}
                    {(data.publish?.issues.length ?? 0) > 0 && (
                      <div className="text-xs text-red-700 space-y-0.5 pt-1">
                        <div className="font-medium">課表已經改了，但下面這幾項沒寫進去，要手動補：</div>
                        {data.publish!.issues.map((x, i) => <div key={i}>・{x}</div>)}
                      </div>
                    )}
                  </div>
                  {ot ? (
                    <OvertimePanel eventId={ev.id} ctx={ot.ctx} defaultCutoff={ot.cutoff || ot.ctx.today}
                      onDone={log => { setOt(null); setOtLog(log); void reloadEvent(ev.id).then(() => setOtLog(log)) }} />
                  ) : (
                    <div className="card space-y-1">
                      <div className="text-sm font-medium">超鐘點</div>
                      {otLog ? otLog.map((x, i) => <div key={i} className={`text-xs ${x.startsWith('⚠') ? 'text-amber-700' : 'text-zinc-700'}`}>・{x}</div>)
                        : data.overtime ? (
                          <>
                            <div className="text-xs text-zinc-500">{data.overtime.skipped ? '上次先略過了' : '已處理'}（{new Date(data.overtime.at).toLocaleString('zh-TW')}）</div>
                            {data.overtime.log.map((x, i) => <div key={i} className={`text-xs ${x.startsWith('⚠') ? 'text-amber-700' : 'text-zinc-700'}`}>・{x}</div>)}
                          </>
                        ) : pubResult && !pubResult.overtime?.items.length ? <div className="text-xs text-zinc-500">{pubResult.overtime ? '沒有對不上的超鐘點時段。' : '超鐘點檢查失敗，請到超鐘點頁自己確認。'}</div>
                        : <div className="text-xs text-zinc-500">還沒處理。</div>}
                      <button onClick={() => void openOvertime(ev.id)} disabled={otBusy} className="btn btn-secondary text-xs py-0.5">{otBusy ? '讀取中…' : data.overtime && !data.overtime.skipped ? '重新檢查超鐘點' : '打開超鐘點調整'}</button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function Chip({ text, onX }: { text: string; onX?: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-sm border border-zinc-300 bg-white text-zinc-700">
      {text}{onX && <button onClick={onX} className="text-zinc-400 hover:text-red-600">✕</button>}
    </span>
  )
}
