'use client'

/* 人員異動調課的共用小零件：週課表小格、某班某科分組、節次文字。StaffEventModal（②③④）與 StaffEventRegister（①）共用。 */

import { useState } from 'react'
import { SCHEDULE_DAYS, DAY_LABEL, DEFAULT_PERIODS } from '@/lib/scheduling'
import type { PlacedResult } from '@/lib/schedule-engine'

export const PERIODS = Array.from({ length: DEFAULT_PERIODS }, (_, i) => i + 1)
export const DAY_ZH = ['', '一', '二', '三', '四', '五']
export const slotZh = (s: string) => { const [d, p] = s.split('-'); return `週${DAY_ZH[Number(d)]}第${p}節` }
export const slotsOf = (l: { day: number; period: number; size: number }) => l.size === 2 ? [`${l.day}-${l.period}`, `${l.day}-${l.period + 1}`] : [`${l.day}-${l.period}`]
export const hoursOf = (l: { size: number; parity: string }) => l.size * (l.parity === 'weekly' ? 1 : 0.5)
export const fmtH = (n: number) => (Math.round(n * 2) / 2).toString()
export const lessonWhen = (l: { day: number; period: number; size: number; parity: string }) =>
  `週${DAY_ZH[l.day]}${l.size === 2 ? `${l.period}-${l.period + 1}` : l.period}${l.parity === 'odd' ? '（單週）' : l.parity === 'even' ? '（雙週）' : ''}`
export const groupKey = (classKey: string, subject: string, teacherId: string) => `${classKey}|${subject}|${teacherId}`
/** 兩堂課同一格會不會真的撞：單週對雙週不撞，其餘都撞。 */
export const parityClash = (a: string, b: string) => !(a !== 'weekly' && b !== 'weekly' && a !== b)

/** 換人後這位老師課表上的紅格：同一格疊兩堂（單雙週錯開的不算），或別人交給他的課落在他不能排的格（不排課、本土語）。
 *  選了調課的課不算（第 ③ 步會幫它換時間），跟它撞的那堂也就不紅了。①（標紅）和「下一步」的檢查共用。 */
export function redLessonIds(evPlaced: PlacedResult[], tid: string, blocked: Set<string>, ownIds: Set<string>, moving: Set<string>): Set<string> {
  const mine = evPlaced.filter(l => (l.teacherId === tid || l.coTeacherId === tid) && !moving.has(l.id))
  const out = new Set<string>()
  const bySlot = new Map<string, PlacedResult[]>()
  for (const l of mine) for (const s of slotsOf(l)) bySlot.set(s, [...(bySlot.get(s) ?? []), l])
  bySlot.forEach(ls => {
    for (let i = 0; i < ls.length; i++) for (let j = i + 1; j < ls.length; j++) {
      if (ls[i].id !== ls[j].id && parityClash(ls[i].parity, ls[j].parity)) { out.add(ls[i].id); out.add(ls[j].id) }
    }
  })
  for (const l of mine) if (!ownIds.has(l.id) && slotsOf(l).some(s => blocked.has(s))) out.add(l.id)
  return out
}

/** 某班某科（某位老師上的）：分課的單位，同班同科的每一節跟著同一位老師。 */
export interface Group { key: string; classKey: string; classLabel: string; subject: string; teacherId: string; lessons: PlacedResult[]; hours: number; co: string[] }

// ── 週課表小格 ──
export type Tone = 'normal' | 'conflict' | 'received' | 'moved' | 'gone' | 'native' | 'blocked' | 'hr' | 'hrMoved' | 'lock' | 'out' | 'pending'
export interface CellView { text: string; sub?: string; tone: Tone; onClick?: () => void; selected?: boolean }
export const TONE: Record<Tone, string> = {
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
  out: 'bg-zinc-50 text-zinc-500 border-dashed border-zinc-400',
  pending: 'bg-white text-red-700 border-dashed border-red-500',
}
export function WeekGrid({ title, sub, cells, wide = false }: { title: React.ReactNode; sub?: React.ReactNode; cells: Record<string, CellView[]>; wide?: boolean }) {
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
                    <div className={`${wide ? 'w-[92px]' : 'w-[78px]'} min-h-[30px] flex flex-col gap-px`}>
                      {cs.length === 0 && <div className="flex-1 border border-zinc-100 rounded-sm" />}
                      {cs.map((c, i) => {
                        const cls = `border rounded-sm px-1 py-0.5 text-left ${TONE[c.tone]} ${c.selected ? 'outline outline-2 outline-zinc-800 outline-offset-0' : ''}`
                        const body = (<>
                          <div className="truncate">{c.text}</div>
                          {c.sub && <div className="truncate opacity-70">{c.sub}</div>}
                        </>)
                        const tip = [c.text, c.sub].filter(Boolean).join('｜')
                        return c.onClick
                          ? <button key={i} type="button" onClick={c.onClick} title={tip} className={`${cls} w-full cursor-pointer hover:brightness-95`}>{body}</button>
                          : <div key={i} title={tip} className={cls}>{body}</div>
                      })}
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
export const push = (m: Record<string, CellView[]>, slot: string, c: CellView) => { (m[slot] ??= []).push(c) }

/** 老師搜尋下拉：打字找姓名或職務、↑↓ 選、Enter 帶入（老師很多時比原生 select 好找）。選了就清空、收起來，再打字可以接著選下一位。 */
export function TeacherSearch({ options, placeholder, onPick, disabled, width = 'w-64' }: {
  options: { id: string; name: string; hint?: string }[]
  placeholder: string
  onPick: (id: string) => void
  disabled?: boolean
  width?: string
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const query = q.trim()
  const matches = options.filter(o => !query || o.name.includes(query) || (o.hint ?? '').includes(query))
  const SHOW = 60
  const shown = matches.slice(0, SHOW)
  const pick = (id: string) => { onPick(id); setQ(''); setHi(0); setOpen(false) }
  return (
    <div className={`relative ${width}`}>
      <input
        value={q} disabled={disabled} placeholder={placeholder}
        className="input text-xs py-0.5 w-full"
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={e => { setQ(e.target.value); setOpen(true); setHi(0) }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi(h => Math.min(h + 1, shown.length - 1)) }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(h - 1, 0)) }
          else if (e.key === 'Enter') { e.preventDefault(); const o = shown[hi]; if (o) pick(o.id) }
          else if (e.key === 'Escape') { setOpen(false); (e.target as HTMLInputElement).blur() }
        }}
      />
      {open && !disabled && (
        <div className="absolute z-30 mt-1 w-full max-h-64 overflow-y-auto border border-zinc-300 bg-white rounded-sm shadow-md">
          {shown.length === 0 && <div className="px-2 py-1.5 text-xs text-zinc-400">沒有符合的老師</div>}
          {shown.map((o, i) => (
            <button key={o.id} type="button"
              className={`flex w-full items-center gap-2 text-left px-2 py-1 text-xs ${i === hi ? 'bg-zinc-100' : 'hover:bg-zinc-50'}`}
              onMouseEnter={() => setHi(i)}
              onMouseDown={e => { e.preventDefault(); pick(o.id) }}>
              <span className="text-zinc-800">{o.name}</span>
              {o.hint && <span className="ml-auto text-[11px] text-zinc-400 truncate">{o.hint}</span>}
            </button>
          ))}
          {matches.length > SHOW && <div className="px-2 py-1 text-[11px] text-zinc-400">還有 {matches.length - SHOW} 位，請再打幾個字</div>}
        </div>
      )}
    </div>
  )
}
