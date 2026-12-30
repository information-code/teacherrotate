import 'server-only'
import { randomUUID } from 'crypto'
import { supabaseAdmin } from './supabase/admin'
import { getAdminAccess } from './staff-server'
import { normalizeEventData, isTmpRef, reassignHourDeltas, pendingAccountName, nativeClassLessons, NATIVE_SUBJECT, type ScheduleEventData } from './schedule-event'
import { subjectClassKey, classLabel, DAY_LABEL, normalizeScheduleConfig } from './scheduling'
import { defaultTeacherAllocation, allocRole, homeroomGrade, type TeacherAllocation } from './allocation'
import { VIRTUAL_EMAIL_DOMAIN } from './utils'
import { createPlanVersion } from './schedule-version-server'
import { analyzeEventOvertime } from './schedule-event-server'
import type { PlacedResult } from './schedule-engine'

/** 人員異動：發布（設計文件 ④）。body:
 *  { id, expectedUpdatedAt, planAt, placed: [{ id, teacherId, day, period, roomId }], hrCells: { classKey: cells }, dryRun }
 *
 *  新課表由前端用 EventRepair.materialize 算（排課引擎只在瀏覽器跑），這裡不信任它：
 *  逐堂比對目前的正式課表，只允許「換人清單裡的換人」和「採用方案裡的搬移」兩種變化，其餘一律擋下。
 *
 *  dryRun＝只算出要寫入的全部內容列出來，不寫資料庫（驗收、發布前預覽都用這個）。
 *
 *  寫入順序（沒有跨表交易，所以把「課表」當成唯一的分界點）：
 *    1. 待聘帳號（建好的 id 立刻記回異動，重試時沿用，不會多建）
 *    2. 版本 v1（發布前；版本紀錄最新一份就是它的話沿用）、v2（發布後）
 *    3. 課表（樂觀鎖：planAt 對不上就整個不做，並刪掉剛建的版本）
 *    4. 之後的導師課、科任配班、排課標記、配課統計、異動紀錄：任何一步失敗都不回頭，列進 issues 讓人補 */

type Lesson = PlacedResult & { coTeacherId?: string; autoAssigned?: boolean }
type Slim = { id: string; teacherId: string; day: number; period: number; roomId: string | null }

const sameInstant = (a: string | null | undefined, b: string | null | undefined) => {
  if (!a || !b) return a === b
  const x = Date.parse(a), y = Date.parse(b)
  return Number.isNaN(x) || Number.isNaN(y) ? a === b : x === y
}
const slotZh = (s: string) => { const [d, p] = s.split('-'); return `${DAY_LABEL[Number(d)]}第${p}節` }
const spans = (q: { day: number; period: number; size: number }) =>
  Array.from({ length: Math.max(1, q.size) }, (_, k) => `${q.day}-${q.period + k}`)
const sigOf = (list: { id: string; day: number; period: number; teacherId: string }[]) =>
  list.map(l => `${l.id}@${l.day}-${l.period}@${l.teacherId}`).sort().join('|')
const ckLabel = (ck: string) => { const [g, i] = ck.split('-').map(Number); return classLabel(g, i) }
/** 換人清單裡的本土語（原班）：超鐘點比對發布前／後的週課務時，各自套回原本／新的老師（待聘換成建好的帳號 id）。 */
export const nativeMovesOf = (rs: ScheduleEventData['reassignments'], resolve: (ref: string) => string = x => x) =>
  rs.filter(r => r.subject === NATIVE_SUBJECT).map(r => ({ classKey: r.classKey, fromTeacherId: r.fromTeacherId, toTeacherId: resolve(r.toRef) }))
export interface PublishResult { status: number; json: Record<string, unknown> }
const bad = (error: string, status = 400, extra: Record<string, unknown> = {}): PublishResult => ({ status, json: { error, ...extra } })
const okJson = (json: Record<string, unknown>): PublishResult => ({ status: 200, json })

/** 測試／驗收用：直接給一筆異動（不從資料庫讀），只能 dry-run。 */
export interface InjectedEvent { id: string; year: number; title: string; status: string; data: unknown; updated_at: string }

