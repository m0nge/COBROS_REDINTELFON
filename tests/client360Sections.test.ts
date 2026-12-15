import assert from 'node:assert/strict';
import test from 'node:test';

function responseMock() {
  return {
    statusCode: 200,
    headers: {} as Record<string, string>,
    payload: undefined as any,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.payload = payload;
      return this;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('loads fresh invoices first and fetches live client info only when requested', async () => {
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.SUPABASE_URL;
  const originalKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const originalSanKey = process.env.SAN_API_KEY;
  process.env.SUPABASE_URL = 'https://supabase.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'unit-test-only';
  process.env.SAN_API_KEY = 'unit-test-only';

  const sanPaths: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/auth/v1/user')) return jsonResponse({ id: 'auth-admin' });
    if (url.pathname.endsWith('/rest/v1/agentes')) {
      return jsonResponse([{
        id: 'admin-1',
        auth_id: 'auth-admin',
        nombre: 'Admin',
        email: 'admin@example.com',
        telefono: '',
        pais: 'SV',
        rol: 'admin',
        estado: 'activo',
        avatar_url: '',
        extension_pbx: '',
        tasa_efectividad: 0,
      }]);
    }
    if (url.hostname === 'san.red.com.sv') {
      sanPaths.push(url.pathname);
      if (url.pathname.endsWith('/infoClienteSap')) {
        return jsonResponse([{ CardName: 'Cliente de prueba' }]);
      }
      if (url.pathname.endsWith('/tablaFacturaR.html')) {
        return jsonResponse([{
          estado: 'PENDIENTE',
          valordoc: '100.00',
          pago: '0',
          fechaEmision: '2026-12-01',
          fechavence: '2026-12-10',
        }]);
      }
      if (url.pathname.endsWith('/informacionAnexos.html')) {
        return jsonResponse([{ lineas: 1, anexos: [{ anexo: '70000001', estado: 'Activo' }] }]);
      }
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  }) as typeof fetch;

  try {
    const { default: handler } = await import('../api/cliente360.ts');
    const core = responseMock();
    await handler({
      method: 'GET',
      headers: { authorization: 'Bearer test-session' },
      query: { cliente: 'CL-PERF-001', pais: 'SV', section: 'core' },
    }, core);

    assert.equal(core.statusCode, 200);
    assert.deepEqual(
      sanPaths.map((path) => path.split('/').at(-1)).sort(),
      ['tablaFacturaR.html'],
    );
    const coreData = core.payload.data;
    assert.deepEqual(coreData.loadedSections, ['core']);
    assert.equal(coreData.clientInfo, null);
    assert.equal(coreData.invoiceDataAvailable, true);
    assert.equal(coreData.summary.pendientesMonto, 100);
    assert.deepEqual(coreData.payments, []);

    const info = responseMock();
    await handler({
      method: 'GET',
      headers: { authorization: 'Bearer test-session' },
      query: { cliente: 'CL-PERF-001', pais: 'SV', section: 'info', refresh: '1' },
    }, info);

    assert.equal(info.statusCode, 200);
    assert.equal(info.payload.data.clientInfo.CardName, 'Cliente de prueba');
    assert.deepEqual(info.payload.data.loadedSections.sort(), ['core', 'info']);
    assert.deepEqual(
      sanPaths.map((path) => path.split('/').at(-1)).sort(),
      ['infoClienteSap', 'tablaFacturaR.html'].sort(),
    );

    const anexos = responseMock();
    await handler({
      method: 'GET',
      headers: { authorization: 'Bearer test-session' },
      query: { cliente: 'CL-PERF-001', pais: 'SV', section: 'anexos' },
    }, anexos);

    assert.equal(anexos.statusCode, 200);
    assert.deepEqual(
      sanPaths.map((path) => path.split('/').at(-1)).sort(),
      ['infoClienteSap', 'tablaFacturaR.html', 'informacionAnexos.html'].sort(),
    );
    assert.deepEqual(anexos.payload.data.loadedSections.sort(), ['anexos', 'core', 'info']);
    assert.equal(anexos.payload.data.invoices.length, 1);
    assert.equal(anexos.payload.data.summary.pendientesMonto, 100);
    assert.equal(anexos.payload.data.anexosData.anexos[0].anexo, '70000001');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = originalUrl;
    if (originalKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = originalKey;
    if (originalSanKey === undefined) delete process.env.SAN_API_KEY;
    else process.env.SAN_API_KEY = originalSanKey;
  }
});
