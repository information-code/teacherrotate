import type { SupabaseClient } from '@supabase/supabase-js'

/** 伺服器端拿得到的登入者資料（JWT 裡就有，不必另外查）。 */
export interface AuthUser {
  id: string
  email?: string
  user_metadata: Record<string, unknown>
}

/**
 * 伺服器端「目前登入的是誰」，middleware、layout、頁面、API 共用。
 *
 * 以前用 `auth.getUser()`：每次都要連線到 Supabase Auth 問一次。網站函式不在資料庫旁邊時，
 * 一趟就要 0.2 秒以上，而一頁會問好幾次（middleware、layout、頁面、每支 API）。
 *
 * 改用 `auth.getClaims()`：
 * - token 快過期時，一樣會先用 refresh token 換新（middleware 會把新 cookie 寫回去）；
 * - 之後在本機用專案的公鑰（ES256，JWKS 在模組層快取）驗簽章和到期時間，不必連線；
 * - 專案如果改回對稱金鑰（HS256），getClaims 會自動退回 getUser，行為不變，只是比較慢。
 *
 * 代價：在 Supabase 那邊被登出或停權，要等手上這張 access token 過期（最多約 1 小時）才會擋下。
 * 白名單（profiles）和權限（staff_roster）都另外查資料表，不受影響。
 * 登入回呼（app/auth/callback）仍用 getUser，換到 session 後當場跟 Auth 確認一次。
 */
export async function getAuthUser(client: Pick<SupabaseClient<any, any, any>, 'auth'>): Promise<AuthUser | null> {
  try {
    const { data, error } = await client.auth.getClaims()
    const c = data?.claims
    if (error || !c || typeof c.sub !== 'string' || !c.sub) return null
    return {
      id: c.sub,
      email: typeof c.email === 'string' && c.email ? c.email : undefined,
      user_metadata: (c.user_metadata && typeof c.user_metadata === 'object' ? c.user_metadata : {}) as Record<string, unknown>,
    }
  } catch (e) {
    console.error('getAuthUser', e)
    return null
  }
}
