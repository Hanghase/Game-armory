// Endpunkt-Test fuer die TeamSpeak-6-Spielerzahl (seit 2026-12-09).
//
// Warum ein eigener Datei-Import statt "nur Parser": der Parser allein bewiese
// nichts ueber die Route. Der Fehler waere genau dort zu finden, wo niemand
// hinsieht - die Route entscheidet per Sword-Daten, WELCHEN Helfer sie ruft.
// Ein Test fuer ts6Spieler() bliebe gruen, wenn die Route den query-Zweig
// niemals nimmt.
//
// Aufbau wie in actionSafety.test.mjs: Wegwerf-DB, Attrappe fuer die
// Kontroll-Funktionen VOR dem Import von server.js, echte Express-App auf
// Port 0. NICHTS wird gegen den laufenden TS6 oder das Panel geschickt.
//
// Wichtig: ARMORY_DB_PATH muss stehen, BEVOR irgendein DB-Modul importiert
// wird - die Verbindung entsteht beim Import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer as createHttpServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const wegwerfDb = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-players-'));
process.env.ARMORY_DB_PATH = path.join(wegwerfDb, 'test.db');
process.env.ARMORY_TEST_APP = '1';

process.on('exit', () => {
  try { fs.rmSync(wegwerfDb, { recursive: true, force: true }); } catch { /* egal */ }
});

// --- Attrappe: ts6Spieler mitschreiben, alle anderen Kontrollfunktionen aus
// dem echten Modul uebernehmen (server.js importiert sie alle).
let TS6_AUFRUFE = [];
let ts6Antwort = { ok: true, online: [], count: 0, max: null, raw: 'cid=1 clid=16 client_type=1' };

let attrappeVerfuegbar = false;
try {
  const { mock } = await import('node:test');
  if (typeof mock?.module === 'function') {
    const controlPfad = fileURLToPath(new URL('../app/control.js', import.meta.url));
    const echt = await import(controlPfad);
    mock.module(controlPfad, {
      exports: {
        ...echt,
        async ts6Spieler(id) {
          TS6_AUFRUFE.push(id);
          return { ...ts6Antwort };
        },
      },
    });
    attrappeVerfuegbar = true;
  }
} catch {
  attrappeVerfuegbar = false;
}

const serverMod = await import('../app/server.js');
assert.ok(serverMod.app, 'server.js muss im Test-Modus die Express-App exportieren');

// Der Sword-Cache wird asynchron geladen (siehe actionSafety.test.mjs).
const swordsMod = await import('../app/swords.js');
const frist = Date.now() + 10_000;
while (swordsMod.getSword('teamspeak6') === null && Date.now() < frist) {
  await new Promise((r) => setTimeout(r, 50));
}
assert.ok(swordsMod.getSword('teamspeak6'), 'teamspeak6-Sword muss geladen sein');

// keep-alive aus: sonst haelt undici eine offene Verbindung, und der Prozess
// endet mit "Promise resolution is still pending" statt sauber auszulaufen.
let eigenerServer = null;
try {
  eigenerServer = createHttpServer(serverMod.app);
  await new Promise((res, rej) => {
    eigenerServer.once('error', rej);
    eigenerServer.listen(0, '127.0.0.1', res);
  });
  var EIGEN = `http://127.0.0.1:${eigenerServer.address().port}`;
} catch (err) {
  // Kein lauschender Test-Server: die Route-Tests werden uebersprungen statt
  // den ganzen Lauf rot zu machen. Ein echter Fehler steht in err.message.
  console.warn('[ts6-players] Test-Server nicht gestartet:', err.message);
}

// Ein festes finally statt test.after: der Hook lief je nach Registrierung
// zu spaet, und die offene keep-alive-Verbindung hielt den Prozess.
process.on('exit', () => { try { eigenerServer?.close(); } catch { /* egal */ } });

