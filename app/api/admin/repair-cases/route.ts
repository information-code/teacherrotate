import 'server-only'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { hasPerms } from '@/lib/staff-server'
import { signPhotoUrls } from '@/lib/equipment-server'
import { parseRepairConfig } from '@/lib/repair'

export const maxDuration = 60

async function requireAdmin() {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  if (!(await hasPerms(user.id, ['repair-cases']))) return { error: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  return { user }
}

/**
 * 案件報表初始資料：全部案件（含報修人姓名、照片簽名網址）、項目/問題字典、SLA 設定
 * ?photos=0：跳過照片簽名（看板模式每分鐘輪詢用，看板不顯示照片）
 */
export async function GET(request: NextRequest) {
  const auth = await requireAdmin()
  if ('error' in auth) return auth.error

  const [{ data: reports, error: e1 }, { data: items, error: e2 }, { data: issues, error: e3 }, { data: configRow, error: e4 }] = await Promise.all([
    supabaseAdmin.from('repair_reports').select('*').order('created_at', { ascending: false }),
    supabaseAdmin.from('repair_items').select('id, name, active').order('sort_order').order('name'),
    supabaseAdmin.from('repair_issues').select('id, item_id, name, active'),
    supabaseAdmin.from('repair_config').select('config').eq('id', 1).maybeSingle(),
  ])
  const err = e1 ?? e2 ?? e3 ?? e4
  if (err) return NextResponse.json({ error: err.message }, { status: 500 })

  // 報修人姓名
  const teacherIds = Array.from(new Set((reports ?? []).map(r => r.teacher_id)))
  const names: Record<string, string> = {}
  if (teacherIds.length > 0) {
    const { data: profiles } = await supabaseAdmin
      .from('profiles').select('id, name, email').in('id', teacherIds)
    for (const p of profiles ?? []) names[p.id] = p.name || p.email
  }

  // 各案件留言串
  const reportIds = (reports ?? []).map(r => r.id)
  const messagesByReport: Record<string, unknown[]> = {}
  if (reportIds.length > 0) {
    const { data: messages, error: e6 } = await supabaseAdmin
      .from('repair_messages')
      .select('id, report_id, author_name, is_admin, body, created_at')
      .in('report_id', reportIds)
      .order('created_at', { ascending: true })
    if (e6) return NextResponse.json({ error: e6.message }, { status: 500 })
    for (const m of messages ?? []) {
      (messagesByReport[m.report_id] ??= []).push(m)
    }
  }

  // 照片簽名網址：全部案件的 path 收齊後一次簽完
  // （逐張簽 = 每張一次 Storage 往返，案件累積後會撐爆函式時限）
  const withPhotos = request.nextUrl.searchParams.get('photos') !== '0'
  const urlByPath = withPhotos
    ? await signPhotoUrls((reports ?? []).flatMap(r => (Array.isArray(r.photos) ? (r.photos as string[]) : [])))
    : {}

  const rows = (reports ?? []).map(r => {
    const paths = Array.isArray(r.photos) ? (r.photos as string[]) : []
    return {
      ...r, photos: undefined,
      photoUrls: paths.map(p => urlByPath[p]).filter(Boolean),
      teacher_name: names[r.teacher_id] ?? '（不明）',
      messages: messagesByReport[r.id] ?? [],
    }
  })

  return NextResponse.json({
    reports: rows,
    items: items ?? [],
    issues: issues ?? [],
    config: parseRepairConfig(configRow?.config),
  })
}

/**
 * 案件操作。body: { id, action, ... }
 * - accept：接案（通報中→已接案）
 * - process：開始處理（通報中/已接案→處理中，時間戳存 dispatched_at）
 * - close：結案（未結案→已結案）{ resolved_kind?: 'fixed' | 'self' | 'referred' }，未指定補 'fixed'
 * - refer：標記為非資訊組業務、已轉知負責單位——未結案直接以 referred 結案，已結案僅改標記
 * - message：在案件留言（維護方）{ body }，未結案才能發言
 * - classify：歸類 { item_id, issue_id }（更新 id 與名稱快照，custom_issue 原文保留）
 * - new-issue：把自由描述升級成新標準問題 { item_id, name } 並歸類本案
 */
export async function PUT(request: NextRequest) {
  const auth = await requireAdmin()
  if ('error' in auth) return auth.error

  const body = await request.json()
  const id = String(body?.id ?? '')
  const action = String(body?.action ?? '')
  if (!id) return NextResponse.json({ error: '缺少案件 id' }, { status: 400 })

  const { data: report } = await supabaseAdmin
    .from('repair_reports').select('*').eq('id', id).maybeSingle()
  if (!report) return NextResponse.json({ error: '找不到案件' }, { status: 404 })

  const now = new Date().toISOString()
  const patch: Record<string, unknown> = { updated_at: now }

  if (action === 'accept') {
    if (report.status !== 'pending') return NextResponse.json({ error: '案件已接過案' }, { status: 400 })
    patch.status = 'accepted'
    patch.accepted_at = now
  } else if (action === 'process') {
    if (report.status !== 'pending' && report.status !== 'accepted') {
      return NextResponse.json({ error: '案件狀態不可轉為處理中' }, { status: 400 })
    }
    patch.status = 'processing'
    patch.accepted_at = report.accepted_at ?? now
    patch.dispatched_at = now
  } else if (action === 'close') {
    if (report.status === 'closed') return NextResponse.json({ error: '案件已結案' }, { status: 400 })
    patch.status = 'closed'
    // 結案方式：報修結案(fixed) / 老師自行解決(self)；未指定沿用既有或 fixed
    const kind = body?.resolved_kind
    patch.resolved_kind = kind === 'fixed' || kind === 'self' || kind === 'vanished' || kind === 'referred'
      ? kind : (report.resolved_kind ?? 'fixed')
    patch.closed_at = now
    patch.closed_by = auth.user.id
  } else if (action === 'refer') {
    patch.resolved_kind = 'referred'
    if (report.status !== 'closed') {
      patch.status = 'closed'
      patch.closed_at = now
      patch.closed_by = auth.user.id
    }
  } else if (action === 'message') {
    const text = String(body?.body ?? '').trim()
    if (!text) return NextResponse.json({ error: '留言不可為空' }, { status: 400 })
    if (report.status === 'closed') return NextResponse.json({ error: '案件已結案，無法留言' }, { status: 400 })
    const { data: profile } = await supabaseAdmin
      .from('profiles').select('name, email').eq('id', auth.user.id).maybeSingle()
    const { error: me } = await supabaseAdmin.from('repair_messages').insert({
      report_id: id,
      author_id: auth.user.id,
      author_name: profile?.name || profile?.email || '維護人員',
      is_admin: true,
      body: text,
    })
    if (me) return NextResponse.json({ error: me.message }, { status: 500 })
    return NextResponse.json({ ok: true })
  } else if (action === 'classify') {
    const itemId = String(body?.item_id ?? '')
    const issueId = String(body?.issue_id ?? '')
    if (!itemId || !issueId) return NextResponse.json({ error: '請選擇設備項目與問題' }, { status: 400 })
    const { data: issue } = await supabaseAdmin
      .from('repair_issues').select('id, item_id, name').eq('id', issueId).maybeSingle()
    if (!issue || issue.item_id !== itemId) return NextResponse.json({ error: '問題選項無效' }, { status: 400 })
    const { data: item } = await supabaseAdmin
      .from('repair_items').select('id, name').eq('id', itemId).maybeSingle()
    if (!item) return NextResponse.json({ error: '設備項目無效' }, { status: 400 })
    patch.item_id = item.id
    patch.item_name = item.name
    patch.issue_id = issue.id
    patch.issue_name = issue.name
  } else if (action === 'new-issue') {
    const itemId = String(body?.item_id ?? '')
    const name = String(body?.name ?? '').trim()
    if (!itemId) return NextResponse.json({ error: '請選擇設備項目' }, { status: 400 })
    if (!name) return NextResponse.json({ error: '請填寫問題名稱' }, { status: 400 })
    const { data: item } = await supabaseAdmin
      .from('repair_items').select('id, name').eq('id', itemId).maybeSingle()
    if (!item) return NextResponse.json({ error: '設備項目無效' }, { status: 400 })
    const { data: created, error: ce } = await supabaseAdmin
      .from('repair_issues').insert({ item_id: item.id, name }).select('id, name').single()
    if (ce) return NextResponse.json({ error: ce.message }, { status: 500 })
    patch.item_id = item.id
    patch.item_name = item.name
    patch.issue_id = created.id
    patch.issue_name = created.name
  } else {
    return NextResponse.json({ error: '未知操作' }, { status: 400 })
  }

  const { error } = await supabaseAdmin.from('repair_reports').update(patch).eq('id', id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
