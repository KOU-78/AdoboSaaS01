'use strict';
// Adaptador de base de datos con la misma interfaz para SQLite (demo/dev, sin instalar nada)
// y PostgreSQL (producción). El SQL de los repositorios es portable: placeholders "?",
// booleanos y fechas siempre por parámetro (nunca literales).
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');

function openSqlite(file) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const d = new DatabaseSync(file);
  d.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const norm = (p = []) => p.map((v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v === undefined ? null : v));
  let depth = 0;
  const api = {
    dialect: 'sqlite',
    async all(sql, p) { return d.prepare(sql).all(...norm(p)).map((r) => ({ ...r })); },
    async get(sql, p) { const r = d.prepare(sql).get(...norm(p)); return r ? { ...r } : null; },
    async run(sql, p) { const r = d.prepare(sql).run(...norm(p)); return { changes: Number(r.changes) }; },
    async insert(sql, p) { const r = d.prepare(sql).run(...norm(p)); return Number(r.lastInsertRowid); },
    async exec(sql) { d.exec(sql); },
    async tx(fn) {
      if (depth > 0) return fn(api);
      d.exec('BEGIN IMMEDIATE'); depth++;
      try { const r = await fn(api); d.exec('COMMIT'); return r; }
      catch (e) { d.exec('ROLLBACK'); throw e; }
      finally { depth--; }
    },
    async close() { d.close(); },
  };
  return api;
}

// qualify: antepone el esquema a las tablas en cada consulta (no depende de search_path de la sesión),
// necesario con el Transaction pooler de Supabase (puerto 6543) y útil en serverless.
function openPostgres(url, schema, { tables = [], qualify = false } = {}) {
  const { Pool, types } = require('pg'); // npm i pg (solo si DB_DRIVER=postgres)
  types.setTypeParser(20, (v) => parseInt(v, 10));
  types.setTypeParser(1700, (v) => parseFloat(v));
  const hostname = new URL(url).hostname.toLowerCase();
  const isSupabase = hostname.endsWith('.supabase.co') || hostname.endsWith('.pooler.supabase.com');
  // El Session pooler de Supabase admite pocos clientes EN TOTAL (pool_size 15 en el plan gratuito) y los reparte
  // entre los 5 microservicios, así que cada uno usa un pool chico. DB_POOL_MAX lo cambia (p. ej. si subes el pool_size).
  const onPooler = hostname.endsWith('.pooler.supabase.com');
  const POOLER_MAX = { restaurant: 3, tenant: 1, identity: 1, support: 1, inventory: 1 }; // 7 en total: deja margen bajo el límite de 15
  // En modo transacción (6543) el pooler admite muchos clientes: cada instancia serverless usa pocas conexiones.
  const max = Number(process.env.DB_POOL_MAX) || (qualify ? 2 : onPooler ? POOLER_MAX[schema] || 2 : 10);
  const pool = new Pool({
    connectionString: url,
    ...(isSupabase ? { ssl: { rejectUnauthorized: false } } : {}),
    idleTimeoutMillis: onPooler ? 120_000 : 30_000, // en el pooler no se abren y cierran conexiones todo el tiempo (cada cierre tarda en liberar su cupo)
    connectionTimeoutMillis: 15_000,
    max,
  });
  // Los resets TLS de Supabase no deben matar el proceso: quedan registrados y
  // las siguientes operaciones pueden reconectar mediante el pool.
  // El search_path es estado de sesión: se fija en CADA conexión nueva del pool (el parámetro
  // de arranque "options" lo ignora el pooler de Supabase y un SET suelto solo afecta a una conexión).
  if (schema && !qualify) {
    pool.on('connect', (client) => {
      client.query(`SET search_path TO ${schema}, public`).catch((error) => {
        console.warn(`[db:${schema}] no se pudo fijar search_path: ${error.code || error.message}`);
      });
    });
  }
  pool.on('error', (error) => {
    console.warn(`[db:${schema}] conexión PostgreSQL perdida (${error.code || error.name}); se intentará reconectar`);
  });
  // Solo se califican las tablas que van después de FROM / JOIN / INTO / UPDATE (nunca columnas ni alias).
  const tableRx = qualify && tables.length ? new RegExp(`\\b(FROM|JOIN|INTO|UPDATE)(\\s+)(${tables.join('|')})\\b(?!\\s*\\.)`, 'gi') : null;
  const qualifySql = (sql) => (tableRx ? sql.replace(tableRx, (_m, kw, sp, t) => `${kw}${sp}${schema}.${t}`) : sql);
  const toPg = (sql) => { let i = 0; return qualifySql(sql).replace(/\?/g, () => `$${++i}`); };
  const fix = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])));
  // Dentro de una transacción, TODAS las consultas del repositorio (aunque usen el `db` del pool) van por la
  // conexión de esa transacción: es atómica de verdad (como en SQLite) y no consume una segunda conexión.
  const txContext = new AsyncLocalStorage();
  // Si el pooler de Supabase está lleno (EMAXCONNSESSION) suele ser momentáneo: se reintenta unos segundos antes de fallar.
  const FULL = /EMAXCONN|max clients reached/i;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withRetry = async (fn) => { for (let n = 0; ; n++) { try { return await fn(); } catch (e) { if (n >= 8 || !FULL.test(String(e.message))) throw e; await sleep(250 * (n + 1)); } } };
  const bind = (client) => {
    const cx = () => { const c = txContext.getStore() || client; return { query: (t, p) => withRetry(() => c.query(t, p)) }; };
    const api = {
      dialect: 'postgres',
      async all(sql, p) { return fix((await cx().query(toPg(sql), p || [])).rows); },
      async get(sql, p) { return (await api.all(sql, p))[0] || null; },
      async run(sql, p) { const r = await cx().query(toPg(sql), p || []); return { changes: r.rowCount }; },
      async insert(sql, p) { return (await cx().query(`${toPg(sql)} RETURNING id`, p || [])).rows[0].id; },
      async exec(sql) { await cx().query(sql); },
      async tx(fn) { return fn(api); },
    };
    return api;
  };
  const base = bind(pool);
  base.tx = async (fn) => {
    const current = txContext.getStore();
    if (current) return fn(bind(current)); // transacción anidada: reutiliza la actual
    const c = await withRetry(() => pool.connect());
    try { await c.query('BEGIN'); const r = await txContext.run(c, () => fn(bind(c))); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
    finally { c.release(); }
  };
  base.close = () => pool.end();
  return base;
}

