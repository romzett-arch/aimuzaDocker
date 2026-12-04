-- Выравнивание структуры production с репозиторием (04.12.2026).
-- Источник: сравнение копии структуры сервера от 04.12.2026 14:57 с чистой базой
-- «базовая схема 20261201120000 + применённые на сервере миграции». Реестр — docs/architecture/AUDIT.md, A-43.
-- Все инструкции идемпотентны и ничего не удаляют: повторное применение и применение
-- к уже выровненной базе оставляют структуру без изменений.

-- 1. Row Level Security выключен на сервере у двух таблиц с выданными правами клиентских ролей.
-- Локально RLS включён; REST-шлюз для таблиц без RLS отвечает 403, поэтому включение
-- ничего не закрывает для клиентов, но возвращает защиту на уровне базы.
ALTER TABLE public.support_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_blocks ENABLE ROW LEVEL SECURITY;

-- 2. Политики, которые есть в локальной базе и нет на сервере.
-- public.radio_queue.Service can manage radio_queue
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'radio_queue' AND policyname = 'Service can manage radio_queue') THEN
    EXECUTE $sql$CREATE POLICY "Service can manage radio_queue" ON public.radio_queue TO service_role USING (true) WITH CHECK (true);$sql$;
  END IF;
END
$reconcile$;

-- public.seo_ai_config.service_role_seo_ai_config
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'seo_ai_config' AND policyname = 'service_role_seo_ai_config') THEN
    EXECUTE $sql$CREATE POLICY service_role_seo_ai_config ON public.seo_ai_config TO service_role USING (true) WITH CHECK (true);$sql$;
  END IF;
END
$reconcile$;

-- public.seo_metadata.service_role_seo_metadata
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'seo_metadata' AND policyname = 'service_role_seo_metadata') THEN
    EXECUTE $sql$CREATE POLICY service_role_seo_metadata ON public.seo_metadata TO service_role USING (true) WITH CHECK (true);$sql$;
  END IF;
END
$reconcile$;

-- public.seo_robots_rules.service_role_seo_robots
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'seo_robots_rules' AND policyname = 'service_role_seo_robots') THEN
    EXECUTE $sql$CREATE POLICY service_role_seo_robots ON public.seo_robots_rules TO service_role USING (true) WITH CHECK (true);$sql$;
  END IF;
END
$reconcile$;

