-- Карточки тарифов называют бейдж так, как его видит пользователь: рядом с именем
-- выводится «Музыкант», «Артист» или «Лейбл», а не «Creator / PRO / LABEL».
-- Тексты карточек — свободный массив features, поэтому правятся точечной заменой.
WITH reworded AS (
  SELECT p.id,
    jsonb_agg(
      CASE f.text
        WHEN 'Бейдж Creator' THEN 'Бейдж «Музыкант» у имени'
        WHEN 'Бейдж PRO 🔥' THEN 'Бейдж «Артист» у имени'
        WHEN 'Золотой бейдж LABEL 👑' THEN 'Золотой бейдж «Лейбл» у имени'
        ELSE f.text
      END
      ORDER BY f.position
    ) AS features
  FROM public.subscription_plans p
  CROSS JOIN LATERAL jsonb_array_elements_text(p.features) WITH ORDINALITY AS f(text, position)
  WHERE jsonb_typeof(p.features) = 'array'
  GROUP BY p.id
)
UPDATE public.subscription_plans p
SET features = c.features,
    updated_at = now()
FROM reworded c
WHERE p.id = c.id
  AND p.features IS DISTINCT FROM c.features;
