'use client'

import { useEffect, useMemo, useState } from 'react'
import { EventRepair, type EngineInput, type PlacedResult, type RepairReassign, type RepairOffEntry } from '@/lib/schedule-engine'
import {
  defaultOtDecisions, otEff, otNeedsSplit, addDaysStr,
  type OtContext, type OtCourse, type ScheduleEventData,
} from '@/lib/schedule-event'

/** 人員異動 ④ 的發布流程與發布後的超鐘點視窗（設計文件 ④、④-1）。
 *
 *  發布：拿最新的正式課表重新檢查方案（EventRepair.evaluate）→ 算出新課表（materialize）→
 *  發布 API dry-run 列出所有要寫的東西 → 確認後才真的寫。
 *  草稿期間課表被改過也沒關係：只要方案在最新的課表上還合法就照發；不合法就退回 ③。 */

const D = ['', '一', '二', '三', '四', '五']
const slot = (w: number, p: number) => `週${D[w]}${p}`

interface DryRun {
  accounts: { ref: string; name: string; employmentType: string; existingId: string | null }[]
  reassigned: { label: string; from: string; to: string; count: number }[]
  moves: string[]
  roomChanged: number
  homeroom: { classKey: string; label: string; lines: string[] }[]
  config: { key: string; label: string; from: string; to: string }[]
  marks: string[]
  allocation: { teacher: string; subject: string; grade: string; before: number; after: number }[]
  versions: { before: { reuse: boolean; seq: number | null }; afterLabel: string }
  adjustment: string
  warnings: string[]
  overtime: OtContext | null
}
export interface Published { planAt: string; versionBefore: number | null; versionAfter: number | null; accounts: { name: string }[]; issues: string[]; overtime: OtContext | null }
type Body = { id: string; expectedUpdatedAt: string; planAt: string; placed: { id: string; teacherId: string; day: number; period: number; roomId: string | null }[]; hrCells: Record<string, Record<string, string>> }

