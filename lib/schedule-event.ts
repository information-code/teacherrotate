/** 人員異動調課：資料結構與正規化（前後端共用）。設計見 docs/人員異動調課功能設計計畫.md。
 *
 *  一筆異動＝一次人事事件（例：「A 產假」）。草稿存在 schedule_event.data（migration 049），
 *  不存進 schedule_plan：協調可能拖好幾天，期間任何一次調課存檔都會整份覆寫 plan。 */

import { weekdayCounts, rangesOverlap } from './overtime'
import { classLabel, subjectClassKey, parseSlotKey, HOMEROOM_SELF, OFF_CATEGORY_LABEL, DEFAULT_PERIODS, type ScheduleConfig } from './scheduling'
import type { PlacedResult, EngineInput, RepairOffEntry } from './schedule-engine'

export type ScheduleEventStatus = 'draft' | 'coordinating' | 'published' | 'cancelled'
export const EVENT_STATUS_LABEL: Record<ScheduleEventStatus, string> = {
  draft: '登記中', coordinating: '協調中', published: '已發布', cancelled: '已取消',
}
/** 還沒發布、也沒取消＝進行中（同一學年度同時只能有一筆，資料庫有唯一索引擋）。 */
export const ACTIVE_EVENT_STATUSES: ScheduleEventStatus[] = ['draft', 'coordinating']

/** 這次異動裡的人：請假者／接替職務的校內老師／其他加進來的老師（他們的課也列進去向表）。 */
export type EventPersonRole = 'leave' | 'successor' | 'other'
export interface EventPerson {
  teacherId: string
  role: EventPersonRole
  /** 接職務的人：接誰的職務（請假者，或鏈上另一位接職務的人）。沒填＝第一位請假者。新職務＝那個人的職務（系統帶入，不用填）。 */
  replaces?: string
}

/** 代課：校內既有老師（ref＝profile id），或還沒找到人的待聘代課（ref＝'tmp:xxxxxxxx'）。
 *  待聘代課到發布時才建帳號——中途取消就不會留下多餘帳號；建好的 id 記在 createdId，發布重試時沿用。 */
export interface EventSubstitute {
  ref: string
  name: string
  employmentType: 'substitute' | 'hourly'   // 代理／鐘點（引擎對這兩種「一天只上 1 節」有規則）
  createdId?: string
}

/** 職務異動：只做紀錄，不改輪動資料（要跟學校討論；之後「輪動分數按在職時間比例」會讀這裡）。
 *  startDate＝職務起日，可能早於課表發布日（請假 12/15 開始、課表 12/30 才發布）。 */
export interface EventRoleChange { teacherId: string; fromWork: string; toWork: string; startDate: string }

/** 去向：某班某科改由誰上（單位＝某班某科，同班同科每一節跟著同一位老師）。
 *  toRef＝profile id，或待聘代課的 'tmp:' 代號。 */
export interface EventReassign { classKey: string; subject: string; fromTeacherId: string; toRef: string }

/** 協調不成時課務組標記的「不要動」：重新找方案時這些一律不搬。 */
export interface EventExclusions { lessonIds: string[]; teacherIds: string[]; classKeys: string[] }

/** 採用的方案：科任課搬到哪、導師課（照導師已填的科目）從哪格搬到哪格。 */
export interface EventMove { id: string; day: number; period: number }
export interface EventHrMove { classKey: string; from: string; to: string; subject: string; pair?: boolean /* 單雙週連堂另一週的導師課 */ }
export interface EventChosen {
  moves: EventMove[]
  hrMoves: EventHrMove[]
  softDelta: number
  coordinate: string[]      // 要協調的人（teacher id）
  desc: string
  /** 課務組取消打勾放寬的規則，這個方案實際碰到的（白話）。沒放寬＝空。 */
  violations: string[]
}

