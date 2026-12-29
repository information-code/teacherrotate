export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[]

export interface ExperienceItem {
  year: string
  detail: string
}

export type Database = {
  public: {
    Tables: {
      profiles: {
        Row: {
          id: string; name: string | null; email: string; phone: string | null
          line_id: string | null; university: string | null; graduate_school: string | null
          credit_class: string | null; other_education: string | null
          local_language: boolean | null; local_language_grade: string | null
          four_language: boolean | null; four_language_grade: string | null
          sea_language: boolean | null; sea_language_grade: string | null
          sign_language: boolean | null; sign_language_grade: string | null
          local_language_qualifications: boolean | null
          english_specialty: boolean | null; english_specialty_20: boolean | null
          english_specialty_cef: boolean | null; guidance_specialty_qua: boolean | null
          guidance_specialty_graduate: boolean | null; guidance_specialty: boolean | null
          english_specialty_grade: string | null; bilingual_specialty: boolean | null
          nature_specialty: boolean | null; tech_specialty: boolean | null
          life_specialty: boolean | null; other_checkbox: string | null
          other_language_text: string | null; study_experience: string | null
          research_publication: string | null; effective_teaching: string | null
          public_lesson: string | null; class_management: string | null
          professional_community: string | null; public_lecture: string | null
          other: string | null; special_class_management: string | null
          competition_guidance: string | null; experience: Json; role: string
          status: string; created_at: string; updated_at: string
          score_confirmed: boolean; score_confirmed_at: string | null
          other_school_years: number; kanpu_substitute_years: number
          employment_type: string
        }
        Insert: {
          id: string; email: string; name?: string | null; phone?: string | null
          line_id?: string | null; university?: string | null; graduate_school?: string | null
          credit_class?: string | null; other_education?: string | null
          local_language?: boolean | null; local_language_grade?: string | null
          four_language?: boolean | null; four_language_grade?: string | null
          sea_language?: boolean | null; sea_language_grade?: string | null
          sign_language?: boolean | null; sign_language_grade?: string | null
          local_language_qualifications?: boolean | null
          english_specialty?: boolean | null; english_specialty_20?: boolean | null
          english_specialty_cef?: boolean | null; guidance_specialty_qua?: boolean | null
          guidance_specialty_graduate?: boolean | null; guidance_specialty?: boolean | null
          english_specialty_grade?: string | null; bilingual_specialty?: boolean | null
          nature_specialty?: boolean | null; tech_specialty?: boolean | null
          life_specialty?: boolean | null; other_checkbox?: string | null
          other_language_text?: string | null; study_experience?: string | null
          research_publication?: string | null; effective_teaching?: string | null
          public_lesson?: string | null; class_management?: string | null
          professional_community?: string | null; public_lecture?: string | null
          other?: string | null; special_class_management?: string | null
          competition_guidance?: string | null; experience?: Json; role?: string
          status?: string; created_at?: string; updated_at?: string
          score_confirmed?: boolean; score_confirmed_at?: string | null
          other_school_years?: number; kanpu_substitute_years?: number
          employment_type?: string
        }
        Update: Partial<Database['public']['Tables']['profiles']['Insert']>
        Relationships: []
      }
      preferences: {
        Row: {
          id: string; teacher_id: string; year: number
          preference1: string | null; preference2: string | null; preference3: string | null
          locked: boolean; give_up: boolean
          updated_at: string
        }
        Insert: {
          id?: string; teacher_id: string; year: number
          preference1?: string | null; preference2?: string | null; preference3?: string | null
          locked?: boolean; give_up?: boolean
          updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['preferences']['Insert']>
        Relationships: []
      }
      rotations: {
        Row: {
          id: string; teacher_id: string; year: number; work: string
          grade: number | null
          semester: string; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; teacher_id: string; year: number; work: string
          grade?: number | null
          semester?: string; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['rotations']['Insert']>
        Relationships: []
      }
      scores: {
        Row: {
          id: string; teacher_id: string; year: number; score: number
          recent_four_year_total: number | null; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; teacher_id: string; year: number; score: number
          recent_four_year_total?: number | null; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['scores']['Insert']>
        Relationships: []
      }
      scoremap: {
        Row: {
          id: string; work: string
          year1: number; year2: number; year3: number; year4: number
          year5: number; year6: number; year7: number; year8: number
          group_name: string | null; sort_order: number; updated_at: string
        }
        Insert: {
          id?: string; work: string
          year1: number; year2: number; year3: number; year4: number
          year5: number; year6: number; year7: number; year8: number
          group_name?: string | null; sort_order?: number; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['scoremap']['Insert']>
        Relationships: []
      }
      settings: {
        Row: { key: string; value: string; updated_at: string }
        Insert: { key: string; value: string; updated_at?: string }
        Update: Partial<Database['public']['Tables']['settings']['Insert']>
        Relationships: []
      }
      selection_panel: {
        Row: { year: number; data: Json; updated_at: string }
        Insert: { year: number; data?: Json; updated_at?: string }
        Update: Partial<Database['public']['Tables']['selection_panel']['Insert']>
        Relationships: []
      }
      allocation_config: {
        Row: { year: number; config: Json; updated_at: string }
        Insert: { year: number; config?: Json; updated_at?: string }
        Update: Partial<Database['public']['Tables']['allocation_config']['Insert']>
        Relationships: []
      }
      allocation: {
        Row: { year: number; teacher_id: string; data: Json; updated_at: string }
        Insert: { year: number; teacher_id: string; data?: Json; updated_at?: string }
        Update: Partial<Database['public']['Tables']['allocation']['Insert']>
        Relationships: []
      }
      schedule_config: {
        Row: { year: number; config: Json; updated_at: string }
        Insert: { year: number; config?: Json; updated_at?: string }
        Update: Partial<Database['public']['Tables']['schedule_config']['Insert']>
        Relationships: []
      }
      schedule_plan: {
        Row: { year: number; plan: Json; generated_at: string }
        Insert: { year: number; plan?: Json; generated_at?: string }
        Update: Partial<Database['public']['Tables']['schedule_plan']['Insert']>
        Relationships: []
      }
      schedule_plan_version: {
        Row: {
          id: string; year: number; seq: number | null; label: string | null; starred: boolean; source: string
          base_hash: string; summary: Json; weights: Json; plan: Json
          created_at: string; created_by: string | null
        }
        Insert: {
          id?: string; year: number; seq?: number | null; label?: string | null; starred?: boolean; source?: string
          base_hash?: string; summary?: Json; weights?: Json; plan?: Json
          created_at?: string; created_by?: string | null
        }
        Update: Partial<Database['public']['Tables']['schedule_plan_version']['Insert']>
        Relationships: []
      }
      schedule_event: {
        Row: {
          id: string; year: number; title: string; status: string; data: Json
          base_generated_at: string | null; version_before_id: string | null; version_after_id: string | null
          created_by: string | null; created_at: string; updated_at: string
          published_at: string | null; published_by: string | null
        }
        Insert: {
          id?: string; year: number; title?: string; status?: string; data?: Json
          base_generated_at?: string | null; version_before_id?: string | null; version_after_id?: string | null
          created_by?: string | null; created_at?: string; updated_at?: string
          published_at?: string | null; published_by?: string | null
        }
        Update: Partial<Database['public']['Tables']['schedule_event']['Insert']>
        Relationships: []
      }
      schedule_homeroom: {
        Row: { year: number; class_key: string; teacher_id: string; cells: Json; confirmed_at: string | null; updated_at: string }
        Insert: { year: number; class_key: string; teacher_id: string; cells?: Json; confirmed_at?: string | null; updated_at?: string }
        Update: Partial<Database['public']['Tables']['schedule_homeroom']['Insert']>
        Relationships: []
      }
      equipment: {
        Row: {
          id: string; name: string; location: string; asset_number: string
          peripherals: Json; borrow_checklist: Json; return_checklist: Json
          status: string; notes: string; sort_order: number; group_id: string | null
          created_at: string; updated_at: string
        }
        Insert: {
          id?: string; name: string; location?: string; asset_number?: string
          peripherals?: Json; borrow_checklist?: Json; return_checklist?: Json
          status?: string; notes?: string; sort_order?: number; group_id?: string | null
          created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['equipment']['Insert']>
        Relationships: []
      }
      equipment_groups: {
        Row: {
          id: string; name: string
          borrow_checklist: Json; return_checklist: Json
          status: string; notes: string; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; name: string
          borrow_checklist?: Json; return_checklist?: Json
          status?: string; notes?: string; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['equipment_groups']['Insert']>
        Relationships: []
      }
      equipment_config: {
        Row: { id: number; config: Json; updated_at: string }
        Insert: { id?: number; config?: Json; updated_at?: string }
        Update: Partial<Database['public']['Tables']['equipment_config']['Insert']>
        Relationships: []
      }
      equipment_loans: {
        Row: {
          id: string; equipment_id: string | null; group_id: string | null; teacher_id: string | null
          loan_date: string; periods: string[]; status: string; activity_name: string
          end_date: string | null; start_period: string | null; end_period: string | null
          borrow_agreed_at: string | null; borrow_checklist: Json | null; borrowed_at: string | null
          return_agreed_at: string | null; return_checklist: Json | null; returned_at: string | null
          closed_by: string | null; created_at: string; updated_at: string; unit_ids: Json
          series_id: string | null; no_show_counted: boolean
        }
        Insert: {
          id?: string; equipment_id?: string | null; group_id?: string | null; teacher_id?: string | null
          loan_date: string; periods: string[]; status?: string; activity_name?: string
          end_date?: string | null; start_period?: string | null; end_period?: string | null
          borrow_agreed_at?: string | null; borrow_checklist?: Json | null; borrowed_at?: string | null
          return_agreed_at?: string | null; return_checklist?: Json | null; returned_at?: string | null
          closed_by?: string | null; created_at?: string; updated_at?: string; unit_ids?: Json
          series_id?: string | null; no_show_counted?: boolean
        }
        Update: Partial<Database['public']['Tables']['equipment_loans']['Insert']>
        Relationships: []
      }
      equipment_loan_slots: {
        Row: { loan_id: string; equipment_id: string; loan_date: string; period: string }
        Insert: { loan_id: string; equipment_id: string; loan_date: string; period: string }
        Update: Partial<Database['public']['Tables']['equipment_loan_slots']['Insert']>
        Relationships: []
      }
      equipment_teacher_stats: {
        Row: { teacher_id: string; no_show_count: number; updated_at: string }
        Insert: { teacher_id: string; no_show_count?: number; updated_at?: string }
        Update: Partial<Database['public']['Tables']['equipment_teacher_stats']['Insert']>
        Relationships: []
      }
      equipment_loan_events: {
        Row: {
          id: string; loan_id: string | null; equipment_id: string | null
          equipment_name: string; asset_number: string
          teacher_id: string | null; teacher_name: string
          action: string; detail: string; actor_name: string; created_at: string
        }
        Insert: {
          id?: string; loan_id?: string | null; equipment_id?: string | null
          equipment_name?: string; asset_number?: string
          teacher_id?: string | null; teacher_name?: string
          action: string; detail?: string; actor_name?: string; created_at?: string
        }
        Update: Partial<Database['public']['Tables']['equipment_loan_events']['Insert']>
        Relationships: []
      }
      equipment_long_loans: {
        Row: {
          id: string; equipment_id: string | null; group_id: string | null
          teacher_id: string | null; external_name: string
          start_date: string; due_date: string; status: string; notes: string
          created_at: string; updated_at: string
        }
        Insert: {
          id?: string; equipment_id?: string | null; group_id?: string | null
          teacher_id?: string | null; external_name?: string
          start_date: string; due_date: string; status?: string; notes?: string
          created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['equipment_long_loans']['Insert']>
        Relationships: []
      }
      equipment_renewals: {
        Row: {
          id: string; long_loan_id: string; photos: Json
          old_due_date: string; new_due_date: string; agreed_at: string
        }
        Insert: {
          id?: string; long_loan_id: string; photos?: Json
          old_due_date: string; new_due_date: string; agreed_at?: string
        }
        Update: Partial<Database['public']['Tables']['equipment_renewals']['Insert']>
        Relationships: []
      }
      school_events: {
        Row: {
          id: string; title: string; description: string
          start_date: string; end_date: string
          office: string; publisher_title: string
          created_by: string | null; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; title: string; description?: string
          start_date: string; end_date: string
          office?: string; publisher_title?: string
          created_by?: string | null; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['school_events']['Insert']>
        Relationships: []
      }
      holidays: {
        Row: { date: string; name: string; is_holiday: boolean; source: string; updated_at: string }
        Insert: { date: string; name?: string; is_holiday?: boolean; source?: string; updated_at?: string }
        Update: Partial<Database['public']['Tables']['holidays']['Insert']>
        Relationships: []
      }
      personal_events: {
        Row: {
          id: string; user_id: string; date: string; title: string; note: string
          start_time: string | null; end_time: string | null
          created_at: string; updated_at: string
        }
        Insert: {
          id?: string; user_id: string; date: string; title: string; note?: string
          start_time?: string | null; end_time?: string | null
          created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['personal_events']['Insert']>
        Relationships: []
      }
      announcements: {
        Row: {
          id: string; title: string; content: string; office: string
          pinned: boolean; requires_action: boolean; link_url: string
          publish_at: string; expire_at: string | null; publisher_title: string
          created_by: string | null; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; title: string; content?: string; office?: string
          pinned?: boolean; requires_action?: boolean; link_url?: string
          publish_at?: string; expire_at?: string | null; publisher_title?: string
          created_by?: string | null; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['announcements']['Insert']>
        Relationships: []
      }
      announcement_reads: {
        Row: { announcement_id: string; user_id: string; read_at: string }
        Insert: { announcement_id: string; user_id: string; read_at?: string }
        Update: Partial<Database['public']['Tables']['announcement_reads']['Insert']>
        Relationships: []
      }
      staff_roster: {
        Row: {
          duty: string; office: string; teacher_id: string | null
          perms: Json; updated_at: string
        }
        Insert: {
          duty: string; office: string; teacher_id?: string | null
          perms?: Json; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['staff_roster']['Insert']>
        Relationships: []
      }
      repair_items: {
        Row: {
          id: string; name: string; fallback_guide: Json
          active: boolean; sort_order: number; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; name: string; fallback_guide?: Json
          active?: boolean; sort_order?: number; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['repair_items']['Insert']>
        Relationships: []
      }
      repair_issues: {
        Row: {
          id: string; item_id: string; name: string; aliases: Json; guide: Json
          active: boolean; sort_order: number; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; item_id: string; name: string; aliases?: Json; guide?: Json
          active?: boolean; sort_order?: number; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['repair_issues']['Insert']>
        Relationships: []
      }
      repair_contacts: {
        Row: {
          id: string; name: string; role: string; contact: string; note: string
          active: boolean; sort_order: number; created_at: string; updated_at: string
        }
        Insert: {
          id?: string; name: string; role?: string; contact?: string; note?: string
          active?: boolean; sort_order?: number; created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['repair_contacts']['Insert']>
        Relationships: []
      }
      repair_config: {
        Row: { id: number; config: Json; updated_at: string }
        Insert: { id?: number; config?: Json; updated_at?: string }
        Update: Partial<Database['public']['Tables']['repair_config']['Insert']>
        Relationships: []
      }
      repair_reports: {
        Row: {
          id: string; teacher_id: string
          item_id: string | null; item_name: string
          issue_id: string | null; issue_name: string; custom_issue: string
          location: string; photos: Json
          status: string; resolved_kind: string | null
          admin_note: string; closed_by: string | null
          created_at: string; accepted_at: string | null; dispatched_at: string | null
          vendor_at: string | null; closed_at: string | null; updated_at: string
        }
        Insert: {
          id?: string; teacher_id: string
          item_id?: string | null; item_name: string
          issue_id?: string | null; issue_name?: string; custom_issue?: string
          location?: string; photos?: Json
          status?: string; resolved_kind?: string | null
          admin_note?: string; closed_by?: string | null
          created_at?: string; accepted_at?: string | null; dispatched_at?: string | null
          vendor_at?: string | null; closed_at?: string | null; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['repair_reports']['Insert']>
        Relationships: []
      }
      repair_messages: {
        Row: {
          id: string; report_id: string; author_id: string | null
          author_name: string; is_admin: boolean; body: string; created_at: string
        }
        Insert: {
          id?: string; report_id: string; author_id?: string | null
          author_name?: string; is_admin?: boolean; body: string; created_at?: string
        }
        Update: Partial<Database['public']['Tables']['repair_messages']['Insert']>
        Relationships: []
      }
      overtime_plans: {
        Row: {
          id: string; name: string; start_date: string; end_date: string
          rate: number; budget: number
          created_by: string | null; created_by_name: string
          created_at: string; updated_at: string
        }
        Insert: {
          id?: string; name: string; start_date: string; end_date: string
          rate?: number; budget?: number
          created_by?: string | null; created_by_name?: string
          created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['overtime_plans']['Insert']>
        Relationships: []
      }
      overtime_teachers: {
        Row: {
          id: string; plan_id: string; teacher_id: string | null; name: string
          category: string; labor_fee: number; health_fee: number
          lunch_fee: number; other_fee: number; note: string; ranges: Json
          created_at: string
        }
        Insert: {
          id?: string; plan_id: string; teacher_id?: string | null; name: string
          category?: string; labor_fee?: number; health_fee?: number
          lunch_fee?: number; other_fee?: number; note?: string; ranges?: Json
          created_at?: string
        }
        Update: Partial<Database['public']['Tables']['overtime_teachers']['Insert']>
        Relationships: []
      }
      overtime_slots: {
        Row: {
          id: string; teacher_row_id: string; weekday: number; period: number
          class_name: string; domain: string
          start_date: string | null; end_date: string | null; created_at: string
        }
        Insert: {
          id?: string; teacher_row_id: string; weekday: number; period: number
          class_name?: string; domain?: string
          start_date?: string | null; end_date?: string | null; created_at?: string
        }
        Update: Partial<Database['public']['Tables']['overtime_slots']['Insert']>
        Relationships: []
      }
      overtime_skip_dates: {
        Row: { id: string; date: string; name: string; created_at: string }
        Insert: { id?: string; date: string; name?: string; created_at?: string }
        Update: Partial<Database['public']['Tables']['overtime_skip_dates']['Insert']>
        Relationships: []
      }
      todos: {
        Row: {
          id: string; user_id: string; title: string; note: string
          due_date: string | null; status: string; source: string
          announcement_id: string | null; completed_at: string | null
          created_at: string; updated_at: string
        }
        Insert: {
          id?: string; user_id: string; title: string; note?: string
          due_date?: string | null; status?: string; source?: string
          announcement_id?: string | null; completed_at?: string | null
          created_at?: string; updated_at?: string
        }
        Update: Partial<Database['public']['Tables']['todos']['Insert']>
        Relationships: []
      }
    }
    Views: { [_ in never]: never }
    Functions: {
      relink_profile_refs: {
        Args: { old_id: string; new_id: string }
        Returns: undefined
      }
      reserve_equipment_loan: {
        Args: { p_equipment_id: string; p_teacher_id: string; p_loan_date: string; p_periods: string[] }
        Returns: string
      }
      reserve_equipment_loan_range: {
        Args: {
          p_equipment_id: string; p_teacher_id: string | null
          p_start_date: string; p_end_date: string
          p_start_period: string; p_end_period: string
          p_slots: Json
        }
        Returns: string
      }
      reserve_equipment_group_loan: {
        Args: {
          p_group_id: string; p_teacher_id: string | null
          p_start_date: string; p_end_date: string
          p_start_period: string; p_end_period: string
          p_slots: Json; p_unit_ids?: string[] | null
        }
        Returns: string
      }
    }
    Enums: { [_ in never]: never }
    CompositeTypes: { [_ in never]: never }
  }
}

// 型別別名
export type Profile = Database['public']['Tables']['profiles']['Row']
export type Preference = Database['public']['Tables']['preferences']['Row']
export type Rotation = Database['public']['Tables']['rotations']['Row']
export type Score = Database['public']['Tables']['scores']['Row']
export type Scoremap = Database['public']['Tables']['scoremap']['Row']
export type Setting = Database['public']['Tables']['settings']['Row']