export function PublishFlow(props: {
  eventId: string
  updatedAt: string
  baseAt: string | null          // 登記這筆異動時正式課表的 generated_at
  year: number
  data: ScheduleEventData
  eventInput: EngineInput | null
  baseInput: EngineInput | null   // 換人前的設定（v1 計分、不回溯對照）
  offEntries: RepairOffEntry[]    // 個人不排課每一筆（說明被哪一筆擋；放寬的格已在 input.blockedRelax）
  classTeacher: Record<string, string>
  reassign: RepairReassign[]
  noCoordinate: string[]
  nameOf: (ref: string) => string
  onPublished: (r: Published) => void
  onBackToDraft: () => void
  onError: () => void            // 真的發布失敗：異動可能已記下建好的待聘帳號，要重新載入
}) {
  const { data } = props
  const [phase, setPhase] = useState<'idle' | 'checking' | 'invalid' | 'preview' | 'writing'>('idle')
  const [msg, setMsg] = useState('')
  const [dry, setDry] = useState<DryRun | null>(null)
  const [body, setBody] = useState<Body | null>(null)
  const [stale, setStale] = useState(false)

  const unchecked = (data.chosen?.coordinate ?? []).filter(t => !data.checklist[t])

  async function start() {
    if (!data.chosen || !props.eventInput) return
    if (unchecked.length && !confirm(`還有 ${unchecked.length} 人沒勾「已協調」：${unchecked.map(props.nameOf).join('、')}\n\n勾選只是提醒，確定要往下發布嗎？`)) return
    setPhase('checking'); setMsg(''); setDry(null); setStale(false)
    try {
      // 1. 最新的正式課表與導師課
      const [pr, hr] = await Promise.all([
        fetch(`/api/admin/schedule-plan?year=${props.year}`).then(r => r.json()),
        fetch(`/api/admin/schedule-homeroom?year=${props.year}`).then(r => r.json()),
      ])
      const placed = (pr?.plan?.placed ?? []) as PlacedResult[]
      const planAt = String(pr?.generated_at ?? '')
      if (!placed.length || !planAt) throw new Error('讀不到正式課表')
      const hrCells: Record<string, Record<string, string>> = Object.fromEntries((Array.isArray(hr) ? hr : []).map((r: { class_key: string; cells: Record<string, string> | null }) => [r.class_key, r.cells ?? {}]))

      // 2. 在最新的課表上重新檢查方案（引擎在瀏覽器跑，讓畫面先更新一下）
      await new Promise(r => setTimeout(r, 30))
      const repair = new EventRepair({ input: props.eventInput, baseInput: props.baseInput ?? undefined, placed, hrCells, classTeacher: props.classTeacher, reassign: props.reassign, noCoordinate: props.noCoordinate, moveIds: props.data.moveLessons, relax: props.data.relax, offEntries: props.offEntries })
      const ev = repair.evaluate(data.chosen.moves)
      if (!ev.ok) { setPhase('invalid'); setMsg(ev.error); return }
      const mat = repair.materialize(data.chosen.moves)
      if (!mat.ok) { setPhase('invalid'); setMsg(mat.error); return }

      // 3. dry-run：伺服器列出所有要寫的東西（不寫）
      const b: Body = {
        id: props.eventId, expectedUpdatedAt: props.updatedAt, planAt,
        placed: mat.placed.map(l => ({ id: l.id, teacherId: l.teacherId, day: l.day, period: l.period, roomId: l.roomId ?? null })),
        hrCells: mat.hrCells,
      }
      const res = await fetch('/api/admin/schedule-events/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...b, dryRun: true }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setPhase(d.stale ? 'invalid' : 'idle'); setMsg(d.error ?? `HTTP ${res.status}`); return }
      setStale(Boolean(props.baseAt) && Date.parse(planAt) !== Date.parse(props.baseAt!))
      setBody(b); setDry(d as DryRun); setPhase('preview')
    } catch (e) {
      setPhase('idle'); setMsg(e instanceof Error ? e.message : String(e))
    }
  }

  async function confirmPublish() {
    if (!body) return
    if (!confirm('確定發布？\n\n課表、導師課、科任配班、配課統計會照上面的清單寫入，全校老師馬上看到新課表。\n（發布前的課表會留在版本紀錄裡。）')) return
    setPhase('writing'); setMsg('')
    const res = await fetch('/api/admin/schedule-events/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, dryRun: false }) }).catch(() => null)
    const d = await res?.json().catch(() => ({})) ?? {}
    if (!res?.ok) {
      setPhase(d.stale ? 'invalid' : 'idle')
      setMsg(d.error ?? '發布失敗')
      setDry(null)
      props.onError()
      return
    }
    props.onPublished(d as Published)
  }

  if (!data.chosen) return null
  return (
    <div className="space-y-3">
      {phase === 'idle' && (
        <div className="flex items-center gap-2">
          <button onClick={props.onBackToDraft} className="btn btn-secondary text-sm">← 換別的方案</button>
          <button onClick={start} disabled={!props.eventInput} className="btn btn-primary text-sm ml-auto">協調完畢，發布…</button>
        </div>
      )}
      {msg && phase !== 'invalid' && <div className="text-sm text-red-700">⚠ {msg}</div>}
      {phase === 'checking' && <div className="card text-sm text-zinc-600">用最新的正式課表重新檢查方案、整理要寫入的內容…</div>}
      {phase === 'invalid' && (
        <div className="card border-red-200 space-y-2">
          <div className="text-sm text-red-700 font-medium">這個方案在目前的正式課表上不能用了</div>
          <div className="text-xs text-red-700">{msg}</div>
          <p className="text-xs text-zinc-500">協調期間課表可能被調過課。請回到 ③ 用最新的課表重新找方案（換人清單和「不要動」的標記都會保留）。</p>
          <div className="flex gap-2">
            <button onClick={props.onBackToDraft} className="btn btn-primary text-sm">回 ③ 重新找方案</button>
            <button onClick={() => { setPhase('idle'); setMsg('') }} className="btn btn-secondary text-sm">先不要</button>
          </div>
        </div>
      )}
      {(phase === 'preview' || phase === 'writing') && dry && (
        <div className="card space-y-3 border-zinc-400">
          <div className="text-sm font-medium">發布前確認：以下是會寫進去的全部內容 <span className="text-xs font-normal text-zinc-500">（現在還沒寫）</span></div>
          {stale && <div className="text-xs text-amber-700">⚠ 協調期間正式課表被改過；已用最新的課表重新檢查，方案仍然可行。</div>}
          <Sec title="待聘帳號">
            {dry.accounts.length ? dry.accounts.map(a => <Ln key={a.ref}>{a.existingId ? '沿用已建立的' : '建立'}「{a.name}」（{a.employmentType === 'hourly' ? '鐘點' : '代理'}，待聘帳號，之後找到人再轉正）</Ln>) : <Ln muted>不用建立</Ln>}
          </Sec>
          <Sec title="換人">{dry.reassigned.map(r => <Ln key={r.label + r.from}>{r.label}：{r.from} → {r.to}（{r.count} 堂）</Ln>)}</Sec>
          <Sec title="調課">
            {dry.moves.length ? dry.moves.map((m, i) => <Ln key={i}>{m}</Ln>) : <Ln muted>不用調課，只換人</Ln>}
            {dry.roomChanged > 0 && <Ln muted>（另有 {dry.roomChanged} 堂課的教室跟著重新分配）</Ln>}
          </Sec>
          {dry.homeroom.length > 0 && <Sec title="導師課（照導師已填的科目搬）">{dry.homeroom.map(h => <Ln key={h.classKey}>{h.label}：{h.lines.join('；')}</Ln>)}</Sec>}
          <Sec title="科任配班（之後重跑排課也會照這樣）">
            {dry.config.map(c => <Ln key={c.key}>{c.label}：{c.from} → {c.to}</Ln>)}
          </Sec>
          {dry.marks.length > 0 && <Sec title="排課標記">{dry.marks.map((m, i) => <Ln key={i}>{m}</Ln>)}</Sec>}
          <Sec title="配課統計">
            <table className="text-xs">
              <tbody>
                {dry.allocation.map((a, i) => (
                  <tr key={i}><td className="pr-3">{a.teacher}</td><td className="pr-3">{a.subject} {a.grade} 年級</td><td className="tabular-nums">{a.before} → <b>{a.after}</b></td></tr>
                ))}
              </tbody>
            </table>
          </Sec>
          <Sec title="版本紀錄（都加星號，不會被自動刪掉）">
            <Ln>發布前：{dry.versions.before.reuse ? `沿用版本 #${dry.versions.before.seq ?? '?'}（就是目前的課表）` : '另存一份「人員異動前」'}</Ln>
            <Ln>發布後：存成「{dry.versions.afterLabel}」</Ln>
          </Sec>
          <Sec title="超鐘點">
            {dry.overtime === null ? <Ln muted>超鐘點檢查失敗，發布後請到超鐘點頁自己確認</Ln>
              : dry.overtime.items.length === 0 ? <Ln muted>沒有對不上的超鐘點時段</Ln>
              : <Ln>{dry.overtime.items.length} 筆超鐘點時段在新課表對不上，發布後會跳出視窗讓你確認（預設值照規則先填好）</Ln>}
          </Sec>
          {dry.warnings.length > 0 && <Sec title="提醒">{dry.warnings.map((w, i) => <Ln key={i} warn>{w}</Ln>)}</Sec>}
          <div className="flex items-center gap-2 pt-1">
            <button onClick={() => { setPhase('idle'); setDry(null) }} disabled={phase === 'writing'} className="btn btn-secondary text-sm">返回</button>
            <button onClick={confirmPublish} disabled={phase === 'writing'} className="btn btn-primary text-sm ml-auto">{phase === 'writing' ? '發布中…' : '確認發布'}</button>
          </div>
        </div>
      )}
    </div>
  )
}

function Sec({ title, children }: { title: string; children: React.ReactNode }) {
  return <div><div className="text-xs font-medium text-zinc-700 mb-0.5">{title}</div><div className="pl-2 space-y-0.5">{children}</div></div>
}
function Ln({ children, muted, warn }: { children: React.ReactNode; muted?: boolean; warn?: boolean }) {
  return <div className={`text-xs ${warn ? 'text-amber-700' : muted ? 'text-zinc-400' : 'text-zinc-700'}`}>・{children}</div>
}

/** 發布後的超鐘點視窗：切兩段（舊時段在分界日結束、新時段隔天起），每一筆都可以改；也可以先略過。 */
export function OvertimePanel(props: { eventId: string; ctx: OtContext; defaultCutoff: string; onDone: (log: string[]) => void }) {
  const { ctx } = props
  const [cutoff, setCutoff] = useState(props.defaultCutoff)
  const defaults = useMemo(() => defaultOtDecisions(ctx, cutoff), [ctx, cutoff])
  const [pick, setPick] = useState<Record<string, OtCourse | null>>(defaults)
  useEffect(() => { setPick(defaults) }, [defaults])
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const live = ctx.items.filter(it => otNeedsSplit(it, cutoff))
  const ended = ctx.items.filter(it => !otNeedsSplit(it, cutoff))
  const key = (c: OtCourse) => `${c.weekday}-${c.period}`

  async function apply() {
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/admin/schedule-events/overtime', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: props.eventId, cutoff, items: live.map(it => ({ slotId: it.slotId, next: pick[it.slotId] ?? null })) }),
      })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(d.error ?? `HTTP ${res.status}`); return }
      props.onDone([...(d.log ?? []), ...(d.errors ?? []).map((e: string) => `⚠ ${e}`), ...(d.warnings ?? []).map((w: string) => `⚠ ${w}`)])
    } finally { setBusy(false) }
  }
  async function skip() {
    setBusy(true); setErr('')
    try {
      const res = await fetch('/api/admin/schedule-events/overtime', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: props.eventId, skip: true }) })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(d.error ?? `HTTP ${res.status}`); return }
      props.onDone(['先略過，到超鐘點頁自己處理'])
    } finally { setBusy(false) }
  }

  return (
    <div className="card space-y-3">
      <div className="text-sm font-medium">超鐘點調整 <span className="text-xs font-normal text-zinc-500">課表變了，這些超鐘點時段在新課表對不上</span></div>
      <p className="text-xs text-zinc-500">
        切兩段、不原地改：舊時段到分界日（含）為止，新時段從隔天起——過去那幾週的簽到表和清冊不會變。
        預設的新時段挑「分界日隔天到時段結束，上課天數最多的那個星期幾」（國定假日、特殊不上課日不算），對老師最有利；請假的人不補。
      </p>
      <label className="text-xs flex items-center gap-2">分界日
        <input type="date" value={cutoff} onChange={e => e.target.value && setCutoff(e.target.value)} className="input text-xs py-0.5 w-40" />
        <span className="text-zinc-400">（{cutoff} 以前照舊，{addDaysStr(cutoff, 1)} 起用新時段）</span>
      </label>
      <table className="text-xs w-full">
        <thead><tr className="text-zinc-500 text-left"><th className="font-normal pr-2">計畫</th><th className="font-normal pr-2">老師</th><th className="font-normal pr-2">原時段</th><th className="font-normal pr-2">新課表這格</th><th className="font-normal">新時段</th></tr></thead>
        <tbody>
          {live.map(it => {
            const cur = pick[it.slotId] ?? null
            return (
              <tr key={it.slotId} className="border-t border-zinc-100 align-top">
                <td className="pr-2 py-1 max-w-[16rem]">{it.planName}</td>
                <td className="pr-2 py-1 whitespace-nowrap">{it.name}{it.isLeave && <span className="text-zinc-400">（請假）</span>}</td>
                <td className="pr-2 py-1 whitespace-nowrap">{slot(it.weekday, it.period)} {it.class_name}{it.domain}<div className="text-zinc-400">{otEff(it).join('～')}</div></td>
                <td className="pr-2 py-1 whitespace-nowrap text-zinc-500">{it.newCourse || '沒課'}</td>
                <td className="py-1">
                  {!it.canManage ? <span className="text-zinc-400">別人建的計畫，請建立者處理</span> : (
                    <select value={cur ? key(cur) : ''} disabled={busy}
                      onChange={e => setPick(p => ({ ...p, [it.slotId]: it.candidates.find(c => key(c) === e.target.value) ?? null }))}
                      className="input text-xs py-0.5 w-56">
                      <option value="">{cutoff} 結束，不補</option>
                      {it.candidates.map(c => <option key={key(c)} value={key(c)}>{slot(c.weekday, c.period)} {c.class_name}{c.domain}</option>)}
                    </select>
                  )}
                </td>
              </tr>
            )
          })}
          {ended.map(it => (
            <tr key={it.slotId} className="border-t border-zinc-100 text-zinc-400">
              <td className="pr-2 py-1">{it.planName}</td><td className="pr-2 py-1">{it.name}</td>
              <td className="pr-2 py-1">{slot(it.weekday, it.period)} {it.class_name}{it.domain}</td><td colSpan={2} className="py-1">在分界日以前就結束，不用動</td>
            </tr>
          ))}
        </tbody>
      </table>
      {err && <div className="text-xs text-red-700">⚠ {err}</div>}
      <div className="flex gap-2">
        <button onClick={skip} disabled={busy} className="btn btn-secondary text-sm">先略過（之後到超鐘點頁處理）</button>
        <button onClick={apply} disabled={busy || !live.some(it => it.canManage)} className="btn btn-primary text-sm ml-auto">{busy ? '處理中…' : '套用'}</button>
      </div>
    </div>
  )
}
