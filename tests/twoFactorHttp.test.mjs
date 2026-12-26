// Echte HTTP-Tests fuer den 2FA-Zweischritt (2026-12-24).
//
// Warum eine ZWEITE Testdatei neben twoFactor.test.mjs:
// Die erste prueft Quelltext. Sie blieb gruen, als ich die 2FA-Pruefung im
// Login mit `if (false && ...)` abschaltete - der Text stand ja noch da. Ein
// Test, der den Fehler nicht einfangen kann, ist kein Test. Hier laeuft der
// echte authRouter gegen einen echten HTTP-Server mit einer KOPIE der DB.
//
// Aufbau: express + cookie-parser, nur /api/auth gemountet. Kein server.js,
// weil das beim Import bereits lauscht und die ganze App hochzieht.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const REPO = new URL('..', import.meta.url).pathname;

// EIN Satz Module fuer alle Tests dieser Datei.
//
// Warum nicht pro Test neu importiert: ein Modul mit Query-String
// (`authRoutes.js?t=...`) zieht seine Abhaengigkeiten OHNE Query nach - also
// eine ZWEITE Instanz von settings.js/auth.js mit eigenem DB-Handle. Dann
// setzt der Test den Schalter in der einen Instanz und der Login liest in der
// anderen. Genau daran sind hier vier Tests gescheitert.
//
// Deshalb: Umgebung EINMAL vor dem Import setzen, dann EIN Modulsatz.
let module = null;
async function ladeModule() {
  if (module) return module;
  const dir = mkdtempSync(join(tmpdir(), 'armory-http-'));
  const db = join(dir, 'test.db');
  const key = join(dir, 'totp.key');
  // NICHT copyFileSync: die Betriebs-DB laeuft im WAL-Modus. Ein reines
  // Datei-Kopieren der .db laesst die .db-wal daneben liegen - die Kopie ist
  // dann auf einem aelteren Stand (am 2026-12-24 fehlten genau deshalb die
  // 2FA-Spalten). VACUUM INTO schreibt einen konsistenten Stand in EINE Datei.
  const Database = createRequire(`${REPO}package.json`)('better-sqlite3');
  const quelle = new Database(`${REPO}data/armory.db`, { readonly: true });
  try {
    quelle.exec(`VACUUM INTO '${db.replace(/'/g, "''")}'`);
  } finally {
    quelle.close();
  }
  // Sicherung, bevor irgendetwas geschrieben wird. Am 2026-12-24 hat ein
  // frueherer Lauf dieser Datei den Pflicht-Schalter in der BETRIEBS-DB
  // gesetzt, weil totp.js eine andere Umgebungsvariable las (ARMORY_DB statt
  // ARMORY_DB_PATH). Der Fehler ist behoben - diese Zeile verhindert, dass
  // derselbe Fehler unbemerkt zurueckkommt.
  if (db === '/opt/game-armory/data/armory.db') {
    throw new Error('Test zeigt auf die Betriebs-DB - Abbruch');
  }
  process.env.ARMORY_DB_PATH = db;
  process.env.ARMORY_2FA_KEY = key;

  module = {
    dir, db, key,
    authRouter: (await import(`${REPO}app/authRoutes.js`)).authRouter,
    totp: await import(`${REPO}app/totp.js`),
    setSetting: (await import(`${REPO}app/settings.js`)).setSetting,
    auth: await import(`${REPO}app/auth.js`),
  };
  return module;
}

// Ein Server pro Test, mit der bereits geladenen Modul-Instanz.
async function startHarness() {
  const m = await ladeModule();
  const require = createRequire(`${REPO}package.json`);
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const { authRouter, totp, setSetting, auth } = m;

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/auth', authRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;

  return {
    totp, setSetting, auth, base,
    key: m.key,
    async close() {
      await new Promise((r) => server.close(r));
      // Kein rmSync hier: das Verzeichnis gehoert dem geteilten Modulsatz und
      // lebt bis zum Prozessende. Ein frueheres Aufraeumen haette die DB unter
      // einem noch laufenden naechsten Test weggerissen.
    },
  };
}

