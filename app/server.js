// Game-Armory - Backend Server
// Express + WebSocket. Swords (laufende Server) werden geladen und per systemd gesteuert.
// Alle Server-Aktionen sind login-pflichtig; Rollen: admin / moderator / friend.

import express from 'express';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { join, dirname } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadSwords, getSwords, getSword, setVersionCheck, setInstalledVersion } from './swords.js';
import { audit, AUDIT_ACTIONS, listAudit, listAuditForUser, countAudit, spurenSichtbar } from './auditLog.js';
import { checkSwordVersion } from './versionCheck.js';
import { getNumericSetting } from './settings.js';
import { loadPendingRestarts, getPendingRestart, clearPendingRestart } from './pendingRestart.js';
import { loadRacks, getRack } from './racks.js';
import { serviceAction, serviceStatus, streamLogs, withReadiness,
  controlKind, dockerStatus, dockerAction, dockerImageUpdate,
  dockerReihenfolge, rconBefehl, serverSpieler, telnetSpieler, ts6Spieler, ts6Befehl } from './control.js';
import { authRouter } from './authRoutes.js';
import { installRouter } from './installRoutes.js';
import { arsenalRouter } from './arsenalRoutes.js';
import { adoptRouter } from './adoptroutes.js';
import { pruefeHandshake, registriere, verarbeiteNachricht, leitungWeg } from './arsenalSocket.js';
import { getSessionUser, requireAuth, requirePerm, cleanupExpiredSessions,  cleanupLoginAttempts, getUserById,
} from './auth.js';
import { roleHasPerm } from './permissions.js';
import { cleanupOldUploads } from './uploads.js';
import { detectRights } from './systemRights.js';
import { runSelfUpdateCheck, selfUpdateCheckMinutes } from './selfUpdateCheck.js';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { recordError } from './errorLog.js';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const COOKIE_NAME = 'armory_session';


const app = express();

// Hinter einem Reverse-Proxy: nur der erste Hop ist vertrauenswuerdig.
// Ohne das sieht die App fuer ALLE Clients '127.0.0.1' - der Brute-Force-Schutz
// wuerde dann alle gemeinsam sperren statt den Angreifer. req.ip wird dadurch
// zur echten Client-IP aus X-Forwarded-For.
app.set('trust proxy', 1);

// Sicherheits-Header (2026-10-22). Vorher gab es KEINE: kein nosniff, kein
// X-Frame-Options, kein CSP, kein HSTS. Zusammen mit unescapten Stellen im
// Frontend war das die gefaehrlichste Kombination im Audit.
// CSP bleibt bewusst bei denselben Quellen (self) - die App laedt nichts extern.
// 'unsafe-inline' fuer Styles ist noetig (70 style="-Attribute + ein <style>-Block
// im Panel). Fuer Skripte ist es NICHT noetig und deshalb entfernt (2026-10-23):
// das Panel verdrahtet alle Events per addEventListener (83 Stellen), es gibt
// keine onclick-Attribute, keine javascript:-URLs, kein eval/new Function.
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"], // kein unsafe-inline: app.js ist ausgelagert (2026-10-23)
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  // HSTS nur setzen, wenn wirklich HTTPS anliegt - sonst sperrt man sich bei
  // reinem HTTP-Zugriff (127.0.0.1:3000) selbst aus.
  hsts: { maxAge: 15552000, includeSubDomains: false },
  crossOriginEmbedderPolicy: false, // Video/Canvas im Panel braucht das nicht
}));

// Audit-Fix 2026-10-31 (N5): Limit bewusst setzen statt auf den
// body-parser-Standard (100kb) zu vertrauen. Gemessen:
//   typischer Config-Speichervorgang    147 Bytes
//   30 Felder x 4000 Zeichen (Extrem)  118 KB
// Der Standard reicht also meist, liegt aber im Extremfall knapp darunter -
// eine gekappte Anfrage waere ein 413 mitten im Speichern, ohne dass jemand
// versteht warum. 512kb deckt jeden realistischen Config-Body ab und ist weit
// unter allem, was als Speicher-Druck schadet.
// parameterLimit: max. Anzahl Felder pro Body - schuetzt vor Bodies mit
// zehntausenden winzigen Eintraegen (jedes Feld kostet Parse-Zeit).
app.use(express.json({ limit: '512kb', parameterLimit: 2000 }));
app.use(cookieParser());

// --- Auth ----------------------------------------------------------------

app.use('/api/auth', authRouter);

// --- API: Settings, CurseForge, Install & Update ---------------------------
app.use('/api', installRouter);
app.use('/api', arsenalRouter);
// Karte 28 (2026-11-10): bestehende Dienste uebernehmen. Getrennt von
// installRouter, weil es kein Install ist - es wird nichts heruntergeladen
// und nichts entpackt, nur vorgefunden und geprueft.
app.use('/api', adoptRouter);

// --- API: Swords (lesen: jeder Eingeloggte) ------------------------------

app.get('/api/swords', requireAuth, (req, res) => {
  // playerCount: darf die Karte eine Spielerzahl anzeigen? Server-seitig
  // entschieden (canCountPlayers), damit Anzeige und Route nie widersprechen.
  res.json(getSwords().map((sw) => ({ ...sw, playerCount: canCountPlayers(sw) })));
});

app.get('/api/swords/:id', requireAuth, (req, res) => {
  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });
  res.json(sword);
});

// --- API: Sword-Status & Aktionen ----------------------------------------

