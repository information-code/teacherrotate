import 'server-only'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { hasPerms } from '@/lib/staff-server'
import { runEventPublish } from '@/lib/schedule-event-publish'

export const maxDuration = 60   // 發布要依序寫帳號、版本、課表、導師課、設定、配課、異動紀錄，再分析超鐘點

/** 人員異動：發布（含 dry-run）。邏輯在 lib/schedule-event-publish.ts（驗收腳本可直接呼叫 dry-run）。 */
export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!(await hasPerms(user.id, ['schedule-config', 'schedule-wizard']))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  const body = await request.json().catch(() => ({}))
  const r = await runEventPublish({ userId: user.id, body: body && typeof body === 'object' ? body : {} })
  return NextResponse.json(r.json, { status: r.status })
}
