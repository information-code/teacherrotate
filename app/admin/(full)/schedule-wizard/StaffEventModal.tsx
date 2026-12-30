'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { OFF_CATEGORY_LABEL, type ScheduleConfig } from '@/lib/scheduling'
import type { AllocationConfig } from '@/lib/allocation'
import {
  assembleEngineInput, EventRepair, HARD_RELAX, MUST_RELAX_KNOWN, NO_ROLLBACK_KEY, OFF_RELAX_PREFIX,
  type AssembleArgs, type EngineInput, type PlacedResult, type RepairConflict, type RepairOption, type RepairSearchResult, type RepairReassign, type RepairDiag,
} from '@/lib/schedule-engine'
import {
  normalizeEventData, emptyEventData, isTmpRef, substituteLabel, EVENT_STATUS_LABEL, ACTIVE_EVENT_STATUSES,
  nativeClassLessons, applyNativeReassign, isNativeLessonId, NATIVE_SUBJECT, offEntriesOf, offSlotsText, releasedBlocked,
  type ScheduleEventData, type ScheduleEventStatus,
} from '@/lib/schedule-event'
import type { HomeroomRow } from './OverviewAdjust'
import type { RepairRequest } from './event-repair.worker'
import { PublishFlow, OvertimePanel, type Published } from './StaffEventPublish'
import StaffEventRegister from './StaffEventRegister'
import { WeekGrid, push, slotZh, slotsOf, hoursOf, fmtH, lessonWhen, groupKey, redLessonIds, type Group, type Tone, type CellView } from './staff-event-ui'
import type { OtContext } from '@/lib/schedule-event'

