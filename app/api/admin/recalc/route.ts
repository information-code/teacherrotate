import 'server-only'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { supabaseAdmin } from '@/lib/supabase/admin'
import { recalcAllScores } from '@/lib/recalc-scores'
import { hasPerms } from '@/lib/staff-server'

export const maxDuration = 60

export async function POST() {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { data } = await supabaseAdmin
    .from('profiles').select('role').eq('id', user.id).single()
  if (!(await hasPerms(user.id, ['rotations','scoremap']))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })

  const recalculated = await recalcAllScores()
  return NextResponse.json({ success: true, recalculated })
}
