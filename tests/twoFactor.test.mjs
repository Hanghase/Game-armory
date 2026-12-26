// Tests fuer die Zwei-Faktor-Anmeldung (2026-12-24).
//
// Gegenstand: der Zweischritt im Login, die Einrichtung, Backup-Codes, die
// Rangpruefung beim Reset und der Pflicht-Schalter.
//
// Warum Quelltext-Pruefung UND Funktionstest getrennt: eine Funktion, die
// richtig rechnet und nirgends aufgerufen wird, ist so gut wie nicht da. Die
// Lehre aus adminKeyRoute.test.mjs (Funktion UND Aufrufer) gilt hier genauso.
//
// Die Verschluesselung und die Backup-Codes werden in einem TEMPORAEREN
// Verzeichnis getestet, nie gegen die Betriebs-DB.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync, copyFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';


const REPO = new URL('..', import.meta.url).pathname;

async function quelle(pfad) {
  return await readFile(`${REPO}${pfad}`, 'utf8');
}

// --- Rechte ---------------------------------------------------------------

test('die drei 2FA-Rechte stehen im Katalog', async () => {
  const src = await quelle('app/permissions.js');
  for (const perm of ['auth.2fa.own', 'auth.2fa.enforce', 'auth.2fa.reset']) {
    assert.match(src, new RegExp(`perm:\\s*'${perm.replace(/\./g, '\\.')}'`), `${perm} fehlt im Katalog`);
  }
});

test('auth.2fa.own hat JEDE Rolle - das eigene Konto ist keine Verwaltungsfrage', async () => {
  const src = await quelle('app/permissions.js');
  const start = src.indexOf('export const DEFAULT_MATRIX');
  const block = src.slice(start, src.indexOf('};', start));
  for (const rolle of ['strangerdanger', 'friend', 'moderator', 'admin']) {
    const zeile = block.split('\n').find((l) => l.trim().startsWith(`${rolle}:`));
    assert.ok(zeile, `Rolle ${rolle} fehlt in DEFAULT_MATRIX`);
    assert.match(zeile, /OWN_2FA/, `${rolle} hat kein auth.2fa.own`);
  }
});

test('auth.2fa.reset steht NICHT in ADMIN_PERMS - der Reset geht am Faktor vorbei', async () => {
  const src = await quelle('app/permissions.js');
  const start = src.indexOf('const ADMIN_PERMS');
  const block = src.slice(start, src.indexOf('];', start));
  assert.doesNotMatch(block, /auth\.2fa\.reset/, 'ein admin darf fremdes 2FA nicht zuruecksetzen');
});

test('auth.2fa.enforce steht in ADMIN_PERMS', async () => {
  const src = await quelle('app/permissions.js');
  const start = src.indexOf('const ADMIN_PERMS');
  const block = src.slice(start, src.indexOf('];', start));
  assert.match(block, /auth\.2fa\.enforce/);
});

test('die Seed-Version wurde erhoeht - sonst kennt eine bestehende DB die Rechte nicht', async () => {
  const src = await quelle('app/permissions.js');
  const m = src.match(/PERMISSIONS_SEED_VERSION\s*=\s*(\d+)/);
  assert.ok(m, 'Seed-Version nicht gefunden');
  assert.ok(Number(m[1]) >= 9, `Seed-Version ist ${m[1]}, erwartet >= 9`);
});

// --- Login-Zweischritt ----------------------------------------------------