/* ────────────────────────────────────────────────────────────────────────────
   人員異動調課（發布後）：① 登記異動 → ② 調課候選（有選「…上，但要調課」才進來）→ ③ 協調與發布。畫面內部仍用 step 1／3／4。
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
    ...Object.fromEntries(subs.filter(s => isTmpRef(s.ref)).map(s => [s.ref, `${substituteLabel(subs, s.ref)}（待聘）`])),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [teacherNames, subsKey])
  const nameOf = (ref: string) => evNames[ref] ?? '？'
  /** 給引擎的名字：方案文字是「英語（某某）」，待聘不再加括號，免得括號套兩層。 */
  const engineNames = useMemo(() => ({
    ...teacherNames,
    ...Object.fromEntries(subs.filter(s => isTmpRef(s.ref)).map(s => [s.ref, substituteLabel(subs, s.ref)])),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [teacherNames, subsKey])
  const tmpRefs = useMemo(() => subs.filter(s => isTmpRef(s.ref)).map(s => s.ref), [subs])

  /** 換人後的引擎輸入：接課的人（含原本沒有科任課的、待聘代課）都要算出不排課／本土語時段。
   *  本土語（原班）換人＝科任配班換人：套進設定，引擎才知道那幾節變成接的人的本土語時段。baseInput＝換人前（v1 計分、不回溯對照）。 */
  const nativeKey = JSON.stringify(data.reassignments.filter(r => r.subject === NATIVE_SUBJECT))
  const assembleFor = (cfg: ScheduleConfig) => {
    const hourly = [...props.hourlyTeacherIds, ...subs.filter(s => isTmpRef(s.ref) && s.employmentType === 'hourly').map(s => s.ref)]
    const substitute = [...props.substituteTeacherIds, ...subs.filter(s => isTmpRef(s.ref) && s.employmentType === 'substitute').map(s => s.ref)]
    return assembleEngineInput({
      ...props.assembleArgs, config: cfg, teacherNames: engineNames, hourlyTeacherIds: hourly, substituteTeacherIds: substitute,
      extraTeacherIds: [...Object.keys(teacherNames), ...subs.map(s => s.ref)],
    }).input
  }
  const baseInput = useMemo(() => open ? assembleFor(props.assembleArgs.config) : null,
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [open, props.assembleArgs, engineNames, subsKey])
  const eventInput = useMemo(() => {
    if (!open || !baseInput) return null
    const cfg = applyNativeReassign(props.assembleArgs.config, data.reassignments)
    return cfg === props.assembleArgs.config ? baseInput : assembleFor(cfg)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, baseInput, nativeKey])

  /** 找方案用的輸入：課務組放寬了某幾筆個人不排課（② 規則勾選）時，那幾格放進 blockedRelax（引擎照放、方案列出違反）。 */
  const offEntries = useMemo(() => offEntriesOf(config, teacherNames), [config, teacherNames])
  const inputCache = useMemo(() => new Map<string, { base: EngineInput; event: EngineInput }>(), [baseInput, eventInput, offEntries])
  /** 這組放寬（relax）要用的輸入：放寬了哪幾筆個人不排課，就把拿掉那幾筆後少掉的格放進 blockedRelax。 */
  function inputsFor(relax: string[]): { base: EngineInput; event: EngineInput } | null {
    if (!baseInput || !eventInput) return null
    const ids = Array.from(new Set(relax.filter(k => k.startsWith(OFF_RELAX_PREFIX)).map(k => k.slice(OFF_RELAX_PREFIX.length)).filter(id => offEntries.some(e => e.id === id)))).sort()
    if (!ids.length) return { base: baseInput, event: eventInput }
    const ck = ids.join(','), hit = inputCache.get(ck)
    if (hit) return hit
    const cfg0 = props.assembleArgs.config
    const cfgNo = { ...cfg0, personalOff: cfg0.personalOff.filter(p => !ids.includes(p.id)) }
    const baseNo = assembleFor(cfgNo)
    const evNo = eventInput === baseInput ? baseNo : assembleFor(applyNativeReassign(cfgNo, data.reassignments))
    const r = { base: { ...baseInput, blockedRelax: releasedBlocked(baseInput, baseNo) }, event: { ...eventInput, blockedRelax: releasedBlocked(eventInput, evNo) } }
    inputCache.set(ck, r)
    return r
  }
  const offKey = JSON.stringify(data.relax.filter(k => k.startsWith(OFF_RELAX_PREFIX)).sort())
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const repairIn = useMemo(() => inputsFor(data.relax), [inputCache, offKey])

  /** 本土語（原班）：時間固定、可以換人的課（① 能點；不能調課）。 */
  const nativeLessons = useMemo(() => nativeClassLessons(config, teacherNames), [config, teacherNames])
  const regPlaced = useMemo(() => [...placed, ...nativeLessons], [placed, nativeLessons])

  // ── 某班某科分組（去向表的列） ──
  const groupsByTeacher = useMemo(() => {
    const m = new Map<string, Group[]>()
    const byKey = new Map<string, Group>()
    for (const l of regPlaced) {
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
  }, [regPlaced])
  const groupByKey = useMemo(() => { const m = new Map<string, Group>(); groupsByTeacher.forEach(gs => gs.forEach(g => m.set(g.key, g))); return m }, [groupsByTeacher])
  const reassignOf = (g: Group) => data.reassignments.find(r => groupKey(r.classKey, r.subject, r.fromTeacherId) === g.key)

  /** 換人後的課表（還沒調課）：① 畫課表、標紅用。 */
  const evPlaced = useMemo(() => regPlaced.map(l => {
    const r = data.reassignments.find(x => x.classKey === l.classKey && x.subject === l.subject && x.fromTeacherId === l.teacherId)
    return r ? { ...l, teacherId: r.toRef, teacherName: nameOf(r.toRef) } : l
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [regPlaced, data.reassignments, evNames])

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

  // ── ① 的驗證：請假者的課都要有去向、去向要是這次異動裡的人 ──
  const validRefs = useMemo(() => new Set([...data.people.map(p => p.teacherId), ...subs.map(s => s.ref)]), [data.people, subs])
  const step1Problems = useMemo(() => {
    const out: string[] = []
    if (!data.people.length) out.push('還沒選請假的老師')
    for (const p of data.people.filter(x => x.role === 'leave')) {
      const miss = (groupsByTeacher.get(p.teacherId) ?? []).filter(g => !reassignOf(g))
      if (miss.length) out.push(`${nameOf(p.teacherId)} 還有 ${miss.length} 門課沒指定：${miss.map(g => g.classLabel + g.subject).join('、')}`)
    }
    const leaving = new Set(data.people.filter(x => x.role === 'leave').map(x => x.teacherId))
    const ckLabel = (ck: string) => placed.find(l => l.classKey === ck)?.classLabel ?? ck
    for (const r of data.reassignments) {
      if (!validRefs.has(r.toRef)) out.push(`${ckLabel(r.classKey)}${r.subject} 交給的人不在這次異動裡`)
      else if (leaving.has(r.toRef)) out.push(`${ckLabel(r.classKey)}${r.subject} 交給了請假的 ${nameOf(r.toRef)}`)
    }
    if (data.people.length && !data.reassignments.length) out.push('還沒有任何一門課要交出去')
    return out
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, groupsByTeacher, validRefs, evNames])

  /** ① 課表上的灰格：本土語、不排課（讓課務組看得出為什麼某一格不能排）。 */
  function contextCells(tid: string): Record<string, CellView[]> {
    const m: Record<string, CellView[]> = {}
    // 原班本土語已經當成課畫（可以點、可以換人）：換人前、換人後是他的那幾格都不再畫灰格
    const asLesson = new Set([...nativeLessons, ...evPlaced].filter(l => isNativeLessonId(l.id) && l.teacherId === tid).map(l => `${l.day}-${l.period}`))
    for (const n of nativeByTeacher.get(tid) ?? []) if (!asLesson.has(n.slot)) push(m, n.slot, { text: n.main, sub: n.sub, tone: 'native' })
    if (!eventInput) return m
    const fixed = new Set(eventInput.teacherFixed[tid] ?? [])
    // 引擎認得的本土語格一定要畫出來：沒有班級名稱可寫時至少標「本土語」（不然課表看起來是空的）
    for (const s of Array.from(fixed)) if (!asLesson.has(s) && !m[s]?.some(c => c.tone === 'native')) push(m, s, { text: '本土語', tone: 'native' })
    for (const s of eventInput.teacherBlocked[tid] ?? []) {
      if (fixed.has(s) || m[s]?.some(c => c.tone === 'native')) continue
      const po = config.personalOff.find(p => p.teacherId === tid && p.mode !== 'on' && p.slots.includes(s))
      push(m, s, { text: '不排課', sub: po ? (po.note || OFF_CATEGORY_LABEL[po.category]) : undefined, tone: 'blocked' })
    }
    return m
  }
  const blockedSlots = (tid: string) => {
    const own = new Set(evPlaced.filter(l => isNativeLessonId(l.id) && l.teacherId === tid).map(l => `${l.day}-${l.period}`))
    return new Set([...(eventInput?.teacherBlocked[tid] ?? []), ...(eventInput?.teacherFixed[tid] ?? [])].filter(s => !own.has(s)))
  }
  /** ① 還沒處理的紅格（撞課）：每一節都要有處理方法（自己上、代課、調課）才能下一步。 */
  const step1Red = useMemo(() => {
    const moving = new Set(data.moveLessons)
    const refs = Array.from(new Set([...data.people.map(x => x.teacherId), ...subs.map(s => s.ref)]))
    const red = new Set<string>()
    for (const tid of refs) {
      const own = new Set((groupsByTeacher.get(tid) ?? []).flatMap(g => g.lessons.map(l => l.id)))
      redLessonIds(evPlaced, tid, blockedSlots(tid), own, moving).forEach(id => red.add(id))
    }
    return red.size ? [`還有 ${red.size} 堂撞課（紅色格子）：點它改成自己上、再找一位代課，或調課`] : []
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.people, data.moveLessons, subs, groupsByTeacher, evPlaced, eventInput])
  const step1Issues = useMemo(() => [...step1Problems, ...step1Red], [step1Problems, step1Red])

  // ── 換人套進正式課表（EventRepair）：要調課的課、① 看不出來的問題 ──
  const hrCells = useMemo(() => Object.fromEntries(homeroomRows.map(r => [r.class_key, r.cells ?? {}])), [homeroomRows])
  const engineReassign = useMemo<RepairReassign[]>(() => data.reassignments
    .filter(r => validRefs.has(r.toRef))
    .map(r => ({ classKey: r.classKey, subject: r.subject, fromTeacherId: r.fromTeacherId, toTeacherId: r.toRef, toTeacherName: engineNames[r.toRef] ?? '？' })),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [data.reassignments, validRefs, engineNames])
  const repairKey = JSON.stringify([engineReassign, subsKey, data.moveLessons, data.relax])
  const [repair, setRepair] = useState<{ key: string; conflicts: RepairConflict[]; heldIds: string[]; noMove: RepairOption | null; error?: string } | null>(null)
  const [repairBusy, setRepairBusy] = useState(false)
  useEffect(() => {
    if (!open || !repairIn || step !== 3 || repair?.key === repairKey || !engineReassign.length) return
    setRepairBusy(true)
    const t = setTimeout(() => {
      try {
        const r = new EventRepair({ input: repairIn.event, baseInput: repairIn.base, placed, hrCells, classTeacher: config.classTeacher, reassign: engineReassign, noCoordinate: tmpRefs, moveIds: data.moveLessons, relax: data.relax, offEntries })
        const ev0 = r.clean ? r.evaluate([]) : null
        setRepair({ key: repairKey, conflicts: r.conflicts, heldIds: r.heldLessonIds, noMove: ev0 && ev0.ok ? ev0.option : null })
      } catch (e) {
        setRepair({ key: repairKey, conflicts: [], heldIds: [], noMove: null, error: e instanceof Error ? e.message : String(e) })
      } finally { setRepairBusy(false) }
    }, 30)
    return () => clearTimeout(t)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, repairKey, repairIn])
  const conflictIds = useMemo(() => new Set((repair?.conflicts ?? []).flatMap(c => c.lessonIds)), [repair])

  // ── ③ 找方案（Web Worker） ──
  const workerRef = useRef<Worker | null>(null)
  useEffect(() => () => workerRef.current?.terminate(), [])
  const searchKey = JSON.stringify([repairKey, data.exclusions])
  const [search, setSearch] = useState<{ key: string; running: boolean; found: number; ms: number; result: RepairSearchResult | null; error?: string } | null>(null)
  const [pick, setPick] = useState<string | null>(null)
  const preferKey = useRef<string | null>(null)
  /** 接受建議時看到的那個方案：重新找（全校）時不一定搜得到（多一層的調法），一律列進候選。 */
  const [pinned, setPinned] = useState<{ relax: string; opt: RepairOption } | null>(null)
  function runSearch() {
    if (!repairIn) return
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
        // 剛接受了某個建議：先選那個建議看到的方案（找得到的話）
        const want = preferKey.current; preferKey.current = null
        // 不在前 5 名也沒關係：接受的那個方案會釘在列表最上面（optionList 的 pinned）
        const o = m.result?.options.find(x => x.key === want) ?? m.result?.options[0]
        if (want) setPick(want); else if (o) setPick(o.key)
        w.terminate(); if (workerRef.current === w) workerRef.current = null
      }
    }
    const req: RepairRequest = { input: repairIn.event, baseInput: repairIn.base, offEntries, placed, hrCells, classTeacher: config.classTeacher, reassign: engineReassign, noCoordinate: tmpRefs, moveIds: data.moveLessons, relax: data.relax, exclusions: data.exclusions, timeMs: 20000, limit: 5 }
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

  // ── 找不到方案時：系統一條一條試「放寬哪一條就有路」，一次只問課務組一個 ──
  type Suggestion = { add: string[]; found: number; complete: boolean; best: RepairOption; scoped?: boolean }   // scoped＝只在幾位老師之間找（張數不代表全校）
  const [suggest, setSuggest] = useState<{ key: string; running: boolean; trying: string; tried: number; total: number; list: Suggestion[]; idx: number } | null>(null)
  const suggestRun = useRef(0)
  const trialRef = useRef<{ w: Worker; done: (r: RepairSearchResult | null) => void } | null>(null)
  function stopTrials() {
    suggestRun.current++
    const t = trialRef.current; trialRef.current = null
    if (t) { t.w.terminate(); t.done(null) }
  }
  useEffect(() => () => stopTrials(), [])
  /** 規則 key 的名稱（建議卡片、已放寬清單用）。 */
  function relaxLabel(k: string): string {
    if (k === NO_ROLLBACK_KEY) return '不回溯（原本的老師回來後也要上得了）'
    if (k.startsWith(OFF_RELAX_PREFIX)) { const e = offEntries.find(x => OFF_RELAX_PREFIX + x.id === k); return e ? `${e.label}（${offSlotsText(e.slots)}）的不排課` : '某一筆個人不排課' }
    if (k.startsWith('must:')) return `必須級「${MUST_RELAX_KNOWN.find(m => `must:${m.key}` === k)?.label ?? search?.result?.diag?.rules.find(r => r.key === k)?.label ?? k.slice(5)}」`
    const h = HARD_RELAX.find(x => x.key === k)
    return h ? `「${h.label}」` : k
  }
  function trialSearch(relax: string[], timeMs: number, freeze: string[] = []): Promise<RepairSearchResult | null> {
    const inp = inputsFor(relax)
    if (!inp) return Promise.resolve(null)
    return new Promise(resolve => {
      const w = new Worker(new URL('./event-repair.worker.ts', import.meta.url))
      const done = (r: RepairSearchResult | null) => { if (trialRef.current?.w === w) trialRef.current = null; w.terminate(); resolve(r) }
      trialRef.current = { w, done }
      w.onmessage = (e: MessageEvent<{ type: string; result?: RepairSearchResult }>) => { if (e.data.type !== 'progress') done(e.data.result ?? null) }
      w.onerror = () => done(null)
      const req: RepairRequest = { input: inp.event, baseInput: inp.base, offEntries, placed, hrCells, classTeacher: config.classTeacher, reassign: engineReassign, noCoordinate: tmpRefs, moveIds: data.moveLessons, relax,
        exclusions: freeze.length ? { ...data.exclusions, teacherIds: Array.from(new Set([...data.exclusions.teacherIds, ...freeze])) } : data.exclusions, timeMs, limit: 5 }
      w.postMessage(req)
    })
  }
  async function runSuggest(key: string, diag: RepairDiag) {
    stopTrials()
    const run = suggestRun.current
    const alive = () => suggestRun.current === run
    const cur = data.relax
    const can = (k: string) => !cur.includes(k) && (HARD_RELAX.some(h => h.key === k) || k.startsWith('must:') || k.startsWith(OFF_RELAX_PREFIX) || k === NO_ROLLBACK_KEY)
    // 先試「造成那堂要搬」的規則（放寬它那堂就不用搬），再照擋下次數
    const causes = (repair?.key === repairKey ? repair.conflicts : []).filter(c => c.rule && c.kind !== 'move' && c.kind !== 'clash').map(c => c.rule!)
    const singles = Array.from(new Set([...causes, ...diag.rules.filter(r => r.relaxable).map(r => r.key)])).filter(can).slice(0, 6)
    const list: Suggestion[] = []
    const tried = new Set<string>()
    let total = singles.length, n = 0
    setSuggest({ key, running: true, trying: '', tried: 0, total, list: [], idx: 0 })
    /** 試一組放寬。mustUse：放寬某一筆個人不排課時，只收真的用到那一筆的方案（沒用到＝放寬它沒意義）。 */
    const attempt = async (add: string[], mustUse?: string, freeze: string[] = []): Promise<RepairSearchResult | null> => {
      const sig = [...add].sort().join('|')
      if (tried.has(sig)) return null
      tried.add(sig)
      setSuggest(s => s && s.key === key ? { ...s, trying: add.map(relaxLabel).join('＋'), tried: n, total } : s)
      const r = await trialSearch([...cur, ...add], 8000, freeze)
      n++
      if (!alive()) return null
      const best = r?.options.find(o => !mustUse || o.violations.some(v => v.includes(mustUse)))
      if (r && best && !list.some(x => x.best.key === best.key)) {
        list.push({ add, found: r.found, complete: r.complete, best })
        setSuggest(s => s && s.key === key ? { ...s, list: [...list], tried: n } : s)
      }
      return r
    }
    const results: { add: string[]; r: RepairSearchResult | null }[] = []
    for (const k of singles) { const r = await attempt([k]); if (!alive()) return; results.push({ add: [k], r }) }
    // 放寬一條都不夠：試兩條（這一條＋放寬它之後擋最多的那條）
    if (!list.length) {
      const pairs: string[][] = []
      for (const { add, r } of results) {
        const k2 = r?.diag?.rules.find(x => x.relaxable && can(x.key) && !add.includes(x.key))?.key
        if (k2) pairs.push([...add, k2])
      }
      if (singles.length >= 2) pairs.push([singles[0], singles[1]])
      total += Math.min(pairs.length, 4)
      for (const pr of pairs.slice(0, 4)) { await attempt(pr); if (!alive()) return }
    }
    // 個人不排課：要搬的課那一班的老師，在那幾節剛好有個人不排課的那一筆（課務組可能知道那天其實可以排）。
    // 擋下次數看不出來（同分的別種調法已經夠了），所以另外試：單獨放寬、和第一個可行的建議一起放寬
    const heldLessons = (repair?.key === repairKey ? repair.heldIds : []).map(id => lessonById.get(id)).filter((l): l is PlacedResult => Boolean(l))
    const offCands = offEntries.filter(e => can(OFF_RELAX_PREFIX + e.id) && heldLessons.some(h =>
      h.teacherId !== e.teacherId && e.slots.some(x => slotsOf(h).includes(x)) && evPlaced.some(l => l.classKey === h.classKey && (l.teacherId === e.teacherId || l.coTeacherId === e.teacherId)))).slice(0, 4)
    const okRes = results.find(x => x.r?.options.length)   // 第一個可行的單條放寬
    const bases = okRes ? okRes.r!.options.slice(0, 3) : []
    // 「只讓某幾位老師動」＝其他人全部鎖住。只上導師課的導師不在 evPlaced 裡，要另外加，不然全校導師都能動、小範圍變大範圍
    const everyone = Array.from(new Set([...evPlaced.flatMap(l => [l.teacherId, l.coTeacherId ?? '']), ...Object.values(config.classTeacher)].filter(Boolean)))
    const keepMovable = new Set([...tmpRefs, ...heldLessons.map(h => h.teacherId)])
    const heldCls = new Set(heldLessons.map(h => h.classKey))
    const classmates = Array.from(new Set([...evPlaced.filter(l => heldCls.has(l.classKey)).flatMap(l => [l.teacherId, l.coTeacherId ?? '']),
      ...Array.from(heldCls).map(ck => config.classTeacher[ck] ?? '')].filter(t => t && !keepMovable.has(t))))
    total += offCands.reduce((s, e) => s + 1 + classmates.filter(t => t !== e.teacherId).length + bases.length, 0)
    const better = (x: RepairOption, y: RepairOption) => x.coordinate.length - y.coordinate.length || x.cells - y.cells || x.softDelta - y.softDelta
    for (const e of offCands) {
      const k = OFF_RELAX_PREFIX + e.id
      await attempt([k], e.label); if (!alive()) return
      // 像課務組手排：放寬這一筆之後，只讓這位老師＋少數幾位老師動，其他人全鎖住。範圍小很快搜完；
      // 全校一起搜的話，多一層的調法在時間內找不到。兩種小範圍：
      //   ① 這位老師＋要搬的班的任一位老師（兩人之間調得開就是最省事的）
      //   ② 這位老師＋第一個可行建議的前幾名方案裡的人（換掉其中一段）
      const add = okRes ? [...okRes.add, k] : [k]
      const groups = [...classmates.filter(t => t !== e.teacherId).map(t => [t]), ...bases.map(o => o.coordinate.map(c => c.teacherId))]
      let bestE: RepairOption | null = null
      for (const g of groups) {
        const allow = new Set([e.teacherId, ...g])
        setSuggest(s => s && s.key === key ? { ...s, trying: add.map(relaxLabel).join('＋'), tried: n, total } : s)
        const r = await trialSearch([...cur, ...add], 3000, everyone.filter(t => !allow.has(t) && !keepMovable.has(t)))
        n++
        if (!alive()) return
        const c = r?.options.find(x => x.violations.some(v => v.includes(e.label)))
        if (c && (!bestE || better(c, bestE) < 0)) bestE = c
      }
      if (bestE && !list.some(x => x.best.key === bestE!.key)) {
        list.push({ add, found: 0, complete: false, best: bestE, scoped: true })
        setSuggest(s => s && s.key === key ? { ...s, list: [...list], tried: n } : s)
      }
    }
    setSuggest(s => s && s.key === key ? { ...s, running: false, trying: '', tried: n } : s)
  }
  useEffect(() => {
    const r = search?.result
    if (!search || search.running || search.error || !r || r.options.length || !r.diag || step !== 3) return
    if (suggest?.key === search.key) return
    void runSuggest(search.key, r.diag)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, step])
  useEffect(() => { if (suggest && suggest.key !== searchKey) { stopTrials(); setSuggest(null) } },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [searchKey])

  /** 這個方案的完整列表（含「另一邊最好的」若不在前 5 名）。 */
  const optionList = useMemo(() => {
    const r = search?.result
    if (!r) return [] as { opt: RepairOption; tag: string | null; n: number | null }[]
    const pin = pinned && pinned.relax === [...data.relax].sort().join('|') ? pinned.opt : null
    // n＝排名（前 5 名才有）；不在前 5 名的另外附上、只顯示標籤
    const out: { opt: RepairOption; tag: string | null; n: number | null }[] = r.options.map((opt, i) => ({ opt, tag: pin && opt.key === pin.key ? '你接受的建議' : null, n: i + 1 }))
    for (const sd of r.sides) if (sd.best && !out.some(x => x.opt.key === sd.best!.key)) out.push({ opt: sd.best, tag: '另一邊最好的', n: null })
    if (pin && !out.some(x => x.opt.key === pin.key)) out.unshift({ opt: pin, tag: '你接受的建議', n: null })
    return out
  }, [search, pinned, data.relax])
  const picked = optionList.find(x => x.opt.key === pick)?.opt ?? null

  async function adopt(opt: RepairOption) {
    const chosen = { moves: opt.moves, hrMoves: opt.hrMoves, softDelta: opt.softDelta, coordinate: opt.coordinate.map(p => p.teacherId), desc: opt.lines.join('\n'), violations: opt.violations }
    const row = await save({ status: 'coordinating', data: { ...data, chosen, checklist: {} } })
    if (row) setStep(4)
  }
  async function backToDraft() {
    if (!confirm('回到登記中？\n\n目前選的方案和協調勾選會清掉。')) return
    const row = await save({ status: 'draft', data: { ...data, chosen: null, checklist: {} } })
    if (row) setStep(data.moveLessons.length ? 3 : 1)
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
    for (const [s, cs] of Object.entries(contextCells(tid))) for (const c of cs) if (opts.showBlocked || c.tone === 'native') push(m, s, c)
    return m
  }
  function classCells(ck: string, list: PlacedResult[], hr: Record<string, string>, opts: { highlight?: Map<string, Tone>; hrTone?: Map<string, Tone> } = {}): Record<string, CellView[]> {
    const m: Record<string, CellView[]> = {}
    const occ = new Set<string>()
    for (const l of list) {
      if (l.classKey !== ck || isNativeLessonId(l.id)) continue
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
      // 換授課老師：原老師放進「接職務／調整課務」那一欄（他的其他課照舊自己留），接手的人當成已選好帳號的那位「代課」
      upd(d => {
        const people = [...d.people]
        if (!people.some(p => p.teacherId === from)) people.push({ teacherId: from, role: 'successor' })
        const substitutes = people.some(p => p.teacherId === ps.toTeacherId) || d.substitutes.some(s => s.ref === ps.toTeacherId)
          ? d.substitutes
          : [...d.substitutes, { ref: ps.toTeacherId, name: teacherNames[ps.toTeacherId] ?? '', employmentType: props.hourlyTeacherIds.includes(ps.toTeacherId) ? 'hourly' as const : 'substitute' as const }]
        const reassignments = d.reassignments.filter(r => groupKey(r.classKey, r.subject, r.fromTeacherId) !== groupKey(ps.classKey, ps.subject, from))
        reassignments.push({ classKey: ps.classKey, subject: ps.subject, fromTeacherId: from, toRef: ps.toTeacherId })
        return { ...d, people, substitutes, reassignments }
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
  const STEPS: { n: 1 | 2 | 3 | 4; label: string }[] = [{ n: 1, label: '登記異動' }, { n: 3, label: '調課候選' }, { n: 4, label: '協調與發布' }]
  const canGo = (n: 1 | 2 | 3 | 4) => {
    if (!ev) return false
    if (ev.status === 'coordinating' || ev.status === 'published') return n === 4
    if (n === 1) return true
    if (step1Issues.length) return false
    if (n === 2) return true
    if (n === 3) return data.moveLessons.length > 0 || Boolean(repair?.key === repairKey && repair.conflicts.length)
    return false
  }
  /** ① 下一步：選了調課（或系統查到 ① 看不出來的問題）就到調課候選；都沒有就直接採用「不用調課」，進入協調與發布。 */
  async function finishRegister() {
    if (!canGo(2) || !repairIn) return
    if (data.moveLessons.length) { await go(3); return }
    setRepairBusy(true)
    await new Promise(r => setTimeout(r, 30))
    let noMove: RepairOption | null = null, clean = false
    try {
      const r = new EventRepair({ input: repairIn.event, baseInput: repairIn.base, placed, hrCells, classTeacher: config.classTeacher, reassign: engineReassign, noCoordinate: tmpRefs, moveIds: data.moveLessons, relax: data.relax, offEntries })
      const ev0 = r.clean ? r.evaluate([]) : null
      noMove = ev0 && ev0.ok ? ev0.option : null
      clean = r.clean
      setRepair({ key: repairKey, conflicts: r.conflicts, heldIds: r.heldLessonIds, noMove })
    } catch (e) {
      setRepair({ key: repairKey, conflicts: [], heldIds: [], noMove: null, error: e instanceof Error ? e.message : String(e) })
    } finally { setRepairBusy(false) }
    // 採用「不用調課」會把整份資料（含還沒存的修改）一起存，不必先另存一次（連存兩次第二次會因版本對不上被擋）
    if (clean && noMove && editable) { await adopt(noMove); return }
    if (dirty && editable) { const row = await save(); if (!row) return }
    setStep(3)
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
                  {'①②③'[STEPS.indexOf(s)]} {s.label}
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

          {/* ── ① 登記異動（StaffEventRegister：A 誰請假誰接職務 → B 攤開課表分課 → C 代課的課表） ── */}
          {ev && step === 1 && (
            <StaffEventRegister
              data={data} upd={upd} editable={editable}
              title={title} onTitle={t => { setTitle(t); setDirty(true) }}
              groupsByTeacher={groupsByTeacher} groupByKey={groupByKey} evPlaced={evPlaced}
              nameOf={nameOf} roles={roles} works={works} allocConfig={allocConfig}
              allTeachers={allTeachers} teacherNames={teacherNames} hourlyTeacherIds={props.hourlyTeacherIds} substituteTeacherIds={props.substituteTeacherIds}
              contextCells={contextCells} blockedSlots={blockedSlots}
              hoursBefore={hoursBefore} hoursAfter={hoursAfter}
              problems={step1Issues} canNext={canGo(2)} busy={busy || repairBusy} onNext={finishRegister}
              nextLabel={data.moveLessons.length ? '下一步：調課候選 →' : '下一步：協調與發布 →'}
            />
          )}

          {/* ── ③ 候選方案 ── */}
          {ev && step === 3 && (
            <div className="flex gap-4 items-start">
              <div className="w-[520px] flex-none space-y-3">
                {(repairBusy || repair?.key !== repairKey) && <div className="text-xs text-zinc-500">計算中…（把換人套進正式課表，逐堂檢查）</div>}
                {repair?.key === repairKey && !repairBusy && repair.error && <div className="card text-sm text-red-700">計算失敗：{repair.error}</div>}
                {repair?.key === repairKey && !repairBusy && !repair.error && (() => {
                  const mv = repair.conflicts.filter(c => c.kind === 'move'), other = repair.conflicts.filter(c => c.kind !== 'move')
                  if (!repair.conflicts.length) return (
                    <div className="card p-3 text-sm text-green-700 space-y-1">
                      <div>✓ 沒有要調課的課，也沒有其他問題——不需要調課。</div>
                      {repair.noMove && <PenaltyNote delta={repair.noMove.softDelta} breakdown={repair.noMove.breakdown} />}
                      {repair.noMove && editable && <button onClick={() => adopt(repair.noMove!)} disabled={busy} className="btn btn-primary text-xs py-0.5">進入協調與發布 →</button>}
                    </div>
                  )
                  return (
                    <div className="card p-3 space-y-1">
                      {mv.length > 0 && <div className="text-xs font-medium text-sky-800">要調課（{mv.length}）：① 選了「…上，但要調課」的課</div>}
                      {mv.map((c, i) => <div key={`m${i}`} className="text-xs text-sky-800">・{c.text}</div>)}
                      {other.length > 0 && <div className="text-xs font-medium text-red-700 pt-1">系統另外查到的問題（{other.length}）：① 的課表看不出來，不解決就不能發布，下面的方案會一起處理</div>}
                      {other.map((c, i) => <div key={`o${i}`} className="text-xs text-red-700">・{c.kind === 'must' ? '換人後新出現的必須級違規：' : ''}{c.text}</div>)}
                      <button onClick={() => setStep(1)} className="btn btn-secondary text-xs py-0.5">← 回去改分課</button>
                    </div>
                  )
                })()}
                <div className="card space-y-2 p-3">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">調課候選</span>
                    <span className="text-xs text-zinc-500">排序：要協調的人少 → 動的格數少 → 分數好</span>
                    {search?.running
                      ? <button onClick={stopSearch} className="btn btn-secondary text-xs py-0 ml-auto">停止</button>
                      : <button onClick={runSearch} disabled={!repairIn} className="btn btn-secondary text-xs py-0 ml-auto">重新找</button>}
                  </div>
                  {!data.relax.includes(NO_ROLLBACK_KEY) && <div className="text-xs text-zinc-500">換到的時間也要讓原本的老師回來後上得了（請假結束沿用新課表、不回溯）：不會換進他的不排課、本土語或已經有課的時間。</div>}
                  {search?.running && <div className="text-xs text-zinc-500">搜尋中…已找到 {search.found} 個合法調法（{Math.round(search.ms / 1000)} 秒）</div>}
                  {search && !search.running && search.result && (
                    <div className="text-xs text-zinc-500">
                      {search.result.complete ? '搜完' : '時間到'}・{Math.round(search.result.elapsedMs / 1000)} 秒・合法調法 {search.result.found} 個
                      {search.result.reason && <div className="text-red-600">{search.result.reason}</div>}
                    </div>
                  )}
                  {/* 已放寬的（隨時可以恢復） */}
                  {data.relax.length > 0 && (
                    <div className="text-xs text-rose-700 space-y-0.5">
                      {data.relax.map(k => (
                        <div key={k} className="flex items-center gap-2">
                          <span>已放寬：{relaxLabel(k)}</span>
                          {editable && <button onClick={() => upd(d => ({ ...d, relax: d.relax.filter(x => x !== k) }))} disabled={busy} className="text-[11px] text-zinc-500 hover:underline">恢復</button>}
                        </div>
                      ))}
                    </div>
                  )}
                  {/* 找不到時：一次問一個「這件事可以接受嗎？」 */}
                  {suggest && suggest.key === search?.key && (() => {
                    const cur = suggest.list[suggest.idx]
                    if (!cur) return (
                      <div className="text-xs border border-amber-200 bg-amber-50/50 rounded-sm px-2 py-1.5 space-y-1">
                        {suggest.running
                          ? <div className="text-zinc-600">找不到完全不違規的調法。系統正在試放寬哪一條就有路…（{suggest.tried}／{suggest.total}{suggest.trying ? `：${suggest.trying}` : ''}）</div>
                          : <div className="text-zinc-700">{suggest.list.length ? '沒有其他建議了。' : '放寬一兩條規則也找不到調法。'}可以回 ① 改分課（例如這堂改給別人上、或請另一位代課），或展開下面「全部規則」自己勾。</div>}
                        {suggest.list.length > 0 && (
                          <div className="flex gap-2">
                            <button onClick={() => setSuggest(s => s && { ...s, idx: s.list.length - 1 })} className="btn btn-secondary text-xs py-0">← 上一個</button>
                            {!suggest.running && <button onClick={() => setSuggest(s => s && { ...s, idx: 0 })} className="btn btn-secondary text-xs py-0">從第一個建議重新看</button>}
                          </div>
                        )}
                      </div>
                    )
                    const b = cur.best
                    return (
                      <div className="text-xs border border-amber-300 bg-amber-50 rounded-sm px-2.5 py-2 space-y-1.5">
                        <div className="text-zinc-600">找不到完全不違規的調法。<span className="text-zinc-400">建議 {suggest.idx + 1}／{suggest.list.length}{suggest.running ? '（還在找其他的）' : ''}</span></div>
                        <div className="text-sm font-medium text-zinc-800">下面這件事可以接受嗎？</div>
                        <div className="space-y-0.5 text-rose-700">
                          {b.violations.length ? b.violations.slice(0, 5).map((v, k) => <div key={k}>✕ {v}</div>) : <div>（放寬後最好的方案其實沒碰到它）</div>}
                          {b.violations.length > 5 && <div className="text-zinc-400">…還有 {b.violations.length - 5} 處</div>}
                        </div>
                        <div className="text-zinc-600">可以的話，放寬{cur.add.map(relaxLabel).join('＋')}，{cur.scoped ? '就可以這樣調：' : `就有 ${cur.found}${cur.complete ? ' 個' : ' 個以上'}方案；最好的`}要協調 {b.coordinate.length} 人（{b.coordinate.map(p => p.name).join('、') || '不用找人'}）、動 {b.cells} 格。</div>
                        <details className="text-zinc-600"><summary className="cursor-pointer text-zinc-500">怎麼調</summary><div className="pl-3">{b.lines.map((ln, k) => <div key={k}>・{ln}</div>)}</div></details>
                        <div className="flex gap-2 pt-0.5">
                          {suggest.idx > 0 && <button onClick={() => setSuggest(s => s && { ...s, idx: s.idx - 1 })} className="btn btn-secondary text-xs py-0.5">← 上一個</button>}
                          {editable && <button onClick={() => {
                            const nextRelax = Array.from(new Set([...data.relax, ...cur.add]))
                            preferKey.current = b.key
                            setPinned({ relax: [...nextRelax].sort().join('|'), opt: b })
                            upd(d => ({ ...d, relax: Array.from(new Set([...d.relax, ...cur.add])) }))
                          }} disabled={busy} className="btn btn-primary text-xs py-0.5">可以接受，放寬</button>}
                          <button onClick={() => setSuggest(s => s && { ...s, idx: s.idx + 1 })} className="btn btn-secondary text-xs py-0.5">不行，看下一個</button>
                        </div>
                      </div>
                    )
                  })()}
                  {search && !search.running && search.result?.diag && (() => {
                    const dg = search.result.diag
                    return (
                      <details className="text-xs border border-zinc-200 rounded-sm px-2 py-1.5 space-y-1.5">
                        <summary className="cursor-pointer text-zinc-500">為什麼找不到（詳細）</summary>
                        {dg.leaf.length > 0 && (
                          <div className="space-y-0.5">
                            <div className="text-zinc-600">試了 {dg.tried.toLocaleString()} 種完整的調法（每一堂都找到時間），都被擋下：</div>
                            {dg.leaf.map((f, i) => <div key={i} className="text-zinc-800">・{f.text}<span className="text-zinc-400">（{f.count.toLocaleString()} 種）</span></div>)}
                          </div>
                        )}
                        {dg.fill.map((f, i) => (
                          <details key={i} open={i === 0}>
                            <summary className="cursor-pointer text-zinc-700">{f.title}</summary>
                            <div className="pl-3 pt-0.5 space-y-0.5 text-zinc-600">{f.lines.map((x, j) => <div key={j}>・{x}</div>)}</div>
                          </details>
                        ))}
                        {dg.held.map((h, i) => (
                          <div key={i} className="space-y-0.5">
                            <div className="text-zinc-700">{h.label}：</div>
                            <div className="pl-3 text-zinc-600">{h.lines.map((x, j) => <div key={j}>・{x}</div>)}</div>
                          </div>
                        ))}
                      </details>
                    )
                  })()}
                  {search?.error && <div className="text-xs text-red-600">{search.error}</div>}
                  {search?.result && search.result.sides.length > 1 && (
                    <div className="text-xs bg-zinc-50 border border-zinc-200 rounded-sm px-2 py-1 space-y-0.5">
                      <div className="text-zinc-600">搬哪一邊比較省：</div>
                      {search.result.sides.map((sd, i) => (
                        <div key={i} className="text-zinc-700">
                          ・搬 {sd.heldIds.map(id => { const l = lessonById.get(id); return l ? `${l.classLabel}${l.subject}（${lessonWhen(l)}）` : id }).join('＋')}：
                          {sd.best ? `最少協調 ${sd.best.coordinate.length} 人、動 ${sd.best.cells} 格（扣分 ${sd.best.softDelta >= 0 ? '+' : ''}${sd.best.softDelta}）`
                            : sd.worseThan ? `比前 5 名都差（要協調 ${sd.worseThan.coordinate} 人以上，或同人數動超過 ${sd.worseThan.cells} 格）` : '找不到'}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                {/* 規則勾選：取消打勾＝願意放寬，重新找 */}
                {(() => {
                  const dg = search && !search.running ? search.result?.diag : undefined
                  const count = new Map((dg?.rules ?? []).map(r => [r.key, r.count]))
                  // ① 看不出來、系統另外查到的問題：是哪條規則造成的（放寬那條，那堂課就不用搬）
                  const cause = new Map<string, number>()
                  if (repair?.key === repairKey) for (const c of repair.conflicts) if (c.rule && c.kind !== 'move' && c.kind !== 'clash') cause.set(c.rule, (cause.get(c.rule) ?? 0) + 1)
                  const relax = new Set(data.relax)
                  const extraMust = (dg?.rules ?? []).filter(r => r.key.startsWith('must:') && !MUST_RELAX_KNOWN.some(m => `must:${m.key}` === r.key))
                  if (repair?.key === repairKey) for (const c of repair.conflicts) {
                    const k = c.rule
                    if (k?.startsWith('must:') && !MUST_RELAX_KNOWN.some(m => `must:${m.key}` === k) && !extraMust.some(r => r.key === k)) extraMust.push({ key: k, label: c.text.split('：')[0], count: 0, relaxable: true })
                  }
                  const unknownRelaxed = data.relax.filter(k => k.startsWith('must:') && !MUST_RELAX_KNOWN.some(m => `must:${m.key}` === k) && !extraMust.some(r => r.key === k))
                  const fixed = (dg?.rules ?? []).filter(r => !r.relaxable)
                  // 個人不排課：放寬了的、這次有擋到的，一筆一筆列（只放寬那一筆，不是全校的不排課都放掉）
                  const offShown = offEntries.filter(e => { const k = OFF_RELAX_PREFIX + e.id; return relax.has(k) || (count.get(k) ?? 0) > 0 || (cause.get(k) ?? 0) > 0 })
                    .sort((a, b) => ((cause.get(OFF_RELAX_PREFIX + b.id) ?? 0) - (cause.get(OFF_RELAX_PREFIX + a.id) ?? 0)) || ((count.get(OFF_RELAX_PREFIX + b.id) ?? 0) - (count.get(OFF_RELAX_PREFIX + a.id) ?? 0)))
                  const offRest = offEntries.filter(e => !offShown.includes(e)).sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant'))
                  const toggle = (k: string) => upd(d => ({ ...d, relax: d.relax.includes(k) ? d.relax.filter(x => x !== k) : [...d.relax, k] }))
                  const row = (k: string, label: string) => {
                    const n = count.get(k) ?? 0, c = cause.get(k) ?? 0
                    return (
                      <label key={k} className={`flex items-center gap-1.5 text-xs cursor-pointer ${relax.has(k) ? 'text-rose-700' : 'text-zinc-700'}`}>
                        <input type="checkbox" checked={!relax.has(k)} onChange={() => toggle(k)} disabled={!editable || busy} />
                        <span>{label}</span>
                        {relax.has(k) && <span className="text-[11px]">（已放寬）</span>}
                        <span className="ml-auto flex gap-2 text-[11px] text-red-600 tabular-nums">
                          {c > 0 && <span className="px-1 rounded-sm bg-red-100">造成 {c} 堂要搬</span>}
                          {n > 0 && <span>擋下 {n.toLocaleString()} 次</span>}
                        </span>
                      </label>
                    )
                  }
                  return (
                    <details className="card p-3">
                      <summary className="cursor-pointer text-sm font-medium text-zinc-600">
                        全部規則（進階：自己勾選）{data.relax.length > 0 && <span className="ml-2 text-xs font-normal text-rose-700">放寬了 {data.relax.length} 條</span>}
                      </summary>
                      <div className="pt-2 space-y-2">
                        <div className="text-xs text-zinc-500">打勾＝一定要守。找不到方案時先看「造成 N 堂要搬」（放寬它，那堂課就可以留在原位），再看「擋下」最多的；取消打勾後系統會重新找，找到的方案會寫出實際碰到哪幾條，讓你判斷能不能接受。</div>
                        <div className="space-y-0.5">
                          <div className="text-xs font-medium text-zinc-600">硬規則</div>
                          {HARD_RELAX.map(h => (
                            <div key={h.key}>
                              {row(h.key, h.key === 'teacherOff' ? `${h.label}（全校）` : h.label)}
                              {h.key === 'teacherOff' && (
                                <div className="pl-5 py-0.5 space-y-0.5 border-l border-zinc-200 ml-1.5">
                                  <div className="text-[11px] text-zinc-500">只放寬某一位老師的某一筆不排課（例如課務組知道那天其實可以排）：</div>
                                  {offShown.map(e => row(OFF_RELAX_PREFIX + e.id, `${e.label}・${offSlotsText(e.slots)}`))}
                                  {editable && offRest.length > 0 && (
                                    <select value="" disabled={busy} onChange={ev => { const k = ev.target.value; if (k) upd(d => ({ ...d, relax: Array.from(new Set([...d.relax, k])) })) }}
                                      className="input text-xs py-0.5 w-full">
                                      <option value="">＋ 選一筆不排課放寬…</option>
                                      {offRest.map(e => <option key={e.id} value={OFF_RELAX_PREFIX + e.id}>{e.label}・{offSlotsText(e.slots)}</option>)}
                                    </select>
                                  )}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                        <div className="space-y-0.5">
                          <div className="text-xs font-medium text-zinc-600">必須級（權重）</div>
                          {MUST_RELAX_KNOWN.map(m => row(`must:${m.key}`, m.label))}
                          {extraMust.map(r => row(r.key, r.label))}
                          {unknownRelaxed.map(k => row(k, k.slice(5)))}
                        </div>
                        <div className="space-y-0.5">
                          <div className="text-xs font-medium text-zinc-600">人員異動</div>
                          {row(NO_ROLLBACK_KEY, '不回溯：原本的老師回來後也要上得了')}
                        </div>
                        <div className="text-[11px] text-zinc-400">
                          不能放寬：老師同一節只能上一堂、班級同一節只能一堂、本土語的時間、鎖課與不可排的時段、連堂不跨午休。
                          {fixed.length > 0 && <> 這次擋下的：{fixed.map(r => `${r.label} ${r.count.toLocaleString()} 次`).join('、')}。</>}
                        </div>
                      </div>
                    </details>
                  )
                })()}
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
                {optionList.map(({ opt, tag, n }) => (
                  <div key={opt.key} onClick={() => setPick(opt.key)}
                    className={`card p-3 space-y-1 cursor-pointer ${pick === opt.key ? 'border-zinc-800 ring-1 ring-zinc-800' : 'hover:border-zinc-400'}`}>
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-medium text-zinc-800">{[n ? `方案 ${n}` : '', tag ?? ''].filter(Boolean).join('・')}</span>
                      <span className="text-zinc-600">協調 <b>{opt.coordinate.length}</b> 人・動 <b>{opt.cells}</b> 格・扣分 <b className={opt.softDelta > 0 ? 'text-amber-700' : 'text-green-700'}>{opt.softDelta >= 0 ? '+' : ''}{opt.softDelta}</b>{opt.softDelta > 0 ? '（變差）' : opt.softDelta < 0 ? '（變好）' : ''}</span>
                      {editable && <button onClick={e => { e.stopPropagation(); void adopt(opt) }} disabled={busy} className="btn btn-primary text-xs py-0 ml-auto">採用這個方案</button>}
                    </div>
                    <div className="text-xs text-zinc-700 space-y-0.5">{opt.lines.map((ln, k) => <div key={k}>・{ln}</div>)}</div>
                    <div className="text-xs text-zinc-500">要協調：{opt.coordinate.length ? opt.coordinate.map(p => p.name).join('、') : '（不用找人，只動代課自己的課）'}</div>
                    {opt.breakdown.length > 0 && <div className="text-[11px] text-zinc-400">扣分：{opt.breakdown.slice(0, 4).map(b => `${b.label} ${b.delta > 0 ? '+' : ''}${b.delta}`).join('・')}</div>}
                    {opt.warnings.map((w, k) => <div key={k} className="text-[11px] text-amber-700">⚠ {w}</div>)}
                    {opt.violations.length > 0 && (
                      <div className="text-[11px] text-rose-700 border-t border-rose-100 pt-1 space-y-0.5">
                        <div className="font-medium">放寬的規則，這個方案碰到 {opt.violations.length} 處：</div>
                        {opt.violations.map((v, k) => <div key={k}>✕ {v}</div>)}
                      </div>
                    )}
                    {data.relax.length > 0 && !opt.violations.length && <div className="text-[11px] text-green-700">✓ 沒有碰到放寬的規則</div>}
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
                    <div className="text-sm font-medium">採用的方案 <span className="text-xs font-normal text-zinc-500">扣分 {data.chosen.softDelta >= 0 ? '+' : ''}{data.chosen.softDelta}{data.chosen.softDelta > 0 ? '（變差）' : data.chosen.softDelta < 0 ? '（變好）' : ''}</span></div>
                    <div className="text-xs text-zinc-700 space-y-0.5">{data.chosen.desc ? data.chosen.desc.split('\n').map((ln, k) => <div key={k}>・{ln}</div>) : <div>（不需要調課，只換人）</div>}</div>
                    {data.chosen.violations.length > 0 && (
                      <div className="text-xs text-rose-700 border border-rose-200 bg-rose-50/50 rounded-sm px-2 py-1 space-y-0.5">
                        <div className="font-medium">這個方案放寬了規則，碰到 {data.chosen.violations.length} 處（課務組已確認可以接受）：</div>
                        {data.chosen.violations.map((v, k) => <div key={k}>✕ {v}</div>)}
                      </div>
                    )}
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
                        eventInput={repairIn?.event ?? null} baseInput={repairIn?.base ?? null} offEntries={offEntries} classTeacher={config.classTeacher} reassign={engineReassign} noCoordinate={tmpRefs}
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

/** ② 不用調課時：跟原本的課表比，扣分多了還是少了（正的是變差）。只是提醒，不擋發布。 */
function PenaltyNote({ delta, breakdown }: { delta: number; breakdown: { label: string; delta: number }[] }) {
  const worse = breakdown.filter(b => b.delta > 0).slice(0, 4), better = breakdown.filter(b => b.delta < 0).slice(0, 4)
  const fmt = (bs: typeof breakdown) => bs.map(b => `${b.label} ${b.delta > 0 ? '+' : '−'}${Math.abs(b.delta)}`).join('、')
  return (
    <div className="text-xs text-zinc-500 space-y-0.5">
      <div>跟原本的課表比：{delta > 0 ? <>扣分多 <b className="text-amber-700">{delta}</b>（變差一點）</> : delta < 0 ? <>扣分少 <b className="text-green-700">{-delta}</b>（變好）</> : '扣分不變'}。只是提醒，不擋發布。</div>
      {worse.length > 0 && <div className="text-[11px] text-zinc-400">變差的：{fmt(worse)}</div>}
      {better.length > 0 && <div className="text-[11px] text-zinc-400">變好的：{fmt(better)}</div>}
    </div>
  )
}
