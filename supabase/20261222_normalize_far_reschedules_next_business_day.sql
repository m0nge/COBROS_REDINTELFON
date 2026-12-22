-- Normaliza cualquier reprogramación lejana ya guardada en bitacora_gestiones
-- al siguiente día hábil (lunes si se guardó en viernes, sábado o domingo).
-- El código de la aplicación también aplica esta regla automáticamente al leer
-- y guardar, pero este script permite limpiar los valores históricos en JSONB.

WITH normalized AS (
  SELECT
    id,
    to_char(
      CASE
        WHEN EXTRACT(DOW FROM (created_at AT TIME ZONE 'America/El_Salvador')) = 5
          THEN (created_at AT TIME ZONE 'America/El_Salvador')::date + 3
        WHEN EXTRACT(DOW FROM (created_at AT TIME ZONE 'America/El_Salvador')) = 6
          THEN (created_at AT TIME ZONE 'America/El_Salvador')::date + 2
        ELSE (created_at AT TIME ZONE 'America/El_Salvador')::date + 1
      END,
      'YYYY-MM-DD'
    ) AS next_business_day
  FROM public.bitacora_gestiones
  WHERE (valores_dinamicos->>'estado') = 'Reprogramado'
    AND (valores_dinamicos->>'rescheduleDate') ~ '^\d{4}-\d{2}-\d{2}$'
)
UPDATE public.bitacora_gestiones AS bg
SET valores_dinamicos = jsonb_set(
  CASE
    WHEN bg.valores_dinamicos ? 'scheduledDate'
      THEN jsonb_set(bg.valores_dinamicos, '{scheduledDate}', to_jsonb(n.next_business_day), true)
    ELSE bg.valores_dinamicos
  END,
  '{rescheduleDate}',
  to_jsonb(n.next_business_day),
  true
)
FROM normalized AS n
WHERE bg.id = n.id
  AND (bg.valores_dinamicos->>'rescheduleDate') > n.next_business_day;