app.get('/api/swords/:id/status', requireAuth, async (req, res) => {
  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });
  if (sword.locked) return res.status(403).json({ error: 'Lizenz erforderlich', locked: true });

  // 2026-11-07: control.type wird ausgewertet. Vorher landete bei einem
  // docker-Sword (kein systemd-Service) ein "undefined" beim Helfer, und das
  // Panel zeigte "Ungültiger Service-Name: undefined" statt einer Aussage.
  // systemd bleibt der Standard - alle Bestands-Swords haben kein type-Feld
  // und nehmen exakt denselben Weg wie vorher.
  const kind = controlKind(sword);
  const rack = getRack(sword.rack);
  const readyMarkers = rack?.readyMarkers ?? [];

  let status;
  if (kind === 'docker') {
    // Nur lesen. Start/Stop fuer Docker braucht einen eigenen Helfer
    // (docs/rack-schema.md:179) und ist bewusst noch nicht drin.
    const base = await dockerStatus(sword.control);
    status = await withReadiness(sword, base, readyMarkers);
  } else {
    const service = sword.control?.service;
    if (!service) return res.status(400).json({ error: 'Kein Service im Sword definiert' });

    // Spielbereitschaft: systemd sagt "laeuft", sobald der Prozess da ist -
    // spielbar ist ein 7d2d aber erst ~60 s spaeter. withReadiness verfeinert
    // das zu "starting", solange kein Marker aus rack.readyMarkers im Log steht
    // (Zeitfenster READY_FALLBACK_MS, danach Rueckfall auf "running").
    // Marker fehlt im Rack -> unveraendert durchreichen.
    const baseStatus = await serviceStatus(service);
    status = await withReadiness(sword, baseStatus, readyMarkers);
  }

  // Merker "Neustart ausstehend": Wenn der Server gestoppt ist, ist der
  // ausstehende Neustart erledigt/gegenstandslos (der naechste Start nimmt die
  // neuen Werte ohnehin mit) - auch wenn er extern, ohne Panel-Klick, gestoppt
  // wurde. So klebt der Hinweis nie. Laeuft er noch, wird das Flag mitgeliefert.
  let pendingRestart = await getPendingRestart(sword.id);
  if (pendingRestart && status.running !== true) {
    await clearPendingRestart(sword.id);
    pendingRestart = null;
  }

  res.json({ sword: sword.id, ...status, pendingRestart: pendingRestart ?? null });
});

// Admin-/Setup-Token nachtraeglich anzeigen (2026-12-14).
//
// WARUM ES DIESE ROUTE GIBT: Der Installer gibt den Token EINMAL im
// Installationsergebnis zurueck (installer.js: adminKey). Wer den Dialog
// schliesst, kommt nie wieder heran - genau der Fall beim Vaultwarden-Rack,
// das von Hand angelegt wurde.
//
// WARUM POST UND NICHT GET: Der Wert steht dann nicht in der URL, also nicht
// im Access-Log, nicht in der Browser-Historie und nicht im Referer.
//
// WARUM UEBER DEN HELFER: /opt/vault/.env gehoert root und ist 600. Der
// Panel-Prozess laeuft als armory und kaeme nicht heran. Der Helfer liest sie
// mit FEST verdrahtetem Pfad (siehe read-admin-token in tools/armory-install-helper).
//
// WAS HIER NICHT PASSIERT: Der Wert wird nicht geloggt, nicht in die Audit-Spur
// geschrieben und nicht in eine Antwortkopie gesteckt, die im Fehlerfall
// mitgeschickt wird. Nur der Erfolgsfall gibt ihn heraus.
app.post('/api/swords/:id/admin-key', requireAuth, async (req, res) => {
  if (!roleHasPerm(req.user.role, 'sword.adminkey.read')) {
    return res.status(403).json({ error: 'Keine Berechtigung fuer Admin-Token' });
  }

  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });

  const ergebnis = await new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    const child = spawn('sudo', ['-n', '/usr/local/bin/armory-install-helper',
      'read-admin-token', String(sword.id)]);
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('error', (err) => resolvePromise({ ok: false, stderr: err.message }));
    child.on('close', (code) => resolvePromise({ ok: code === 0, stdout, stderr, code }));
    child.stdin.end();
  });

  if (!ergebnis.ok) {
    // stderr nennt den Grund ohne Wert ("Kein ADMIN_TOKEN gesetzt",
    // "Fuer diese Instanz ist kein Token hinterlegt"). Der Wert selbst taucht
    // hier nie auf - der Helfer schreibt ihn nur auf stdout, und stdout wird
    // im Fehlerfall verworfen.
    return res.status(404).json({
      error: ergebnis.stderr.trim() || 'Kein Admin-Token hinterlegt',
    });
  }

  const token = String(ergebnis.stdout || '').trim();
  if (!token) return res.status(404).json({ error: 'Kein Admin-Token hinterlegt' });

  res.json({ sword: sword.id, token, art: 'admin_token' });
});

