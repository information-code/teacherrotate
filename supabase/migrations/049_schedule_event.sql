-- ============================================================
-- 049: 人員異動調課（schedule_event）
--      課表發布後有人請假／代理／換人時，課務組登記「哪些課改給誰」，
--      系統找出撞課、列出調課方案，協調完畢後發布成新的課表版本。
--      設計見 docs/人員異動調課功能設計計畫.md。
--
--      為什麼另開一張表、不存進 schedule_plan 的 JSON：
--        協調可能拖好幾天，期間任何一次調課存檔都會整份覆寫 plan，草稿會被吃掉。
--
--      status：draft（登記中）→ coordinating（已選方案、協調中）→ published（已發布生效）
--              任何未發布的狀態都可以 → cancelled（取消；正式課表完全不動）
--      data：登記內容（人、換人清單、不要動的標記、採用的方案、協調勾選…），
--            結構見 lib/schedule-event.ts。待聘代課在草稿期間用暫時代號引用，發布時才建帳號。
--      base_generated_at：草稿開始時正式課表的 schedule_plan.generated_at；
--            發布時拿來判斷草稿期間正式課表有沒有被改過（改過就要重新檢查方案）。
--      version_before_id／version_after_id：發布前後的版本快照（v1／v2）。
--
--      僅由 service-role（API）讀寫，比照 schedule_plan。
--
--      另外：relink_profile_refs（026）補上 schedule_event 與 schedule_plan_version——
--      這兩張表的 JSON 裡都會有待聘帳號的 id，老師轉正登入換 id 後不跟著改就會斷鏈。
-- ============================================================

CREATE TABLE IF NOT EXISTS public.schedule_event (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  year              INTEGER NOT NULL,
  title             TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft', 'coordinating', 'published', 'cancelled')),
  data              JSONB NOT NULL DEFAULT '{}'::jsonb,
  base_generated_at TIMESTAMPTZ,
  version_before_id UUID REFERENCES public.schedule_plan_version(id) ON DELETE SET NULL,
  version_after_id  UUID REFERENCES public.schedule_plan_version(id) ON DELETE SET NULL,
  created_by        UUID REFERENCES public.profiles(id) ON DELETE SET NULL ON UPDATE CASCADE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at      TIMESTAMPTZ,
  published_by      UUID REFERENCES public.profiles(id) ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_schedule_event_year_created
  ON public.schedule_event (year, created_at DESC);

-- 同一學年度同時只能有一筆進行中的異動（兩筆同時協調，先發布的會讓另一筆的基準失效）
CREATE UNIQUE INDEX IF NOT EXISTS uq_schedule_event_active_per_year
  ON public.schedule_event (year)
  WHERE status IN ('draft', 'coordinating');

ALTER TABLE public.schedule_event ENABLE ROW LEVEL SECURITY;

-- JSON 引用同步：保留 026 的三張表，再加 schedule_event、schedule_plan_version
CREATE OR REPLACE FUNCTION public.relink_profile_refs(old_id UUID, new_id UUID)
RETURNS VOID AS $$
BEGIN
  UPDATE public.schedule_config
  SET config = replace(config::text, old_id::text, new_id::text)::jsonb
  WHERE config::text LIKE '%' || old_id::text || '%';

  UPDATE public.schedule_plan
  SET plan = replace(plan::text, old_id::text, new_id::text)::jsonb
  WHERE plan::text LIKE '%' || old_id::text || '%';

  UPDATE public.selection_panel
  SET data = replace(data::text, old_id::text, new_id::text)::jsonb
  WHERE data::text LIKE '%' || old_id::text || '%';

  UPDATE public.schedule_event
  SET data = replace(data::text, old_id::text, new_id::text)::jsonb
  WHERE data::text LIKE '%' || old_id::text || '%';

  UPDATE public.schedule_plan_version
  SET plan = replace(plan::text, old_id::text, new_id::text)::jsonb
  WHERE plan::text LIKE '%' || old_id::text || '%';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