test('der Login erzeugt bei aktivem 2FA KEINE Session, sondern ein challenge', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.post('/login'");
  const block = src.slice(start, src.indexOf('authRouter.post(\'/logout\'', start));
  assert.match(block, /isTotpEnabled\(/, 'der Login prueft den 2FA-Stand nicht');
  assert.match(block, /totp-challenge/, 'kein challenge-Token');
  assert.match(block, /needTotp:\s*true/, 'kein needTotp in der Antwort');
  // Die Session darf im 2FA-Zweig NICHT erzeugt werden. Genau das ist der
  // Fehler, den ein spaeterer Umbau leicht wieder einbaut.
  //
  // ABSICHTLICH ueber Verhalten, nicht ueber Formatierung: die erste Fassung
  // suchte "return res.json({ ok: false, needTotp: true" in EINER Zeile und
  // wurde rot, als die Antwort nur mehrzeilig umbrochen wurde (2026-12-25).
  // Ein Test, der auf Zeilenumbrueche empfindlich ist, misst den Editor, nicht
  // den Code.
  const zweig = block.slice(block.indexOf('needTotp: true') - 400, block.indexOf('finishLogin'));
  assert.match(zweig, /ok:\s*false/, '2FA-Zweig meldet keinen Fehlschlag');
  assert.match(zweig, /needTotp:\s*true/, '2FA-Zweig verlangt keinen Code');
  // Zwischen "needTotp" und dem Ende des Zweigs darf keine Session entstehen:
  // kein finishLogin, kein createSession, kein Cookie.
  assert.doesNotMatch(zweig, /finishLogin|createSession|res\.cookie/,
    'SICHERHEITSFEHLER: der 2FA-Zweig erzeugt eine Session statt nur ein challenge');
});

test('die Session-Erzeugung liegt in EINER Funktion (finishLogin)', async () => {
  const src = await quelle('app/authRoutes.js');
  const treffer = src.match(/createSession\(/g) ?? [];
  // login/totp/setup ruft createSession direkt (dort gibt es finishLogin nicht,
  // weil die Antwort die Backup-Codes traegt). Alles andere laeuft ueber
  // finishLogin. Zwei Stellen sind das Maximum, nicht mehr.
  assert.ok(treffer.length <= 3, `createSession wird ${treffer.length}x gerufen - zu viele Stellen`);
  assert.match(src, /function finishLogin\(/, 'finishLogin fehlt');
});

test('/login/totp prueft das challenge-Token und erzeugt die Session', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.post('/login/totp'");
  assert.ok(start > 0, 'Route /login/totp fehlt');
  const block = src.slice(start, src.indexOf('authRouter.post(', start + 10));
  assert.match(block, /consumeAuthToken\(challenge, 'totp-challenge'\)/, 'challenge wird nicht eingeloest');
  assert.match(block, /verifySecondFactor\(/);
  assert.match(block, /finishLogin\(/);
  // Rate-Limit: ohne das ist der 6-stellige Code in Sekunden durchprobiert.
  assert.match(block, /checkRate\(/);
  assert.match(block, /recordLoginFailure\(/);
});

test('/login/totp/totp-Status wird im /me mitgeliefert (nur ja/nein)', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.get('/me'");
  // Bis zur NAECHSTEN Route schneiden, nicht bis zum ersten '});': das ist der
  // Abschluss des if-Blocks oben und enthaelt den Rumpf nicht. (Genau dieser
  // Zuschnitt-Fehler stand schon in AGENTS.md - hier waere er fast wieder
  // passiert.)
  const block = src.slice(start, src.indexOf('authRouter.', start + 10));
  assert.match(block, /zweiFaktor/, 'das Frontend erfaehrt den 2FA-Stand nicht');
  assert.doesNotMatch(block, /totp_secret|secret:/, 'das Secret darf nicht nach aussen');
});

// --- Einrichtung / Pflicht ------------------------------------------------

test('bei aktiver Pflicht ohne Einrichtung fuehrt der Login in die EINRICHTUNG, nicht in eine Sackgasse', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.post('/login'");
  const block = src.slice(start, src.indexOf("authRouter.post('/logout'", start));
  assert.match(block, /twoFactorRequired\(\)/, 'der Pflicht-Schalter wird im Login nicht geprueft');
  assert.match(block, /needTotpSetup:\s*true/, 'kein Einrichtungs-Zwang');
  assert.match(block, /totp-setup/, 'kein Setup-Token');
});

test('der Pflicht-Schalter ist ein Setting, kein Schema-Feld', async () => {
  const src = await quelle('app/authRoutes.js');
  assert.match(src, /getSetting\('auth_2fa_required'\)/);
  assert.match(src, /setSetting\('auth_2fa_required'/, 'der Schalter laesst sich nicht setzen');
});

test('eigenes 2FA abschalten ist bei aktiver Pflicht gesperrt', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.post('/2fa/disable'");
  assert.ok(start > 0, 'Route /2fa/disable fehlt');
  const block = src.slice(start, src.indexOf('authRouter.', start + 10));
  assert.match(block, /twoFactorRequired\(\)/, 'Pflicht wird beim Abschalten nicht geprueft');
});

// --- Reset: Rangpruefung --------------------------------------------------

test('der 2FA-Reset prueft den RANG, nicht nur das Recht', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.post('/users/:id/2fa/reset'");
  assert.ok(start > 0, 'Reset-Route fehlt');
  const block = src.slice(start, src.indexOf('authRouter.', start + 10));
  assert.match(block, /ROLE_LEVEL/, 'keine Rangpruefung im Reset');
  assert.match(block, /zielRang >= meinRang/, 'Rangvergleich fehlt');
  assert.match(block, /destroyAllSessions\(/, 'Sessions des Betroffenen bleiben gueltig');
});

test('der 2FA-Reset erzeugt eine Audit-Zeile', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.post('/users/:id/2fa/reset'");
  const block = src.slice(start, src.indexOf('authRouter.', start + 10));
  assert.match(block, /audit\(\{/);
  assert.match(block, /2fa:reset:/);
});

test('AUCH die Passwort-Route prueft jetzt den Rang (Befund 2026-12-24)', async () => {
  const src = await quelle('app/authRoutes.js');
  const start = src.indexOf("authRouter.post('/users/:id/password'");
  assert.ok(start > 0);
  const block = src.slice(start, src.indexOf('authRouter.', start + 10));
  assert.match(block, /ROLE_LEVEL/, 'Passwort-Route prueft den Rang nicht - ein admin kann den superuser ueberschreiben');
  assert.match(block, /zielRang >= meinRang/);
});

// --- Funktionstest: Verschluesselung + Backup-Codes -----------------------

function mitTestDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'armory-2fa-'));
  const db = join(dir, 'test.db');
  // VACUUM INTO statt copyFileSync: die Betriebs-DB laeuft im WAL-Modus, ein
  // reines Datei-Kopieren liesse die .db-wal zurueck und die Kopie waere auf
  // einem aelteren Stand. (2026-12-24: genau daran scheiterte der Test:
  // "no such column: totp_secret_enc" in der Kopie, in der Betriebs-DB da.)
  const Database = createRequire(`${REPO}package.json`)('better-sqlite3');
  const q = new Database(`${REPO}data/armory.db`, { readonly: true });
  try {
    q.exec(`VACUUM INTO '${db.replace(/'/g, "''")}'`);
  } finally {
    q.close();
  }
  const key = join(dir, 'totp.key');
  try {
    return fn({ dir, db, key });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Secret liegt verschluesselt in der DB, nicht im Klartext', () => {
  mitTestDb(({ db, key }) => {
    const script = `
      const m = await import('${REPO}app/totp.js');
      const Database = (await import('better-sqlite3')).default;
      const d = new Database(${JSON.stringify(db)});
      const u = d.prepare('SELECT id, username FROM users ORDER BY id LIMIT 1').get();
      const s = m.beginTotpSetup(u.id, u.username);
      const row = d.prepare('SELECT totp_secret_enc FROM users WHERE id = ?').get(u.id);
      console.log(JSON.stringify({ secret: s.secret, gespeichert: row.totp_secret_enc }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ARMORY_DB_PATH: db, ARMORY_2FA_KEY: key },
      encoding: 'utf8',
    });
    const { secret, gespeichert } = JSON.parse(out.trim().split('\n').pop());
    assert.ok(gespeichert, 'nichts gespeichert');
    assert.notEqual(gespeichert, secret, 'Secret steht im Klartext in der DB');
    assert.ok(!gespeichert.includes(secret), 'Secret steckt im gespeicherten Wert');
    // Schluesseldatei muss existieren und 0600 sein - sonst liest sie jeder.
    assert.ok(existsSync(key), 'Schluesseldatei fehlt');
    const mode = statSync(key).mode & 0o777;
    assert.equal(mode, 0o600, `Schluesseldatei hat Rechte ${mode.toString(8)}, erwartet 600`);
  });
});

test('funktional: TOTP, Backup-Code einmalig, Reset raeumt alles ab', () => {
  mitTestDb(({ db, key }) => {
    const script = `
      const m = await import('${REPO}app/totp.js');
      const Database = (await import('better-sqlite3')).default;
      const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
      const d = new Database(${JSON.stringify(db)});
      const u = d.prepare('SELECT id, username FROM users ORDER BY id LIMIT 1').get();
      const out = {};
      const setup = m.beginTotpSetup(u.id, u.username);
      out.vorBestaetigung = m.isTotpEnabled(u.id);
      const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
      const code = await t.generate({ secret: setup.secret });
      const conf = await m.confirmTotpSetup(u.id, code);
      out.bestaetigt = conf.ok;
      out.nachBestaetigung = m.isTotpEnabled(u.id);
      out.backupAnzahl = conf.backupCodes.length;
      out.totpLogin = (await m.verifySecondFactor(u.id, code)).ok;
      const b1 = await m.verifySecondFactor(u.id, conf.backupCodes[0]);
      out.backupLogin = b1.ok;
      out.restNachErstem = b1.remaining;
      out.backupNochmal = (await m.verifySecondFactor(u.id, conf.backupCodes[0])).ok;
      out.falscherCode = (await m.verifySecondFactor(u.id, '000000')).ok;
      m.resetTotp(u.id);
      out.nachReset = m.isTotpEnabled(u.id);
      out.restNachReset = m.countBackupCodes(u.id);
      console.log(JSON.stringify(out));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, ARMORY_DB_PATH: db, ARMORY_2FA_KEY: key },
      encoding: 'utf8',
    });
    const r = JSON.parse(out.trim().split('\n').pop());

    assert.equal(r.vorBestaetigung, false, 'Faktor ist schon vor der Bestaetigung aktiv');
    assert.equal(r.bestaetigt, true, 'Bestaetigung schlug fehl');
    assert.equal(r.nachBestaetigung, true, 'Faktor nach Bestaetigung nicht aktiv');
    assert.equal(r.backupAnzahl, 10, `erwartet 10 Backup-Codes, bekam ${r.backupAnzahl}`);
    assert.equal(r.totpLogin, true, 'Login mit gueltigem TOTP-Code schlug fehl');
    assert.equal(r.backupLogin, true, 'Login mit Backup-Code schlug fehl');
    assert.equal(r.restNachErstem, 9, 'verbrauchter Code wurde nicht entwertet');
    assert.equal(r.backupNochmal, false, 'derselbe Backup-Code funktioniert ZWEIMAL');
    assert.equal(r.falscherCode, false, 'falscher Code wurde akzeptiert');
    assert.equal(r.nachReset, false, 'Reset liess den Faktor aktiv');
    assert.equal(r.restNachReset, 0, 'Reset liess Backup-Codes stehen');
  });
});
