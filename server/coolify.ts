import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzip } from 'node:zlib';
import adminAgentsHandler from '../api/admin/agentes';
import agentsHandler from '../api/agentes';
import authMeHandler from '../api/auth/me';
import carteraHandler from '../api/cartera';
import cliente360Handler from '../api/cliente360';
import configurationFieldsHandler from '../api/configuracion/campos';
import evaluationHandler from '../api/evaluar-gestion';
import catchAllApiHandler from '../api/[...path]';
import syncHandler from '../api/sync';
import syncStatusHandler from '../api/sync/status';
import syncClientesHandler from '../api/sync-clientes';
import syncContactosHandler from '../api/sync-contactos';
import { listPbxCallsHandler, pbxAudioHandler } from './routes/pbxCalls';
import { startDailySapCobrosSync } from './dailySapCobrosSync.js';
import dailyReportSnapshotHandler from './routes/dailyReportSnapshot.js';
import { startDailyManagementReportJob } from './dailyManagementReports.js';
import { startDuePromiseReconciliationJob } from './paymentReconciliation.js';

const app = express();
const port = Number(process.env.PORT) || 3000;
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

app.use(express.json());

app.use((req, res, next) => {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (!acceptEncoding.includes('gzip') || req.path === '/api/pbx/audio') {
    return next();
  }
  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    const serialized = JSON.stringify(body);
    if (!serialized || serialized.length < 1024 || res.headersSent) {
      return originalJson(body);
    }
    gzip(Buffer.from(serialized), (error, compressed) => {
      if (error || res.headersSent) {
        if (!res.headersSent) originalJson(body);
        return;
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(compressed.length));
      res.end(compressed);
    });
    return res;
  }) as typeof res.json;
  next();
});

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'Sistema de Cobranza RED' });
});

app.all('/api/cartera', (req, res) => carteraHandler(req, res));
app.all('/api/cliente360', (req, res) => cliente360Handler(req, res));
app.all('/api/sync', (req, res) => syncHandler(req, res));
app.all('/api/sync/status', (req, res) => syncStatusHandler(req, res));
app.all('/api/sync-clientes', (req, res) => syncClientesHandler(req, res));
app.all('/api/sync-contactos', (req, res) => syncContactosHandler(req, res));
app.all('/api/agentes', (req, res) => agentsHandler(req, res));
app.all('/api/admin/agentes', (req, res) => adminAgentsHandler(req, res));
app.all('/api/auth/me', (req, res) => authMeHandler(req, res));
app.all('/api/configuracion/campos', (req, res) => configurationFieldsHandler(req, res));
app.all('/api/evaluar-gestion', (req, res) => evaluationHandler(req, res));
app.all('/api/pbx/calls', (req, res) => listPbxCallsHandler(req, res));
app.all('/api/pbx/audio', (req, res) => pbxAudioHandler(req, res));
app.all('/api/daily-report/snapshot', (req, res) => dailyReportSnapshotHandler(req, res));
app.all('/api/*', (req, res) => catchAllApiHandler(req, res));

app.use(
  '/assets',
  express.static(path.join(appRoot, 'dist', 'assets'), {
    maxAge: '1y',
    immutable: true,
  }),
);
app.use(
  express.static(path.join(appRoot, 'dist'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }),
);
app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(appRoot, 'dist', 'index.html'));
});

const server = app.listen(port, '0.0.0.0', () => {
  console.log(`Sistema de Cobranza RED escuchando en el puerto ${port}`);
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.on('error', (error) => {
  console.error('Server listen error:', error);
});

startDailySapCobrosSync();
startDailyManagementReportJob();
startDuePromiseReconciliationJob();

export default app;