// Start/Stop/Restart: ueber die Rechte-Matrix (pro Aktion steuerbar).
//   start    -> sword.control.start
//   stop     -> sword.control.stop
//   restart  -> sword.control.restart
// Startbelegung: friend hat nur start, moderator/admins haben alle drei
// -> Verhalten identisch zu vorher (start ab Level 1, stop/restart ab Level 2).
//
// Steuerart (2026-11-07): control.type wird hier ausgewertet, genau wie schon
// bei /status. Ein docker-Sword hat keinen systemd-Service, und der Docker-
// Helfer (armory-docker-ctl) kennt bewusst nur status|ps|logs. Start/Stop/
// Restart für Docker ist NICHT freigegeben - das ist eine 400 mit klarer
// Meldung, kein Versuch und keine erfundene Einheit.
// Rechte und Rollen bleiben unveraendert: die Permission-Pruefung steht
// weiterhin VOR allem anderen.
const ACTION_PERM = {
  start: 'sword.control.start',
  stop: 'sword.control.stop',
  restart: 'sword.control.restart',
};
app.post('/api/swords/:id/:action(start|stop|restart)', requireAuth, async (req, res) => {
  if (!roleHasPerm(req.user.role, ACTION_PERM[req.params.action])) {
    return res.status(403).json({ error: 'Keine Berechtigung' });
  }

  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });
  if (sword.locked) return res.status(403).json({ error: 'Lizenz erforderlich', locked: true });

    // Docker: eigener Weg, VOR der Service-Pruefung. Ein Docker-Stack hat
    // keinen systemd-Service - die Meldung "Kein Service definiert" waere hier
    // die falsche Aussage (er hat einen Stack, nur keinen Dienst).
    //
    // Seit 2026-11-07 laeuft das ueber dockerAction und den engen Helfer
    // (start|stop|restart fuer Dienste aus der Whitelist). Vorher war es eine
    // 400-Sperre - der Klick lief ins Leere.
    if (controlKind(sword) === 'docker') {
      const dienste = Array.isArray(sword.control?.services) && sword.control.services.length
        ? sword.control.services
        : [];
      if (!dienste.length) {
        return res.status(400).json({
          error: 'Kein Dienst im Docker-Stack definiert (Feld services fehlt)',
          kind: 'docker',
        });
      }
      // Mehrere Dienste: jeden EINZELN, nacheinander, jeder mit eigener
      // Antwort. Ein Fehler bricht nicht ab - nc-redis soll starten, auch
      // wenn nc-db schon laeuft.
      // Reihenfolge: beim Start Abhaengigkeiten zuerst. Ohne das lief nc-app
      // vor nc-db hoch und Nextcloud antwortete ~20s mit HTTP 500
      // ("Connection refused" zur Datenbank) - live erwischt 2026-11-07.
      const ergebnisse = [];
      for (const dienst of dockerReihenfolge(dienste, req.params.action)) {
        ergebnisse.push(await dockerAction(sword.control, dienst, req.params.action));
      }
      const alleOk = ergebnisse.every((e) => e.ok);
      if (alleOk) await clearPendingRestart(sword.id);
      return res.status(alleOk ? 200 : 500).json({
        ok: alleOk, kind: 'docker', action: req.params.action,
        services: ergebnisse,
        error: alleOk ? undefined : ergebnisse.find((e) => !e.ok)?.error,
      });
    }

  const service = sword.control?.service;
  if (!service) return res.status(400).json({ error: 'Kein Service im Sword definiert' });

  // serviceAction liefert seit 2026-11-07 bei einem fehlenden/ungültigen
  // Service ein { ok:false, error } statt zu werfen. Das try/catch bleibt als
  // Sicherheitsnetz: eine Route darf nie wegen einer unbehandelten Ausnahme
  // eine 500/abgebrochene Verbindung liefern (ein Wurf fuer eine unerlaubte
  // Aktion ist weiterhin moeglich, siehe control.js).
  let result;
  try {
    result = await serviceAction(service, req.params.action);
  } catch (err) {
    result = { ok: false, action: req.params.action, service,
      error: err.message || 'Unbekannter Fehler bei der Steuerung' };
  }

  // Jeder Start/Stop/Restart erledigt einen ausstehenden Neustart:
  //   start/restart -> die neuen Werte sind jetzt aktiv.
  //   stop          -> der naechste Start nimmt sie ohnehin mit.
  if (result.ok) await clearPendingRestart(sword.id);

  res.status(result.ok ? 200 : 500).json(result);
});

// Image-Update fuer Docker-Stacks (2026-11-26).
//
// Zwei Routen statt einer mit Aktion im Body: `check` ist ein reines Lesen,
// `apply` wechselt den Code unter laufenden Daten. Getrennte Routen macht im
// Log und in der Berechtigungspruefung sichtbar, was gemeint ist - und ein
// Panel-Fehler, der versehentlich POSTet, kann nicht "aus Versehen applyen",
// weil die URL das Wort apply enthalten muss.
//
// Berechtigung: UPDATE_PERM entspricht dem restart-Recht. Wer einen Dienst
// neu starten darf, darf auch dessen Image wechseln - beides nimmt den Dienst
// fuer ~1 Minute weg. Eine eigene, strengere Stufe waere hier Theater.
app.get('/api/swords/:id/docker-update', requireAuth, async (req, res) => {
  if (!roleHasPerm(req.user.role, ACTION_PERM.restart)) {
    return res.status(403).json({ error: 'Keine Berechtigung' });
  }
  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });
  if (controlKind(sword) !== 'docker') {
    return res.status(400).json({ error: 'Kein Docker-Stack' });
  }
  const dienste = Array.isArray(sword.control?.services) ? sword.control.services : [];
  const dienst = typeof req.query.dienst === 'string' ? req.query.dienst : dienste[0];
  if (!dienst) {
    return res.status(400).json({ error: 'Kein Dienst im Docker-Stack definiert (Feld services fehlt)' });
  }
  const result = await dockerImageUpdate(sword.control, dienst, 'check');
  return res.status(result.ok ? 200 : 500).json(result);
});

app.post('/api/swords/:id/docker-update', requireAuth, async (req, res) => {
  if (!roleHasPerm(req.user.role, ACTION_PERM.restart)) {
    return res.status(403).json({ error: 'Keine Berechtigung' });
  }
  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });
  if (controlKind(sword) !== 'docker') {
    return res.status(400).json({ error: 'Kein Docker-Stack' });
  }
  const dienste = Array.isArray(sword.control?.services) ? sword.control.services : [];
  const dienst = typeof req.body?.dienst === 'string' ? req.body.dienst : dienste[0];
  const tag = req.body?.tag;
  if (!dienst) {
    return res.status(400).json({ error: 'Kein Dienst im Docker-Stack definiert (Feld services fehlt)' });
  }
  // Ein zweiter Klick waehrend eines laufenden Updates muesste den halben
  // Zustand ueberschreiben - der Helfer wuerde beim zweiten `apply` ein
  // bereits gezogenes Image neu erstellen. Deshalb eine Sperre pro Sword,
  // die erst nach Abschluss wieder frei ist.
  if (laeufendeDockerUpdates.has(sword.id)) {
    return res.status(409).json({ error: 'Für dieses Sword läuft bereits ein Image-Update' });
  }
  laeufendeDockerUpdates.add(sword.id);
  try {
    const result = await dockerImageUpdate(sword.control, dienst, 'apply', tag);

    // Nachziehen, was jetzt laeuft (2026-11-26).
    //
    // Live-Fall: das Image-Update auf 35.0.3 lief durch, der Container war
    // gesund - aber die Sword-Kachel blieb GELB, weil hier nichts
    // zurueckgeschrieben wurde. `installedVersion` stand weiter auf 35.0.2,
    // und die Versions-Gegenprobe verglich 35.0.2 gegen den neuesten Tag 35.0.3
    // -> "outdated". Die Anzeige war also ehrlich, nur aus dem falschen Grund:
    // die Datei wusste nichts vom Erfolg.
    //
    // Nur bei Erfolg, und nur die nackte Version ("35.0.3", nicht "35.0.3-apache"):
    // verglichen wird gegen den Tag-Stamm, ein Suffix im Feld wuerde den
    // Vergleich beim naechsten Lauf wieder kippen.
    if (result.ok) {
      const gelaufen = result.info?.latestVersion ?? String(tag ?? '').split('-')[0];
      if (gelaufen) {
        try {
          await setInstalledVersion(sword.id, { version: gelaufen, source: 'docker', by: req.user?.username ?? null });
          // Der Zustand ist damit belegt aktuell - nicht neu raten.
          await setVersionCheck(sword.id, { state: 'current', available: tag ?? null });
        } catch (err) {
          // Das Update ist gelungen; ein Schreibfehler in der Sword-Datei darf
          // daraus keinen Fehlschlag machen. Aber er muss sichtbar sein.
          console.warn(`[armory] Docker-Update ${sword.id}: Version nicht nachgetragen: ${err.message}`);
        }
      }
    }
    // Jedes Image-Update wird gespurt. Das ist die Aktion, die einen Dienst
    // kurz anhaelt - wer sie ausgeloest hat, muss nachlesbar sein.
    audit({
      action: AUDIT_ACTIONS.DOCKER_UPDATE,
      result: result.ok ? 'ok' : 'fail',
      user: req.user ?? null,
      target: `sword:${sword.id}`,
      detail: { dienst, tag: tag ?? null, info: result.info ?? null, fehler: result.error ?? null },
      ip: req.ip,
    });
    return res.status(result.ok ? 200 : 500).json(result);
  } finally {
    laeufendeDockerUpdates.delete(sword.id);
  }
});

