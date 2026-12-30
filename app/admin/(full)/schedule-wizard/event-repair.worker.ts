// 人員異動找方案（EventRepair.search）的 Web Worker：搜尋要好幾秒，放主執行緒畫面會卡住。
// 一次一個請求；外面要停就直接 terminate，重新找再開一個。
import {
  EventRepair, type EngineInput, type PlacedResult, type RepairReassign, type RepairExclusions, type RepairOffEntry,
} from '../../../../lib/schedule-engine'

export interface RepairRequest {
  input: EngineInput
  baseInput: EngineInput
  offEntries: RepairOffEntry[]
  placed: PlacedResult[]
  hrCells: Record<string, Record<string, string>>
  classTeacher: Record<string, string>
  reassign: RepairReassign[]
  noCoordinate: string[]
  moveIds: string[]
  relax: string[]
  exclusions: RepairExclusions
  timeMs: number
  limit: number
}

self.onmessage = (e: MessageEvent<RepairRequest>) => {
  const a = e.data
  try {
    const r = new EventRepair({ input: a.input, baseInput: a.baseInput, placed: a.placed, hrCells: a.hrCells, classTeacher: a.classTeacher, reassign: a.reassign, noCoordinate: a.noCoordinate, moveIds: a.moveIds, relax: a.relax, offEntries: a.offEntries })
    const result = r.search({
      exclusions: a.exclusions, timeMs: a.timeMs, limit: a.limit,
      onProgress: (found, elapsedMs) => self.postMessage({ type: 'progress', found, elapsedMs }),
    })
    self.postMessage({ type: 'done', result, conflicts: r.conflicts })
  } catch (err) {
    self.postMessage({ type: 'error', error: err instanceof Error ? err.message : String(err) })
  }
}