/** 發布結果（只有發布 API 會寫；草稿 API 一律沿用資料庫裡的值）。 */
export interface EventPublishInfo {
  at: string
  planAt: string                 // 寫入後課表的 generated_at
  accounts: { ref: string; id: string; name: string }[]   // 這次建立的待聘帳號
  issues: string[]               // 課表寫進去之後，其餘步驟沒成功的（要人工補）
}
/** 超鐘點調整做過了沒（發布後的視窗；按「先略過」也記一筆，之後可再打開）。 */
export interface EventOvertimeInfo { at: string; skipped: boolean; log: string[] }

export interface ScheduleEventData {
  people: EventPerson[]
  substitutes: EventSubstitute[]
  roleChanges: EventRoleChange[]
  reassignments: EventReassign[]
  /** 要調課的課（lesson id）：① 點紅格選「調課」的那幾節。還是由換人後的老師上，第 ③ 步只幫這些課換時間。 */
  moveLessons: string[]
  /** 課務組取消打勾、願意放寬的規則（硬規則 key、'must:<必須級 key>'、'off:<個人不排課 id>'、'noRollback'）。空＝全部都要守。 */
  relax: string[]
  exclusions: EventExclusions
  chosen: EventChosen | null
  checklist: Record<string, boolean>   // teacher id → 已協調（只是提醒，不擋發布）
  note: string
  publish: EventPublishInfo | null
  overtime: EventOvertimeInfo | null
}

export const TMP_REF_PREFIX = 'tmp:'
export const isTmpRef = (ref: string) => ref.startsWith(TMP_REF_PREFIX)

/** 代課的稱呼：有填名字就用名字；沒填時，只有一位待聘就叫「代課」，好幾位依序叫「代課甲、代課乙…」。
 *  代課通常是排完課才去找的人，所以名字可以空著。 */
export function substituteLabel(subs: EventSubstitute[], ref: string): string {
  const s = subs.find(x => x.ref === ref)
  if (s?.name.trim()) return s.name.trim()
  const tmp = subs.filter(x => isTmpRef(x.ref))
  const i = tmp.findIndex(x => x.ref === ref)
  if (tmp.length <= 1 || i < 0) return '代課'
  return `代課${'甲乙丙丁戊己庚辛壬癸'[i] ?? String(i + 1)}`
}
/** 發布時建立待聘帳號用的名字：沒填名字就叫「待聘代課」「待聘代課甲」…，之後到白名單改。 */
export const pendingAccountName = (subs: EventSubstitute[], s: EventSubstitute) => s.name.trim() || `待聘${substituteLabel(subs, s.ref)}`
export function newTmpRef(): string {
  const r = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : Math.random().toString(16).slice(2) + Date.now().toString(16)
  return TMP_REF_PREFIX + r.replace(/-/g, '').slice(0, 8)
}

export function emptyEventData(): ScheduleEventData {
  return { people: [], substitutes: [], roleChanges: [], reassignments: [], moveLessons: [], relax: [], exclusions: { lessonIds: [], teacherIds: [], classKeys: [] }, chosen: null, checklist: {}, note: '', publish: null, overtime: null }
}

// ── 正規化：API 收到的 data 一律過這裡，丟掉格式不對的項目，不信任前端 ──
const MAX = 500
const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : NaN)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, MAX) : [])
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s))
const isSlot = (s: string) => /^[1-5]-[1-9]$/.test(s)
const isClassKey = (s: string) => /^[1-6]-\d{1,2}$/.test(s)
const uniqStr = (v: unknown) => Array.from(new Set(arr(v).map(x => str(x)).filter(Boolean)))