// Verlauf eines Kontos (2026-11-26). Steht VOR der allgemeinen /api/audit-Route,
// sonst schluckt der Parameter ':id' nicht - hier ist der Pfad ohnehin
// eindeutig, aber die Reihenfolge bleibt so lesbar.
//
// Dieselbe Rechtepruefung wie die allgemeine Spur: der Verlauf enthaelt
// IP-Adressen und wer wann was geaendert hat.
app.get('/api/auth/users/:id/audit', requirePerm('audit.read'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Ungültige Nutzer-ID' });
    const u = getUserById(id);
    // Gelöschte Konten gibt es nicht mehr - dann nach dem Namen suchen, der
    // in der Spur steht. Das ist der Fall, der zaehlt: "wer war das?"
    const username = u?.username ?? (typeof req.query.username === 'string' ? req.query.username : null);
    if (!username && !u) return res.status(404).json({ error: 'Nutzer nicht gefunden' });
    const gelesen = listAuditForUser(username, id, { limit: req.query.limit });
    res.json({ rows: spurenSichtbar(gelesen, { voll: req.user?.role === 'superuser' }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Audit-Spur lesen (2026-11-26). Nur lesend, eigene Tabelle, eigenes Recht.
//
// Warum ein eigenes Recht und nicht nur 'settings.read': die Spur enthaelt
// Benutzernamen und IP-Adressen. Wer Fehler lesen darf, muss nicht zwingend
// sehen, wer sich wann eingeloggt hat.
app.get('/api/audit', requirePerm('audit.read'), async (req, res) => {
  try {
    const limit = Number(req.query.limit ?? 100);
    const gelesen = listAudit({
      limit,
      action: req.query.action ? String(req.query.action) : null,
      username: req.query.username ? String(req.query.username) : null,
    });
    // Voll sieht nur der superuser (FIXED_ROLE, immer alle Rechte). Wer das
    // Recht bekommen hat, sieht DASS etwas geschah - nicht die IP und nicht
    // die Passwort-Zeilen im Detail.
    const rows = spurenSichtbar(gelesen, { voll: req.user?.role === 'superuser' });
    res.json({ total: countAudit(), rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Laufende Image-Updates je Sword (siehe POST /api/swords/:id/docker-update).
// Ein Update dauert ~1-2 Minuten; ein zweiter Klick in dieser Zeit wuerde den
// Zwischenstand ueberschreiben. Bewusst im Prozess und nicht in der DB: nach
// einem Panel-Neustart gibt es kein laufendes Update mehr, das zu sperren waere.
const laeufendeDockerUpdates = new Set();

// --- WebSocket: Live-Logs (login-pflichtig) -------------------------------

const server = createServer(app);

// Zwei WebSocket-Pfade an EINEM HTTP-Server: Live-Logs und Arsenal-Leitungen.
// WICHTIG (2026-11-09): mit `new WebSocketServer({ server, path })` zweimal
// geht es NICHT - der erste Server nimmt jeden Upgrade-Request an, der zweite
// antwortet nie (live gemessen: /ws/logs 101, /ws/arsenal 400). Deshalb hier
// noServer plus ein Verteiler nach Pfad. Ein unbekannter Pfad wird verworfen,
// nicht an den ersten Handler durchgereicht.
const wss = new WebSocketServer({ noServer: true });          // /ws/logs
const wssArsenal = new WebSocketServer({ noServer: true });   // /ws/arsenal

server.on('upgrade', (req, socket, head) => {
  let pfad = '';
  try {
    pfad = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  const ziel = pfad === '/ws/logs' ? wss
    : pfad === '/ws/arsenal' ? wssArsenal
      : null;
  if (!ziel) { socket.destroy(); return; }
  ziel.handleUpgrade(req, socket, head, (ws) => ziel.emit('connection', ws, req));
});

// POST /api/swords/:id/console  { befehl: "op Notch" }   (seit 2026-11-11)
//
// Schreibt genau EINEN Konsolen-Befehl in den Server und gibt die Antwort
// zurueck. Die Pruefung (Zeichen, Sperrliste, Laenge, Passwort) liegt im
// Helfer armory-rcon-ctl - siehe rconBefehl() in control.js.
//
// Recht: sword.console.write (admin + superuser, NICHT friend/moderator).
// Ein Konsolen-Befehl kann Spieler aussperren (ban) oder Rechte vergeben (op).
app.post('/api/swords/:id/console', requireAuth, async (req, res) => {
  if (!roleHasPerm(req.user.role, 'sword.console.write')) {
    return res.status(403).json({ error: 'Keine Berechtigung fuer Konsolen-Befehle' });
  }

  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });
  if (sword.locked) return res.status(403).json({ error: 'Lizenz erforderlich', locked: true });

  // Zwei Wege in den Server: RCON (Minecraft) oder ServerQuery (TeamSpeak 6).
  // TeamSpeak kennt kein RCON - dort laeuft die Konsole ueber ServerQuery.
  const viaRcon = Boolean(sword.rcon);
  const viaQuery = Boolean(sword.query);
  if (!viaRcon && !viaQuery) {
    return res.status(400).json({
      error: 'Dieser Server hat weder rcon- noch query-Konfiguration im Sword',
    });
  }

  const befehl = typeof req.body?.befehl === 'string' ? req.body.befehl : '';
  if (!befehl.trim()) {
    return res.status(400).json({ error: 'Kein Befehl übergeben' });
  }

  const ergebnis = viaRcon
    ? await rconBefehl(sword.id ?? req.params.id, befehl)
    : await ts6Befehl(sword.id ?? req.params.id, befehl);

  if (!ergebnis.ok) {
    // 403 fuer die Sperrliste (Recht/Policy), 400 fuer ungueltige Eingabe,
    // 502 wenn der Server nicht antwortet. So sieht das Frontend, ob es
    // den Befehl aendern soll oder ob der Server das Problem ist.
    let status = 400;
    if (ergebnis.code === 5) status = 403;
    else if (/nicht erreichbar|RCON|ServerQuery/i.test(ergebnis.error ?? '')) status = 502;
    return res.status(status).json({ error: ergebnis.error });
  }

  return res.json({ ok: true, antwort: ergebnis.antwort ?? '' });
});

// Hat das Spielverzeichnis eine serverconfig.xml? Nur dann ist es 7d2d.
// Bewusst mit existSync statt Ausnahme: fehlendes Recht oder fehlende Datei
// sind hier dasselbe Ergebnis - "kein 7d2d".
function hasServerConfig(workingDir) {
  try {
    return existsSync(join(String(workingDir), 'serverconfig.xml'));
  } catch {
    return false;
  }
}

// Kann fuer dieses Sword die Spielerzahl abgefragt werden?
//
// Diese Frage muss EINMAL beantwortet werden, nicht zweimal verschieden.
// Vorher entschied das Frontend nach "hat ein workingDir" - das trifft aber
// auch auf TeamSpeak und Nextcloud zu, also erschien dort eine Zahl, die
// Route antwortete 400 und die Karte zeigte "—". Ein Strich ohne Bedeutung.
//
// Deshalb: der Server sagt es, das Frontend glaubt ihm.
//   mit rcon              -> ja  (Minecraft, "list")
//   mit serverconfig.xml  -> ja  (7d2d, "lp" ueber Telnet)
//   sonst                 -> nein (gar keine Zeile auf der Karte)
function canCountPlayers(sword) {
  if (sword?.rcon) return true;
  // TeamSpeak 6: eigenes Abfrage (ServerQuery "clientlist"), kein RCON und
  // keine serverconfig.xml. Die query-Sektion im Sword IST der Beleg, dass
  // dieser Server zaehlbar ist.
  if (sword?.query) return true;
  const wd = sword?.control?.workingDir;
  return Boolean(wd) && hasServerConfig(wd);
}

// GET /api/swords/:id/players   (seit 2026-11-11)
//
// Spielerzahl eines Servers. Drei Wege, je nach Spiel:
//   rcon im Sword    -> Minecraft, Befehl "list"
//   query im Sword   -> TeamSpeak 6, "clientlist" (client_type=0)
//   workingDir+config -> 7 Days to Die, Befehl "lp" ueber Telnet
//   keins davon      -> 400 mit klarer Meldung
//
// Die Befehle stehen im jeweiligen Helfer fest, es kommt KEINE Nutzereingabe
// durch - reiner Lesezugriff. Siehe serverSpieler()/telnetSpieler() in
// control.js.
//
// Recht: sword.console.read (ab friend) - wer die Live-Konsole sehen darf,
// darf auch wissen, wieviele Spieler da sind. Kein Schreibrecht noetig.
//
// Antwort:
//   { ok: true, online: ["Notch"], count: 1, max: 20, raw: "...", via: "rcon" }
//   { ok: false, error: "Server nicht erreichbar (RCON) – läuft er?", ... }
//
// Wichtig: 0 Spieler und "weiss ich nicht" muessen unterscheidbar bleiben.
// count ist bei unlesbarer Antwort null, nicht 0.
app.get('/api/swords/:id/players', requireAuth, async (req, res) => {
  if (!roleHasPerm(req.user.role, 'sword.console.read')) {
    return res.status(403).json({ error: 'Keine Berechtigung fuer die Konsole' });
  }

  const sword = getSword(req.params.id);
  if (!sword) return res.status(404).json({ error: 'Sword nicht gefunden' });
  if (sword.locked) return res.status(403).json({ error: 'Lizenz erforderlich', locked: true });

  const id = sword.id ?? req.params.id;
  let ergebnis;
  let via;
  if (sword.rcon) {
    ergebnis = await serverSpieler(id);
    via = 'rcon';
  } else if (sword.query) {
    // TeamSpeak 6: "clientlist" ueber den ServerQuery-Helfer, Filter
    // client_type=0 (sonst zaehlt sich der Query-Client selbst mit).
    // Kein max bei TS6 - die Karte zeigt dann die reine Zahl.
    ergebnis = await ts6Spieler(id);
    via = 'query';
  } else if (canCountPlayers(sword)) {
    // Kein RCON, aber ein Spielverzeichnis MIT serverconfig.xml: 7d2d-Fall.
    // Der Helfer prueft selbst, ob Telnet an ist und ob der Port auf
    // Loopback lauscht - ist das nicht so, kommt eine klare Meldung (exit 4).
    //
    // Die Config-Pruefung hier ist noetig, weil JEDE systemd-Sword ein
    // workingDir hat (auch TeamSpeak). Ohne sie liefe TS in den Telnet-
    // Helfer und meldete "serverconfig.xml nicht lesbar" - eine Meldung,
    // die nach einem kaputten 7d2d klingt, statt nach "hier gibt es nichts
    // zu zaehlen".
    ergebnis = await telnetSpieler(id);
    via = 'telnet';
  } else {
    return res.status(400).json({
      error: 'Für diesen Server gibt es keine Abfrage der Spielerzahl',
    });
  }

  if (!ergebnis.ok) {
    let status = 400;
    if (/nicht erreichbar|RCON|Telnet/i.test(ergebnis.error ?? '')) status = 502;
    return res.status(status).json({ error: ergebnis.error });
  }

  return res.json({
    ok: true,
    online: ergebnis.online,
    count: ergebnis.count,
    max: ergebnis.max,
    raw: ergebnis.raw,
    via,
  });
});

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k] = decodeURIComponent(v.join('='));
  }
  return out;
}

wss.on('connection', (ws, req) => {
  const cookies = parseCookies(req.headers.cookie);
  const user = getSessionUser(cookies[COOKIE_NAME]);
  if (!user) {
    ws.send('[armory] Nicht eingeloggt.\n');
    ws.close();
    return;
  }
  // Live-Konsole: ueber die Rechte-Matrix steuerbar (nicht mehr hart ab Level 1).
  // Startbelegung vergibt sword.console.read an friend+ -> Verhalten wie bisher.
  if (!roleHasPerm(user.role, 'sword.console.read')) {
    ws.send('[armory] Keine Berechtigung\n');
    ws.close();
    return;
  }

  const url = new URL(req.url, 'http://localhost');
  const swordId = url.searchParams.get('sword');
  const sword = swordId ? getSword(swordId) : null;

  if (!sword) { ws.send('[armory] Sword nicht gefunden\n'); ws.close(); return; }
  if (sword.locked) { ws.send('[armory] Lizenz erforderlich\n'); ws.close(); return; }

  // Gate vor streamLogs (Bugfix 2026-11-07): Hier stand `if (!service)`, also
  // eine harte Bedingung auf control.service. Ein Docker-Sword hat keinen
  // systemd-Service - der Log-Knopf war fuer NC tot, OBWOHL streamLogs den
  // Typ 'docker' inzwischen kennt. Die Sperre lag eine Ebene darueber.
  const kind = controlKind(sword);
  if (kind === 'docker') {
    if (!sword.logs?.service) {
      ws.send('[armory] Kein Docker-Dienst fuer Logs definiert\n');
      ws.close();
      return;
    }
  } else {
    const service = sword.control?.service;
    if (!service) { ws.send('[armory] Kein Service definiert\n'); ws.close(); return; }
  }

  let logProcess;
  try {
    logProcess = streamLogs(sword, (data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    });
  } catch (err) {
    ws.send(`[armory] Log-Stream Fehler: ${err.message}\n`);
    return;
  }

  ws.on('close', () => { if (logProcess) logProcess.kill('SIGTERM'); });
});

// --- Arsenal-Leitungen ----------------------------------------------------
// Die Armory hoert zu; das ARSENAL waehlt den Kontakt. Deshalb muss am
// Arsenal kein Port offen sein. Identitaet ist der Arsenal-Schluessel im
// Header, NICHT die IP - die ist im selben Netz faelschbar.
//
// Der Pfad liegt bewusst neben /ws/logs und nicht darunter: die beiden haben
// nichts miteinander zu tun, und wer Logs lesen darf, darf noch lange kein
// Arsenal steuern.
wssArsenal.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const handshake = pruefeHandshake({
    id: url.searchParams.get('id'),
    key: req.headers['x-arsenal-key'] ?? '',
  });

  if (!handshake.ok) {
    // Gleiche Antwort fuer "gibt es nicht" und "falscher Schluessel".
    ws.close(4401, 'unauthorized');
    return;
  }

  const arsenalId = handshake.arsenal.id;
  registriere(arsenalId, ws);

  ws.on('message', (data) => {
    verarbeiteNachricht(arsenalId, data);
  });

  ws.on('close', () => {
    leitungWeg(arsenalId);
  });

  ws.on('error', () => {
    // Ein Fehler auf der Leitung darf den Panel-Prozess nicht mitreissen.
    leitungWeg(arsenalId);
  });
});

// --- Seiten ----------------------------------------------------------------
// Login-Seite öffentlich (enthält ggf. Setup), App nur mit gültiger Session.
app.get('/login', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(join(__dirname, '..', 'public', 'login.html'));
});
// Reset-/Einladungs-Seite: oeffentlich, weil der Nutzer per Link aus der Mail
// kommt und dort sein neues Passwort setzt.
app.get('/reset', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(join(__dirname, '..', 'public', 'reset.html'));
});
app.get(['/', '/app'], (req, res) => {
  if (!getSessionUser(req.cookies?.[COOKIE_NAME])) return res.redirect('/login');
  // Wie /app.html: HTML nie hart cachen, sonst sieht man nach einem Deploy
  // noch die alte UI (sendFile durchlaeuft NICHT express.static/setHeaders).
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(join(__dirname, '..', 'public', 'app.html'));
});

// Statische Assets (CSS/JS/...); HTML-Dateien werden nur über die Routen oben ausgeliefert.
// Cache: Der Kern (app.html, app.js, CSS) darf NICHT im Browser haengen bleiben,
// sonst sieht man nach einem Deploy noch das alte HTML. Statische Assets ohne
// Cache-Validierung ausliefern; der ETag von express.static reicht fuer 304er.
app.use(express.static(join(__dirname, '..', 'public'), {
  index: false,
  extensions: [],
  etag: true,
  lastModified: true,
  setHeaders(res, filePath) {
      // HTML UND app.js nie hart cachen: nach einem Deploy soll sofort die
      // neue UI kommen, nicht das alte Skript zum neuen HTML.
      if (/\.(html|js)$/.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }
    },
}));

// --- Zentrale Fehlerbehandlung (M2, Audit 2026-10-22) ----------------------
// Warum das noetig ist, mit einem Beleg von heute (2026-10-31): serviceStatus
// fragte die Helfer-Aktion "state" ab, die es nicht gab. Der Fehler landete in
// einem lokalen catch und wurde zu "inactive/running=false" - das Panel zeigte
// alle Server als gestoppt, obwohl sie liefen. Niemand hat es gesehen, weil es
// keinen Ort gab, an dem ein Fehler sichtbar wird.
//
// Diese vier Stuecke sind die letzte Instanz im Middleware-Stapel. Reihenfolge
// ist wichtig: Express erkennt einen Error-Handler NUR an der Signatur
// (err, req, res, next) mit VIER Parametern. Ein Handler mit drei Parametern
// gilt als normale Middleware und wird nie aufgerufen.
//
// 1) API-404: ein unbekannter /api/-Pfad liefert JSON, nicht die HTML-App.
//    Ohne das faellt eine vertippte Route in den static-Handler und liefert
//    die index.html mit Status 200 - ein Client wartet dann auf JSON, das nie
//    kommt, statt einen klaren 404 zu bekommen.
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Unbekannter API-Pfad' });
});

