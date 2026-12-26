// Game-Armory - Zwei-Faktor-Anmeldung (TOTP)
//
// Warum eine eigene Datei: auth.js bleibt die Stelle, an der Sessions erzeugt
// werden. Der zweite Faktor ist ein *Vorschritt* - er entscheidet, ob
// createSession() ueberhaupt gerufen wird. Zwei Dateien, eine klare Naht.
//
// Was hier liegt und warum:
//   1. TOTP selbst (otplib, nicht selbstgebaut - ein falsch gebautes TOTP sieht
//      aus wie ein funktionierendes und ist trotzdem unsicher).
//   2. Verschluesselung des Secrets (AES-256-GCM). Ein TOTP-Secret ist ein
//      Passwort: im Klartext in der DB waere es bei jedem DB-Abzug mit weg.
//   3. Backup-Codes (bcrypt-gehasht, je einmal verwendbar).
//
// Bewusst NICHT hier: die Login-Route (authRoutes.js) und die Rechte
// (permissions.js). Dieses Modul kennt keinen Express.

import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TOTP, NobleCryptoPlugin, ScureBase32Plugin, generateURI } from 'otplib';

// DB-Pfad: im Betrieb der feste Pfad, ueber ARMORY_DB_PATH umlenkbar - genau
// wie in auth.js, permissions.js und settings.js. Ein eigener Name waere eine
// stille Falle: Tests schreiben dann in die Betriebs-DB (passiert am 2026-12-24).
const DB_PATH = process.env.ARMORY_DB_PATH || '/opt/game-armory/data/armory.db';

// Der Schluessel liegt NEBEN der DB, nicht darin. Rechte 0600: nur der
// Dienst-User. Wer die DB kopiert, hat ohne diese Datei nur Chiffrat.
const KEY_PATH = process.env.ARMORY_2FA_KEY ?? '/opt/game-armory/data/totp.key';

const ISSUER = 'Game-Armory';
const BACKUP_CODE_COUNT = 10;
const BACKUP_CODE_BYTES = 5; // 5 Byte -> 8 Zeichen Base32, gut abtippbar

// Zeitfenster: +-30 s. Das ist die uebliche Grosszuegigkeit (RFC 6238 nennt
// Transmission Delay). NICHT groesser: jedes weitere Fenster verdoppelt die
// Zahl der Codes, die ein Angreifer im selben Moment raten darf.
const EPOCH_TOLERANCE = 30;

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const totp = new TOTP({
  crypto: new NobleCryptoPlugin(),
  base32: new ScureBase32Plugin(),
});

// --- Schema ---------------------------------------------------------------
// users: totp_secret_enc (Chiffrat), totp_confirmed_at (NULL = noch nicht
// bestaetigt -> nicht aktiv). Nur *bestaetigt* zaehlt als eingerichtet, sonst
// haette ein versehentlich gestartetes Setup den Faktor schon "scharf".
// Die Backup-Codes brauchen eine eigene Tabelle, weil es mehrere je Nutzer
// sind und jeder einzeln verbraucht wird.
db.exec(`
  CREATE TABLE IF NOT EXISTS user_totp_backup_codes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL,
    code_hash  TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at    INTEGER,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_backup_codes_user ON user_totp_backup_codes(user_id);
`);

(() => {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  const add = (name, ddl) => {
    if (cols.includes(name)) return;
    db.exec(`ALTER TABLE users ADD COLUMN ${ddl}`);
    console.log(`[totp] Migration: users.${name} angelegt`);
  };
  add('totp_secret_enc', 'totp_secret_enc TEXT');
  add('totp_confirmed_at', 'totp_confirmed_at INTEGER');
})();

// --- Schluessel -----------------------------------------------------------
// Beim ersten Start erzeugt, danach nur gelesen. 0600, Verzeichnis 0700.
// Kein Schluessel in der Umgebung: ein env-Wert landet in /proc/<pid>/environ.
let cachedKey = null;
function getKey() {
  if (cachedKey) return cachedKey;
  if (!fs.existsSync(KEY_PATH)) {
    fs.mkdirSync(path.dirname(KEY_PATH), { recursive: true, mode: 0o700 });
    const fresh = crypto.randomBytes(32);
    fs.writeFileSync(KEY_PATH, fresh, { mode: 0o600, flag: 'wx' });
    console.log(`[totp] Schlüsseldatei angelegt: ${KEY_PATH}`);
  }
  const buf = fs.readFileSync(KEY_PATH);
  if (buf.length !== 32) {
    throw new Error(`[totp] Schlüsseldatei ${KEY_PATH} hat ${buf.length} statt 32 Byte`);
  }
  cachedKey = buf;
  return cachedKey;
}

// AES-256-GCM: nonce(12) || tag(16) || chiffrat, als base64.
// GCM statt CBC, weil GCM Manipulation erkennt - ein verfaelschtes Chiffrat
// soll scheitern, nicht als Klartext-Muell durchkommen.
function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