export async function runEventPublish(opts: { userId: string; body: Record<string, unknown>; event?: InjectedEvent }): Promise<PublishResult> {
  const body = opts.body as Record<string, any>   // eslint-disable-line @typescript-eslint/no-explicit-any
  const user = { id: opts.userId }
  const id = typeof body?.id === 'string' ? body.id : (opts.event?.id ?? '')
  const dryRun = opts.event ? true : body?.dryRun !== false
  if (!id) return bad('缺少異動 id')

  // ── 異動 ──
  const { data: evRow } = opts.event
    ? { data: opts.event }
    : await supabaseAdmin.from('schedule_event').select('id, year, title, status, data, updated_at').eq('id', id).maybeSingle()
  if (!evRow) return bad('找不到這筆異動', 404)
  if (evRow.status === 'published') return bad('這筆異動已經發布過了')
  if (evRow.status !== 'coordinating') return bad('要先選好方案、進入「協調中」才能發布')
  if (typeof body.expectedUpdatedAt === 'string' && !sameInstant(evRow.updated_at, body.expectedUpdatedAt)) {
    return bad('這筆異動在你操作期間被別人改過了，請重新載入', 409, { conflict: true })
  }
  const data = normalizeEventData(evRow.data)
  const chosen = data.chosen
  if (!chosen) return bad('還沒選方案')
  const year = evRow.year as number

  // ── 正式課表（前端算新課表時用的那一份） ──
  const { data: planRow } = await supabaseAdmin.from('schedule_plan').select('plan, generated_at').eq('year', year).maybeSingle()
  const plan = (planRow?.plan ?? null) as (Record<string, unknown> & { placed?: Lesson[]; adjustments?: unknown[]; status?: string }) | null
  if (!plan || !Array.isArray(plan.placed)) return bad('找不到正式課表')
  if (plan.status !== 'published' && plan.status !== 'final') return bad('課表目前不是發布狀態，不能用人員異動發布')
  if (!sameInstant(planRow?.generated_at, body.planAt)) {
    return bad('正式課表剛剛被改過了：請重新檢查方案再發布', 409, { stale: true })
  }
  const cur = plan.placed

  // ── 逐堂比對：只允許換人清單與方案搬移 ──
  const sub = new Map<string, Slim>()
  for (const x of Array.isArray(body.placed) ? body.placed : []) {
    const s = x as Record<string, unknown>
    const slim: Slim = {
      id: String(s.id ?? ''), teacherId: String(s.teacherId ?? ''),
      day: Number(s.day), period: Number(s.period), roomId: typeof s.roomId === 'string' && s.roomId ? s.roomId : null,
    }
    if (!slim.id || !slim.teacherId || !Number.isInteger(slim.day) || !Number.isInteger(slim.period)) return bad('新課表格式錯誤')
    sub.set(slim.id, slim)
  }
  if (sub.size !== cur.length || cur.some(l => !sub.has(l.id))) return bad('新課表的課和正式課表對不上（課表在協調期間被改過？）請重新檢查方案', 409, { stale: true })
  const reKey = (ck: string, subj: string, tid: string) => `${ck}|${subj}|${tid}`
  const reMap = new Map(data.reassignments.map(r => [reKey(r.classKey, r.subject, r.fromTeacherId), r.toRef]))
  const used = new Set<string>()
  const moveMap = new Map(chosen.moves.map(m => [m.id, m]))
  const tmpSubs = new Map(data.substitutes.filter(s => isTmpRef(s.ref)).map(s => [s.ref, s]))
  for (const l of cur) {
    const s = sub.get(l.id)!
    const k = reKey(l.classKey, l.subject, l.teacherId)
    const wantT = reMap.get(k) ?? l.teacherId
    if (reMap.has(k)) used.add(k)
    if (s.teacherId !== wantT) return bad(`${l.classLabel} ${l.subject} 的老師和換人清單不一致`, 409, { stale: true })
    const m = moveMap.get(l.id)
    const want = m ? { day: m.day, period: m.period } : { day: l.day, period: l.period }
    if (s.day !== want.day || s.period !== want.period) return bad(`${l.classLabel} ${l.subject} 的位置和採用的方案不一致`, 409, { stale: true })
  }
  const unused = data.reassignments.filter(r => r.subject !== NATIVE_SUBJECT && !used.has(reKey(r.classKey, r.subject, r.fromTeacherId)))
  if (unused.length) return bad(`課表上已經沒有 ${unused.map(r => `${ckLabel(r.classKey)}${r.subject}`).join('、')} 這門課（課表在協調期間被改過？）`, 409, { stale: true })

  // ── 名字、接課的人 ──
  const refIds = Array.from(new Set([...cur.map(l => l.teacherId), ...data.reassignments.flatMap(r => [r.fromTeacherId, r.toRef])].filter(x => x && !isTmpRef(x))))
  const { data: profs } = await supabaseAdmin.from('profiles').select('id, name, employment_type, status').in('id', refIds)
  const prof = new Map((profs ?? []).map(p => [p.id, p]))
  for (const r of data.reassignments) {
    if (isTmpRef(r.toRef) ? !tmpSubs.has(r.toRef) : !prof.has(r.toRef)) return bad(`${ckLabel(r.classKey)}${r.subject} 的去向找不到人`)
  }
  const tmpUsed = Array.from(new Set(data.reassignments.map(r => r.toRef).filter(isTmpRef))).map(ref => tmpSubs.get(ref)!)
  const accountIds = new Map<string, string>()   // tmp ref → 真的帳號 id
  for (const s of tmpUsed) if (s.createdId) accountIds.set(s.ref, s.createdId)
  const resolve = (ref: string) => (isTmpRef(ref) ? accountIds.get(ref) ?? ref : ref)
  const tmpOf = (ref: string) => tmpUsed.find(s => s.ref === ref || s.createdId === ref || accountIds.get(s.ref) === ref)
  const nameOf = (ref: string) => { const t = tmpOf(ref); return t ? pendingAccountName(data.substitutes, t) : (prof.get(ref)?.name ?? '？') }

  // ── 導師課 ──
  const { data: hrRows } = await supabaseAdmin.from('schedule_homeroom').select('class_key, cells').eq('year', year)
  const hrNow: Record<string, Record<string, string>> = Object.fromEntries((hrRows ?? []).map(r => [r.class_key, (r.cells ?? {}) as Record<string, string>]))
  const hrAllowed = new Set([...chosen.hrMoves.map(m => m.classKey), ...cur.filter(l => moveMap.has(l.id)).map(l => l.classKey)])
  const hrNext: Record<string, Record<string, string>> = {}
  for (const [ck, cells] of Object.entries((body.hrCells ?? {}) as Record<string, unknown>)) {
    if (!cells || typeof cells !== 'object' || Array.isArray(cells)) return bad('導師課格式錯誤')
    const clean: Record<string, string> = {}
    for (const [s, v] of Object.entries(cells as Record<string, unknown>)) {
      if (!/^[1-5]-[1-9]$/.test(s) || typeof v !== 'string') return bad('導師課格式錯誤')
      if (v) clean[s] = v
    }
    if (JSON.stringify(Object.entries(clean).sort()) === JSON.stringify(Object.entries(hrNow[ck] ?? {}).filter(([, v]) => v).sort())) continue
    if (!(ck in hrNow)) return bad(`找不到 ${ckLabel(ck)} 的導師課資料`)
    if (!hrAllowed.has(ck)) return bad(`${ckLabel(ck)} 的導師課不在這個方案裡`, 409, { stale: true })
    hrNext[ck] = clean
  }
  const hrChanges = Object.entries(hrNext).map(([ck, cells]) => {
    const old = hrNow[ck] ?? {}
    const slots = Array.from(new Set([...Object.keys(old), ...Object.keys(cells)])).sort()
    return { classKey: ck, label: ckLabel(ck), lines: slots.filter(s => (old[s] ?? '') !== (cells[s] ?? '')).map(s => `${slotZh(s)}：${old[s] || '（空）'} → ${cells[s] || '（空）'}`) }
  })

  // ── 科任配班、排課標記 ──
  const { data: schRow } = await supabaseAdmin.from('schedule_config').select('config').eq('year', year).maybeSingle()
  const rawCfg = (schRow?.config ?? {}) as Record<string, unknown>
  // 本土語（原班）不在課表裡：照設定核對——這班還有本土語鎖課、配班還是原本那位
  const nativeCur = nativeClassLessons(normalizeScheduleConfig(rawCfg), {}) as Lesson[]
  const nativeStale = data.reassignments.filter(r => r.subject === NATIVE_SUBJECT && !nativeCur.some(l => l.classKey === r.classKey && l.teacherId === r.fromTeacherId))
  if (nativeStale.length) return bad(`${nativeStale.map(r => ckLabel(r.classKey)).join('、')} 的本土語已經不是原本的老師上（科任配班在協調期間被改過？）請回到登記重新指定`, 409, { stale: true })
  const sct = { ...((rawCfg.subjectClassTeacher ?? {}) as Record<string, string>) }
  const sctChanges: { key: string; label: string; from: string; to: string }[] = []
  for (const r of data.reassignments) {
    const [g, i] = r.classKey.split('-').map(Number)
    const key = subjectClassKey(g, i, r.subject)
    const before = sct[key] ?? ''
    sct[key] = r.toRef   // 待聘的先放代號，寫入前換成帳號 id
    sctChanges.push({ key, label: `${ckLabel(r.classKey)} ${r.subject}`, from: before ? nameOf(before) : '（未指定）', to: nameOf(r.toRef) })
  }
  // 交出去的課所在格，原老師的排課標記跟著課走（引擎評估方案時也是這樣算的）
  const handed = new Map<string, Set<string>>()
  for (const l of cur) {
    if (!reMap.has(reKey(l.classKey, l.subject, l.teacherId))) continue
    const set = handed.get(l.teacherId) ?? handed.set(l.teacherId, new Set()).get(l.teacherId)!
    for (const s of spans(l)) set.add(s)
  }
  const markChanges: string[] = []
  type RawOff = { teacherId?: string; mode?: string; slots?: string[] } & Record<string, unknown>
  const offNext = (Array.isArray(rawCfg.personalOff) ? rawCfg.personalOff as RawOff[] : []).flatMap(p => {
    const gone = p.mode === 'on' && p.teacherId ? handed.get(p.teacherId) : undefined
    if (!gone) return [p]
    const keep = (p.slots ?? []).filter(s => !gone.has(s))
    const drop = (p.slots ?? []).filter(s => gone.has(s))
    if (drop.length) markChanges.push(`${nameOf(p.teacherId!)} ${drop.map(slotZh).join('、')} 的排課標記拿掉（這幾格的課交出去了）`)
    return keep.length ? [{ ...p, slots: keep }] : []
  })

  // ── 配課統計（④-2） ──
  const deltas = reassignHourDeltas([...cur, ...nativeCur], data.reassignments)   // 本土語每班節數＝鎖課格數
  const realRefs = Object.keys(deltas).filter(r => !isTmpRef(r))
  const { data: allocRows } = realRefs.length
    ? await supabaseAdmin.from('allocation').select('teacher_id, data').eq('year', year).in('teacher_id', realRefs)
    : { data: [] as { teacher_id: string; data: unknown }[] }
  const allocOf = new Map((allocRows ?? []).map(a => [a.teacher_id, a.data as TeacherAllocation]))
  const noRow = realRefs.filter(r => !allocOf.has(r) && prof.get(r)?.employment_type !== 'hourly' && prof.get(r)?.employment_type !== 'substitute')
  const { data: rots } = noRow.length
    ? await supabaseAdmin.from('rotations').select('teacher_id, work, grade').eq('year', year).in('teacher_id', noRow)
    : { data: [] as { teacher_id: string; work: string; grade: number | null }[] }
  const warnings: string[] = []
  const allocSkipped: string[] = []
  const allocNext = new Map<string, TeacherAllocation>()
  const allocChanges: { teacher: string; subject: string; grade: string; before: number; after: number }[] = []
  for (const [ref, bySubj] of Object.entries(deltas)) {
    let base = isTmpRef(ref) ? null : allocOf.get(ref) ?? null
    if (!base) {
      const emp = isTmpRef(ref) ? tmpSubs.get(ref)!.employmentType : prof.get(ref)?.employment_type
      if (emp === 'hourly') base = defaultTeacherAllocation('subject', '鐘點教師', null)
      else if (emp === 'substitute') base = defaultTeacherAllocation('subject', '代理科任', null)
      else {
        const rot = (rots ?? []).find(r => r.teacher_id === ref)
        const role = allocRole(rot?.work)
        if (!rot || role === 'none') { allocSkipped.push(`${nameOf(ref)} 今年沒有配課資料，節數沒辦法同步（請到配課統計手動補）`); continue }
        base = defaultTeacherAllocation(role, rot.work, role === 'homeroom' ? homeroomGrade(rot.work, rot.grade ?? null) : null)
      }
    }
    const sgh: Record<string, Record<string, number>> = JSON.parse(JSON.stringify(base.subjectGradeHours ?? {}))
    for (const [subj, byGrade] of Object.entries(bySubj)) for (const [g, d] of Object.entries(byGrade)) {
      const before = Number(sgh[subj]?.[g]) || 0
      const after = Math.max(0, Math.round((before + d) * 2) / 2)
      if (before !== after) allocChanges.push({ teacher: nameOf(ref), subject: subj, grade: g, before, after })
      if (d < 0 && before + d < 0) warnings.push(`${nameOf(ref)} ${subj} ${g} 年級原本只記 ${before} 節，扣 ${-d} 節後以 0 計`)
      if (after > 0) (sgh[subj] ??= {})[g] = after
      else if (sgh[subj]) { delete sgh[subj][g]; if (!Object.keys(sgh[subj]).length) delete sgh[subj] }
    }
    const next: TeacherAllocation = { ...base, subjectGradeHours: sgh }
    if (base.work === '代理科任') next.subjects = Array.from(new Set([...(base.subjects ?? []), ...Object.keys(sgh)]))
    allocNext.set(ref, next)
  }
  if (allocChanges.some(c => c.after < c.before)) {
    warnings.push('配課統計的職務和基本節數是讀輪動資料的；職務異動這次只做紀錄，所以接替者、請假者在配課統計會顯示節數不足（預期內，等輪動資料改了就正常）。')
  }

  // ── 調整紀錄 ──
  const byPair = new Map<string, string[]>()
  for (const r of data.reassignments) {
    const k = `${nameOf(r.fromTeacherId)}→${nameOf(r.toRef)}`
    ;(byPair.get(k) ?? byPair.set(k, []).get(k)!).push(`${ckLabel(r.classKey)}${r.subject}`)
  }
  const reDesc = Array.from(byPair.entries()).map(([k, v]) => `${k}：${v.join('、')}`).join('；')
  const moveLines = chosen.desc ? chosen.desc.split('\n').filter(Boolean) : []
  const adjDesc = `人員異動「${evRow.title}」：${reDesc}${moveLines.length ? `；調課：${moveLines.join('；')}` : ''}`

  const buildPlaced = (): Lesson[] => cur.map(l => {
    const s = sub.get(l.id)!
    const tid = resolve(s.teacherId)
    const changedT = tid !== l.teacherId
    if (!changedT && s.day === l.day && s.period === l.period && (s.roomId ?? null) === (l.roomId ?? null)) return l
    return {
      ...l, day: s.day, period: s.period, roomId: s.roomId,
      ...(changedT ? { teacherId: tid, teacherName: nameOf(s.teacherId), autoAssigned: false } : {}),
    }
  })
  const roomChanged = cur.filter(l => (sub.get(l.id)!.roomId ?? null) !== (l.roomId ?? null)).length

  // ── 版本 v1：版本紀錄最新一份就是現在的課表就沿用 ──
  const { data: lastVer } = await supabaseAdmin.from('schedule_plan_version')
    .select('id, seq, plan, summary').eq('year', year).order('created_at', { ascending: false }).limit(1)
  const last = lastVer?.[0] as { id: string; seq: number | null; plan: { placed?: Lesson[] }; summary: Record<string, unknown> | null } | undefined
  const reuseV1 = last && Array.isArray(last.plan?.placed) && sigOf(last.plan.placed) === sigOf(cur) ? last : null

  const leaveIds = data.people.filter(p => p.role === 'leave').map(p => p.teacherId)
  const hrMerged = { ...hrNow, ...hrNext }
  const access = await getAdminAccess(user.id)

  if (dryRun) {
    const overtime = await analyzeEventOvertime({ year, access, leaveIds, oldPlaced: cur, oldHr: hrNow, newPlaced: buildPlaced(), newHr: hrMerged, nativeMoves: nativeMovesOf(data.reassignments, resolve) })
      .catch(e => { warnings.push(`超鐘點檢查失敗：${e instanceof Error ? e.message : String(e)}`); return null })
    const reassigned = Array.from(new Map(data.reassignments.map(r => [reKey(r.classKey, r.subject, r.fromTeacherId), {
      label: `${ckLabel(r.classKey)} ${r.subject}`, from: nameOf(r.fromTeacherId), to: nameOf(r.toRef),
      count: [...cur, ...nativeCur].filter(l => l.classKey === r.classKey && l.subject === r.subject && l.teacherId === r.fromTeacherId).length,
    }])).values())
    return okJson({
      dryRun: true,
      accounts: tmpUsed.map(s => ({ ref: s.ref, name: pendingAccountName(data.substitutes, s), employmentType: s.employmentType, existingId: s.createdId ?? null })),
      reassigned, moves: moveLines, roomChanged,
      homeroom: hrChanges, config: sctChanges, marks: markChanges, allocation: allocChanges,
      versions: { before: reuseV1 ? { reuse: true, seq: reuseV1.seq } : { reuse: false, seq: null }, afterLabel: `人員異動：${evRow.title}` },
      adjustment: adjDesc, warnings: [...allocSkipped, ...warnings], overtime,
    })
  }

  // ════════════ 以下真的寫入 ════════════
  const now = new Date().toISOString()
  const issues: string[] = []
  let evUpdatedAt = evRow.updated_at as string
  let evData: ScheduleEventData = data

  // 1. 待聘帳號
  const createdNow: { ref: string; id: string; name: string }[] = []
  for (const s of tmpUsed) {
    if (accountIds.has(s.ref)) continue
    const pid = randomUUID()
    const { error } = await supabaseAdmin.from('profiles').insert({
      id: pid, name: pendingAccountName(data.substitutes, s), email: `pending-${randomUUID().slice(0, 8)}${VIRTUAL_EMAIL_DOMAIN}`,
      role: 'teacher', employment_type: s.employmentType === 'hourly' ? 'hourly' : 'substitute',
    })
    if (error) return bad(`建立待聘帳號「${pendingAccountName(data.substitutes, s)}」失敗：${error.message}（課表沒有動）`, 500)
    accountIds.set(s.ref, pid)
    createdNow.push({ ref: s.ref, id: pid, name: pendingAccountName(data.substitutes, s) })
  }
  if (createdNow.length) {
    // 建好的 id 立刻記回異動：後面任何一步失敗再按發布，會沿用這些帳號、不會多建
    evData = { ...evData, substitutes: evData.substitutes.map(s => accountIds.has(s.ref) ? { ...s, createdId: accountIds.get(s.ref)! } : s) }
    const { data: u } = await supabaseAdmin.from('schedule_event').update({ data: evData as never, updated_at: now })
      .eq('id', id).eq('updated_at', evUpdatedAt).select('updated_at').maybeSingle()
    if (u) evUpdatedAt = u.updated_at as string
    else issues.push(`待聘帳號已建立（${createdNow.map(c => c.name).join('、')}），但沒記回異動；如果這次發布失敗，重試前請先到白名單刪掉多出來的帳號`)
  }
  const nextPlaced = buildPlaced()
  for (const [k, v] of Object.entries(sct)) if (isTmpRef(v)) sct[k] = resolve(v)

  // 2. 版本 v1、v2（都加星號：不受保留上限自動刪除）
  let v1Id = reuseV1?.id ?? null, v1Seq = reuseV1?.seq ?? null, v1New = false
  if (!v1Id) {
    const v = await createPlanVersion({ year, plan: { ...plan, homeroom: hrNow } as never, userId: user.id, inherit: true, source: 'event', label: `人員異動前：${evRow.title}`,
      summary: { ...(last?.summary ?? {}), placed: cur.length, note: '人員異動發布前的課表；罰分沿用上一份版本、未重算，不可與其他版本比較。' } as never })
    if ('error' in v) return bad(`存發布前的版本失敗：${v.error}（課表沒有動）`, 500)
    v1Id = v.id; v1Seq = v.seq; v1New = true
  }
  const nextPlan: Record<string, unknown> = {
    ...plan, placed: nextPlaced,
    adjustments: [...(Array.isArray(plan.adjustments) ? plan.adjustments : []), { at: now, desc: adjDesc }],
  }
  const v2 = await createPlanVersion({ year, plan: { ...nextPlan, homeroom: hrMerged } as never, userId: user.id, inherit: true, source: 'event', label: `人員異動：${evRow.title}`,
    summary: { ...(last?.summary ?? {}), placed: nextPlaced.length, note: `人員異動發布後的課表（方案分數 ${chosen.softDelta >= 0 ? '+' : ''}${chosen.softDelta}）；罰分沿用發布前的數值、未重算，不可與其他版本比較。` } as never })
  if ('error' in v2) {
    if (v1New && v1Id) await supabaseAdmin.from('schedule_plan_version').delete().eq('id', v1Id)
    return bad(`存發布後的版本失敗：${v2.error}（課表沒有動）`, 500)
  }
  nextPlan.versionId = v2.id

  // 3. 課表（分界點）
  const { data: ok } = await supabaseAdmin.from('schedule_plan')
    .update({ plan: nextPlan as never, generated_at: now })
    .eq('year', year).eq('generated_at', planRow!.generated_at as string).select('generated_at')
  if (!ok?.length) {
    await supabaseAdmin.from('schedule_plan_version').delete().in('id', [v2.id, ...(v1New && v1Id ? [v1Id] : [])])
    return bad('正式課表剛剛被改過了：這次沒有發布（剛存的版本已刪掉），請重新檢查方案', 409, { stale: true })
  }
  const planAt = ok[0].generated_at as string
  await supabaseAdmin.from('schedule_plan_version').update({ starred: true }).in('id', [v1Id!, v2.id])

  // 4. 導師課（逐班寫，寫完對過）
  for (const [ck, cells] of Object.entries(hrNext)) {
    const { data: r, error } = await supabaseAdmin.from('schedule_homeroom')
      .update({ cells, updated_at: now }).eq('year', year).eq('class_key', ck).select('cells')
    if (error || !r?.length) issues.push(`${ckLabel(ck)} 的導師課沒寫進去（${error?.message ?? '找不到資料列'}）：請到排課精靈手動調整`)
  }
  // 5. 科任配班＋排課標記
  {
    const { error } = await supabaseAdmin.from('schedule_config')
      .update({ config: { ...rawCfg, subjectClassTeacher: sct, personalOff: offNext } as never }).eq('year', year)
    if (error) issues.push(`科任配班沒寫進去（${error.message}）：請到排課設定的「科任配班」手動改`)
  }
  // 6. 配課統計
  for (const [ref, d] of Array.from(allocNext.entries())) {
    const tid = resolve(ref)
    const { error } = await supabaseAdmin.from('allocation')
      .upsert({ year, teacher_id: tid, data: JSON.parse(JSON.stringify(d)) }, { onConflict: 'year,teacher_id' })
    if (error) issues.push(`${nameOf(ref)} 的配課統計沒寫進去（${error.message}）`)
  }
  issues.push(...allocSkipped)

  // 7. 異動紀錄
  const accounts = tmpUsed.map(s => ({ ref: s.ref, id: accountIds.get(s.ref)!, name: pendingAccountName(data.substitutes, s) }))
  evData = {
    ...evData,
    substitutes: evData.substitutes.map(s => accountIds.has(s.ref) ? { ...s, createdId: accountIds.get(s.ref)! } : s),
    publish: { at: now, planAt, accounts, issues },
  }
  {
    const { error } = await supabaseAdmin.from('schedule_event').update({
      status: 'published', data: evData as never, published_at: now, published_by: user.id,
      version_before_id: v1Id, version_after_id: v2.id, updated_at: new Date().toISOString(),
    }).eq('id', id)
    if (error) issues.push(`課表已發布，但異動紀錄沒更新成「已發布」（${error.message}）`)
  }

  const overtime = await analyzeEventOvertime({ year, access, leaveIds, oldPlaced: cur, oldHr: hrNow, newPlaced: nextPlaced, newHr: hrMerged, nativeMoves: nativeMovesOf(data.reassignments, resolve) })
    .catch(() => null)
  return okJson({ ok: true, planAt, versionBefore: v1Seq, versionAfter: v2.seq, accounts, issues, overtime })
}