// 2) Fehler aus async-Routen. Express 5 faengt abgelehnte Promises selbst und
//    ruft diesen Handler; in Express 4 waere es ein unbehandelter Reject.
//    Beide Faelle landen hier.
//    Nach aussen NIE err.message zeigen (kann Pfade, SQL oder Interna
//    enthalten). Volle Information ins Log.
app.use((err, req, res, next) => {
  // Bereits gesendete Antwort: Express verlangt, dass man dann an next()
  // uebergibt, sonst bleiben Sockets haengen.
  if (res.headersSent) return next(err);

  const id = Math.random().toString(36).slice(2, 10);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;

  // Persistieren (Fehlertabelle, M2). recordError gibt IMMER eine Kennung
  // zurueck - auch wenn das Speichern selbst scheitert (dann landet der
  // Speicherfehler auf stderr und der Client bekommt trotzdem seine Kennung,
  // statt einen zweiten Fehler zu sehen).
  const persistedId = recordError(err, req, { status, id });
  console.error(`[armory] Fehler ${persistedId}: ${req.method} ${req.originalUrl} -> ${status}: ${err.message}`);
  if (status >= 500 && err.stack) console.error(err.stack);

  // Nur Meldungen, die unser eigener Code bewusst gesetzt hat, gehen nach
  // aussen.
  //
  // Hier stand zuerst `err.expose === true` - das war FALSCH und im Test
  // aufgefallen (2026-10-31): body-parser setzt `expose: true` selbst, weil
  // Express die Meldung im Standard-Handler genau deshalb durchreicht. Bei
  // kaputtem JSON kam deshalb
  //   "Expected property name or '}' in JSON at position 1 (line 1 column 2)"
  // beim Client an - Parser-Interna statt einer lesbaren Meldung.
  // `expose` bedeutet in Fremdbibliotheken "darf nach HTTP-Spec gezeigt
  // werden", nicht "ist ein Satz fuer Menschen". Beides ist nicht dasselbe.
  //
  // Deshalb ein EIGENER Marker `userMessage`, ausschliesslich von unseren
  // Fehlerklassen gesetzt (ConfigEditorError, CurseForgeError, InstallerError,
  // PackError, RackError, SelfUpdateError).
  const exposed = err.userMessage === true && typeof err.message === 'string' && err.message;
  const message = exposed
    ? err.message
    : (status < 500
        ? 'Die Anfrage konnte nicht verarbeitet werden.'
        : `Interner Fehler (Kennung ${id})`);

  res.status(status).json({ error: message, id: persistedId });
});

