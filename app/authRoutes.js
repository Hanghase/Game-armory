// Game-Armory - Auth-Routen
// Login, Logout, Session-Check und (Admin-)User-Verwaltung.

import { Router } from 'express';
import { wrapRouter } from './routeWrap.js';
import { isMailReady, sendPasswordResetMail, sendZweiFaktorCode } from './mailer.js';
import {
  verifyLogin, createSession, destroySession, getSessionUser,
  requireAuth, requirePerm, hasUsers, createUser, getUserPrefs, setUserPrefs,
  listUsers, deleteUser, setRole, countSuperusers, getRole, changeOwnPassword, setUserPassword, ROLE_LEVEL,
  destroyAllSessions,
  createAuthToken, consumeAuthToken, peekAuthToken, setUserEmail, getUserByEmail, getUserById, pruneAuthTokens,
  loginBanRemainingMs, recordLoginFailure, clearLoginFailures,
  validatePassword,
} from './auth.js';
import { getLoginGuardConfig, getSetting, setSetting } from './settings.js';
import { getPermissionsForRole, getMatrix, setPermission, roleHasPerm, ROLES, PERMISSIONS } from './permissions.js';
import {
  beginTotpSetup, confirmTotpSetup, getTotpState, isTotpEnabled,
  verifySecondFactor, resetTotp, countBackupCodes, generateBackupCodes,
  TOTP_BACKUP_CODE_COUNT,
  merkeNotfallCode,
  pruefeNotfallCode,
  notfallLiegtVor,
} from './totp.js';
import { audit, AUDIT_ACTIONS, letzteAnmeldungen } from './auditLog.js';

const COOKIE_NAME = 'armory_session';

// Cookie-Optionen. `secure` wird pro Antwort gesetzt (siehe cookieOptions):
// ueber HTTPS (Reverse-Proxy, X-Forwarded-Proto=https) secure=true, bei direktem
// HTTP-Zugriff lokal (http://127.0.0.1:3000) secure=false - sonst koennte man
// sich lokal gar nicht mehr einloggen.
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax',
  maxAge: 1000 * 60 * 60 * 24 * 7,
  path: '/',
};

function cookieOptions(req) {
  return { ...COOKIE_OPTS, secure: Boolean(req.secure) };
}

export const authRouter = Router();

// Basis-URL fuer Links in Mails (Reset/Einladung). Nutzt den Host-Header,
// damit es hinter Reverse-Proxy genauso funktioniert wie lokal.
//
// Audit-Fix 2026-10-31 (M8): Host und Protokoll kamen ungeprueft aus dem
// Request. Der daraus gebaute Link geht per E-Mail an einen ANDEREN Menschen
// (das Opfer eines Reset-Wunsches). Waere der Header frei setzbar, koennte ein
// Angreifer einen Link auf seine eigene Domain schicken lassen, der mit einem
// echten Token des Opfers aufschlaegt - ein klassischer Token-Diebstahl.
//
// Deshalb: nur Hosts aus dieser Liste werden uebernommen. Steht der Host nicht
// darin, faellt es auf ARMORY_BASE_URL zurueck (feste Adresse aus der
// Umgebung bzw. der lokale Standard). Bewusst eine Erlaubnisliste: eine
// Verbotsliste muesste jede Schreibweise von "127.0.0.1", "localhost" und
// jeden Port kennen - und vergisst beim naechsten Mal eine.
const ALLOWED_MAIL_HOSTS = new Set([
  'armory.felsis.de',
  'felsis.de',
  '127.0.0.1:3000',
  'localhost:3000',
]);
const ARMORY_BASE_URL = process.env.ARMORY_BASE_URL || 'http://127.0.0.1:3000';

function publicBaseUrl(req) {
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim().toLowerCase();
  // Host ohne Port mit einem Eintrag MIT Port vergleichen: beide Formen zulassen.
  const host = ALLOWED_MAIL_HOSTS.has(rawHost) || ALLOWED_MAIL_HOSTS.has(rawHost.split(':')[0])
    ? rawHost
    : null;
  if (!host) {
    if (rawHost) console.warn(`[auth] Unbekannter Host für Mail-Link verworfen: ${rawHost.slice(0, 100)}`);
    return ARMORY_BASE_URL.replace(/\/+$/, '');
  }
  // Protokoll ebenso: nur http/https, und hinter dem Proxy nur, wenn der Host
  // aus der Liste kommt (sonst waere der Host schon verworfen).
  const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').trim().toLowerCase();
  const proto = rawProto === 'https' ? 'https' : 'http';
  return `${proto}://${host}`;
}

// --- Login-Ratenbegrenzung (H3, Audit 2026-10-22) --------------------------
// Warum das noetig ist (gemessen 2026-10-31): ein Login-Versuch kostet ~250 ms
// bcrypt. Der bestehende Brute-Force-Schutz (login_attempts) greift erst NACH
// 5 Fehlversuchen im Fenster - bis dahin sind 5 x 250 ms Prozessblockade
// moeglich. Mit dem async- Vergleich blockiert der Prozess zwar nicht mehr,
// aber ohne Deckel kann ein Angreifer beliebig viele Versuche parallel
// abfeuern. Deshalb ein festes Fenster VOR der Passwortpruefung.
//
// Bewusst im Prozess statt in der DB oder als neues Paket:
//  - ein Node-Prozess (kein Cluster, ExecStart = node app/server.js)
//  - der DB-Bann (login_ban_minutes) bleibt unabhaengig davon bestehen
//  - Neustart setzt die Zaehler zurueck, das ist bei einem Panel ok
// Schluessel: IP und IP+Username getrennt, damit ein einzelnes Konto nicht
// ueber viele IPs (verteiltes Raten) unbegrenzt angegriffen werden kann.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_IP = 10;        // Versuche pro Minute und IP
const RATE_MAX_PER_ACCOUNT = 5;    // Versuche pro Minute und IP+Username
const rateBuckets = new Map();     // key -> { count, resetAt }