-- public.user_blocks.Admins can manage user blocks
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_blocks' AND policyname = 'Admins can manage user blocks') THEN
    EXECUTE $sql$CREATE POLICY "Admins can manage user blocks" ON public.user_blocks TO authenticated USING (public.is_admin(auth.uid())) WITH CHECK (public.is_admin(auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.user_blocks.Staff can view user blocks
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_blocks' AND policyname = 'Staff can view user blocks') THEN
    EXECUTE $sql$CREATE POLICY "Staff can view user blocks" ON public.user_blocks FOR SELECT TO authenticated USING (((user_id = auth.uid()) OR public.is_admin(auth.uid())));$sql$;
  END IF;
END
$reconcile$;

-- public.user_roles.Admins can manage roles
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_roles' AND policyname = 'Admins can manage roles') THEN
    EXECUTE $sql$CREATE POLICY "Admins can manage roles" ON public.user_roles TO authenticated USING (public.is_admin(auth.uid())) WITH CHECK (public.is_admin(auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- 3. Политики с одним именем, но разным определением. На сервере сужаются две:
--    вставка в balance_transactions и lyrics_deposits снова только для service_role и владельца строки;
--    остальные приводятся к единому тексту (различия в записи, не в смысле).
-- public.balance_transactions.Service role can insert transactions → текст локальной базы
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'balance_transactions' AND policyname = 'Service role can insert transactions') THEN
    EXECUTE $sql$ALTER POLICY "Service role can insert transactions" ON public.balance_transactions TO service_role WITH CHECK (true);$sql$;
  END IF;
END
$reconcile$;

-- public.lyrics_deposits.lyrics_deposits_insert → текст локальной базы
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'lyrics_deposits' AND policyname = 'lyrics_deposits_insert') THEN
    EXECUTE $sql$ALTER POLICY lyrics_deposits_insert ON public.lyrics_deposits WITH CHECK ((auth.uid() = user_id));$sql$;
  END IF;
END
$reconcile$;

-- public.personas.Users can update their own personas → текст локальной базы
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'personas' AND policyname = 'Users can update their own personas') THEN
    EXECUTE $sql$ALTER POLICY "Users can update their own personas" ON public.personas USING ((auth.uid() = user_id)) WITH CHECK ((auth.uid() = user_id));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_release_assets.Users can manage editable own silk assets → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_release_assets' AND policyname = 'Users can manage editable own silk assets') THEN
    EXECUTE $sql$ALTER POLICY "Users can manage editable own silk assets" ON public.silk_release_assets USING (((auth.uid() = user_id) AND (EXISTS ( SELECT 1 FROM public.silk_releases r WHERE ((r.id = silk_release_assets.release_id) AND (r.user_id = auth.uid()) AND (r.status = ANY (ARRAY['draft'::text, 'ready'::text, 'needs_changes'::text, 'rejected'::text]))))))) WITH CHECK (((auth.uid() = user_id) AND (user_id = auth.uid()) AND (EXISTS ( SELECT 1 FROM public.silk_releases r WHERE ((r.id = silk_release_assets.release_id) AND (r.user_id = auth.uid()) AND (r.status = ANY (ARRAY['draft'::text, 'ready'::text, 'needs_changes'::text, 'rejected'::text])))))));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_release_comments.Users can create own silk comments → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_release_comments' AND policyname = 'Users can create own silk comments') THEN
    EXECUTE $sql$ALTER POLICY "Users can create own silk comments" ON public.silk_release_comments WITH CHECK (((author_id = auth.uid()) AND (is_admin_note = false) AND (EXISTS ( SELECT 1 FROM public.silk_releases r WHERE ((r.id = silk_release_comments.release_id) AND (r.user_id = auth.uid()))))));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_release_comments.Users can view own silk comments → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_release_comments' AND policyname = 'Users can view own silk comments') THEN
    EXECUTE $sql$ALTER POLICY "Users can view own silk comments" ON public.silk_release_comments USING ((public.is_admin(auth.uid()) OR (EXISTS ( SELECT 1 FROM public.silk_releases r WHERE ((r.id = silk_release_comments.release_id) AND (r.user_id = auth.uid()))))));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_release_events.Users can create own silk events → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_release_events' AND policyname = 'Users can create own silk events') THEN
    EXECUTE $sql$ALTER POLICY "Users can create own silk events" ON public.silk_release_events WITH CHECK (((actor_id = auth.uid()) AND (public.is_admin(auth.uid()) OR (EXISTS ( SELECT 1 FROM public.silk_releases r WHERE ((r.id = silk_release_events.release_id) AND (r.user_id = auth.uid())))))));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_release_events.Users can view own silk events → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_release_events' AND policyname = 'Users can view own silk events') THEN
    EXECUTE $sql$ALTER POLICY "Users can view own silk events" ON public.silk_release_events USING ((public.is_admin(auth.uid()) OR (EXISTS ( SELECT 1 FROM public.silk_releases r WHERE ((r.id = silk_release_events.release_id) AND (r.user_id = auth.uid()))))));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_release_requests.Users can create own silk release requests → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_release_requests' AND policyname = 'Users can create own silk release requests') THEN
    EXECUTE $sql$ALTER POLICY "Users can create own silk release requests" ON public.silk_release_requests WITH CHECK (((auth.uid() = user_id) AND (status = 'open'::text) AND (EXISTS ( SELECT 1 FROM public.silk_releases r WHERE ((r.id = silk_release_requests.release_id) AND (r.user_id = auth.uid()))))));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_releases.Users can update editable own silk releases → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_releases' AND policyname = 'Users can update editable own silk releases') THEN
    EXECUTE $sql$ALTER POLICY "Users can update editable own silk releases" ON public.silk_releases USING (((auth.uid() = user_id) AND (status = ANY (ARRAY['draft'::text, 'ready'::text, 'needs_changes'::text, 'rejected'::text])))) WITH CHECK (((auth.uid() = user_id) AND (user_id = auth.uid()) AND (status = ANY (ARRAY['draft'::text, 'ready'::text, 'needs_changes'::text, 'rejected'::text, 'submitted'::text]))));$sql$;
  END IF;
END
$reconcile$;

-- public.silk_royalty_lines.Users can view own silk royalty lines → текст сервера
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'silk_royalty_lines' AND policyname = 'Users can view own silk royalty lines') THEN
    EXECUTE $sql$ALTER POLICY "Users can view own silk royalty lines" ON public.silk_royalty_lines USING ((public.is_admin(auth.uid()) OR (EXISTS ( SELECT 1 FROM public.silk_royalty_statements s WHERE ((s.id = silk_royalty_lines.statement_id) AND (s.user_id = auth.uid()))))));$sql$;
  END IF;
END
$reconcile$;

-- public.user_roles.Users can view own role → текст локальной базы
DO $reconcile$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_roles' AND policyname = 'Users can view own role') THEN
    EXECUTE $sql$ALTER POLICY "Users can view own role" ON public.user_roles TO authenticated USING (((user_id = auth.uid()) OR public.is_admin(auth.uid())));$sql$;
  END IF;
