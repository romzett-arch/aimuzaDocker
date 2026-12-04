-- Шаблоны писем.
--
-- Таблица email_templates была пересоздана без граф category и created_by, а экран администратора
-- «Рассылка → Шаблоны» продолжает сохранять категорию и автора шаблона: создание и правка шаблона
-- заканчивались ошибкой «column ... does not exist». Возвращаем обе графы.
-- Существующие шаблоны получают категорию «general»; автор у них остаётся неизвестным.

ALTER TABLE public.email_templates ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'general';
ALTER TABLE public.email_templates ADD COLUMN IF NOT EXISTS created_by uuid;

COMMENT ON COLUMN public.email_templates.category IS 'Категория шаблона: general, welcome, promo, warning, ban';
COMMENT ON COLUMN public.email_templates.created_by IS 'Администратор, который создал шаблон';