// Nur pruefen, ohne zu zaehlen (Aufruf VOR der Passwortpruefung).
function checkRate(key, max) {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now >= b.resetAt) return { ok: true, remaining: max };
  if (b.count >= max) return { ok: false, remaining: 0, retryMs: b.resetAt - now };
  return { ok: true, remaining: max - b.count };
}

// Zaehlen (Aufruf NACH einem Fehlversuch).
function bumpRate(key, max) {
  const now = Date.now();
  const b = rateBuckets.get(key);
  if (!b || now >= b.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return { ok: true, remaining: max - 1 };
  }
  b.count += 1;
  if (b.count > max) return { ok: false, remaining: 0, retryMs: b.resetAt - now };
  return { ok: true, remaining: max - b.count };
}

// Aufraeumen, damit die Map bei langer Laufzeit nicht waechst.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets) if (now >= v.resetAt) rateBuckets.delete(k);
}, 5 * 60_000).unref();

// Nur fuer Tests: Zaehler zuruecksetzen (nicht ueber HTTP erreichbar).
export function __resetRateBuckets() {
  rateBuckets.clear();
}

// Ist überhaupt schon ein Admin angelegt? (für Setup-Hinweis im Frontend)
authRouter.get('/setup-status', (req, res) => {
  res.json({ needsSetup: !hasUsers() });
});

// async, seit verifyLogin() auf bcrypt.compare (async) umgestellt wurde:
// der synchrone Vergleich blockierte den einzigen Node-Prozess 247 ms pro
// Login-Versuch (gemessen 2026-10-31) - das ganze Panel stand so lange still.
// ACHTUNG: ohne `await` kaeme hier ein Promise zurueck, `!user` waere immer
// false und JEDER Login wuerde durchgehen. Deshalb await + try/catch.
authRouter.post('/login', async (req, res) => {
  const ip = req.ip;
  // 1. Gesperrte IP? -> 429, ohne Hinweis auf die Restzeit.
  if (loginBanRemainingMs(ip) > 0) {
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }
  const { username, password } = req.body ?? {};
  // 2. Ratenbegrenzung VOR der teuren bcrypt-Pruefung (~250 ms). Sonst kann
  //    ein Angreifer den Prozess mit parallelen Versuchen belasten, bevor der
  //    IP-Bann (oben) greift. IP und IP+Account getrennt zaehlen.
  //
  // WICHTIG (Bugfix direkt nach dem Einbau, 2026-10-31): Erst PRUEFEN, dann
  // zaehlen - und nur Fehlversuche zaehlen. Die erste Fassung rief bumpRate()
  // vor der Passwortpruefung auf, also zaehlte JEDER Versuch mit, auch der
  // erfolgreiche. Wer sich funfmal hintereinander anmeldet, haette sich damit
  // selbst ausgesperrt.
  const acctKey = `acct:${ip}:${String(username ?? '').toLowerCase().slice(0, 64)}`;
  const ipGate = checkRate(`ip:${ip}`, RATE_MAX_PER_IP);
  if (!ipGate.ok) {
    res.set('Retry-After', String(Math.ceil((ipGate.retryMs ?? RATE_WINDOW_MS) / 1000)));
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }
  const acctGate = checkRate(acctKey, RATE_MAX_PER_ACCOUNT);
  if (!acctGate.ok) {
    res.set('Retry-After', String(Math.ceil((acctGate.retryMs ?? RATE_WINDOW_MS) / 1000)));
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }
  let user;
  try {
    user = await verifyLogin(username, password);
  } catch (err) {
    // bcrypt-Fehler (z. B. beschaedigter Hash) nicht als 500 nach aussen
    // zeigen - wie ein Fehlversuch behandeln, aber protokollieren.
    console.error(`[auth] Login-Prüfung fehlgeschlagen: ${err.message}`);
    return res.status(401).json({ error: 'Falscher Benutzername oder Passwort' });
  }
  if (!user) {
    // Jetzt erst zaehlen: dieser Versuch war ein Fehlversuch.
    bumpRate(`ip:${ip}`, RATE_MAX_PER_IP);
    bumpRate(acctKey, RATE_MAX_PER_ACCOUNT);
    // Fehlversuch zaehlen (Schwellen aus den Admin-Einstellungen).
    const guard = getLoginGuardConfig();
    const { banned } = recordLoginFailure(ip, guard);
    // Maschinenlesbare Zeile fuer den Fail2ban-Filter (festes, einfaches Format).
    // Zusaetzlich die menschenlesbare Warnung fuer das normale Log.
    console.warn(`ARMORY_LOGIN_FAIL ip=${ip} user=${String(username ?? '').slice(0, 32)}`);
    console.warn(`[auth] Login fehlgeschlagen: user=${String(username ?? '').slice(0, 32)} ip=${ip}${banned ? ' -> IP gesperrt' : ''}`);
    // Auch ins Audit: das Log rotiert, die Spur bleibt. Ein Fehlversuch ist
    // genau die Zeile, die man nach einem Vorfall sucht.
    audit({
      action: AUDIT_ACTIONS.LOGIN_FAIL,
      result: 'fail',
      target: `login:${String(username ?? '').slice(0, 32)}`,
      detail: { gesperrt: banned },
      ip,
    });
    // Bei erreichter Sperre dieselbe 429-Meldung wie oben liefern.
    if (banned) {
      return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
    }
    return res.status(401).json({ error: 'Falscher Benutzername oder Passwort' });
  }
  clearLoginFailures(ip);

  // --- Zweiter Faktor (2026-12-24) -----------------------------------------
  // Das Passwort allein erzeugt KEINE Session mehr, wenn 2FA aktiv ist.
  // Statt Cookie kommt ein kurzlebiger challenge-Token zurueck; erst
  // /login/totp erzeugt die Session. Damit liegt die Session-Erzeugung
  // weiterhin an genau EINER Stelle, nur eben einen Schritt spaeter.
  //
  // Kein Hinweis im Response, ob ein Konto 2FA hat: wer hier fragt, hat das
  // Passwort schon - aber die Unterscheidung "Konto ohne 2FA" gegen "Konto
  // mit 2FA" verraet, welche Konten sich lohnen.
  if (isTotpEnabled(user.id)) {
    const challenge = createAuthToken(user.id, 'totp-challenge', 5);
    console.log(`[auth] 2FA-Challenge ausgestellt: user=${user.username} ip=${ip}`);
    // Notfall-Weg (2026-12-25): NUR der Superuser darf sich per Mail einen
    // Einmal-Code schicken lassen. Ob der Weg ueberhaupt offen ist, wird hier
    // gemessen und nicht im Frontend geraten - ohne SMTP oder ohne Adresse
    // gibt es ihn nicht. Der Hinweis erscheint erst NACH korrektem Passwort,
    // verraet also nichts an jemanden, der nur den Namen kennt.
    const mitAdresse = user.role === 'superuser' && isMailReady() && Boolean(user.email);
    return res.json({
      ok: false,
      needTotp: true,
      challenge: challenge.token,
      expiresMinutes: challenge.expiresMinutes,
      ...(mitAdresse ? { mailNotfall: true, mailAn: maskiereMail(user.email) } : {}),
    });
  }

  // Pflicht-Fall: 2FA ist verlangt, aber noch nicht eingerichtet. Ein
  // "falscher Code" waere hier eine Sackgasse - der Nutzer bekommt ein
  // Setup-Token und MUSS die Einrichtung abschliessen, bevor es weitergeht.
  if (twoFactorRequired() && !isTotpEnabled(user.id)) {
    const challenge = createAuthToken(user.id, 'totp-setup', 15);
    console.log(`[auth] 2FA-Pflicht, Einrichtung offen: user=${user.username} ip=${ip}`);
    return res.json({ ok: false, needTotpSetup: true, challenge: challenge.token, expiresMinutes: challenge.expiresMinutes });
  }

  finishLogin(res, req, user, ip);
});