// --- Prozess-Schutz (PRE-RELEASE-AUDIT 2026-10-31) --------------------------
// Letzte Absicherung, NICHT die eigentliche Loesung. Die eigentliche Loesung
// ist wrapRouter() in app/routeWrap.js - damit kommt jeder Fehler im
// Error-Handler an und der Client bekommt seine Kennung.
//
// Diese beiden Handler decken nur ab, was durch die Maschen faellt:
//   - ein Reject ausserhalb von Routen (Timer, Streams, Hintergrund-Jobs)
//   - ein synchroner Wurf in einem Callback, der nicht in einem try steht
// Belegt ist: express 4.22.3 faengt abgelehnte Promises nicht ab; ohne diese
// Handler beendet der erste solche Fall den ganzen Prozess.
//
// Bewusst KEIN Beenden: ein Panel, das eine kaputte Anfrage ueberlebt und
// weiterlaeuft, ist besser als eines, das fuer alle Nutzer verschwindet.
// Dauerhaft kaputte Zustaende (z.B. voller Speicher) beenden sich ohnehin
// selbst - dann greift systemd mit Restart.
process.on('unhandledRejection', (reason, promise) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : '';
  console.error(`[armory] UNBEHANDELTE ABLEHNUNG (Prozess läuft weiter): ${msg}`);
  if (stack) console.error(stack);
  // In die Fehlertabelle, damit es nach dem Neustart nicht verschwunden ist.
  try {
    recordError(reason instanceof Error ? reason : new Error(msg), null, {
      status: 500,
      id: null,
    });
  } catch { /* Fehlertabelle darf hier nicht selbst zum Problem werden */ }
});