END
$reconcile$;

-- 4. Политики, которые есть на сервере и нет в локальной базе (после аварии 18.07 локальная база
--    осталась без них). На сервере эти инструкции ничего не меняют.
-- public.conversation_participants.Functions can insert participants
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversation_participants' AND policyname = 'Functions can insert participants') THEN
    EXECUTE $sql$CREATE POLICY "Functions can insert participants" ON public.conversation_participants FOR INSERT TO authenticated WITH CHECK (true);$sql$;
  END IF;
END
$reconcile$;

-- public.conversation_participants.Users can leave conversations
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversation_participants' AND policyname = 'Users can leave conversations') THEN
    EXECUTE $sql$CREATE POLICY "Users can leave conversations" ON public.conversation_participants FOR DELETE TO authenticated USING (((user_id = auth.uid()) OR public.is_admin(auth.uid())));$sql$;
  END IF;
END
$reconcile$;

-- public.conversation_participants.Users can update own participation
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversation_participants' AND policyname = 'Users can update own participation') THEN
    EXECUTE $sql$CREATE POLICY "Users can update own participation" ON public.conversation_participants FOR UPDATE TO authenticated USING ((user_id = auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.conversation_participants.Users can view own participations
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversation_participants' AND policyname = 'Users can view own participations') THEN
    EXECUTE $sql$CREATE POLICY "Users can view own participations" ON public.conversation_participants FOR SELECT TO authenticated USING (((user_id = auth.uid()) OR public.is_admin(auth.uid()) OR public.is_participant_in_conversation(auth.uid(), conversation_id)));$sql$;
  END IF;
END
$reconcile$;

-- public.conversations.Admins can delete conversations
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversations' AND policyname = 'Admins can delete conversations') THEN
    EXECUTE $sql$CREATE POLICY "Admins can delete conversations" ON public.conversations FOR DELETE TO authenticated USING (public.is_admin(auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.conversations.Admins can update conversations
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversations' AND policyname = 'Admins can update conversations') THEN
    EXECUTE $sql$CREATE POLICY "Admins can update conversations" ON public.conversations FOR UPDATE TO authenticated USING ((public.is_admin(auth.uid()) OR public.is_participant_in_conversation(auth.uid(), id)));$sql$;
  END IF;
END
$reconcile$;

-- public.conversations.Functions can insert conversations
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversations' AND policyname = 'Functions can insert conversations') THEN
    EXECUTE $sql$CREATE POLICY "Functions can insert conversations" ON public.conversations FOR INSERT TO authenticated WITH CHECK (true);$sql$;
  END IF;
END
$reconcile$;

-- public.conversations.Participants can view conversations
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'conversations' AND policyname = 'Participants can view conversations') THEN
    EXECUTE $sql$CREATE POLICY "Participants can view conversations" ON public.conversations FOR SELECT TO authenticated USING ((public.is_participant_in_conversation(auth.uid(), id) OR public.is_admin(auth.uid())));$sql$;
  END IF;
END
$reconcile$;

-- public.lyrics_deposits.lyrics_deposits_select
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'lyrics_deposits' AND policyname = 'lyrics_deposits_select') THEN
    EXECUTE $sql$CREATE POLICY lyrics_deposits_select ON public.lyrics_deposits FOR SELECT USING ((user_id = auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.message_reactions.Participants can add reactions
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'message_reactions' AND policyname = 'Participants can add reactions') THEN
    EXECUTE $sql$CREATE POLICY "Participants can add reactions" ON public.message_reactions FOR INSERT TO authenticated WITH CHECK (((user_id = auth.uid()) AND (EXISTS ( SELECT 1 FROM public.messages m WHERE ((m.id = message_reactions.message_id) AND public.is_participant_in_conversation(auth.uid(), m.conversation_id))))));$sql$;
  END IF;
END
$reconcile$;

-- public.message_reactions.Participants can view reactions
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'message_reactions' AND policyname = 'Participants can view reactions') THEN
    EXECUTE $sql$CREATE POLICY "Participants can view reactions" ON public.message_reactions FOR SELECT TO authenticated USING (((EXISTS ( SELECT 1 FROM public.messages m WHERE ((m.id = message_reactions.message_id) AND public.is_participant_in_conversation(auth.uid(), m.conversation_id)))) OR public.is_admin(auth.uid())));$sql$;
  END IF;
END
$reconcile$;

-- public.message_reactions.Users can remove own reactions
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'message_reactions' AND policyname = 'Users can remove own reactions') THEN
    EXECUTE $sql$CREATE POLICY "Users can remove own reactions" ON public.message_reactions FOR DELETE TO authenticated USING ((user_id = auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.messages.Admin can view all messages
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'messages' AND policyname = 'Admin can view all messages') THEN
    EXECUTE $sql$CREATE POLICY "Admin can view all messages" ON public.messages FOR SELECT TO authenticated USING (public.is_admin(auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.messages.Participants can send messages
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'messages' AND policyname = 'Participants can send messages') THEN
    EXECUTE $sql$CREATE POLICY "Participants can send messages" ON public.messages FOR INSERT TO authenticated WITH CHECK (((sender_id = auth.uid()) AND public.is_participant_in_conversation(auth.uid(), conversation_id)));$sql$;
  END IF;
END
$reconcile$;

-- public.messages.Participants can view messages
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'messages' AND policyname = 'Participants can view messages') THEN
    EXECUTE $sql$CREATE POLICY "Participants can view messages" ON public.messages FOR SELECT TO authenticated USING (((deleted_at IS NULL) AND public.is_participant_in_conversation(auth.uid(), conversation_id)));$sql$;
  END IF;
END
$reconcile$;

-- public.messages.Users can soft delete own messages
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'messages' AND policyname = 'Users can soft delete own messages') THEN
    EXECUTE $sql$CREATE POLICY "Users can soft delete own messages" ON public.messages FOR UPDATE TO authenticated USING ((sender_id = auth.uid())) WITH CHECK ((sender_id = auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.user_roles.Admins can delete roles
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_roles' AND policyname = 'Admins can delete roles') THEN
    EXECUTE $sql$CREATE POLICY "Admins can delete roles" ON public.user_roles FOR DELETE TO authenticated USING (public.is_admin(auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.user_roles.Admins can insert roles
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_roles' AND policyname = 'Admins can insert roles') THEN
    EXECUTE $sql$CREATE POLICY "Admins can insert roles" ON public.user_roles FOR INSERT TO authenticated WITH CHECK (public.is_admin(auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- public.user_roles.Admins can view all roles
DO $reconcile$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'user_roles' AND policyname = 'Admins can view all roles') THEN
    EXECUTE $sql$CREATE POLICY "Admins can view all roles" ON public.user_roles FOR SELECT TO authenticated USING (public.is_admin(auth.uid()));$sql$;
  END IF;
END
$reconcile$;

-- 5. Права на таблицы.
--    lyrics_deposits: у authenticated на сервере GRANT ALL; в репозитории — SELECT, INSERT, UPDATE, DELETE.
REVOKE ALL ON TABLE public.lyrics_deposits FROM authenticated;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.lyrics_deposits TO authenticated;

--    service_role: в локальной базе выданы права на 20 таблиц, созданных с ноября; на сервере их нет
--    (там отсутствуют права по умолчанию для новых таблиц — см. пункт 6). Права только добавляются.
GRANT ALL ON TABLE public.admin_gateway_topups TO service_role;
GRANT ALL ON TABLE public.feed_events TO service_role;
GRANT ALL ON TABLE public.feed_images TO service_role;
GRANT ALL ON TABLE public.feed_mentions TO service_role;
GRANT ALL ON TABLE public.feed_moderation_log TO service_role;
GRANT ALL ON TABLE public.feed_post_bookmarks TO service_role;
GRANT ALL ON TABLE public.feed_post_likes TO service_role;
GRANT ALL ON TABLE public.feed_post_replies TO service_role;
GRANT ALL ON TABLE public.feed_posts TO service_role;
GRANT ALL ON TABLE public.feed_reports TO service_role;
GRANT ALL ON TABLE public.feed_stream_snapshots TO service_role;
GRANT ALL ON TABLE public.image_generation_jobs TO service_role;
GRANT ALL ON TABLE public.max_chat_accounts TO service_role;
GRANT ALL ON TABLE public.max_chat_blocks TO service_role;
GRANT ALL ON TABLE public.max_chat_challenges TO service_role;
GRANT ALL ON TABLE public.max_chat_profiles TO service_role;
GRANT ALL ON TABLE public.playlist_likes TO service_role;
GRANT ALL ON TABLE public.robokassa_test_payments TO service_role;
GRANT ALL ON TABLE public.voice_profile_recordings TO service_role;
GRANT ALL ON TABLE public.voice_profiles TO service_role;

-- 6. Права по умолчанию для новых таблиц роли aimuza (есть в локальной базе, нет на сервере).
ALTER DEFAULT PRIVILEGES FOR ROLE aimuza IN SCHEMA public GRANT ALL ON TABLES TO service_role;
