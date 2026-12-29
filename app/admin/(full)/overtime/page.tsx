import { getAuthUser } from '@/lib/supabase/auth-user'
import { guardPage, getAdminAccess } from '@/lib/staff-server'
import { createClient } from '@/lib/supabase/server'
import { getAdminClient } from '@/lib/supabase/admin'
import { normalizeScheduleConfig } from '@/lib/scheduling'
import { normalizeConfig as normalizeAllocConfig } from '@/lib/allocation'
import { makeCourseBuilder, type TeacherCourse } from '@/lib/overtime-courses'
import type { PlacedResult } from '@/lib/schedule-engine'
import OvertimeClient from './OvertimeClient'

export const dynamic = 'force-dynamic'

export default async function OvertimePage() {
  await guardPage(['overtime'])
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  const access = user ? await getAdminAccess(user.id) : null
  const admin = getAdminClient()

  const { data: settingsRows } = await admin.from('settings').select('value').eq('key', 'preference_year')
  const year = Number(settingsRows?.[0]?.value ?? 115)

  const [
    { data: plans },
    { data: teachers },
    { data: slots },
    { data: skips },
    { data: holidays },
    { data: profiles },
    { data: schRow },
    { data: planRow },
    { data: hrRows },
    { data: allocCfgRow },
    { data: allocRows },
  ] = await Promise.all([
    admin.from('overtime_plans').select('*').order('start_date'),
    admin.from('overtime_teachers').select('*').order('created_at'),
    admin.from('overtime_slots').select('*').order('weekday').order('period'),
    admin.from('overtime_skip_dates').select('*').order('date'),
    admin.from('holidays').select('date, name, is_holiday').order('date'),
    admin.from('profiles').select('id, name, employment_type').neq('status', 'inactive').order('name'),
    admin.from('schedule_config').select('config').eq('year', year).maybeSingle(),
    admin.from('schedule_plan').select('plan').eq('year', year).maybeSingle(),
    admin.from('schedule_homeroom').select('class_key, cells').eq('year', year),
    admin.from('allocation_config').select('config').eq('year', year).maybeSingle(),
    admin.from('allocation').select('teacher_id, data').eq('year', year),
  ])

  // ── 由已發布課表組出各教師的週課務（供點選減課時段；未發布則為空，改用手動輸入）──
  let teacherCourses: Record<string, TeacherCourse[]> = {}
  const schedulePlan = (planRow?.plan ?? null) as { status?: string; placed?: PlacedResult[] } | null
  if (schedulePlan && (schedulePlan.status === 'final' || schedulePlan.status === 'published')) {
    const build = makeCourseBuilder({
      config: normalizeScheduleConfig(schRow?.config),
      allocConfig: normalizeAllocConfig(allocCfgRow?.config),
      allocRows: allocRows ?? [],
    })
    teacherCourses = build(
      schedulePlan.placed ?? [],
      Object.fromEntries((hrRows ?? []).map(r => [r.class_key, (r.cells ?? {}) as Record<string, string>])),
    )
  }

  return (
    <OvertimeClient
      initialPlans={(plans ?? []).map(p => ({
        id: p.id, name: p.name, start_date: p.start_date, end_date: p.end_date,
        rate: p.rate, budget: p.budget,
        created_by_name: p.created_by_name ?? '',
        // 計畫互不相碰：只有建立者（或 superadmin）可管理；NULL＝舊資料共用
        mine: access?.role === 'superadmin' || !p.created_by || p.created_by === access?.userId,
      }))}
      initialTeachers={(teachers ?? []).map(t => ({
        id: t.id, plan_id: t.plan_id, teacher_id: t.teacher_id, name: t.name,
        category: t.category, labor_fee: t.labor_fee, health_fee: t.health_fee,
        lunch_fee: t.lunch_fee, other_fee: t.other_fee, note: t.note,
      }))}
      initialSlots={(slots ?? []).map(s => ({
        id: s.id, teacher_row_id: s.teacher_row_id, weekday: s.weekday,
        period: s.period, class_name: s.class_name, domain: s.domain,
        start_date: s.start_date, end_date: s.end_date,
      }))}
      initialSkips={(skips ?? []).map(s => ({ id: s.id, date: s.date, name: s.name }))}
      holidays={(holidays ?? []).map(h => ({ date: h.date, name: h.name, is_holiday: h.is_holiday }))}
      profileOptions={(profiles ?? [])
        .filter(p => p.name)
        .map(p => ({ id: p.id, name: p.name as string, employment_type: p.employment_type }))}
      teacherCourses={teacherCourses}
    />
  )
}