process.on('uncaughtException', (err) => {
  // Ein synchroner Wurf ohne catch: schwerwiegender, aber ein Panel, das
  // deswegen alle Nutzer aussperrt, hilft niemandem. Protokollieren und
  // weiterlaufen; der betroffene Request ist ohnehin verloren.
  console.error(`[armory] UNBEHANDELTE AUSNAHME (Prozess läuft weiter): ${err?.message ?? err}`);
  if (err?.stack) console.error(err.stack);
  try {
    recordError(err instanceof Error ? err : new Error(String(err)), null, { status: 500, id: null });
  } catch { /* s.o. */ }
});

// --- Start -----------------------------------------------------------------

// Test-Hook (2026-11-07): Mit ARMORY_TEST_APP=1 wird NICHT gelauscht - der
// Aufrufer (tests/actionSafety.test.mjs) haengt einen eigenen HTTP-Server an
// die exportierte App und laesst ihn auf Port 0 (frei) lauschen. Ohne die
// Variable ist der Startweg Zeichen fuer Zeichen derselbe.
// Grund: der Aktion-Pfad muss gegen den ECHTEN Express-Handler pruefbar sein,
// nicht gegen eine Nachbildung - und das ohne den laufenden Panel-Prozess
// anzufassen oder ihm seine Datenbank wegzunehmen.
const OHNE_START = process.env.ARMORY_TEST_APP === '1';