function decrypt(blob) {
  const raw = Buffer.from(blob, 'base64');
  if (raw.length < 28) throw new Error('[totp] Chiffrat zu kurz');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// --- Einrichtung ----------------------------------------------------------
// Gibt URI + Secret EINMAL zurueck. Das Secret wird gespeichert, aber
// bestaetigt ist es erst nach dem ersten gueltigen Code.
export function beginTotpSetup(userId, username) {
  const secret = totp.generateSecret();
  db.prepare('UPDATE users SET totp_secret_enc = ?, totp_confirmed_at = NULL WHERE id = ?')
    .run(encrypt(secret), userId);
  const uri = generateURI({ secret, label: username, issuer: ISSUER });
  return { secret, uri, issuer: ISSUER };
}

export function getTotpState(userId) {
  const row = db.prepare('SELECT totp_secret_enc, totp_confirmed_at FROM users WHERE id = ?').get(userId);
  if (!row) return { eingerichtet: false, begonnen: false };
  return {
    begonnen: Boolean(row.totp_secret_enc),
    eingerichtet: Boolean(row.totp_secret_enc) && row.totp_confirmed_at != null,
  };
}

export function isTotpEnabled(userId) {
  return getTotpState(userId).eingerichtet;
}

// Erster Code nach dem Setup: bestaetigt UND erzeugt die Backup-Codes.
// Reihenfolge ist wichtig - erst pruefen, dann speichern. Sonst haette ein
// falscher Code den Faktor schon aktiviert.
export async function confirmTotpSetup(userId, token) {
  const row = db.prepare('SELECT totp_secret_enc, totp_confirmed_at FROM users WHERE id = ?').get(userId);
  if (!row?.totp_secret_enc) return { ok: false, error: 'Keine Einrichtung gestartet' };
  if (row.totp_confirmed_at != null) return { ok: false, error: 'Bereits eingerichtet' };
  const secret = decrypt(row.totp_secret_enc);
  const res = await totp.verify(token, { secret, ...pluginOpts(), epochTolerance: EPOCH_TOLERANCE });
  if (!res?.valid) return { ok: false, error: 'Code stimmt nicht' };
  db.prepare('UPDATE users SET totp_confirmed_at = ? WHERE id = ?').run(Date.now(), userId);
  const backupCodes = generateBackupCodes(userId);
  return { ok: true, backupCodes };
}

function pluginOpts() {
  return { crypto: new NobleCryptoPlugin(), base32: new ScureBase32Plugin() };
}

// --- Pruefung -------------------------------------------------------------
// Zwei Wege, ein Ergebnis: TOTP-Code ODER Backup-Code. Der Aufrufer muss nicht
// wissen, welcher - er bekommt nur "ok" und was verbraucht wurde.
export async function verifySecondFactor(userId, token) {
  const raw = String(token ?? '').trim();
  if (!raw) return { ok: false, error: 'Code fehlt' };

  // 6 Ziffern -> TOTP. Alles andere -> als Backup-Code versuchen.
  if (/^\d{6}$/.test(raw)) {
    const row = db.prepare('SELECT totp_secret_enc, totp_confirmed_at FROM users WHERE id = ?').get(userId);
    if (!row?.totp_secret_enc || row.totp_confirmed_at == null) {
      return { ok: false, error: 'Zwei-Faktor ist nicht eingerichtet' };
    }
    let secret;
    try {
      secret = decrypt(row.totp_secret_enc);
    } catch (err) {
      // Schluessel weg/Chiffrat kaputt: das darf NICHT als "falscher Code"
      // aussehen, sonst sucht man beim Nutzer statt beim Schluessel.
      console.error(`[totp] Secret konnte nicht entschlüsselt werden (user ${userId}): ${err.message}`);
      return { ok: false, error: 'Zwei-Faktor ist derzeit nicht prüfbar' };
    }
    const res = await totp.verify(raw, { secret, ...pluginOpts(), epochTolerance: EPOCH_TOLERANCE });
    return res?.valid ? { ok: true, way: 'totp' } : { ok: false, error: 'Code stimmt nicht' };
  }

  return verifyBackupCode(userId, raw);
}

// --- Backup-Codes ---------------------------------------------------------
// Klartext wird EINMAL zurueckgegeben (Anzeige), gespeichert nur bcrypt.
// bcrypt ist hier richtig (nicht SHA): die Codes sind kurz, ein schneller
// Hash waere mit einer Wörterbuchsuche angreifbar.
function formatBackupCode(buf) {
  // 8 Zeichen Base32, in zwei Viererbloecke: abtippbar, verwechslungsarm.
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ohne I/O/0/1
  let out = '';
  for (const byte of buf) out += alphabet[byte % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

export function generateBackupCodes(userId) {
  db.prepare('DELETE FROM user_totp_backup_codes WHERE user_id = ?').run(userId);
  const insert = db.prepare(
    'INSERT INTO user_totp_backup_codes (user_id, code_hash, created_at) VALUES (?, ?, ?)',
  );
  const now = Date.now();
  const codes = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i += 1) {
    const code = formatBackupCode(crypto.randomBytes(BACKUP_CODE_BYTES));
    insert.run(userId, bcrypt.hashSync(code, 10), now);
    codes.push(code);
  }
  return codes;
}

export function verifyBackupCode(userId, code) {
  const rows = db
    .prepare('SELECT id, code_hash FROM user_totp_backup_codes WHERE user_id = ? AND used_at IS NULL')
    .all(userId);
  if (rows.length === 0) return { ok: false, error: 'Kein passender Ersatzcode' };
  const given = String(code).trim().toUpperCase();
  for (const row of rows) {
    if (bcrypt.compareSync(given, row.code_hash)) {
      // Nur den verbrauchten entwerten - die anderen bleiben gueltig.
      db.prepare('UPDATE user_totp_backup_codes SET used_at = ? WHERE id = ?').run(Date.now(), row.id);
      const left = db
        .prepare('SELECT COUNT(*) AS n FROM user_totp_backup_codes WHERE user_id = ? AND used_at IS NULL')
        .get(userId).n;
      return { ok: true, way: 'backup', remaining: left };
    }
  }
  return { ok: false, error: 'Kein passender Ersatzcode' };
}

export function countBackupCodes(userId) {
  return db
    .prepare('SELECT COUNT(*) AS n FROM user_totp_backup_codes WHERE user_id = ? AND used_at IS NULL')
    .get(userId).n;
}

// --- Ausschalten und Zuruecksetzen ---------------------------------------
// "aus" und "zuruecksetzen" sind derselbe Vorgang - deshalb eine Funktion.
// Sie raeumt ALLES ab: Secret, Bestaetigung, Backup-Codes.
export function resetTotp(userId) {
  db.prepare('UPDATE users SET totp_secret_enc = NULL, totp_confirmed_at = NULL WHERE id = ?').run(userId);
  db.prepare('DELETE FROM user_totp_backup_codes WHERE user_id = ?').run(userId);
}

export const TOTP_BACKUP_CODE_COUNT = BACKUP_CODE_COUNT;
export const TOTP_ISSUER = ISSUER;

// --- Notfall-Code per E-Mail (2026-12-25) ----------------------------------
//
// Der Code ersetzt den zweiten Faktor EINMAL und liegt nicht in der Datenbank.
// Er wird als bcrypt-Hash neben dem 2FA-Schluessel abgelegt (Rechte 0600) und
// gilt kurz. Warum nicht in der DB: eine Tabelle mit "Notfallcodes" waere ein
// zweites Passwort-Feld, das jeder DB-Leser sofort sieht.
const NOTFALL_PATH = `${KEY_PATH}.notfall`;

export function merkeNotfallCode(userId, code) {
  const eintrag = {
    userId,
    hash: bcrypt.hashSync(String(code), 10),
    giltBis: Date.now() + 15 * 60 * 1000,
  };
  // Nur EIN Code gleichzeitig gueltig: eine neue Anforderung verdraengt die
  // alte. Sonst sammelt ein Postfach eine Handvoll Codes, von denen jeder
  // noch funktioniert.
  fs.writeFileSync(NOTFALL_PATH, JSON.stringify(eintrag), { mode: 0o600 });
}

// Prueft und VERBRAUCHT den Code - ein Code gilt genau einmal.
export function pruefeNotfallCode(userId, code) {
  let eintrag;
  try {
    eintrag = JSON.parse(fs.readFileSync(NOTFALL_PATH, 'utf8'));
  } catch {
    return { ok: false, error: 'Es liegt kein Notfall-Code vor' };
  }
  if (Number(eintrag.userId) !== Number(userId)) {
    return { ok: false, error: 'Notfall-Code gehört zu einem anderen Konto' };
  }
  if (Number(eintrag.giltBis) < Date.now()) {
    return { ok: false, error: 'Notfall-Code ist abgelaufen, bitte neu anfordern' };
  }
  if (!bcrypt.compareSync(String(code ?? ''), eintrag.hash)) {
    return { ok: false, error: 'Code stimmt nicht' };
  }
  // Ab hier ist er verbraucht: erst Datei weg, dann Erfolg melden. Wer den
  // Code zweimal schickt, bekommt beim zweiten Mal "kein Code vorhanden".
  try { fs.unlinkSync(NOTFALL_PATH); } catch { /* schon weg = Ziel erreicht */ }
  return { ok: true };
}

// Wird beim Einloesen gebraucht: nach dem Notfall-Code ist 2FA weg und muss
// neu eingerichtet werden.
export function raeumeNotfallCode() {
  try { fs.unlinkSync(NOTFALL_PATH); } catch { /* nichts zu raeumen ist ok */ }
}

// Liegt ueberhaupt ein Notfall-Code vor? Billige Dateipruefung, damit der
// Einloese-Pfad nicht bei jedem TOTP-Versuch bcrypt rechnet.
export function notfallLiegtVor() {
  try { return fs.existsSync(NOTFALL_PATH); } catch { return false; }
}