export function normalizeEventData(raw: unknown): ScheduleEventData {
  const d = obj(raw)
  const ROLES: EventPersonRole[] = ['leave', 'successor', 'other']
  const seenPeople = new Set<string>()
  const people: EventPerson[] = []
  for (const p of arr(d.people).map(obj)) {
    const teacherId = str(p.teacherId), role = ROLES.includes(p.role as EventPersonRole) ? p.role as EventPersonRole : null
    if (!teacherId || !role || seenPeople.has(teacherId)) continue
    const replaces = str(p.replaces)
    seenPeople.add(teacherId); people.push({ teacherId, role, ...(replaces && replaces !== teacherId ? { replaces } : {}) })
  }
  const seenSubs = new Set<string>()
  const substitutes: EventSubstitute[] = []
  for (const s of arr(d.substitutes).map(obj)) {
    const ref = str(s.ref), name = str(s.name, 40)
    if (!ref || seenSubs.has(ref)) continue
    const createdId = str(s.createdId)
    seenSubs.add(ref)
    substitutes.push({ ref, name, employmentType: s.employmentType === 'hourly' ? 'hourly' : 'substitute', ...(createdId ? { createdId } : {}) })
  }
  const roleChanges: EventRoleChange[] = arr(d.roleChanges).map(obj)
    .map(r => ({ teacherId: str(r.teacherId), fromWork: str(r.fromWork, 40), toWork: str(r.toWork, 40), startDate: str(r.startDate, 10) }))
    .filter(r => r.teacherId && r.toWork && (r.startDate === '' || isDate(r.startDate)))
  const seenRe = new Set<string>()
  const reassignments: EventReassign[] = []
  for (const r of arr(d.reassignments).map(obj)) {
    const x = { classKey: str(r.classKey, 8), subject: str(r.subject, 40), fromTeacherId: str(r.fromTeacherId), toRef: str(r.toRef) }
    const k = `${x.classKey}|${x.subject}|${x.fromTeacherId}`
    if (!isClassKey(x.classKey) || !x.subject || !x.fromTeacherId || !x.toRef || x.toRef === x.fromTeacherId || seenRe.has(k)) continue
    seenRe.add(k); reassignments.push(x)
  }
  const ex = obj(d.exclusions)
  const exclusions: EventExclusions = {
    lessonIds: uniqStr(ex.lessonIds), teacherIds: uniqStr(ex.teacherIds),
    classKeys: uniqStr(ex.classKeys).filter(isClassKey),
  }
  let chosen: EventChosen | null = null
  if (d.chosen && typeof d.chosen === 'object') {
    const c = obj(d.chosen)
    const moves: EventMove[] = arr(c.moves).map(obj)
      .map(m => ({ id: str(m.id), day: int(m.day), period: int(m.period) }))
      .filter(m => m.id && m.day >= 1 && m.day <= 5 && m.period >= 1 && m.period <= 9)
    const hrMoves: EventHrMove[] = arr(c.hrMoves).map(obj)
      .map(m => ({ classKey: str(m.classKey, 8), from: str(m.from, 5), to: str(m.to, 5), subject: str(m.subject, 40), ...(m.pair === true ? { pair: true } : {}) }))
      .filter(m => isClassKey(m.classKey) && isSlot(m.from) && isSlot(m.to) && m.subject)
    const softDelta = Number(c.softDelta)
    chosen = { moves, hrMoves, softDelta: Number.isFinite(softDelta) ? softDelta : 0, coordinate: uniqStr(c.coordinate), desc: str(c.desc, 2000),
      violations: arr(c.violations).map(x => str(x, 300)).filter(Boolean).slice(0, 50) }
  }
  const checklist: Record<string, boolean> = {}
  for (const [k, v] of Object.entries(obj(d.checklist)).slice(0, MAX)) if (k) checklist[k.slice(0, 64)] = v === true
  let publish: EventPublishInfo | null = null
  if (d.publish && typeof d.publish === 'object') {
    const p = obj(d.publish)
    publish = {
      at: str(p.at, 40), planAt: str(p.planAt, 40),
      accounts: arr(p.accounts).map(obj).map(a => ({ ref: str(a.ref), id: str(a.id), name: str(a.name, 40) })).filter(a => a.ref && a.id),
      issues: arr(p.issues).map(x => str(x, 500)).filter(Boolean),
    }
  }
  let overtime: EventOvertimeInfo | null = null
  if (d.overtime && typeof d.overtime === 'object') {
    const o = obj(d.overtime)
    overtime = { at: str(o.at, 40), skipped: o.skipped === true, log: arr(o.log).map(x => str(x, 500)).filter(Boolean) }
  }
  return { people, substitutes, roleChanges, reassignments, moveLessons: uniqStr(d.moveLessons),
    relax: uniqStr(d.relax).filter(k => /^((must:)?[A-Za-z0-9_]{1,40}|off:[A-Za-z0-9-]{1,64})$/.test(k)).slice(0, 60), exclusions, chosen, checklist, note: str(d.note, 2000), publish, overtime }
}