// Die einzige Stelle, die aus einer Session ein Cookie macht. Ausgelagert,
// weil jetzt ZWEI Wege hier ankommen (Login ohne 2FA, Login mit Code).
// EINE Stelle fuer die Session-Erzeugung. `extra` traegt nur Ausnahmen in der
// Antwort (z.B. needTotpSetup nach dem Notfall-Code) - die Session selbst
// entsteht hier, damit kein Umbau einen zweiten Weg baut, der das Cookie falsch
// setzt oder die Audit-Zeile vergisst.
function finishLogin(res, req, user, ip, extra = {}) {
  const token = createSession(user.id);
  res.cookie(COOKIE_NAME, token, cookieOptions(req));
  audit({ action: AUDIT_ACTIONS.LOGIN_OK, user, ip });
  res.json({ ok: true, user, ...extra });
}

// Zeigt genug, um die eigene Adresse zu erkennen, aber nicht genug, um sie
// mitzulesen: "fe***@example.org". Der Notfall-Knopf soll nicht verraten, an
// welche Adresse die Mail geht - nur dass es die richtige ist.
function maskiereMail(mail) {
  const s = String(mail ?? '');
  const at = s.lastIndexOf('@');
  if (at < 1) return '***';
  const lokal = s.slice(0, at);
  const domain = s.slice(at);
  const sichtbar = lokal.slice(0, 2);
  return `${sichtbar}${'*'.repeat(Math.max(3, lokal.length - 2))}${domain}`;
}

// Pflicht-Schalter: ein Setting, kein Schema-Feld. Default 0 = freiwillig.
function twoFactorRequired() {
  return getSetting('auth_2fa_required') === '1';
}

// --- Zweiter Faktor: Code einloesen ---------------------------------------
// Kein requireAuth: hier gibt es noch KEINE Session, nur einen Challenge-Token.
// Deshalb dieselben Schutzmassnahmen wie beim Login (Rate-Limit), sonst waere
// der 6-stellige Code in Sekunden durchprobiert.
authRouter.post('/login/totp', async (req, res) => {
  const ip = req.ip;
  if (loginBanRemainingMs(ip) > 0) {
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }
  const gate = checkRate(`totp:${ip}`, RATE_MAX_PER_ACCOUNT);
  if (!gate.ok) {
    res.set('Retry-After', String(Math.ceil((gate.retryMs ?? RATE_WINDOW_MS) / 1000)));
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }

  const { challenge, code } = req.body ?? {};
  const consumed = consumeAuthToken(challenge, 'totp-challenge');
  if (!consumed) {
    // Abgelaufen, schon benutzt oder erfunden - in allen Faellen derselbe Satz.
    return res.status(401).json({ error: 'Anmeldung abgelaufen, bitte neu anmelden' });
  }
  const user = getUserById(consumed.userId);
  if (!user) return res.status(401).json({ error: 'Anmeldung abgelaufen, bitte neu anmelden' });

  // Notfall-Code aus der Mail zuerst: er ersetzt den Faktor EINMAL und raeumt
  // ihn danach ab. Nur pruefen, wenn ein solcher Code ueberhaupt angefordert
  // wurde - sonst wuerde jeder Tippfehler als "Notfall" gezaehlt.
  if (notfallLiegtVor()) {
    const notfall = pruefeNotfallCode(user.id, code);
    if (notfall.ok) {
      resetTotp(user.id);
      destroyAllSessions(user.id);
      console.warn(`[auth] Anmeldung mit Notfall-Code, 2FA abgeraeumt: user=${user.username} ip=${ip}`);
      audit({
        action: AUDIT_ACTIONS.LOGIN_OK,
        user,
        target: `login:${user.username}:notfallcode`,
        detail: { zweiFaktorAbgeraeumt: true },
        ip,
      });
      clearLoginFailures(ip);
      // needTotpSetup: das Frontend fuehrt direkt in die Einrichtung, statt auf
      // eine Seite, die erst nach einem Neuladen merkt, dass 2FA weg ist.
      return finishLogin(res, req, user, ip, { zweiFaktorAbgeraeumt: true, needTotpSetup: true });
    }
    // Ein falscher Notfall-Code zaehlt wie ein falscher TOTP-Code (weiter unten).
  }

  const result = await verifySecondFactor(user.id, code);
  if (!result.ok) {
    bumpRate(`totp:${ip}`, RATE_MAX_PER_ACCOUNT);
    const guard = getLoginGuardConfig();
    const { banned } = recordLoginFailure(ip, guard);
    console.warn(`ARMORY_LOGIN_FAIL ip=${ip} user=${user.username} faktor=2`);
    audit({
      action: AUDIT_ACTIONS.LOGIN_FAIL,
      result: 'fail',
      target: `login:${user.username}:2fa`,
      detail: { gesperrt: banned, weg: 'totp' },
      ip,
    });
    if (banned) return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
    return res.status(401).json({ error: result.error ?? 'Code stimmt nicht' });
  }

  clearLoginFailures(ip);
  // Ein verbrauchter Backup-Code ist eine Zeile wert: das ist der Fall, in dem
  // jemand ohne Handy drin war - oder jemand mit einem gestohlenen Zettel.
  if (result.way === 'backup') {
    console.warn(`[auth] Login mit Ersatzcode: user=${user.username} ip=${ip} rest=${result.remaining}`);
    audit({
      action: AUDIT_ACTIONS.LOGIN_OK,
      user,
      target: `login:${user.username}:backupcode`,
      detail: { verbleibend: result.remaining },
      ip,
    });
  }
  finishLogin(res, req, user, ip);
});

