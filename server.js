'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 8080;

// Lista oficial de grados. Edítela aquí si el colegio tiene otros niveles.
// También define el orden del reporte CSV.
const GRADOS = [
  'Inicial 3 años', 'Inicial 4 años', 'Inicial 5 años',
  '1° de primaria', '2° de primaria', '3° de primaria',
  '4° de primaria', '5° de primaria', '6° de primaria',
  '1° de secundaria', '2° de secundaria', '3° de secundaria',
  '4° de secundaria', '5° de secundaria',
];
const MAX_ALUMNOS = 8;

if (!process.env.DATABASE_URL) {
  console.warn('AVISO: falta DATABASE_URL, no se podrán guardar respuestas.');
}

// Neon: usar la cadena de conexión con sslmode=require tal como la entrega Neon.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 15000, // Neon puede tardar unos segundos en despertar
});
pool.on('error', (e) => console.error('Error en el pool:', e.message));

const ESQUEMA = `
CREATE TABLE IF NOT EXISTS apoderados (
  id             SERIAL PRIMARY KEY,
  nombre         TEXT NOT NULL,
  dni            CHAR(8) NOT NULL UNIQUE,
  telefono       TEXT NOT NULL,
  continua       BOOLEAN NOT NULL,
  creado_en      TIMESTAMPTZ NOT NULL DEFAULT now(),
  actualizado_en TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS alumnos (
  id              SERIAL PRIMARY KEY,
  apoderado_id    INTEGER NOT NULL REFERENCES apoderados(id) ON DELETE CASCADE,
  nombre          TEXT NOT NULL,
  dni             CHAR(8) NOT NULL,
  grado_actual    TEXT NOT NULL,
  grado_siguiente TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS alumnos_apoderado_idx ON alumnos(apoderado_id);
`;

let esquemaListo = false;
async function asegurarEsquema() {
  if (esquemaListo) return;
  await pool.query(ESQUEMA);
  esquemaListo = true;
  console.log('Base de datos lista.');
}
// Se intenta en segundo plano: el servidor arranca aunque la base tarde o falle,
// así el health check de Fly no se queda esperando.
function iniciarEsquema(intento = 1) {
  if (!process.env.DATABASE_URL) return;
  asegurarEsquema().catch((e) => {
    console.error(`No se pudo preparar la base (intento ${intento}):`, e.message);
    setTimeout(() => iniciarEsquema(intento + 1), Math.min(30000, 2000 * intento)).unref();
  });
}

// ---------- Validación ----------
const limpiar = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const NOMBRE_RE = /^[\p{L}][\p{L}\s.'’-]{2,119}$/u;
const DNI_RE = /^\d{8}$/;
const TEL_RE = /^[0-9+ ]{7,15}$/;

function validar(body) {
  const errores = [];
  const nombre = limpiar(body.nombre);
  const dni = limpiar(body.dni);
  const telefono = limpiar(body.telefono);
  const continua = body.continua === 'si' ? true : body.continua === 'no' ? false : null;

  if (!NOMBRE_RE.test(nombre)) errores.push('Escriba los nombres y apellidos del apoderado.');
  if (!DNI_RE.test(dni)) errores.push('El DNI del apoderado debe tener 8 números.');
  if (!TEL_RE.test(telefono)) errores.push('Escriba un teléfono válido.');
  if (continua === null) errores.push('Indique si continúa para el año 2027.');

  const alumnos = [];
  if (continua === true) {
    const lista = Array.isArray(body.alumnos) ? body.alumnos : [];
    if (lista.length < 1) errores.push('Agregue al menos un alumno.');
    if (lista.length > MAX_ALUMNOS) errores.push(`Máximo ${MAX_ALUMNOS} alumnos por formulario.`);
    const vistos = new Set();
    lista.slice(0, MAX_ALUMNOS).forEach((a, i) => {
      const n = i + 1;
      const al = {
        nombre: limpiar(a?.nombre),
        dni: limpiar(a?.dni),
        gradoActual: limpiar(a?.gradoActual),
        gradoSiguiente: limpiar(a?.gradoSiguiente),
      };
      if (!NOMBRE_RE.test(al.nombre)) errores.push(`Alumno ${n}: escriba nombres y apellidos.`);
      if (!DNI_RE.test(al.dni)) errores.push(`Alumno ${n}: el DNI debe tener 8 números.`);
      else if (vistos.has(al.dni)) errores.push(`Alumno ${n}: el DNI está repetido.`);
      vistos.add(al.dni);
      if (!GRADOS.includes(al.gradoActual)) errores.push(`Alumno ${n}: elija el grado actual.`);
      if (!GRADOS.includes(al.gradoSiguiente)) errores.push(`Alumno ${n}: elija el grado al que pasa.`);
      alumnos.push(al);
    });
  }
  return { errores, datos: { nombre, dni, telefono, continua, alumnos } };
}

// ---------- Límite simple de envíos por IP ----------
const intentos = new Map();
function limitar(req, res, next) {
  const ahora = Date.now();
  const h = intentos.get(req.ip) || { n: 0, t: ahora };
  if (ahora - h.t > 60000) { h.n = 0; h.t = ahora; }
  h.n++;
  intentos.set(req.ip, h);
  if (h.n > 15) {
    return res.status(429).json({ errores: ['Demasiados intentos. Espere un minuto e intente de nuevo.'] });
  }
  next();
}
setInterval(() => {
  const limite = Date.now() - 60000;
  for (const [ip, h] of intentos) if (h.t < limite) intentos.delete(ip);
}, 60000).unref();

// ---------- App ----------
const app = express();
app.set('trust proxy', 1); // detrás del proxy de Fly
app.disable('x-powered-by');
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });
app.use(express.json({ limit: '20kb' }));

