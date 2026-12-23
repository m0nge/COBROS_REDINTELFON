export type ClientCountry = 'SV' | 'GT';

const VERIFIED_CLIENT_NAMES: Record<string, string> = {
  'SV:CL003564': 'MOREIRA AREVALO, IVETTE CAROLINA',
};

function normalized(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
}

function looksLikeLegalEntity(name: string): boolean {
  const value = normalized(name);
  return value.includes('SOCIEDAD ANONIMA')
    || value.includes('SOCIEDAD DE RESPONSABILIDAD LIMITADA')
    || value.includes('CORPORACION')
    || value.includes('COMPANIA')
    || /\bS\.?\s*A\.?\s*(DE\s+C\.?\s*V\.?)?\b/.test(value)
    || /\bS\.?\s*DE\s*R\.?\s*L\.?\b/.test(value);
}

export function resolveClientIdentity(
  country: ClientCountry,
  code: string,
  sourceName: unknown,
  classification: unknown,
): { name: string; warning: string | null } {
  const normalizedCode = String(code || '').trim().toUpperCase();
  const key = `${country}:${normalizedCode}`;
  const override = VERIFIED_CLIENT_NAMES[key];
  if (override) {
    return {
      name: override,
      warning: 'Se corrigió el nombre porque SAP devolvió una razón social para una ficha de persona natural.',
    };
  }

  const name = String(sourceName ?? '').trim();
  const classificationKey = normalized(classification).replace(/[^A-Z0-9]+/g, ' ').trim();
  if (classificationKey.includes('PERSONA NATURAL') && looksLikeLegalEntity(name)) {
    return {
      name: normalizedCode,
      warning: 'El nombre recibido de SAP contradice la clasificación de persona natural; se muestra el código hasta verificarlo.',
    };
  }

  return { name, warning: null };
}
