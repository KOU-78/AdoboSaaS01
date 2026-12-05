'use strict';
// Función serverless de Vercel para AdoboSaas.
// Arranca los 5 microservicios DENTRO de la misma instancia (puertos internos 127.0.0.1:4001-4005, no expuestos)
// y deja que el gateway reparta todo /api/*. La web estática la sirve Vercel desde /public.
//   · GET /api/cron      → ejecuta una pasada de las tareas periódicas (cobros, cola de inventario, monitoreo).
const path = require('node:path');

process.env.NODE_ENV = process.env.NODE_ENV || 'production';
process.env.DB_DRIVER = process.env.DB_DRIVER || 'postgres';
process.env.TRUST_PROXY = process.env.TRUST_PROXY || '1';              // la IP real viene en x-forwarded-for
process.env.HEALTH_EVERY_MS = process.env.HEALTH_EVERY_MS || '120000'; // en serverless no conviene sondear cada 15 s

const ROOT = path.join(__dirname, '..');
const REQUIRED = ['DATABASE_URL', 'JWT_SECRET', 'INTERNAL_KEY', 'SUPERADMIN_EMAIL', 'SUPERADMIN_PASSWORD'];
// Puertos internos (solo dentro de la instancia). INTERNAL_PORT_BASE los desplaza si hiciera falta.
const BASE = Number(process.env.INTERNAL_PORT_BASE || 4000);
const SERVICES = [['support', BASE + 4], ['tenant', BASE + 2], ['identity', BASE + 1], ['restaurant', BASE + 3], ['inventory', BASE + 5]];
const local = (n) => `http://127.0.0.1:${BASE + n}`;
Object.assign(process.env, {
  IDENTITY_URL: local(1), TENANT_URL: local(2), RESTAURANT_URL: local(3), SUPPORT_URL: local(4), INVENTORY_URL: local(5),
  GATEWAY_URL: local(4), // en serverless el gateway es esta misma función: el monitor lo comprueba a través de un servicio interno vivo
});
const ticks = {};
let booting = null;

const json = (res, status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(body)); };

// Cada servicio se arranca una sola vez por instancia; si uno falla se reintenta solo ese en la próxima petición.
const started = {};
const startService = (name, port) => (started[name] ||= require(path.join(ROOT, 'services', name, 'index.js')).main({ port })
  .then((result) => { if (result?.tick) ticks[name] = result.tick; })
  .catch((error) => { delete started[name]; throw error; }));

function boot() {
  if (!booting) {
    booting = (async () => {
      const missing = REQUIRED.filter((k) => !process.env[k]);
      if (missing.length) throw Object.assign(new Error(`Faltan variables de entorno en Vercel: ${missing.join(', ')}.`), { config: true });
      await Promise.all(SERVICES.map(([name, port]) => startService(name, port))); // en paralelo: acorta el arranque en frío
    })().catch((error) => { booting = null; throw error; });
  }
  return booting;
}

async function cron(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return json(res, 401, { error: { code: 'UNAUTHORIZED', message: 'No autorizado.' } });
  const out = {};
  for (const [name, tick] of Object.entries(ticks)) {
    try { await tick(); out[name] = 'ok'; } catch (e) { out[name] = String(e.message || e).slice(0, 160); }
  }
  return json(res, 200, { ran: out, at: new Date().toISOString() });
}

module.exports = async (req, res) => {
  try { await boot(); }
  catch (error) {
    console.error('[vercel] no se pudo iniciar:', error.message);
    return json(res, 503, { error: { code: error.config ? 'CONFIG' : 'UNAVAILABLE', message: error.config ? error.message : 'El servicio no pudo iniciar. Revisa los registros de la función en Vercel.' } });
  }
  if (new URL(req.url, 'http://x').pathname === '/api/cron') return cron(req, res);
  return require(path.join(ROOT, 'services', 'gateway', 'index.js')).handler(req, res);
};
