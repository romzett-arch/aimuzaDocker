-- Выравнивание структуры production с репозиторием (04.12.2026).
-- Источник: сравнение копии структуры сервера от 04.12.2026 14:57 с чистой базой
-- «базовая схема 20261201120000 + применённые на сервере миграции». Реестр — docs/architecture/AUDIT.md, A-43.
-- Все инструкции идемпотентны и ничего не удаляют: повторное применение и применение
-- к уже выровненной базе оставляют структуру без изменений.

-- На сервере нет восьми колонок AI-анализа в public.forum_reports и индекса по ним.
-- Колонки добавляет миграция 20260208062659_7ae1dafd-ad72-4517-b681-993c4b011a95.sql, которая
-- на сервер не применялась (её нет в журнале сервера). Код читает и пишет эти колонки:
-- src/hooks/forum/useForumAdminStats.ts и supabase/functions/forum-analyze-report/index.ts.

ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS ai_verdict text;
ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS ai_confidence numeric(3,2) DEFAULT NULL::numeric;
ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS ai_category text;
ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS ai_reason text;
ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS content_snapshot text;
ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS target_user_id uuid;
ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS auto_actioned boolean DEFAULT false;
ALTER TABLE public.forum_reports ADD COLUMN IF NOT EXISTS report_count integer DEFAULT 1;

-- Индекс списка жалоб по статусу и вердикту (есть в локальной базе).
CREATE INDEX IF NOT EXISTS idx_forum_reports_status_verdict ON public.forum_reports USING btree (status, ai_verdict, created_at DESC);