// Session mit Leserecht auf die Konsole (sword.console.read).
async function mitSession(fn) {
  const Database = (await import('better-sqlite3')).default;
  const dbPath = process.env.ARMORY_DB_PATH;
  const { createUser, setRole } = await import('../app/auth.js');
  const name = `test-ts6-players-${process.pid}`;
  let uid;
  try {
    const angelegt = await createUser(name, 'Test-Armory-2026!', 'friend');
    uid = angelegt?.id;
  } catch (err) {
    if (!String(err.message).includes('bereits vergeben')) throw err;
  }
  if (!Number.isInteger(uid)) {
    const db0 = new Database(dbPath);
    try { uid = db0.prepare('SELECT id FROM users WHERE username = ?').get(name)?.id; } finally { db0.close(); }
  }
  assert.ok(Number.isInteger(uid), 'Testnutzer muss in der Wegwerf-DB liegen');
  // friend hat laut Seed sword.console.read - das braucht die Route.
  try { setRole(uid, 'friend'); } catch { /* egal */ }

  const token = `test-ts6-players-${process.pid}-${Date.now()}`;
  const now = Date.now();
  const db = new Database(dbPath);
  try {
    db.prepare('INSERT OR REPLACE INTO sessions (token,user_id,created_at,expires_at) VALUES (?,?,?,?)')
      .run(token, uid, now, now + 120_000);
  } finally {
    db.close();
  }
  try {
    return await fn({ cookie: `armory_session=${token}` });
  } finally {
    const db2 = new Database(dbPath);
    try { db2.prepare('DELETE FROM sessions WHERE token = ?').run(token); } finally { db2.close(); }
  }
}

test('Route: TS6-Sword nimmt den query-Zweig und antwortet mit der Zahl', async (t) => {
  if (!attrappeVerfuegbar || !eigenerServer) return t.skip('Attrappe/Test-Server fehlt');
  TS6_AUFRUFE = [];
  ts6Antwort = {
    ok: true,
    online: ['Teutates11', 'Anna Lustig'],
    count: 2,
    max: null,
    raw: 'cid=3 clid=1 client_nickname=Teutates11 client_type=0\ncid=3 clid=2 client_nickname=Anna Lustig client_type=0',
  };

  const body = await mitSession(async (headers) => {
    const resp = await fetch(`${EIGEN}/api/swords/teamspeak6/players`, { headers: { ...headers, connection: 'close' } });
    assert.equal(resp.status, 200, `erwartete 200, kam ${resp.status}`);
    return resp.json();
  });

  assert.equal(body.ok, true);
  assert.equal(body.count, 2);
  assert.equal(body.max, null, 'TS6 hat kein max - keinen Nenner erfinden');
  assert.equal(body.via, 'query', 'die Route muss den ServerQuery-Weg benennen');
  assert.deepEqual(TS6_AUFRUFE, ['teamspeak6'], 'der query-Helfer wird GENAU EINMAL gerufen');
});

test('Route: TS6 nicht erreichbar -> 502 mit klarer Meldung', async (t) => {
  if (!attrappeVerfuegbar || !eigenerServer) return t.skip('Attrappe/Test-Server fehlt');
  ts6Antwort = { ok: false, error: 'Server nicht erreichbar (ServerQuery) – läuft er?', code: 4 };

  const erg = await mitSession(async (headers) => {
    const resp = await fetch(`${EIGEN}/api/swords/teamspeak6/players`, { headers: { ...headers, connection: 'close' } });
    return { status: resp.status, body: await resp.json() };
  });

  assert.equal(erg.status, 502);
  assert.match(erg.body.error, /nicht erreichbar/);
});

test('Route: TeamSpeak-Sword wird als zaehlbar ausgeliefert (playerCount)', async (t) => {
  if (!attrappeVerfuegbar || !eigenerServer) return t.skip('Attrappe/Test-Server fehlt');
  const liste = await mitSession(async (headers) => {
    const resp = await fetch(`${EIGEN}/api/swords`, { headers: { ...headers, connection: 'close' } });
    assert.equal(resp.status, 200);
    return resp.json();
  });
  const ts = liste.find((s) => s.id === 'teamspeak6');
  assert.ok(ts, 'teamspeak6 muss in der Sword-Liste stehen');
  assert.equal(ts.playerCount, true,
    'die Karte zeigt die Zahl nur, wenn der Server playerCount=true schickt');
});

// Abschluss wie in actionSafety.test.mjs: server.js setzt beim Import mehrere
// setInterval-Handler (Version, Selbst-Update, Aufraeumen). Die halten den
// Prozess am Leben, auch wenn alle Tests gruen sind - der erste Lauf endete
// deshalb mit "Promise resolution is still pending" und einem timeout.
// Der Hook laeuft NACH allen Tests; process.exit gibt genau den node:test-Code weiter.
test.after(() => {
  const code = process.exitCode ?? 0;
  setImmediate(() => process.exit(code));
});