/** 狀態能怎麼走（published 只能經由發布 API，不在這裡）。 */
export function canTransition(from: ScheduleEventStatus, to: ScheduleEventStatus): boolean {
  if (from === to) return true
  if (from === 'draft') return to === 'coordinating' || to === 'cancelled'
  if (from === 'coordinating') return to === 'draft' || to === 'cancelled'
  return false   // published／cancelled 是終點
}

// ── 本土語（原班閩南語） ──
// 不在引擎課表裡：時間是鎖課固定的、老師看科任配班「本土語」。人員異動把它當成「時間不能動、可以換人」的課：
// ① 可以點、可以交給別人上，但沒有「但要調課」；撞到別的課就調另一堂。換人寫回科任配班（發布時）。
export const NATIVE_SUBJECT = '本土語'
const NATIVE_ID_PREFIX = 'native|'
export const isNativeLessonId = (id: string) => id.startsWith(NATIVE_ID_PREFIX)

/** 每班本土語鎖課格 × 科任配班的本土語老師 → 一節一堂（id＝native|班|格）。導師自己上、沒指派（直播）的不列。 */
export function nativeClassLessons(
  config: Pick<ScheduleConfig, 'lockTypes' | 'lockCells' | 'subjectClassTeacher'>,
  teacherNames: Record<string, string>,
): PlacedResult[] {
  const nativeTypeIds = new Set(config.lockTypes.filter(t => t.isNative).map(t => t.id))
  const out: PlacedResult[] = []
  for (const [ck, cells] of Object.entries(config.lockCells)) {
    const [g, i] = ck.split('-').map(Number)
    const tid = config.subjectClassTeacher[subjectClassKey(g, i, NATIVE_SUBJECT)] ?? ''
    if (!tid || tid === HOMEROOM_SELF) continue
    for (const [slot, ltid] of Object.entries(cells)) {
      if (!nativeTypeIds.has(ltid)) continue
      const { day, period } = parseSlotKey(slot)
      out.push({
        id: `${NATIVE_ID_PREFIX}${ck}|${slot}`, classKey: ck, grade: g, classLabel: classLabel(g, i), subject: NATIVE_SUBJECT,
        teacherId: tid, teacherName: teacherNames[tid] ?? '', size: 1, parity: 'weekly', day, period, roomId: null,
      })
    }
  }
  return out.sort((a, b) => a.day - b.day || a.period - b.period || a.classKey.localeCompare(b.classKey, undefined, { numeric: true }))
}

/** 換人清單裡的本土語套進科任配班（只換「現在還是原本那位」的班）：引擎才會把那幾節算成接的人的本土語時段。 */
export function applyNativeReassign<T extends Pick<ScheduleConfig, 'subjectClassTeacher'>>(
  config: T,
  reassign: { classKey: string; subject: string; fromTeacherId: string; toRef: string }[],
): T {
  const ns = reassign.filter(r => r.subject === NATIVE_SUBJECT)
  if (!ns.length) return config
  const sct = { ...config.subjectClassTeacher }
  for (const r of ns) {
    const [g, i] = r.classKey.split('-').map(Number)
    const k = subjectClassKey(g, i, NATIVE_SUBJECT)
    if (sct[k] === r.fromTeacherId) sct[k] = r.toRef
  }
  return { ...config, subjectClassTeacher: sct }
}