// --- Zweiter Faktor: Einrichtung abschliessen -----------------------------
// Gilt fuer den Pflicht-Fall (Setup erzwungen) und fuer die freiwillige
// Einrichtung nach dem Login. Ein Token, zwei Wege.
// Einrichtung waehrend der Anmeldung: hier gibt es NOCH KEINE Session, nur den
// kurzlebigen totp-setup-challenge. Ohne diesen Endpunkt kaeme ein Konto unter
// 2FA-Pflicht nicht an sein Secret heran (/2fa/setup verlangt eine Session) -
// also genau die Sackgasse, die es nicht geben soll.
authRouter.post('/login/totp/vorbereiten', (req, res) => {
  const gate = checkRate(`totp:${req.ip}`, RATE_MAX_PER_ACCOUNT);
  if (!gate.ok) {
    res.set('Retry-After', String(Math.ceil((gate.retryMs ?? RATE_WINDOW_MS) / 1000)));
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }
  const { challenge } = req.body ?? {};
  const found = peekAuthToken(challenge, 'totp-setup');
  if (!found) return res.status(401).json({ error: 'Einrichtung abgelaufen, bitte neu anmelden' });
  const user = getUserById(found.userId);
  if (!user) return res.status(401).json({ error: 'Einrichtung abgelaufen, bitte neu anmelden' });
  if (isTotpEnabled(user.id)) {
    return res.status(409).json({ error: 'Zwei-Faktor ist bereits eingerichtet' });
  }
  // peek statt consume: dieser Aufruf zeigt das Secret nur AN, er richtet
  // nichts ein. Der Token muss fuer den Bestaetigungsschritt gueltig bleiben.
  const setup = beginTotpSetup(user.id, user.username);
  res.json(setup);
});

authRouter.post('/login/totp/setup', async (req, res) => {
  const ip = req.ip;
  const gate = checkRate(`totp:${ip}`, RATE_MAX_PER_ACCOUNT);
  if (!gate.ok) {
    res.set('Retry-After', String(Math.ceil((gate.retryMs ?? RATE_WINDOW_MS) / 1000)));
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }
  const { challenge, code } = req.body ?? {};
  const consumed = consumeAuthToken(challenge, 'totp-setup');
  if (!consumed) return res.status(401).json({ error: 'Einrichtung abgelaufen, bitte neu anmelden' });
  const user = getUserById(consumed.userId);
  if (!user) return res.status(401).json({ error: 'Einrichtung abgelaufen, bitte neu anmelden' });

  const result = await confirmTotpSetup(user.id, code);
  if (!result.ok) {
    bumpRate(`totp:${ip}`, RATE_MAX_PER_ACCOUNT);
    return res.status(400).json({ error: result.error });
  }
  console.log(`[auth] 2FA eingerichtet: user=${user.username} ip=${ip}`);
  audit({ action: AUDIT_ACTIONS.LOGIN_OK, user, target: `2fa:eingerichtet:${user.username}`, ip });
  // Erst JETZT die Session - die Einrichtung ist Teil der Anmeldung.
  const token = createSession(user.id);
  res.cookie(COOKIE_NAME, token, cookieOptions(req));
  res.json({ ok: true, user, backupCodes: result.backupCodes });
});