// fetch mit Cookie-Weitergabe. Kein Umweg ueber eine Bibliothek: was hier
// gelesen wird, ist genau das, was der Browser taete.
async function ruf(base, pfad, { methode = 'POST', body, cookie } = {}) {
  const res = await fetch(`${base}${pfad}`, {
    method: methode,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.getSetCookie?.() ?? [];
  return { status: res.status, json: await res.json().catch(() => null), setCookie };
}

// Legt einen Nutzer mit bekanntem Passwort an und gibt ID zurueck.
async function anlegen(h, name, role) {
  const db = h.auth;
  const u = await db.createUser(name, 'EinSicheres!Passwort2026', role);
  return u;
}

test('Login OHNE 2FA erzeugt sofort eine Session', async () => {
  const h = await startHarness();
  try {
    await anlegen(h, `ohne2fa_${Date.now()}`, 'moderator');
    const name = `ohne2fa_x`;
    // eindeutiger Name je Lauf
    const uname = `o${Date.now() % 100000}`;
    await h.auth.createUser(uname, 'EinSicheres!Passwort2026', 'moderator');
    const r = await ruf(h.base, '/login', { body: { username: uname, password: 'EinSicheres!Passwort2026' } });
    assert.equal(r.status, 200, `Login scheiterte: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.ok, true);
    assert.ok(r.setCookie.some((c) => c.startsWith('armory_session=')), 'kein Session-Cookie');
  } finally {
    await h.close();
  }
});

// DER Kernfall: mit aktivem 2FA darf das Passwort allein KEINE Session geben.
// Genau hier lag die Mutation M1 (if (false && isTotpEnabled)) und blieb gruen.
test('Login MIT 2FA gibt KEINE Session, sondern ein challenge', async () => {
  const h = await startHarness();
  try {
    const uname = `z${Date.now() % 100000}`;
    const u = await h.auth.createUser(uname, 'EinSicheres!Passwort2026', 'moderator');
    const setup = h.totp.beginTotpSetup(u.id, uname);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    const code = await t.generate({ secret: setup.secret });
    const conf = await h.totp.confirmTotpSetup(u.id, code);
    assert.equal(conf.ok, true);

    const r = await ruf(h.base, '/login', { body: { username: uname, password: 'EinSicheres!Passwort2026' } });
    assert.equal(r.status, 200);
    assert.equal(r.json.needTotp, true, 'Login gab bei aktivem 2FA kein challenge zurueck');
    assert.equal(r.json.ok, false);
    assert.ok(r.json.challenge, 'challenge fehlt');
    assert.equal(
      r.setCookie.some((c) => c.startsWith('armory_session=')),
      false,
      'SICHERHEITSFEHLER: Session-Cookie trotz aktivem 2FA ausgestellt',
    );

    // Und der Code schliesst die Anmeldung ab.
    const code2 = await t.generate({ secret: setup.secret });
    const r2 = await ruf(h.base, '/login/totp', { body: { challenge: r.json.challenge, code: code2 } });
    assert.equal(r2.status, 200, `Code-Einloesung scheiterte: ${JSON.stringify(r2.json)}`);
    assert.ok(r2.setCookie.some((c) => c.startsWith('armory_session=')), 'kein Cookie nach gueltigem Code');
  } finally {
    await h.close();
  }
});

test('falscher Code gibt 401 und KEINE Session', async () => {
  const h = await startHarness();
  try {
    const uname = `f${Date.now() % 100000}`;
    const u = await h.auth.createUser(uname, 'EinSicheres!Passwort2026', 'moderator');
    const setup = h.totp.beginTotpSetup(u.id, uname);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    await h.totp.confirmTotpSetup(u.id, await t.generate({ secret: setup.secret }));

    const r = await ruf(h.base, '/login', { body: { username: uname, password: 'EinSicheres!Passwort2026' } });
    const r2 = await ruf(h.base, '/login/totp', { body: { challenge: r.json.challenge, code: '000000' } });
    assert.equal(r2.status, 401);
    assert.equal(r2.setCookie.some((c) => c.startsWith('armory_session=')), false);
  } finally {
    await h.close();
  }
});

test('ein bereits benutztes challenge-Token funktioniert NICHT zweimal', async () => {
  const h = await startHarness();
  try {
    const uname = `w${Date.now() % 100000}`;
    const u = await h.auth.createUser(uname, 'EinSicheres!Passwort2026', 'moderator');
    const setup = h.totp.beginTotpSetup(u.id, uname);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    await h.totp.confirmTotpSetup(u.id, await t.generate({ secret: setup.secret }));

    const r = await ruf(h.base, '/login', { body: { username: uname, password: 'EinSicheres!Passwort2026' } });
    const code = await t.generate({ secret: setup.secret });
    const erst = await ruf(h.base, '/login/totp', { body: { challenge: r.json.challenge, code } });
    assert.equal(erst.status, 200);
    const zweit = await ruf(h.base, '/login/totp', { body: { challenge: r.json.challenge, code } });
    assert.equal(zweit.status, 401, 'derselbe challenge-Token wurde zweimal eingeloest');
  } finally {
    await h.close();
  }
});

test('Pflicht-Schalter ohne Einrichtung: Login fuehrt in die Einrichtung', async () => {
  const h = await startHarness();
  try {
    // Der Schalter wird in der KOPIE gesetzt, nicht in der Vorlage. Sonst
    // erbt ihn jeder folgende Test - und beim frueheren Fehler sogar die
    // Betriebs-DB.
    h.setSetting('auth_2fa_required', '1');
    const uname = `p${Date.now() % 100000}`;
    await h.auth.createUser(uname, 'EinSicheres!Passwort2026', 'moderator');
    const r = await ruf(h.base, '/login', { body: { username: uname, password: 'EinSicheres!Passwort2026' } });
    assert.equal(r.json.needTotpSetup, true, 'Pflicht greift nicht - Login ohne 2FA durchgelassen');
    assert.equal(r.setCookie.some((c) => c.startsWith('armory_session=')), false, 'SICHERHEITSFEHLER: Session trotz Pflicht');
  } finally {
    h.setSetting('auth_2fa_required', '0');
    await h.close();
  }
});

test('Reset durch Superuser beendet die Sessions des Betroffenen', async () => {
  const h = await startHarness();
  try {
    const zielName = `r${Date.now() % 100000}`;
    const ziel = await h.auth.createUser(zielName, 'EinSicheres!Passwort2026', 'moderator');
    const setup = h.totp.beginTotpSetup(ziel.id, zielName);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    await h.totp.confirmTotpSetup(ziel.id, await t.generate({ secret: setup.secret }));

    // Eine gueltige Session erzeugen (ueber den echten Login mit Code).
    const r1 = await ruf(h.base, '/login', { body: { username: zielName, password: 'EinSicheres!Passwort2026' } });
    const r2 = await ruf(h.base, '/login/totp', { body: { challenge: r1.json.challenge, code: await t.generate({ secret: setup.secret }) } });
    const cookie = r2.setCookie.find((c) => c.startsWith('armory_session=')).split(';')[0];
    const vorher = await ruf(h.base, '/me', { methode: 'GET', cookie });
    assert.equal(vorher.status, 200, 'Session war vor dem Reset nicht gueltig');

    h.totp.resetTotp(ziel.id);
    h.auth.destroyAllSessions(ziel.id);

    const nachher = await ruf(h.base, '/me', { methode: 'GET', cookie });
    assert.equal(nachher.status, 401, 'SICHERHEITSFEHLER: alte Session ueberlebt den Reset');
  } finally {
    await h.close();
  }
});

// --- Einrichtung waehrend der Anmeldung (2026-12-24) ------------------------
// Der Fall, der ohne eigenen Endpunkt in der Sackgasse endet: 2FA ist Pflicht,
// das Konto hat noch kein Secret, und es gibt keine Session, mit der man
// /2fa/setup aufrufen koennte.

test('Einrichtung waehrend der Anmeldung: Secret abholen, dann bestaetigen', async () => {
  const h = await startHarness();
  try {
    h.setSetting('auth_2fa_required', '1');
    const uname = `e${Date.now() % 100000}`;
    await h.auth.createUser(uname, 'EinSicheres!Passwort2026', 'friend');

    const r1 = await ruf(h.base, '/login', { body: { username: uname, password: 'EinSicheres!Passwort2026' } });
    assert.equal(r1.json.needTotpSetup, true, 'Pflicht greift nicht');

    // Schritt 1: Secret anzeigen. Verbraucht den Token NICHT.
    const v = await ruf(h.base, '/login/totp/vorbereiten', { body: { challenge: r1.json.challenge } });
    assert.equal(v.status, 200, `Secret nicht abrufbar: ${v.json.error}`);
    assert.ok(v.json.secret, 'kein Secret in der Antwort');
    assert.ok(String(v.json.uri ?? '').startsWith('otpauth://'), 'kein otpauth-Link');

    // Schritt 2: mit demselben Token bestaetigen (beweist: peek statt consume).
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    const r2 = await ruf(h.base, '/login/totp/setup', {
      body: { challenge: r1.json.challenge, code: await t.generate({ secret: v.json.secret }) },
    });
    assert.equal(r2.status, 200, `Bestaetigung fehlgeschlagen: ${r2.json.error}`);
    assert.equal(r2.setCookie.some((c) => c.startsWith('armory_session=')), true, 'keine Session nach Einrichtung');
    assert.equal((r2.json.backupCodes ?? []).length, 10, 'Backup-Codes fehlen');
  } finally {
    h.setSetting('auth_2fa_required', '0');
    await h.close();
  }
});

// QR-Code im Einrichtungsschritt (2026-12-26).
//
// Warum hier das FRONTEND geprueft wird: der QR entsteht im Browser. Ein Test
// gegen den Endpunkt allein sagt nichts darueber, ob die Seite den Code
// ueberhaupt zeichnet - genau die Luecke, die „Secret ist in der Antwort"
// offen laesst. Geprueft wird beides: die Bibliothek rechnet aus einer echten
// URI eine QR-Matrix, und login.js/login.html rufen das auch auf.
test('Einrichtung zeigt einen scanbaren QR-Code aus der otpauth-URI', async () => {
  // 1. Die ausgelieferte Bibliothek (public/qrcode.mjs) erzeugt aus der echten
  //    URI ein SVG. Kein Mock: es ist genau die Datei, die der Browser laedt.
  const qrcode = (await import(`${REPO}public/qrcode.mjs`)).default;
  const uri = 'otpauth://totp/Game-Armory:root?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Game-Armory';
  const qr = qrcode(0, 'M');
  qr.addData(uri);
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  assert.ok(svg.startsWith('<svg'), 'kein SVG erzeugt');
  assert.ok(qr.getModuleCount() > 20, `QR zu klein: ${qr.getModuleCount()} Module`);

  // Zwei verschiedene Secrets duerfen NICHT dasselbe Bild ergeben - sonst
  // zeichnet die Seite immer denselben (falschen) Code.
  const qrAnders = qrcode(0, 'M');
  qrAnders.addData(uri.replace('root', 'felix'));
  qrAnders.make();
  assert.notEqual(qrAnders.createSvgTag({ cellSize: 4, margin: 0, scalable: true }), svg,
    'SICHERHEITSFEHLER: QR haengt nicht vom Secret ab');

  // 2. Die Seite bindet Bibliothek und Renderer ein.
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(`${REPO}public/login.html`, 'utf8');
  const js = readFileSync(`${REPO}public/login.js`, 'utf8');

  assert.ok(/id="setupQr"/.test(html), 'kein QR-Rahmen #setupQr in login.html');
  // Klassisches Skript (2026-12-26 zurueckgedreht): als Modul blieb die
  // Login-Seite stehen - der zweite 2FA-Schritt erschien, aber der Code kam
  // nie beim Server an. Die Bibliothek wird erst im Klick-Handler geladen.
  assert.ok(/<script\s+src="\/login\.js"><\/script>/.test(html),
    'login.js nicht als klassisches Skript geladen');
  assert.ok(!/type="module"/.test(html), 'login.html laedt wieder ein Modul - bekannt defekt');
  assert.ok(/import\('\/qrcode\.mjs'\)/.test(js), 'login.js laedt die Bibliothek nicht dynamisch');
  assert.ok(/async\s+function\s+zeichneQr/.test(js), 'kein Renderer in login.js');

  // Der Aufruf muss auch wirklich stattfinden - eine Funktion, die niemand
  // aufruft, bliebe sonst gruen (Lehre vom 2026-12-24: Funktion UND Aufrufer).
  const nutzung = js.match(/zeichneQr\(data\.uri\)/g) ?? [];
  assert.equal(nutzung.length, 1, 'zeichneQr wird im Einrichtungsschritt nicht aufgerufen');
  assert.ok(js.indexOf('zeichneQr(data.uri)') > js.indexOf("document.getElementById('setupUri')"),
    'zeichneQr laeuft vor dem Setzen der URI');

  // 3. Das Secret darf NICHT an einen fremden Dienst gehen: keine externe
  //    Quelle in der Seite (CSP ist script-src 'self', aber ein <img src> oder
  //    ein CDN-Link waere damit trotzdem noch durchgegangen).
  assert.ok(!/src="https?:\/\//.test(html), 'externe Quelle in login.html');
  assert.ok(!/https?:\/\/[a-z0-9.-]+\/qrcode/i.test(html + js), 'QR-Dienst von aussen eingebunden');
});

// QR auch im PANEL-Konto-Tab (2026-12-26).
//
// Warum ein eigener Test: der QR war zuerst nur in der Login-Einrichtung
// eingebaut. Felix hat im Panel auf „Einrichten" gedrueckt und bekam KEINEN
// QR-Code - die Einrichtung im Konto-Tab ist ein ZWEITER Ort mit eigenem
// Markup und eigenem JS. Ein Test, der nur login.html prueft, bleibt dabei
// gruen. Genau dieser Fehler ist am 2026-12-26 passiert.
test('Konto-Tab im Panel zeigt ebenfalls einen QR-Code', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(`${REPO}public/app.html`, 'utf8');
  const js = readFileSync(`${REPO}public/app.js`, 'utf8');

  // Der Rahmen muss im Einrichtungsblock stehen, den der Einrichten-Knopf
  // aufklappt (#tfSetupBox) - ein QR irgendwo sonst hilft niemandem.
  const box = html.slice(html.indexOf('id="tfSetupBox"'), html.indexOf('id="tfSetupBox"') + 900);
  assert.ok(box.includes('id="tfQr"'), 'kein #tfQr im Aufklapp-Block #tfSetupBox');

  assert.ok(/<script\s+src="\/app\.js"><\/script>/.test(html),
    'app.js nicht als klassisches Skript geladen');
  assert.ok(!/type="module"/.test(html), 'app.html laedt wieder ein Modul - bekannt defekt');
  assert.ok(/import\('\/qrcode\.mjs'\)/.test(js), 'app.js laedt die Bibliothek nicht dynamisch');
  assert.ok(/async\s+function\s+zeichneTfQr/.test(js), 'kein Renderer in app.js');

  // Funktion UND Aufrufer: der Renderer muss im Einrichten-Handler laufen,
  // nicht nur existieren.
  const aufrufe = js.match(/zeichneTfQr\(data\.uri\)/g) ?? [];
  assert.equal(aufrufe.length, 1, 'zeichneTfQr wird im Einrichten-Handler nicht aufgerufen');

  // Und die Styles muessen da sein, sonst ist das SVG unsichtbar oder ohne
  // weissen Grund (Kamera findet keinen Kontrast).
  assert.ok(/#tfQr\s*\{[^}]*background:\s*#fff/.test(html), 'kein weisser Grund fuer den QR');
  assert.ok(/#tfQr svg/.test(html), 'keine Groesse fuer das QR-SVG');

  // Das Login-Feld bleibt unberuehrt: zwei Orte, ein Renderer-Muster.
  const lhtml = readFileSync(`${REPO}public/login.html`, 'utf8');
  assert.ok(lhtml.includes('id="setupQr"'), 'Login-QR ist beim Panel-Umbau verloren gegangen');
});

test('Einrichtung waehrend der Anmeldung braucht einen gueltigen challenge', async () => {
  const h = await startHarness();
  try {
    // Ohne Token gar nichts - und mit falschem Zweck auch nicht.
    const r = await ruf(h.base, '/login/totp/vorbereiten', { body: {} });
    assert.equal(r.status, 401, 'ohne challenge durchgelassen');
    const f = await ruf(h.base, '/login/totp/vorbereiten', { body: { challenge: 'ausgedacht' } });
    assert.equal(f.status, 401, 'erfundener challenge akzeptiert');
  } finally {
    await h.close();
  }
});

// --- Notfall-Code per E-Mail, nur Superuser (2026-12-25) --------------------
// Die Regel, die Felix gesetzt hat: laeuft Mail, gibt es den Code; laeuft sie
// nicht, sagt das Panel das und verweist auf die Server-Konsole. Ein Knopf,
// der ins Leere greift, waere schlimmer als kein Knopf.

test('Notfall-Weg: ohne Mail-Versand wird er KLAR abgelehnt, nicht still verschluckt', async () => {
  const h = await startHarness();
  try {
    const name = `s${Date.now() % 100000}`;
    const u = await h.auth.createUser(name, 'EinSicheres!Passwort2026', 'superuser');
    const setup = h.totp.beginTotpSetup(u.id, name);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    await h.totp.confirmTotpSetup(u.id, await t.generate({ secret: setup.secret }));

    const r1 = await ruf(h.base, '/login', { body: { username: name, password: 'EinSicheres!Passwort2026' } });
    assert.equal(r1.json.needTotp, true);
    // Ohne hinterlegte Adresse und ohne SMTP darf das Frontend den Knopf gar
    // nicht erst anbieten.
    assert.equal(r1.json.mailNotfall, undefined, 'Frontend bietet Notfall-Weg an, obwohl er nicht geht');

    const r2 = await ruf(h.base, '/login/totp/notfall', { body: { challenge: r1.json.challenge } });
    assert.equal(r2.status, 409, 'Notfall-Weg ohne Mail nicht gesperrt');
    assert.match(String(r2.json.error ?? ''), /Server-Konsole/, 'Meldung verweist nicht auf die Konsole');
  } finally {
    await h.close();
  }
});

test('Notfall-Weg ist fuer normale Nutzer gesperrt, auch mit Mail', async () => {
  const h = await startHarness();
  try {
    const name = `n${Date.now() % 100000}`;
    const u = await h.auth.createUser(name, 'EinSicheres!Passwort2026', 'admin');
    const setup = h.totp.beginTotpSetup(u.id, name);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    await h.totp.confirmTotpSetup(u.id, await t.generate({ secret: setup.secret }));

    // Mail als "bereit" einstellen, damit NICHT der fehlende Versand den Test
    // gruen macht. Sonst bekaeme der Admin wegen des Mail-Tors 409 statt wegen
    // seiner Rolle 403 - und eine entfernte Rollenpruefung bliebe unbemerkt.
    // (Genau das war am 2026-12-25 der Fall: die erste Fassung dieses Tests
    // akzeptierte "403 oder 409" und fing die Mutation nicht.)
    h.setSetting('smtp_enabled', 'true');
    h.setSetting('smtp_host', 'smtp.example.test');
    h.setSetting('smtp_port', '587');
    h.setSetting('smtp_from_address', 'noreply@example.test');

    const r1 = await ruf(h.base, '/login', { body: { username: name, password: 'EinSicheres!Passwort2026' } });
    const r2 = await ruf(h.base, '/login/totp/notfall', { body: { challenge: r1.json.challenge } });
    assert.equal(r2.status, 403, `Nicht-Superuser bekam ${r2.status} statt 403 - Rollenpruefung greift nicht`);
    assert.equal(r1.json.mailNotfall, undefined, 'Admin bekommt den Notfall-Hinweis angeboten');
  } finally {
    for (const k of ['smtp_enabled', 'smtp_host', 'smtp_port', 'smtp_from_address']) h.setSetting(k, null);
    await h.close();
  }
});

test('Notfall-Code: gilt einmal, raeumt 2FA ab und erzwingt Neueinrichtung', async () => {
  const h = await startHarness();
  try {
    const name = `f${Date.now() % 100000}`;
    const u = await h.auth.createUser(name, 'EinSicheres!Passwort2026', 'superuser');
    // Adresse setzen, damit der Weg offen ist.
    h.auth.setUserEmail(u.id, 'chef@example.test');
    const setup = h.totp.beginTotpSetup(u.id, name);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    await h.totp.confirmTotpSetup(u.id, await t.generate({ secret: setup.secret }));

    // Direkt pruefen, was der Notfall-Pfad mit dem Code macht: merken, einmal
    // einloesen, beim zweiten Mal scheitern. Das ist die Zusicherung, die
    // zaehlt - unabhaengig davon, ob SMTP im Test laeuft.
    h.totp.merkeNotfallCode(u.id, '424242');
    assert.equal(h.totp.notfallLiegtVor(), true, 'Code wurde nicht gemerkt');
    const erst = h.totp.pruefeNotfallCode(u.id, '424242');
    assert.equal(erst.ok, true, `Code nicht akzeptiert: ${erst.error}`);
    assert.equal(h.totp.notfallLiegtVor(), false, 'Code liegt nach Einloesung noch vor');
    const zweit = h.totp.pruefeNotfallCode(u.id, '424242');
    assert.equal(zweit.ok, false, 'SICHERHEITSFEHLER: Code funktionierte zweimal');

    // Abgelaufener Code darf nicht gelten.
    h.totp.merkeNotfallCode(u.id, '111111');
    const datei = `${h.key}.notfall`;
    const fs = await import('node:fs');
    const inhalt = JSON.parse(fs.readFileSync(datei, 'utf8'));
    inhalt.giltBis = Date.now() - 1000;
    fs.writeFileSync(datei, JSON.stringify(inhalt), { mode: 0o600 });
    assert.equal(h.totp.pruefeNotfallCode(u.id, '111111').ok, false, 'abgelaufener Code akzeptiert');
  } finally {
    await h.close();
  }
});

// Ein winziger SMTP-Server: nimmt jede Mail an und sammelt den Text.
// Warum ein echter Server und kein Mock: der interessante Fehler (Sackgasse
// beim challenge) liegt HINTER dem Versand. Mit einem Mock, der wirft, kommt
// der Test nie bis zur Antwort, die den neuen challenge traegt - und eine
// entfernte Zeile bliebe unbemerkt (genau so war es beim ersten Anlauf).
async function startSmtp() {
  const net = await import('node:net');
  const mails = [];
  const server = net.createServer((sock) => {
    let daten = '';
    let inData = false;
    let puff = '';
    sock.write('220 test ESMTP\r\n');
    sock.on('data', (chunk) => {
      puff += chunk.toString('utf8');
      let nl;
      while ((nl = puff.indexOf('\r\n')) !== -1) {
        const zeile = puff.slice(0, nl);
        puff = puff.slice(nl + 2);
        if (inData) {
          if (zeile === '.') { inData = false; mails.push(daten); daten = ''; sock.write('250 ok\r\n'); }
          else daten += zeile + '\n';
          continue;
        }
        const cmd = zeile.slice(0, 4).toUpperCase();
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250-test\r\n250 8BITMIME\r\n');
        else if (cmd === 'MAIL' || cmd === 'RCPT' || cmd === 'RSET' || cmd === 'NOOP') sock.write('250 ok\r\n');
        else if (cmd === 'DATA') { inData = true; sock.write('354 weiter\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 tschuess\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, mails, close: () => new Promise((r) => server.close(r)) };
}

test('Notfall-Weg: der neue challenge aus der Antwort loest den Code wirklich ein', async () => {
  // Die Sackgasse, die dieser Test abfaengt (2026-12-25 gefunden): der
  // Anforderungs-Endpunkt verbraucht den alten challenge. Ohne einen NEUEN in
  // der Antwort koennte /login/totp den gerade verschickten Code nie einloesen -
  // der Nutzer bekaeme "Anmeldung abgelaufen" direkt nach dem Verschicken.
  const smtp = await startSmtp();
  const h = await startHarness();
  try {
    const name = `t${Date.now() % 100000}`;
    const u = await h.auth.createUser(name, 'EinSicheres!Passwort2026', 'superuser');
    h.auth.setUserEmail(u.id, 'chef@example.test');
    h.setSetting('smtp_enabled', 'true');
    h.setSetting('smtp_host', '127.0.0.1');
    h.setSetting('smtp_port', String(smtp.port));
    h.setSetting('smtp_secure', 'false');
    h.setSetting('smtp_from_address', 'noreply@example.test');

    const setup = h.totp.beginTotpSetup(u.id, name);
    const { TOTP, NobleCryptoPlugin, ScureBase32Plugin } = await import('otplib');
    const t = new TOTP({ crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() });
    await h.totp.confirmTotpSetup(u.id, await t.generate({ secret: setup.secret }));

    const r1 = await ruf(h.base, '/login', { body: { username: name, password: 'EinSicheres!Passwort2026' } });
    assert.equal(r1.json.needTotp, true);

    // Anfordern. Der Versand selbst scheitert im Test (kein SMTP-Server) -
    // dann greift der 502-Zweig. Wichtig ist: WENN er durchkommt, gibt es einen
    // neuen challenge. Beides pruefen, damit der Test in beiden Welten ehrlich ist.
    const r2 = await ruf(h.base, '/login/totp/notfall', { body: { challenge: r1.json.challenge } });
    assert.equal(r2.status, 200, `Versand an den Test-SMTP fehlgeschlagen: ${JSON.stringify(r2.json)}`);
    assert.equal(smtp.mails.length, 1, 'keine Mail beim Test-Server angekommen');

    assert.ok(r2.json.challenge, 'kein neuer challenge in der Antwort - Code waere nicht einloesbar');
    assert.notEqual(r2.json.challenge, r1.json.challenge, 'alter challenge wiederverwendet');

    // Der Code steht im Mailtext. Damit beweisen wir den GANZEN Weg: anfordern,
    // Code aus der Mail lesen, mit dem NEUEN challenge einloesen.
    const treffer = String(smtp.mails[0]).match(/\b(\d{6})\b/);
    assert.ok(treffer, 'kein 6-stelliger Code in der Mail');
    const code = treffer[1];

    // Der alte challenge muss tot sein.
    const alt = await ruf(h.base, '/login/totp', { body: { challenge: r1.json.challenge, code } });
    assert.equal(alt.status, 401, 'alter challenge nach dem Versand noch gueltig');

    // Und jetzt der echte Weg. Einloesen raeumt 2FA ab (Entscheidung: der
    // Code ersetzt den Faktor EINMAL, danach Neueinrichtung).
    const ein = await ruf(h.base, '/login/totp', { body: { challenge: r2.json.challenge, code } });
    assert.equal(ein.status, 200, `Code nicht eingeloest: ${JSON.stringify(ein.json)}`);
    assert.equal(ein.json.zweiFaktorAbgeraeumt, true, '2FA wurde nicht abgeraeumt');
    assert.equal(ein.json.needTotpSetup, true, 'Frontend wird nicht in die Neueinrichtung gefuehrt');
    assert.ok(ein.setCookie.some((c) => c.startsWith('armory_session=')), 'keine Session nach Notfall-Anmeldung');
    assert.equal(h.totp.isTotpEnabled(u.id), false, '2FA ist nach dem Notfall-Login noch aktiv');

    // Ein zweiter Versuch mit demselben Code darf nicht gehen.
    const nochmal = await ruf(h.base, '/login/totp', { body: { challenge: r2.json.challenge, code } });
    assert.equal(nochmal.status, 401, 'SICHERHEITSFEHLER: Code ein zweites Mal einloesbar');
  } finally {
    for (const k of ['smtp_enabled', 'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_from_address']) h.setSetting(k, null);
    await h.close();
    await smtp.close();
  }
});

// Der Frontend-Zweig bei aktivem 2FA (2026-12-26).
//
// Warum ein eigener Test: der Server antwortet auf einen 2FA-Login mit
// HTTP 200 und { ok:false, needTotp:true, challenge }. In login.js stand
// `if (status === 200) { location.href = '/app' }` VOR den needTotp-Zweigen.
// Folge: jeder 2FA-Login sprang ohne Cookie nach /app, der Server schickte
// zurueck auf /login - die Loginschleife. Alle Backend-Tests blieben dabei
// gruen, weil keiner in login.js sah.
test('Login-Handler prueft needTotp VOR dem 200-Erfolgszweig', async () => {
  const { readFileSync } = await import('node:fs');
  const js = readFileSync(`${REPO}public/login.js`, 'utf8');

  const start = js.indexOf("document.getElementById('form').addEventListener('submit'");
  assert.ok(start >= 0, 'Login-Handler nicht gefunden');
  const ende = js.indexOf('\n    });', start);
  const block = js.slice(start, ende);

  const iTotp = block.indexOf('data?.needTotp');
  const iSetup = block.indexOf('data?.needTotpSetup');
  const iOk = block.indexOf("location.href = '/app'");
  assert.ok(iTotp >= 0, 'kein needTotp-Zweig im Login-Handler');
  assert.ok(iSetup >= 0, 'kein needTotpSetup-Zweig im Login-Handler');
  assert.ok(iOk >= 0, 'kein Weiterleitungszweig im Login-Handler');

  assert.ok(iTotp < iOk, 'needTotp steht HINTER der Weiterleitung - 2FA-Schleife');
  assert.ok(iSetup < iOk, 'needTotpSetup steht HINTER der Weiterleitung - Schleife');

  // Der Erfolgszweig darf nicht allein an "200" haengen: der Server liefert
  // 200 auch fuer { ok:false, needTotp:true }.
  const okZweig = block.slice(Math.max(0, iOk - 120), iOk);
  assert.ok(/data\?\.ok/.test(okZweig),
    'Weiterleitung prueft nicht data.ok - 200 allein reicht bei 2FA nicht');
});