/** 換人後每位老師每科每年級的節數變化（配課統計同步用）：某班某科的每一堂，週課＝節數、單雙週＝一半。
 *  回傳 teacherRef → 科目 → 年級（字串）→ 增減節數。只看課表裡真的有的課（鎖課、導師自上的不在 placed 裡）。 */
export function reassignHourDeltas(
  placed: { classKey: string; grade: number; subject: string; teacherId: string; size: number; parity: string }[],
  reassign: { classKey: string; subject: string; fromTeacherId: string; toRef: string }[],
): Record<string, Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, Record<string, number>>> = {}
  const bump = (ref: string, subj: string, g: number, h: number) => {
    const bySubj = (out[ref] ??= {}); const byG = (bySubj[subj] ??= {})
    byG[String(g)] = Math.round(((byG[String(g)] ?? 0) + h) * 2) / 2
  }
  for (const r of reassign) {
    let h = 0, grade = 0
    for (const l of placed) {
      if (l.classKey !== r.classKey || l.subject !== r.subject || l.teacherId !== r.fromTeacherId) continue
      h += l.size * (l.parity === 'weekly' ? 1 : 0.5); grade = l.grade
    }
    if (!h) continue
    bump(r.fromTeacherId, r.subject, grade, -h)
    bump(r.toRef, r.subject, grade, h)
  }
  return out
}

// ── 發布後的超鐘點調整（④-1）：前後端共用的資料形狀與「預設新時段」規則 ──

/** 新課表裡老師的一節課（超鐘點時段的候選）。 */
export interface OtCourse { weekday: number; period: number; class_name: string; domain: string }
/** 被這次異動牽動、在新課表裡對不上的超鐘點時段（發布 API 算好給前端）。 */
export interface OtAffected {
  slotId: string
  rowId: string                  // overtime_teachers.id（清冊列）
  planId: string; planName: string; planStart: string; planEnd: string
  canManage: boolean             // 計畫互不相碰：別人建的計畫只能看
  teacherId: string | null; name: string; category: string
  isLeave: boolean               // 請假者：舊時段結束，不補
  weekday: number; period: number; class_name: string; domain: string
  start_date: string | null; end_date: string | null
  newCourse: string              // 新課表這一格變成什麼（空字串＝沒課了）
  candidates: OtCourse[]         // 這位老師在新課表裡的課
  busy: { slotId: string; weekday: number; period: number; eff: [string, string] }[]   // 同一人（跨計畫）其他已登記的時段
}
export interface OtContext { items: OtAffected[]; skipDates: string[]; today: string }

