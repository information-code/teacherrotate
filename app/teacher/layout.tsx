import { getAuthUser } from '@/lib/supabase/auth-user'
import { redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { getAdminClient } from '@/lib/supabase/admin'
import { TeacherSidebar } from '@/components/layout/TeacherSidebar'
import { getSiteTitle } from '@/lib/site'
import { TopBar } from '@/components/layout/TopBar'
import { MobileNavProvider } from '@/components/layout/MobileNav'
import { getAdminAccess } from '@/lib/staff-server'

export default async function TeacherLayout({ children }: { children: React.ReactNode }) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) redirect('/login')

  const admin = getAdminClient()

  // 個人資料、管理端權限、網站標題三件事互不相依，一起送出（每一趟都要到資料庫來回，串著跑會一趟一趟累加）
  // 用 admin client 讀 profile，繞過 RLS 確保能取得資料
  const [{ data: profileById }, access, siteTitle] = await Promise.all([
    admin.from('profiles').select('name, email, role, employment_type').eq('id', user.id).maybeSingle(),
    getAdminAccess(user.id),
    getSiteTitle(),
  ])
  let profile = profileById

  // id 找不到 → 用 email 備援連結（老師先登入、管理者後建 profile 的舊 session 也能自動接上）
  if (!profile && user.email) {
    const { data: byEmail } = await admin
      .from('profiles')
      .select('name, email, role, employment_type')
      .eq('email', user.email)
      .maybeSingle()
    if (byEmail) {
      await admin.from('profiles').update({ id: user.id }).eq('email', user.email)
      profile = byEmail
    }
  }

  // profile 不存在 → email 不在白名單，拒絕進入
  if (!profile) redirect('/unauthorized')

  // superadmin 或權限矩陣有任一勾選者，可切換到管理端
  // （剛用 email 接上帳號的那一次，權限是用舊 id 查的，可能暫時沒顯示「切換到管理端」；下一頁就正常）
  const canEnterAdmin = Boolean(access)

  return (
    <MobileNavProvider>
      {/* iOS Safari 的 100vh 含網址列會裁掉底部；支援 dvh 的瀏覽器改用動態視窗高度 */}
      <div className="flex h-screen supports-[height:100dvh]:h-[100dvh] bg-zinc-50 overflow-hidden">
        <TeacherSidebar employmentType={profile.employment_type} siteTitle={siteTitle} />
        <div className="flex flex-col flex-1 overflow-hidden">
          <TopBar
            userName={profile?.name ?? profile?.email ?? user.email ?? ''}
            role="teacher"
            isAdmin={canEnterAdmin}
          />
          <main className="relative flex-1 overflow-y-auto p-3 md:p-6">
            {children}
          </main>
        </div>
      </div>
    </MobileNavProvider>
  )
}