// Die App wird immer exportiert - ein `export` aendert am Verhalten nichts,
// und so ist kein zweiter Schalter noetig, der mit dem ersten auseinander-
// laufen koennte. Genutzt wird er nur vom Test.
export { app };

(async () => {
  // Racks ZUERST laden: die Sword-Anreicherung (game, eula) liest aus dem
  // Rack-Cache (getRack). Waeren die Racks noch leer, fiele eula auf 'none'
  // zurueck und der EULA-Button verschwaende selbst bei Minecraft.
  const { racks, errors: rackErrors } = await loadRacks();
  console.log(`[armory] ${racks.length} Rack(s) geladen.`);
  if (rackErrors.length) console.warn(`[armory] ${rackErrors.length} Rack-Fehler:`, rackErrors);

  // Swords danach laden - sie brauchen die Racks fuer game/eula.
  const { swords, errors } = await loadSwords();
  console.log(`[armory] ${swords.length} Sword(s) geladen.`);
  if (errors.length) console.warn(`[armory] ${errors.length} Sword-Fehler:`, errors);

  // Systemrechte einmal messen - NICHT awaiten, der Start darf nicht warten.
  detectRights().catch(() => {});

  // Merker "Neustart ausstehend" (laufender Zustand, nicht in der Sword-Datei).
  await loadPendingRestarts();

  cleanupExpiredSessions();
  cleanupLoginAttempts();
  setInterval(() => {
    cleanupExpiredSessions();
    cleanupLoginAttempts();
  }, 1000 * 60 * 60);

  // Hochgeladene ZIPs, die aelter als 7 Tage sind, entfernen (Sicherheitsnetz).
  cleanupOldUploads().then((n) => { if (n) console.log(`[armory] ${n} alte(r) Upload(s) aufgeräumt.`); }).catch(() => {});
  setInterval(() => { cleanupOldUploads().catch(() => {}); }, 1000 * 60 * 60 * 6);

  // Versions-Gegenprobe (2026-10-18): optionaler Hintergrund-Timer.
  // Intervall 0 = aus (nur der Knopf im Panel prueft). Das Intervall wird
  // bei jedem Tick neu gelesen, damit eine Aenderung ohne Neustart greift.
  let versionTimer = null;
  let versionTimerMinutes = -1;
  async function runVersionChecks() {
    for (const sword of getSwords()) {
      try {
        const installDir = sword.control?.workingDir ?? null;
        // Das Rack muss mit: der Sword kennt oft nur source/projectId, das
        // Rack traegt url/appId. Ohne Rack meldete TS6 "kein GitHub-Repo im
        // Rack" - der Automatik-Lauf wich damit vom Knopf ab (2026-11-26).
        const r = await checkSwordVersion(sword, { rack: getRack(sword.rack), installDir });
        await setVersionCheck(sword.id, {
          state: r.state,
          available: r.available ?? null,
          reason: r.reason ?? null,
        });
      } catch (err) {
        console.warn(`[armory] Versions-Check ${sword.id}: ${err.message}`);
      }
    }
  }
  function scheduleVersionChecks() {
    const minutes = getNumericSetting('version_check_minutes');
    if (minutes === versionTimerMinutes) return;
    versionTimerMinutes = minutes;
    if (versionTimer) { clearInterval(versionTimer); versionTimer = null; }
    if (minutes > 0) {
      console.log(`[armory] Versions-Prüfung alle ${minutes} min.`);
      versionTimer = setInterval(() => { runVersionChecks().catch(() => {}); }, 1000 * 60 * minutes);
    } else {
      console.log('[armory] Versions-Prüfung: nur manuell (Intervall 0).');
    }
  }
  scheduleVersionChecks();
  setInterval(scheduleVersionChecks, 1000 * 60 * 5);   // Intervall-Aenderung nachziehen

  // Selbst-Update-Gegenprobe (2026-10-19): rollierend, Default einmal am Tag.
  // Rollierend statt fester Uhrzeit: bei mehreren Installationen verteilt das
  // die Last, statt alle um 04:00 gleichzeitig zu GitHub zu schicken.
  // 0 = aus (dann prueft nur der Knopf im Panel).
  // Wie bei den Swords: eine gescheiterte Pruefung wird "unknown", nicht "rot".
  let suTimer = null;
  let suMinutes = -1;
  function scheduleSelfUpdateCheck() {
    const minutes = selfUpdateCheckMinutes();
    if (minutes === suMinutes) return;
    suMinutes = minutes;
    if (suTimer) { clearInterval(suTimer); suTimer = null; }
    if (minutes > 0) {
      console.log(`[armory] Selbst-Update-Prüfung alle ${minutes} min (rollierend).`);
      suTimer = setInterval(() => {
        runSelfUpdateCheck({ log: (m) => console.log(m) }).catch((err) => {
          console.warn(`[armory] Selbst-Update-Prüfung fehlgeschlagen: ${err.message}`);
        });
      }, 1000 * 60 * minutes);
      // Erste Pruefung kurz nach dem Start, damit der Header nicht lange
      // "unbekannt" zeigt. Verzoegert, damit listen() zuerst laeuft.
      setTimeout(() => {
        runSelfUpdateCheck({ log: (m) => console.log(m) }).catch(() => {});
      }, 1000 * 20);
    } else {
      console.log('[armory] Selbst-Update-Prüfung: nur manuell (Intervall 0).');
    }
  }
  scheduleSelfUpdateCheck();
  setInterval(scheduleSelfUpdateCheck, 1000 * 60 * 5);  // Intervall-Aenderung nachziehen

  if (OHNE_START) return;   // Test-Hook: der Aufrufer startet selbst

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[armory] Game-Armory läuft auf http://127.0.0.1:${PORT}`);
  });
})();