/** 'YYYY-MM-DD' 加減天數（純字串運算，避開時區）。 */
export function addDaysStr(d: string, n: number): string {
  const [y, m, day] = d.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, day) + n * 86400000)
  const p = (x: number) => String(x).padStart(2, '0')
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}`
}
/** 台灣的今天（伺服器在 UTC 也要算對）。 */
export function todayTW(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
}
/** 時段實際生效區間（NULL＝整個計畫期程）。 */
export const otEff = (x: Pick<OtAffected, 'start_date' | 'end_date' | 'planStart' | 'planEnd'>): [string, string] =>
  [x.start_date ?? x.planStart, x.end_date ?? x.planEnd]
/** 這個分界日之下，這一筆還有沒有要處理（分界日當天以前照舊；整段都在分界日以前就不用動）。 */
export const otNeedsSplit = (x: OtAffected, cutoff: string) => otEff(x)[1] > cutoff

/** 預設的新時段（規則見設計文件 ④-1）：
 *  1. 從老師新課表的課挑，排除同一人在重疊日期已登記的節次（這次一起切段的舊時段不算，分界日後就空出來了）；
 *  2. 分界日隔天到時段結束，實際上課天數最多的星期幾（國定假日、特殊不上課日不算）；
 *  3. 一樣多：原本那一天 → 星期一到五；同一天選最早的一節。
 *  請假者不補（null）。同一人有好幾筆時依序挑，挑過的節次後面不再用。 */
export function defaultOtDecisions(ctx: OtContext, cutoff: string): Record<string, OtCourse | null> {
  const skip = new Set(ctx.skipDates)
  const splitting = new Set(ctx.items.filter(x => otNeedsSplit(x, cutoff)).map(x => x.slotId))
  const taken = new Map<string, { weekday: number; period: number; eff: [string, string] }[]>()
  const out: Record<string, OtCourse | null> = {}
  const order = ctx.items.filter(x => splitting.has(x.slotId))
    .sort((a, b) => (a.teacherId ?? a.name).localeCompare(b.teacherId ?? b.name) || a.weekday - b.weekday || a.period - b.period)
  for (const it of order) {
    if (it.isLeave) { out[it.slotId] = null; continue }
    const start = addDaysStr(cutoff, 1), end = otEff(it)[1]
    if (start > end) { out[it.slotId] = null; continue }
    const who = it.teacherId ?? `name:${it.name}`
    const mine = taken.get(who) ?? []
    const clash = (w: number, p: number) =>
      it.busy.some(b => !splitting.has(b.slotId) && b.weekday === w && b.period === p && rangesOverlap(b.eff[0], b.eff[1], start, end))
      || mine.some(b => b.weekday === w && b.period === p && rangesOverlap(b.eff[0], b.eff[1], start, end))
    const cands = it.candidates.filter(c => !clash(c.weekday, c.period))
    if (!cands.length) { out[it.slotId] = null; continue }
    const counts = weekdayCounts(start, end, skip)
    cands.sort((a, b) =>
      counts[b.weekday - 1] - counts[a.weekday - 1]
      || Number(b.weekday === it.weekday) - Number(a.weekday === it.weekday)
      || a.weekday - b.weekday || a.period - b.period)
    const c = cands[0]
    out[it.slotId] = c
    taken.set(who, [...mine, { weekday: c.weekday, period: c.period, eff: [start, end] }])
  }
  return out
}

/** 超鐘點套用的計畫（純計算，API 照這個寫；先整批檢查衝突，全部過了才寫，不會寫到一半卡住）。
 *  notStarted＝時段在分界日之後才開始：直接刪掉（不補）或原地換節次，日期不變。
 *  其餘：舊時段改成 [生效起, 分界日]，新時段 [分界日隔天, 原本的結束日]。 */
export interface OtApplyStep {
  it: OtAffected
  next: OtCourse | null
  notStarted: boolean
  oldRange: [string, string] | null
  newRange: [string, string] | null
}
export function planOtApply(ctx: OtContext, cutoff: string, decisions: { slotId: string; next: { weekday: number; period: number } | null }[]):
  { steps: OtApplyStep[]; blocked: OtAffected[]; problems: string[] } {
  const DZ = ['', '一', '二', '三', '四', '五']
  const day = (w: number, p: number) => `週${DZ[w]}第${p}節`
  const byId = new Map(ctx.items.map(x => [x.slotId, x]))
  const steps: OtApplyStep[] = [], blocked: OtAffected[] = [], problems: string[] = []
  for (const d of decisions) {
    const it = byId.get(d.slotId)
    if (!it) { problems.push('有一筆時段不在這次異動牽動的範圍內（請重新打開視窗）'); continue }
    if (!otNeedsSplit(it, cutoff)) continue
    if (!it.canManage) { blocked.push(it); continue }
    let next: OtCourse | null = null
    if (d.next) {
      next = it.candidates.find(c => c.weekday === d.next!.weekday && c.period === d.next!.period) ?? null
      if (!next) { problems.push(`${it.name} 的新時段 ${day(d.next.weekday, d.next.period)} 不是這位老師新課表裡的課`); continue }
    }
    const [s, e] = otEff(it)
    const notStarted = cutoff < s
    steps.push({
      it, next, notStarted,
      oldRange: notStarted ? null : [s, cutoff],
      newRange: next ? (notStarted ? [s, e] : [addDaysStr(cutoff, 1), e]) : null,
    })
  }
  // 衝突：同一人、同星期節次、日期重疊（這批要收尾的舊時段用收尾後的日期算；同批新加的也要互相避開）
  const touched = new Set(steps.map(p => p.it.slotId))
  const whoOf = (x: OtAffected) => x.teacherId ?? `name:${x.name}`
  const added: { who: string; weekday: number; period: number; eff: [string, string] }[] = []
  for (const st of steps) {
    if (!st.next || !st.newRange) continue
    const who = whoOf(st.it)
    const all = [
      ...st.it.busy.filter(b => !touched.has(b.slotId)),
      ...steps.filter(q => whoOf(q.it) === who && q.oldRange).map(q => ({ weekday: q.it.weekday, period: q.it.period, eff: q.oldRange! })),
      ...added.filter(a => a.who === who),
    ]
    const c = all.find(b => b.weekday === st.next!.weekday && b.period === st.next!.period && rangesOverlap(b.eff[0], b.eff[1], st.newRange![0], st.newRange![1]))
    if (c) problems.push(`${st.it.name} ${day(st.next.weekday, st.next.period)} 在 ${c.eff[0]}～${c.eff[1]} 已經有超鐘點時段`)
    else added.push({ who, weekday: st.next.weekday, period: st.next.period, eff: st.newRange })
  }
  return { steps, blocked, problems }
}

// ── 放寬某一筆個人不排課（② 規則勾選）──
/** 不排課時段的白話：週二整天、週五 5–7 節。 */
export function offSlotsText(slots: string[]): string {
  const byDay = new Map<number, number[]>()
  for (const k of slots) { const q = parseSlotKey(k); (byDay.get(q.day) ?? byDay.set(q.day, []).get(q.day)!).push(q.period) }
  return Array.from(byDay.entries()).sort((a, b) => a[0] - b[0]).map(([d, ps]) => {
    ps.sort((a, b) => a - b)
    const day = `週${'一二三四五'[d - 1]}`
    if (ps.length >= DEFAULT_PERIODS && ps[0] === 1) return `${day}整天`
    const runs: string[] = []
    for (let i = 0; i < ps.length;) { let j = i; while (j + 1 < ps.length && ps[j + 1] === ps[j] + 1) j++; runs.push(i === j ? `${ps[i]}` : `${ps[i]}–${ps[j]}`); i = j + 1 }
    return `${day} ${runs.join('、')} 節`
  }).join('、')
}
/** 排課設定裡每一筆個人不排課（mode＝off）。label＝「老師「說明」」。 */
export function offEntriesOf(config: ScheduleConfig, names: Record<string, string>): RepairOffEntry[] {
  return config.personalOff.filter(p => p.mode !== 'on' && p.slots.length)
    .map(p => ({ id: p.id, teacherId: p.teacherId, slots: [...p.slots], label: `${names[p.teacherId] ?? '老師'}「${p.note.trim() || OFF_CATEGORY_LABEL[p.category] || '不排課'}」` }))
}
/** 拿掉那幾筆不排課之後少掉的格（老師 → 格）＝要放寬的格；別的來源（另一筆、年級共同、外師…）還擋著的格不算。 */
export function releasedBlocked(full: EngineInput, without: EngineInput): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [tid, ss] of Object.entries(full.teacherBlocked)) {
    const still = new Set(without.teacherBlocked[tid] ?? [])
    const freed = ss.filter(x => !still.has(x))
    if (freed.length) out[tid] = freed
  }
  return out
}