// service: nombre del microservicio ("identity", "tenant"...). Cada uno tiene su propia BD/esquema.
async function openDatabase({ service, schemaDir }) {
  const driver = process.env.DB_DRIVER || 'sqlite';
  let db;
  if (driver === 'postgres') {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL es obligatoria cuando DB_DRIVER=postgres.');
    let lastError;
    for (let attempt = 1; attempt <= 8; attempt++) {
      try {
        const sql = fs.readFileSync(path.join(schemaDir, 'schema.pg.sql'), 'utf8');
        const tables = [...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+)/gi)].map((m) => m[1]);
        const u = new URL(process.env.DATABASE_URL);
        const txPooler = u.hostname.endsWith('.pooler.supabase.com') && u.port === '6543'; // Transaction pooler de Supabase
        const qualify = process.env.DB_QUALIFY_SCHEMA === '1' || txPooler;
        // Sin DDL al arrancar con el pooler transaccional (serverless): el esquema ya debe existir. SKIP_SCHEMA_INIT=0/1 lo fuerza.
        const skipInit = process.env.SKIP_SCHEMA_INIT === '1' || (txPooler && process.env.SKIP_SCHEMA_INIT !== '0');
        db = openPostgres(process.env.DATABASE_URL, service, { tables, qualify });
        if (skipInit) {
          try { await db.get(`SELECT 1 AS ok FROM ${service}.${tables[0]} LIMIT 1`); }
          catch (e) { if (/does not exist|no existe/i.test(e.message)) throw new Error(`El esquema "${service}" no existe en la base. Ejecuta supabasecompletocompleto.sql en el SQL Editor de Supabase y vuelve a intentar.`); throw e; }
        } else {
          const migrations = [];
          if (service === 'restaurant') migrations.push("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'PENDIENTE'; ALTER TABLE orders ADD COLUMN IF NOT EXISTS pricing_breakdown JSONB; ALTER TABLE orders ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;", 'ALTER TABLE orders ADD COLUMN IF NOT EXISTS branch_id BIGINT; ALTER TABLE dining_tables ADD COLUMN IF NOT EXISTS branch_id BIGINT; ALTER TABLE cash_shifts ADD COLUMN IF NOT EXISTS branch_id BIGINT');
          if (service === 'identity') migrations.push('ALTER TABLE users ADD COLUMN IF NOT EXISTS branch_id BIGINT');
          if (service === 'tenant') migrations.push('ALTER TABLE plans ADD COLUMN IF NOT EXISTS max_branches INTEGER');
          if (qualify) {
            // Sin estado de sesión: el search_path se fija SOLO dentro de esta transacción (SET LOCAL).
            await db.tx(async (t) => { await t.exec(`CREATE SCHEMA IF NOT EXISTS ${service}`); await t.exec(`SET LOCAL search_path TO ${service}, public`); await t.exec(sql); for (const m of migrations) await t.exec(m); });
          } else {
            await db.exec(`CREATE SCHEMA IF NOT EXISTS ${service}; SET search_path TO ${service};`);
            await db.exec(sql);
            for (const m of migrations) await db.exec(m);
          }
        }
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if (db?.close) await db.close().catch(() => {});
        console.warn(`[db:${service}] PostgreSQL no disponible (intento ${attempt}/8): ${error.code || ""} ${/EMAXCONN|max clients/i.test(error.message) ? "límite de conexiones del pooler de Supabase alcanzado (cierra otras copias de AdoboSaas y espera unos segundos)" : error.message}`.trim());
        if (attempt < 8) await new Promise((resolve) => setTimeout(resolve, attempt * 750));
      }
    }
    if (lastError) throw new Error(`No se pudo conectar PostgreSQL para ${service}: ${lastError.code || lastError.message}`);
  } else {
    const dir = process.env.DATA_DIR || path.join(process.cwd(), '.runtime-data');
    db = openSqlite(path.join(dir, `${service}.db`));
    await db.exec(fs.readFileSync(path.join(schemaDir, 'schema.sqlite.sql'), 'utf8'));
    if (service === 'restaurant') {
      const cols = await db.all('PRAGMA table_info(orders)');
      if (!cols.some((c) => c.name === 'payment_status')) await db.exec("ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'PENDIENTE'");
      if (!cols.some((c) => c.name === 'pricing_breakdown')) await db.exec('ALTER TABLE orders ADD COLUMN pricing_breakdown TEXT');
      if (!cols.some((c) => c.name === 'version')) await db.exec('ALTER TABLE orders ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
      if (!cols.some((c) => c.name === 'branch_id')) await db.exec('ALTER TABLE orders ADD COLUMN branch_id INTEGER');
    }
    if (service === 'identity') {
      const cols = await db.all('PRAGMA table_info(users)');
      if (!cols.some((c) => c.name === 'branch_id')) await db.exec('ALTER TABLE users ADD COLUMN branch_id INTEGER');
    }
    if (service === 'tenant') {
      const cols = await db.all('PRAGMA table_info(plans)');
      if (!cols.some((c) => c.name === 'max_branches')) await db.exec('ALTER TABLE plans ADD COLUMN max_branches INTEGER');
    }
  }
  return db;
}
// Comprobación previa (start.js): conecta una vez y devuelve un mensaje claro si algo falla.
async function checkPostgres(url) {
  let u;
  try { u = new URL(url); } catch { return { ok: false, message: 'DATABASE_URL no es una URL válida. Si la contraseña tiene caracteres especiales (@ : / # ?), codifícalos como URL (por ejemplo @ → %40).' }; }
  const { Client } = require('pg');
  const supabase = u.hostname.endsWith('.supabase.co') || u.hostname.endsWith('.pooler.supabase.com');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 10000, ...(supabase ? { ssl: { rejectUnauthorized: false } } : {}) });
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query('SELECT 1');
    const r = await client.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name IN ('identity','tenant','restaurant','support','inventory')");
    return { ok: true, hasSchemas: r.rows.length, host: u.hostname, port: u.port || '5432' };
  } catch (e) {
    // La conexión directa db.<proyecto>.supabase.co solo tiene IPv6: sin IPv6 en tu red/equipo no se resuelve (ENOTFOUND).
    const directIpv6 = /^db\.[a-z0-9]+\.supabase\.co$/.test(u.hostname);
    const hints = {
      ENOTFOUND: directIpv6
        ? 'El host db.<proyecto>.supabase.co (conexión directa) solo tiene dirección IPv6 y tu red no tiene IPv6. En Supabase abre Connect > Session pooler y copia esa URI (host aws-…pooler.supabase.com, puerto 5432, usuario postgres.<id-del-proyecto>); funciona por IPv4.'
        : 'No se encontró el host. Revisa DATABASE_URL.',
      ENETUNREACH: 'La conexión directa de Supabase (db.<proyecto>.supabase.co) usa IPv6 y tu red no la soporta. Usa la URI del Session pooler (puerto 5432), que funciona por IPv4.',
      ETIMEDOUT: 'Tiempo de espera agotado. Si usas la conexión directa de Supabase y tu red no tiene IPv6, usa el Session pooler.',
      '28P01': 'Usuario o contraseña incorrectos (con el pooler el usuario es postgres.<id-del-proyecto>).',
      '28000': 'Autenticación rechazada. Revisa usuario y contraseña de DATABASE_URL.',
      XX000: /EMAXCONN|max clients/i.test(e.message)
        ? 'Se alcanzó el límite de conexiones del Session pooler de Supabase (pool_size 15 en total). Cierra otras copias de AdoboSaas (ventanas de iniciar.bat o node) y espera ~10 s; si es tu única copia, baja DB_POOL_MAX o sube el pool_size en Supabase > Database > Settings.'
        : 'El pooler no reconoce el proyecto o el usuario. Con el Session pooler el usuario debe ser postgres.<id-del-proyecto>.',
    };
    return { ok: false, message: `${hints[e.code] || ''} (detalle: ${e.code || ''} ${e.message})`.trim() };
  } finally { await client.end().catch(() => {}); }
}
const json = (v, fallback = null) => { if (v == null) return fallback; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return fallback; } };
module.exports = { openDatabase, json, checkPostgres };