app.get('/healthz', (req, res) => res.type('text').send('ok')); // sin tocar la base

app.get('/api/grados', (req, res) => res.json({ grados: GRADOS, maxAlumnos: MAX_ALUMNOS }));

app.post('/api/continuidad', limitar, async (req, res) => {
  const body = req.body || {};
  if (limpiar(body.web)) return res.json({ ok: true }); // trampa para bots
  const { errores, datos } = validar(body);
  if (errores.length) return res.status(400).json({ errores });

  let client;
  try {
    await asegurarEsquema();
    client = await pool.connect();
    await client.query('BEGIN');
    // Si el apoderado vuelve a enviar con el mismo DNI, la última respuesta reemplaza a la anterior.
    const r = await client.query(
      `INSERT INTO apoderados (nombre, dni, telefono, continua)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (dni) DO UPDATE
         SET nombre = EXCLUDED.nombre, telefono = EXCLUDED.telefono,
             continua = EXCLUDED.continua, actualizado_en = now()
       RETURNING id`,
      [datos.nombre, datos.dni, datos.telefono, datos.continua]
    );
    const id = r.rows[0].id;
    await client.query('DELETE FROM alumnos WHERE apoderado_id = $1', [id]);
    for (const a of datos.alumnos) {
      await client.query(
        `INSERT INTO alumnos (apoderado_id, nombre, dni, grado_actual, grado_siguiente)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, a.nombre, a.dni, a.gradoActual, a.gradoSiguiente]
      );
    }
    await client.query('COMMIT');
    res.json({ ok: true, alumnos: datos.alumnos.length });
  } catch (e) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Error al guardar:', e.message);
    res.status(503).json({ errores: ['No pudimos guardar su respuesta. Intente de nuevo en unos segundos.'] });
  } finally {
    if (client) client.release();
  }
});

// ---------- Reporte para el colegio ----------
function autorizado(req) {
  const clave = process.env.ADMIN_PASSWORD;
  if (!clave) return false;
  const [tipo, cred] = (req.headers.authorization || '').split(' ');
  if (tipo !== 'Basic' || !cred) return false;
  const hash = (s) => crypto.createHash('sha256').update(s).digest();
  const dado = Buffer.from(cred, 'base64').toString();
  return crypto.timingSafeEqual(hash(dado), hash(`admin:${clave}`));
}
const csv = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@]/.test(s)) s = "'" + s; // evita fórmulas al abrir en Excel
  return `"${s.replace(/"/g, '""')}"`;
};

app.get('/admin/respuestas.csv', async (req, res) => {
  if (!process.env.ADMIN_PASSWORD) return res.status(404).end();
  if (!autorizado(req)) {
    res.set('WWW-Authenticate', 'Basic realm="Tarpuy matricula 2027"');
    return res.status(401).send('Acceso restringido');
  }
  try {
    await asegurarEsquema();
    const { rows } = await pool.query(
      `SELECT a.nombre AS apoderado, a.dni AS dni_apoderado, a.telefono, a.continua,
              a.actualizado_en, l.nombre AS alumno, l.dni AS dni_alumno,
              l.grado_actual, l.grado_siguiente
         FROM apoderados a LEFT JOIN alumnos l ON l.apoderado_id = a.id`
    );
    const orden = (g) => { const i = GRADOS.indexOf(g); return i === -1 ? 999 : i; };
    rows.sort((x, y) =>
      orden(x.grado_siguiente) - orden(y.grado_siguiente) ||
      String(x.alumno || x.apoderado).localeCompare(String(y.alumno || y.apoderado), 'es'));
    const cab = ['Apoderado', 'DNI apoderado', 'Teléfono', 'Continúa 2027', 'Alumno', 'DNI alumno',
                 'Grado actual', 'Grado 2027', 'Fecha de respuesta'];
    const lineas = rows.map((r) => [
      r.apoderado, r.dni_apoderado, r.telefono, r.continua ? 'Sí' : 'No', r.alumno || '', r.dni_alumno || '',
      r.grado_actual || '', r.grado_siguiente || '',
      new Date(r.actualizado_en).toLocaleString('es-PE', { timeZone: 'America/Lima' }),
    ].map(csv).join(','));
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="continuidad-2027.csv"',
    });
    res.send('\ufeff' + [cab.map(csv).join(','), ...lineas].join('\r\n'));
  } catch (e) {
    console.error('Error en reporte:', e.message);
    res.status(503).send('No se pudo generar el reporte.');
  }
});

app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));
app.use((err, req, res, next) => {
  res.status(400).json({ errores: ['Solicitud inválida.'] });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor en el puerto ${PORT}`);
  iniciarEsquema();
});
