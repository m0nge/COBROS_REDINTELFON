BEGIN;

CREATE TABLE IF NOT EXISTS public.reportes_agenda_diaria (
  agente_id UUID NOT NULL REFERENCES public.agentes(id) ON DELETE CASCADE,
  fecha DATE NOT NULL,
  pais public.pais_code NOT NULL,
  nombre_agente VARCHAR(120) NOT NULL,
  filas JSONB NOT NULL DEFAULT '[]'::jsonb,
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  procesando_en TIMESTAMPTZ,
  enviado_en TIMESTAMPTZ,
  PRIMARY KEY (agente_id, fecha)
);

CREATE INDEX IF NOT EXISTS idx_reportes_agenda_diaria_fecha
  ON public.reportes_agenda_diaria (fecha);

ALTER TABLE public.reportes_agenda_diaria ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reportes_agenda_diaria FROM anon, authenticated;
GRANT ALL ON public.reportes_agenda_diaria TO service_role;

COMMIT;
