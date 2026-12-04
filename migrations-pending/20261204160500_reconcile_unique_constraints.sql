-- Два уникальных ограничения есть только на production, в репозитории их нет:
--   track_addons_track_addon_unique — из 20260202105749, в локальной базе потерялось (остался частичный
--     уникальный индекс idx_track_addons_track_service_unique из 20260718120000);
--   song_idea_sources_original_key_key — создано вне миграций.
-- Оба возвращаем туда, где их нет. На production миграция ничего не меняет.
-- Реестр — docs/architecture/AUDIT.md, A-43.

DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'track_addons_track_addon_unique' AND conrelid = 'public.track_addons'::regclass) THEN
    EXECUTE $sql$ALTER TABLE ONLY public.track_addons ADD CONSTRAINT track_addons_track_addon_unique UNIQUE (track_id, addon_service_id)$sql$;
  END IF;

  -- Ограничение добавляется только если дубликатов нет: иначе база с повторами осталась бы без него.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conname = 'song_idea_sources_original_key_key' AND conrelid = 'public.song_idea_sources'::regclass) THEN
    IF EXISTS (SELECT 1 FROM public.song_idea_sources WHERE original_key IS NOT NULL
               GROUP BY original_key HAVING count(*) > 1) THEN
      RAISE NOTICE 'song_idea_sources: повторяющиеся original_key — ограничение уникальности не добавлено';
    ELSE
      EXECUTE $sql$ALTER TABLE ONLY public.song_idea_sources ADD CONSTRAINT song_idea_sources_original_key_key UNIQUE (original_key)$sql$;
    END IF;
  END IF;
END
$reconcile$;