authRouter.post('/logout', (req, res) => {
  const wer = getSessionUser(req.cookies?.[COOKIE_NAME]);
  destroySession(req.cookies?.[COOKIE_NAME]);
  if (wer) audit({ action: AUDIT_ACTIONS.LOGOUT, user: wer, ip: req.ip });
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

authRouter.get('/me', (req, res) => {
  const user = getSessionUser(req.cookies?.[COOKIE_NAME]);
  if (!user) return res.status(401).json({ error: 'Nicht eingeloggt' });
  // Aufgeloeste Rechte mitliefern, damit das Frontend Knoepfe/Modals ueber die
  // Rechte-Matrix steuern kann (statt ueber die alte Rang-Leiter).
  const perms = getPermissionsForRole(user.role);
  // 2FA-Stand fuer das eigene Konto (nur ja/nein, NIE das Secret). Das
  // Frontend entscheidet daran, ob es den Einrichtungs-Hinweis zeigt.
  const zweiFaktor = { ...getTotpState(user.id), pflicht: twoFactorRequired() };
  res.json({ user: { ...user, perms, zweiFaktor } });
});

// --- Eigenes 2FA verwalten (alle Rollen, Recht auth.2fa.own) --------------
// Die Nutzer-ID kommt IMMER aus der Session, nie aus dem Body: sonst koennte
// jeder am zweiten Faktor eines anderen schrauben.
authRouter.get('/2fa', requirePerm('auth.2fa.own'), (req, res) => {
  res.json({
    ...getTotpState(req.user.id),
    pflicht: twoFactorRequired(),
    backupCodesUebrig: countBackupCodes(req.user.id),
  });
});

// Einrichtung starten: liefert Secret + otpauth-URI EINMAL. Noch nicht aktiv -
// erst der erste gueltige Code bestaetigt (confirmTotpSetup).
authRouter.post('/2fa/setup', requirePerm('auth.2fa.own'), (req, res) => {
  if (isTotpEnabled(req.user.id)) {
    return res.status(409).json({ error: 'Zwei-Faktor ist bereits eingerichtet' });
  }
  const setup = beginTotpSetup(req.user.id, req.user.username);
  audit({ action: AUDIT_ACTIONS.LOGIN_OK, user: req.user, target: `2fa:setup-begonnen`, ip: req.ip });
  res.json(setup);
});

// Einrichtung bestaetigen, waehrend man eingeloggt ist (nicht ueber den
// Login-Weg). Gleiche Pruefung, andere Tuere.
authRouter.post('/2fa/confirm', requirePerm('auth.2fa.own'), async (req, res) => {
  const result = await confirmTotpSetup(req.user.id, req.body?.code);
  if (!result.ok) return res.status(400).json({ error: result.error });
  audit({ action: AUDIT_ACTIONS.LOGIN_OK, user: req.user, target: `2fa:eingerichtet`, ip: req.ip });
  res.json({ ok: true, backupCodes: result.backupCodes });
});

// Eigene Backup-Codes neu erzeugen. Nur bei aktivem 2FA, und der Aufrufer muss
// den aktuellen Code kennen - sonst koennte eine gekaperte Session sich neue
// Codes ausstellen und den Besitzer aussperren.
authRouter.post('/2fa/backup-codes', requirePerm('auth.2fa.own'), async (req, res) => {
  if (!isTotpEnabled(req.user.id)) {
    return res.status(409).json({ error: 'Zwei-Faktor ist nicht eingerichtet' });
  }
  const check = await verifySecondFactor(req.user.id, req.body?.code);
  if (!check.ok) return res.status(401).json({ error: 'Code stimmt nicht' });
  const codes = generateBackupCodes(req.user.id);
  audit({ action: AUDIT_ACTIONS.LOGIN_OK, user: req.user, target: `2fa:backupcodes-neu`, ip: req.ip });
  res.json({ ok: true, backupCodes: codes });
});

// Eigenes 2FA abschalten. Bei aktiver Pflicht NICHT erlaubt - sonst waere die
// Pflicht eine Empfehlung. Wer sie verordnet, muss sie zuerst aufheben.
authRouter.post('/2fa/disable', requirePerm('auth.2fa.own'), async (req, res) => {
  if (!isTotpEnabled(req.user.id)) {
    return res.status(409).json({ error: 'Zwei-Faktor ist nicht eingerichtet' });
  }
  if (twoFactorRequired()) {
    return res.status(409).json({ error: 'Zwei-Faktor ist für alle verpflichtend - ein Admin muss die Pflicht zuerst aufheben' });
  }
  const check = await verifySecondFactor(req.user.id, req.body?.code);
  if (!check.ok) return res.status(401).json({ error: 'Code stimmt nicht' });
  resetTotp(req.user.id);
  console.log(`[auth] 2FA abgeschaltet: user=${req.user.username} ip=${req.ip}`);
  audit({ action: AUDIT_ACTIONS.LOGIN_OK, user: req.user, target: `2fa:abgeschaltet`, ip: req.ip });
  res.json({ ok: true });
});

// --- Pflicht-Schalter (Recht auth.2fa.enforce) ----------------------------
authRouter.get('/2fa/pflicht', requirePerm('auth.2fa.enforce'), (req, res) => {
  res.json({ pflicht: twoFactorRequired() });
});

authRouter.put('/2fa/pflicht', requirePerm('auth.2fa.enforce'), (req, res) => {
  const pflicht = Boolean(req.body?.pflicht);
  setSetting('auth_2fa_required', pflicht ? '1' : '0');
  // Ein Schalter, der Menschen aussperrt, gehoert in die Spur - mit Akteur.
  console.log(`[auth] 2FA-Pflicht ${pflicht ? 'AN' : 'AUS'} durch ${req.user.username}`);
  audit({
    action: AUDIT_ACTIONS.LOGIN_OK,
    user: req.user,
    target: `2fa:pflicht-${pflicht ? 'an' : 'aus'}`,
    ip: req.ip,
  });
  res.json({ ok: true, pflicht });
});

// --- 2FA bei ANDEREN zuruecksetzen (Recht auth.2fa.reset) ----------------
// Felix' Entscheidung 2026-12-24: ein Superuser darf das bei NORMALEN Nutzern.
// "Normal" heisst: niedrigerer Rang. Deshalb steht die Rangpruefung HIER im
// Handler und nicht nur im Recht - ein Recht allein weiss nichts von Raengen.
//
// Wer sich selbst zuruecksetzt, sperrt sich beim aktiven Pflicht-Schalter
// selbst aus. Das ist erlaubt (es ist der eigene Fuss), aber es wird
// protokolliert.
authRouter.post('/users/:id/2fa/reset', requirePerm('auth.2fa.reset'), (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  const ziel = getUserById(id);
  if (!ziel) return res.status(404).json({ error: 'Benutzer nicht gefunden' });

  // Rangvergleich ueber die bestehende Leiter (ROLE_LEVEL), nicht neu erfunden.
  const meinRang = ROLE_LEVEL[req.user.role] ?? -1;
  const zielRang = ROLE_LEVEL[ziel.role] ?? 99;
  if (zielRang >= meinRang && req.user.id !== ziel.id) {
    return res.status(403).json({
      error: 'Nur bei Benutzern mit niedrigerem Rang möglich',
    });
  }

  const war = isTotpEnabled(ziel.id);
  resetTotp(ziel.id);
  // Sessions des Betroffenen verwerfen. Sonst bliebe eine alte Session ohne
  // zweiten Faktor gueltig - der Reset waere nur auf dem Papier wirksam.
  destroyAllSessions(ziel.id);
  console.log(`[auth] 2FA zurückgesetzt: ${ziel.username} durch ${req.user.username} (war ${war ? 'aktiv' : 'inaktiv'})`);
  audit({
    action: AUDIT_ACTIONS.LOGIN_OK,
    user: req.user,
    target: `2fa:reset:${ziel.username}`,
    detail: { warAktiv: war, zielRolle: ziel.role },
    ip: req.ip,
  });
  res.json({ ok: true, warAktiv: war, sessionsBeendet: true });
});

// --- Darstellung je Nutzer --------------------------------------------------
// Jeder darf NUR seine eigenen Einstellungen lesen und schreiben. Die Nutzer-ID
// kommt aus der Session, nie aus dem Request-Body - sonst koennte man die
// Darstellung fremder Konten umstellen.
authRouter.get('/prefs', requireAuth, (req, res) => {
  res.json(getUserPrefs(req.user.id));
});

authRouter.put('/prefs', requireAuth, (req, res) => {
  const body = req.body ?? {};
  if (Object.prototype.hasOwnProperty.call(body, 'theme') && !['dark', 'light'].includes(body.theme)) {
    return res.status(400).json({ error: 'Unbekannte Darstellung' });
  }
  res.json(setUserPrefs(req.user.id, { theme: body.theme }));
});

// --- User-Verwaltung (nur Admin) ------------------------------------------

authRouter.get('/users', requirePerm('user.read'), (req, res) => {
  // "Zuletzt angemeldet" kommt aus der Spur, nicht aus sessions: die Session
  // verschwindet beim Abmelden, der Eintrag bleibt. Ein Fehler in der Spur
  // darf die Nutzerliste nicht kippen - dann bleibt das Feld eben leer.
  let letzte = {};
  try { letzte = letzteAnmeldungen(); } catch (err) {
    console.error(`[audit] letzte Anmeldungen: ${err.message}`);
  }
  res.json(listUsers().map((u) => ({ ...u, last_login: letzte[u.username] ?? null })));
});

authRouter.post('/users', requirePerm('user.create'), async (req, res) => {
  const { username, password, role, email } = req.body ?? {};
  try {
    // E-Mail nur uebernehmen, wenn der Anlegende auch user.email darf.
    const mail = roleHasPerm(req.user?.role, 'user.email') ? email : null;
    const user = await createUser(username, password, role ?? 'friend', mail);
    // Wer hat wen angelegt? Ohne diese Zeile war die Frage nicht beantwortbar.
    audit({
      action: AUDIT_ACTIONS.USER_CREATE,
      user: req.user,
      target: `user:${user.id}`,
      detail: { username: user.username, role: user.role },
      ip: req.ip,
    });
    res.status(201).json(user);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// E-Mail eines Nutzers setzen (Admin). Eigener Pfad, kollidiert nicht mit
// PATCH /users/:id (Rolle). Fuer den eigenen Account gibt es /password
// analog das eigene /email unten - Admin darf jede Adresse, auch die eigene.
authRouter.post('/users/:id/email', requirePerm('user.email'), (req, res) => {
  const raw = req.body?.email;
  const email = raw ? String(raw).trim() : null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Ungültige E-Mail-Adresse' });
  }
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  if (!listUsers().some((u) => u.id === id)) {
    return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  }
  // Adress-Eindeutigkeit: getUserByEmail darf bei einer ANDEREN id nicht treffen.
  if (email) {
    const other = getUserByEmail(email);
    if (other && other.id !== id) {
      return res.status(409).json({ error: 'Diese E-Mail ist bereits einem anderen Nutzer zugeordnet' });
    }
  }
  try {
    setUserEmail(id, email);
    res.json({ ok: true, email });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

authRouter.patch('/users/:id', requirePerm('user.role'), (req, res) => {
  const { role } = req.body ?? {};
  const id = Number(req.params.id);

  // Lockout-Schutz 1: niemand darf die EIGENE Rolle aendern. Sonst kann sich
  // der einzige Superuser selbst degradieren und ist ausgesperrt.
  if (id === req.user.id) {
    return res.status(400).json({
      error: 'Die eigene Rolle kann nicht geändert werden. Bitte einen anderen Superuser darum bitten.',
    });
  }

  // Lockout-Schutz 2: der LETZTE Superuser darf nicht degradiert werden.
  try {
    const current = getRole(id);
    if (current === 'superuser' && role !== 'superuser' && countSuperusers() <= 1) {
      return res.status(400).json({
        error: 'Der letzte Superuser kann nicht herabgestuft werden - sonst wäre die Armory nicht mehr administrierbar.',
      });
    }
    setRole(id, role);
    audit({
      action: AUDIT_ACTIONS.USER_ROLE,
      user: req.user,
      target: `user:${id}`,
      detail: { username: getUserById(id)?.username ?? null, von: current, auf: role },
      ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

authRouter.delete('/users/:id', requirePerm('user.delete'), (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: 'Du kannst dich nicht selbst löschen' });

  // Lockout-Schutz 3: den LETZTEN Superuser nicht loeschen.
  try {
    const current = getRole(id);
    if (current === 'superuser' && countSuperusers() <= 1) {
      return res.status(400).json({
        error: 'Der letzte Superuser kann nicht gelöscht werden - sonst wäre die Armory nicht mehr administrierbar.',
      });
    }
    const geloescht = getUserById(id);
    deleteUser(id);
    audit({
      action: AUDIT_ACTIONS.USER_DELETE,
      user: req.user,
      target: `user:${id}`,
      detail: { username: geloescht?.username ?? null, role: geloescht?.role ?? null },
      ip: req.ip,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- E-Mail des eigenen Kontos pflegen (jeder eingeloggte Nutzer) --------
// Bewusst requireAuth (nicht requirePerm): die eigene Adresse darf jeder
// aendern, sonst kann niemand den Reset fuer sich selbst einrichten.
authRouter.post('/email', requireAuth, (req, res) => {
  const raw = req.body?.email;
  const email = raw ? String(raw).trim() : null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Ungültige E-Mail-Adresse' });
  }
  if (email) {
    const other = getUserByEmail(email);
    if (other && other.id !== req.user.id) {
      return res.status(409).json({ error: 'Diese E-Mail ist bereits einem anderen Nutzer zugeordnet' });
    }
  }
  try {
    setUserEmail(req.user.id, email);
    res.json({ ok: true, email });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Passwort aendern (eigenes) + Admin-Reset -----------------------------

// Eigenes Passwort aendern (jeder eingeloggte Nutzer).
authRouter.post('/password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  try {
    // Eigene Sitzung behalten, alle anderen des Nutzers verwerfen: eine
    // gestohlene Sitzung soll durch den Passwortwechsel hinausfliegen.
    await changeOwnPassword(req.user.id, currentPassword, newPassword, req.cookies?.armory_session);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Admin-Reset: Passwort eines anderen Nutzers setzen (nur Admin).
// Eigene Methode (POST) + eigener Pfad, kollidiert nicht mit PATCH /users/:id.
authRouter.post('/users/:id/password', requirePerm('user.password'), async (req, res) => {
  const { newPassword } = req.body ?? {};
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  const exists = listUsers().some((u) => u.id === id);
  if (!exists) return res.status(404).json({ error: 'Benutzer nicht gefunden' });
  // Rangpruefung (2026-12-24). Vorher hing dieser Weg NUR am Recht
  // user.password - ein admin damit haette das Passwort eines superuser
  // setzen koennen und waere damit an der Rechte-Matrix vorbei. Gleiche
  // Regel wie beim 2FA-Reset: nur gegen niedrigeren Rang.
  const ziel = getUserById(id);
  const meinRang = ROLE_LEVEL[req.user.role] ?? -1;
  const zielRang = ROLE_LEVEL[ziel?.role] ?? 99;
  if (zielRang >= meinRang && req.user.id !== id) {
    return res.status(403).json({ error: 'Nur bei Benutzern mit niedrigerem Rang möglich' });
  }
  try {
    await setUserPassword(id, newPassword);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Setup: ersten Admin anlegen (nur solange kein User existiert!) -------

authRouter.post('/setup', async (req, res) => {
  if (hasUsers()) return res.status(403).json({ error: 'Setup bereits abgeschlossen' });
  const { username, password } = req.body ?? {};
  try {
    const user = await createUser(username, password, 'admin');
    const token = createSession(user.id);
    res.cookie(COOKIE_NAME, token, cookieOptions(req));
    res.status(201).json({ ok: true, user });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Passwort vergessen (public) -------------------------------------------
// Sicherheit: Die Antwort ist IMMER gleich, egal ob die Adresse existiert.
// Sonst koennte jeder per Reset-Formular existierende Accounts ausspaehen.
authRouter.post('/forgot-password', async (req, res) => {
  const email = String(req.body?.email ?? '').trim();
  const GENERIC = { ok: true, message: 'Wenn die Adresse existiert, wurde eine E-Mail verschickt.' };

  if (!email) return res.json(GENERIC);
  try {
    // Nur wenn Versand eingerichtet ist, ueberhaupt versuchen.
    if (!isMailReady()) return res.json(GENERIC);

    const user = getUserByEmail(email);
    if (user) {
      const { token, expiresMinutes } = createAuthToken(user.id, 'reset');
      const base = publicBaseUrl(req);
      const link = `${base}/reset?token=${encodeURIComponent(token)}`;
      await sendPasswordResetMail(email, link, user.username, expiresMinutes);
    }
  } catch (err) {
    // Fehler NICHT nach aussen geben (wuerde Existenz verraten) - nur loggen.
    console.error('[armory] Reset-Mail fehlgeschlagen:', err.message);
  }
  res.json(GENERIC);
});

// --- Passwort-Reset einloesen (public) -------------------------------------
authRouter.post('/reset-password', async (req, res) => {
  const { token, newPassword } = req.body ?? {};
  try {
    await validatePassword(String(newPassword ?? ''));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const hit = consumeAuthToken(String(token ?? ''), 'reset');
  if (!hit) return res.status(400).json({ error: 'Der Link ist ungültig oder abgelaufen.' });
  try {
    await setUserPassword(hit.userId, newPassword);
    pruneAuthTokens();
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Einladung einloesen (public) ------------------------------------------
authRouter.post('/accept-invite', async (req, res) => {
  const { token, newPassword } = req.body ?? {};
  try {
    await validatePassword(String(newPassword ?? ''));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const hit = consumeAuthToken(String(token ?? ''), 'invite');
  if (!hit) return res.status(400).json({ error: 'Die Einladung ist ungültig oder abgelaufen.' });
  try {
    await setUserPassword(hit.userId, newPassword);
    pruneAuthTokens();
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Rechte-Matrix (nur user.role = Superuser-Sache) ----------------------
// Die Matrix steuert ALLE Berechtigungen des Panels. Wer sie aendern darf,
// darf sich damit selbst alles geben - daher nur ueber das Recht user.role
// (Startbelegung: superuser).
authRouter.get('/permissions', requirePerm('user.role'), (req, res) => {
  res.json(getMatrix());
});

authRouter.put('/permissions', requirePerm('user.role'), (req, res) => {
  const body = req.body ?? {};
  const changes = body.changes;
  if (!Array.isArray(changes)) {
    return res.status(400).json({ error: 'changes[] erwartet' });
  }
  const applied = [];
  const errors = [];
  for (const ch of changes) {
    const role = ch?.role;
    const perm = ch?.perm;
    // Audit-Fix 2026-10-30 (D129): vorher `!!ch?.allowed`. Damit wurden auch
    // "false" und "0" (Strings) zu true - wer per API {"allowed":"false"}
    // schickte, um ein Recht zu ENTZIEHEN, vergab es stattdessen.
    // Jetzt: nur echte Booleans. Alles andere ist ein Fehler, kein stiller Wert.
    const allowed = ch?.allowed;
    if (typeof allowed !== 'boolean') {
      errors.push({
        role, perm,
        error: `allowed muss ein Boolean sein (ist: ${JSON.stringify(allowed)})`,
      });
      continue;
    }
    try {
      setPermission(role, perm, allowed);
      applied.push({ role, perm, allowed });
    } catch (err) {
      errors.push({ role, perm, error: err.message });
    }
  }
  // Teilweise Erfolge werden gemeldet, damit die UI genau weiss, was durchkam
  // (z.B. superuser-Zeile wird IMMER abgelehnt).
  res.json({ ok: errors.length === 0, applied, errors, matrix: getMatrix() });
});

// Rollenliste inkl. Level fuer die UI-Anzeige (Namen/Reihenfolge).
authRouter.get('/roles', requirePerm('user.role'), (req, res) => {
  res.json({ roles: ROLES.slice(), permissions: PERMISSIONS.map((p) => p.perm) });
});

// --- Mail-Status (fuer Login-Seite: "Passwort vergessen" nur zeigen, wenn moeglich) ---
authRouter.get('/mail-status', (req, res) => {
  res.json({ ready: isMailReady() });
});

// PRE-RELEASE-AUDIT 2026-10-31: siehe installRoutes.js - Express 4 faengt
// abgelehnte Promises nicht ab. Ohne diesen Aufruf beendet eine werfende
// async-Route den gesamten Prozess.
wrapRouter(authRouter);

export { ROLE_LEVEL };

// --- Notfall-Weg fuer den Superuser: Einmal-Code per E-Mail (2026-12-25) ---
//
// Warum nur Superuser: Ein Admin kann jedes andere Konto zuruecksetzen - nur
// sich selbst nicht, weil die Rangpruefung bei Gleichstand greift. Genau der
// Fall, in dem das Geraet weg ist, hatte also keinen Weg. Die Server-Konsole
// bleibt die letzte Instanz; dieser Weg ist der bequeme, wenn Mail laeuft.
//
// Warum EINMAL und nicht dauerhaft: nach der Anmeldung ueber den Mail-Code
// wird 2FA abgeraeumt und muss neu eingerichtet werden. Sonst waere "Handy
// verloren" ein bequemer Weg, den zweiten Faktor ganz loszuwerden.
authRouter.post('/login/totp/notfall', async (req, res) => {
  const ip = req.ip;
  const gate = checkRate(`totpmail:${ip}`, RATE_MAX_PER_ACCOUNT);
  if (!gate.ok) {
    res.set('Retry-After', String(Math.ceil((gate.retryMs ?? RATE_WINDOW_MS) / 1000)));
    return res.status(429).json({ error: 'Zu viele Versuche, versuche es später wieder' });
  }
  const { challenge } = req.body ?? {};
  const found = peekAuthToken(challenge, 'totp-challenge');
  if (!found) return res.status(401).json({ error: 'Anmeldung abgelaufen, bitte neu anmelden' });
  const user = getUserById(found.userId);
  if (!user) return res.status(401).json({ error: 'Anmeldung abgelaufen, bitte neu anmelden' });

  // Drei Tore, alle gemessen statt angenommen. Ohne SMTP gibt es keinen Weg -
  // das sagen wir KLAR, statt einen Knopf anzubieten, der ins Leere greift.
  if (user.role !== 'superuser') {
    return res.status(403).json({ error: 'Diesen Weg gibt es nur für den Superuser' });
  }
  if (!isMailReady()) {
    return res.status(409).json({ error: 'E-Mail-Versand ist nicht eingerichtet - bitte über die Server-Konsole zurücksetzen' });
  }
  if (!user.email) {
    return res.status(409).json({ error: 'Für dieses Konto ist keine E-Mail-Adresse hinterlegt - bitte über die Server-Konsole zurücksetzen' });
  }

  // Der alte Challenge wird entwertet, damit ein abgefangener Token nach dem
  // Mail-Versand nicht parallel weiterbenutzt werden kann - und durch einen
  // NEUEN ersetzt, den nur der Browser kennt, der den Code angefordert hat.
  // Ohne diesen neuen Token waere der Mail-Weg eine Sackgasse: /login/totp
  // braucht einen challenge, der alte ist weg.
  consumeAuthToken(challenge, 'totp-challenge');
  const neuer = createAuthToken(user.id, 'totp-challenge', 15);
  // Der Code selbst liegt NICHT in der Datenbank - nur sein bcrypt-Hash in
  // einer Datei neben dem 2FA-Schluessel. Wer die DB liest, kann sich damit
  // nicht anmelden; wer die Datei liest, hat ohnehin alle Secrets.
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const token = createAuthToken(user.id, 'totp-mail', 15);
  merkeNotfallCode(user.id, code);

  try {
    await sendZweiFaktorCode(user.email, code, user.username, 15);
  } catch (err) {
    console.error(`[auth] Notfall-Code konnte nicht verschickt werden: ${err.message}`);
    return res.status(502).json({ error: 'Mail konnte nicht verschickt werden - bitte über die Server-Konsole zurücksetzen' });
  }
  console.log(`[auth] 2FA-Notfall-Code verschickt: user=${user.username} ip=${ip}`);
  audit({ action: AUDIT_ACTIONS.LOGIN_OK, user, target: '2fa:notfall-code-angefordert', ip });
  res.json({ ok: true, an: maskiereMail(user.email), expiresMinutes: 15, challenge: neuer.token });
});
