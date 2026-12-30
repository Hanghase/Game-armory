// Game-Armory - Server Control (systemd-basiert)
// Steuert Gameserver über systemd-Services. Kein Docker, kein Wings.
// Alle Aktionen sind fest definiert (kein freier Shell-Zugriff aus dem Web).
// Die Parameter sind Sword-Instanz-Objekte (swords/*.sword.json).

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import fsp from 'node:fs/promises';

const execFileAsync = promisify(execFile);

// Whitelist erlaubter systemctl-Aktionen - niemals beliebige Argumente durchreichen
const ALLOWED_ACTIONS = ['start', 'stop', 'restart'];

const SERVICE_RE = /^[a-zA-Z0-9@._-]+\.service$/;

// Privilegierte Helfer (siehe /etc/sudoers.d/armory). Die Armory laeuft als
// unprivilegierter User "armory" und darf NUR diese zwei festen Skripte per
// sudo aufrufen; sie pruefen Aktion, Service-Namen und Whitelist selbst.
const SERVICE_CTL = '/usr/local/bin/armory-service-ctl';
// Docker-Helfer (seit 2026-11-07). Gebunden an EINE Compose-Datei
// (Pfad im Skript), Dienste nur aus fester Whitelist. Grund: Der
// armory-User ist NICHT in der docker-Gruppe - wer den Socket schreiben
// darf, ist de facto root. Deshalb liest der Helfer als root und gibt
// nur die Auswertung zurueck.
//
// Erweitert 2026-11-10 (Karte 28): Der Helfer kennt jetzt MEHRERE Stacks
// (Tabelle im Skript) und nimmt den Stacknamen als erstes Argument:
//   armory-docker-ctl <stack> <aktion> [dienst] [zeilen]
// Der Aufrufer waehlt einen NAMEN, nie einen Pfad - wer den Pfad waehlen
// darf, waehlt, welcher Stack gesteuert wird.
const DOCKER_CTL = '/usr/local/bin/armory-docker-ctl';
const DOCKER_SERVICE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
// Ein Stackname ist strenger als ein Dienstname: nur Kleinbuchstaben,
// Ziffern, _ und -. Dieselbe Form wie pruefe_stack im Helfer.
const STACK_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

// Ausnahmen von der Verzeichnis-Regel (2026-12-30).
//
// Der Ordner heisst bei Vaultwarden `/opt/vault`, der Helfer kennt den Stack
// aber als `vaultwarden`. Bis hier galt nur "Ordner = Stackname", also kam
// beim Panel `vault` an - und der Helfer antwortete "Stack nicht erlaubt".
// Der Update-Knopf konnte deshalb nie funktionieren, ganz gleich wie oft man
// ihn drueckte.
//
// Bewusst eine feste Tabelle und keine Rate-Regel: der Name, der beim Helfer
// ankommt, darf nicht davon abhaengen, wie ein Ordner zufaellig heisst.
const STACK_NAME_JE_VERZEICHNIS = new Map([
  ['/opt/vault', 'vaultwarden'],
]);

/**
 * Leitet den Stacknamen aus dem Sword ab.
 *
 * Der Sword nennt die Compose-Datei (`/opt/nextcloud/docker-compose.yml`),
 * der Helfer will den Namen (`nextcloud`). Diese Umrechnung gehoert an EINE
 * Stelle - sonst schickt der Status einen Namen und die Aktion einen Pfad.
 *
 * Die Ableitung ist bewusst schlicht: der Verzeichnisname ueber der Datei.
 * Das ist die Compose-Konvention (`project` heisst wie der Ordner). Stimmt
 * sie nicht, lehnt der Helfer ab - und das ist besser als raten.
 */
export function stackNameAusControl(control) {
  const compose = control?.compose;
  if (typeof compose !== 'string' || compose.trim() === '') return null;
  // .../verzeichnis/docker-compose.yml -> verzeichnis
  const m = /^\/(?:[^/]+\/)*([^/]+)\/(?:docker-)?compose\.ya?ml$/.exec(compose.trim());
  if (!m) return null;
  const name = m[1];
  // Ausnahme-Tabelle: Verzeichnis -> Stackname des Helfers.
  const verzeichnis = compose.trim().replace(/\/[^/]+$/, '');
  const ausnahme = STACK_NAME_JE_VERZEICHNIS.get(verzeichnis);
  if (ausnahme) return ausnahme;
  return STACK_NAME_RE.test(name) ? name : null;
}

export async function serviceAction(service, action, deps = {}) {
  const run = deps.run ?? execFileAsync;

  // Unerlaubte Aktion bleibt ein Wurf: der Wert kommt aus einer festen
  // Whitelist im Code, nicht aus der Route. Ein falscher Wert ist ein
  // Programmierfehler und soll beim Entwickeln auffallen.
  if (!ALLOWED_ACTIONS.includes(action)) {
    throw new Error(`Unerlaubte Aktion: ${action}`);
  }

  // Bugfix 2026-11-07: Vorher warf ein fehlender/ungültiger Service-Name
  // (`Ungültiger Service-Name: undefined`). Der Aufrufer im Request-Pfad
  // hatte kein try/catch, und ein docker-Sword hat gar keinen systemd-
  // Service - ein Klick auf Stop bei Nextcloud endete so in einer
  // unbehandelten Ausnahme statt in einer Meldung. Jetzt: Ergebnisobjekt.
  // Rückgabeform wie im catch-Zweig, damit der Aufrufer nur EINE Form kennt.
  const ergebnis = (error) => ({ ok: false, action, service, error });

  // Ein Sword-Objekt statt eines Namens: Steuerart auswerten. Ein docker-
  // Sword hat keinen systemd-Service, und der Docker-Helfer
  // (armory-docker-ctl) kennt bewusst nur status|ps|logs. Start/Stop/Re-
  // start für Docker ist NICHT freigegeben - das muss die Meldung sagen,
  // statt eine systemd-Einheit zu erfinden.
  if (service && typeof service === 'object') {
    const control = service.control ?? {};
    if (control.type === 'docker') {
      return ergebnis('Docker-Steuerung für diesen Sword ist noch nicht freigegeben '
        + '(der Helfer kann nur status, ps und logs)');
    }
    return serviceAction(control.service, action, deps);
  }

  if (typeof service !== 'string' || service.trim() === '') {
    return ergebnis(`Kein Service im Sword definiert (Aktion: ${action})`);
  }
  if (!SERVICE_RE.test(service)) {
    return ergebnis(`Ungültiger Service-Name: ${service}`);
  }
  try {
    await run('sudo', ['-n', SERVICE_CTL, action, service]);
    return { ok: true, action, service };
  } catch (err) {
    // Live-Befund 2026-11-07: execFile liefert bei einem Fehler des Helfers
    // 'Command failed' als message; die eigentliche Begruendung steht in
    // stderr ("Fehler: Einheit ... nicht gefunden"). Vorher ging nur
    // err.message ins Panel - also der nichtssagende Teil. Jetzt stderr
    // zuerst, wie es serviceStatus/dockerLogs schon machen.
    const grund = (err.stderr || err.message || '').toString().trim();
    return { ok: false, action, service, error: grund || 'Steuerung fehlgeschlagen' };
  }
}

// Bugfix 2026-10-31: vorher nur `is-active` -> EINE Zeile, und daraus wurde
// running = (state === 'active'). Damit sahen "startet gerade" (activating)
// und "ist aus" (inactive) im Panel gleich aus. Ein 7d2d braucht ~60 s bis
// spielbar, in der Zeit behauptete das Panel "gestoppt".
// Jetzt liefert der Helfer ActiveState + SubState + Zeitstempel, und die
// Anzeige bekommt einen echten Zustand statt eines Bools.
//
// WICHTIG: Die Grundlage ist systemd (stabil). Der Log-Marker des Spiels
// entscheidet NICHT ueber den Zustand - er darf sich mit jedem Spiel-Update
// aendern (live erlebt: "Done (" -> "StartGame done" bei 7d2d). Deshalb hier
// nur systemd-Daten; die Spielbereitschaft kommt getrennt dazu.
export async function serviceStatus(service) {
  if (!SERVICE_RE.test(service)) {
    throw new Error(`Ungültiger Service-Name: ${service}`);
  }
  let activeState = 'inactive';
  let subState = null;
  let changedAt = null;
  try {
    const { stdout } = await execFileAsync('sudo', ['-n', SERVICE_CTL, 'state', service]);
    for (const line of String(stdout).split('\n')) {
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      const val = line.slice(eq + 1).trim();
      if (key === 'ActiveState' && val) activeState = val;
      else if (key === 'SubState' && val) subState = val;
      // systemd liefert mit --timestamp=unix "@1793454969". Date.parse("Sat ... CET")
      // ergibt NaN - deshalb hier die Unix-Sekunden direkt lesen (Bugfix 2026-10-31).
      else if (key === 'StateChangeTimestamp' && val) {
        const m = /^@(\d+)$/.exec(val);
        changedAt = m ? m[1] : val;          // Unix-Sekunden als String, sonst roh
      }
    }
  } catch (err) {
    // Helfer nicht erreichbar / Dienst unbekannt -> als inaktiv melden,
    // aber den Grund mitgeben statt ihn zu verschlucken.
    return { service, state: 'inactive', subState: null, changedAt: null, running: false,
      error: (err.stderr || err.message || '').trim() || undefined };
  }

  // Ein Zustand, den das Frontend direkt anzeigen kann. Absichtlich grob:
  // "failed" ist ein eigener Fall, weil systemd ihn sonst als inaktiv zeigt.
  let state;
  if (activeState === 'active' && subState === 'running') state = 'running';
  else if (activeState === 'activating') state = 'starting';
  else if (activeState === 'deactivating') state = 'stopping';
  else if (activeState === 'failed' || subState === 'failed') state = 'failed';
  else state = 'stopped';

  return {
    service,
    state,                       // running | starting | stopping | stopped | failed
    activeState,                 // roh von systemd, fuer Diagnose
    subState,                    // roh: start | running | stop | ...
    changedAt,                   // seit wann in diesem Zustand
    running: state === 'running',
  };
}

// --- Log-Quellen -----------------------------------------------------------
// Sword definiert in `logs`:  { type: "journald", unit }  ODER
//                             { type: "file", path, lines? }  ODER
//                             { type: "docker", service }     (seit 2026-11-07)
// streamLogs liefert einen ChildProcess-ähnlichen Handle mit .kill()
//
// Warum docker dazu kam: streamLogs kannte nur file und journald. Alles andere
// fiel in den journald-Zweig, der `sword.control.service` liest - ein
// Docker-Sword hat den nicht. Live belegt am 2026-11-07:
//   streamLogs({logs:{type:'docker',service:'nc-app'},...})
//   -> Fehler: Ungültige Unit: undefined
// Der Log-Knopf im Panel war fuer NC also tot (wie der Stop-Knopf).

function streamJournald(sword, onData, { lines = 100, spawn: spawnFn = spawn } = {}) {
  const unit = sword.logs?.unit ?? sword.control?.service;
  if (!SERVICE_RE.test(unit)) throw new Error(`Ungültige Unit: ${unit}`);
  // Ueber den Service-Ctl-Helfer (sudoers: nur dieses Skript + journalctl-Sperre).
  // Der Helfer prueft Aktions- und Service-Whitelist selbst.
  const child = spawnFn('sudo', [
    '-n', SERVICE_CTL, 'logs', unit,
  ]);
  child.stdout.on('data', (c) => onData(c.toString()));
  child.stderr.on('data', (c) => onData(c.toString()));
  return child;
}

// Docker-Logs ueber den engen Helfer. Der Dienstname wird hier ZUSAEZTLICH
// gegen DOCKER_SERVICE_RE geprueft, damit bei einem unsinnigen Namen gar kein
// Prozess startet (der Helfer prueft ihn ebenfalls).
function streamDocker(sword, onData, { lines = 100, spawn: spawnFn = spawn } = {}) {
  const service = sword.logs?.service;
  if (typeof service !== 'string' || !DOCKER_SERVICE_RE.test(service)) {
    throw new Error(`Ungültiger Docker-Dienst: ${service}`);
  }
  const stack = stackNameAusControl(sword.control);
  if (!stack) {
    throw new Error(`Stack aus compose-Pfad nicht ableitbar: ${sword.control?.compose ?? '(fehlt)'}`);
  }
  const child = spawnFn('sudo', ['-n', DOCKER_CTL, stack, 'logs', service, String(lines)]);
  child.stdout.on('data', (c) => onData(c.toString()));
  child.stderr.on('data', (c) => onData(c.toString()));
  return child;
}

function streamFile(sword, onData, { lines = 100 } = {}) {
  const path = sword.logs?.path;
  if (!path) throw new Error('Kein Log-Pfad im Sword definiert');

  // Eigenes Follow statt `tail -F`: `tail -F` beendet sich nie und bleibt
  // deshalb beim Stop einfach stehen. Hier lesen wir ab einem Byte-Offset
  // und melden nur, was wirklich neu dazukommt.
  return new FollowStream(path, onData, { lines });
}

// FollowStream ist ein ChildProcess-aehnlicher Handle mit .kill().
class FollowStream extends EventEmitter {
  constructor(path, onData, { lines = 100, pollMs = 500 } = {}) {
    super();
    this.path = path;
    this.onData = onData;
    this.pollMs = pollMs;
    this.offset = 0;
    this.stopped = false;

    // Startpunkt: die letzten `lines` Zeilen zuerst senden.
    try {
      const { size } = statSync(path);
      this.offset = Math.max(0, size - 64 * 1024);
      const tail = this.readRange(this.offset, size);
      const parts = tail.split('\n');
      if (parts.length > lines) {
        this.emitData(parts.slice(-lines - 1).join('\n'));
      } else {
        this.emitData(tail);
      }
      this.offset = size;
    } catch {
      this.offset = 0;
    }

    this.timer = setInterval(() => this.tick(), this.pollMs);
  }

  readRange(from, to) {
    if (to <= from) return '';
    const fd = openSync(this.path, 'r');
    try {
      const len = to - from;
      const buf = Buffer.allocUnsafe(len);
      const read = readSync(fd, buf, 0, len, from);
      return buf.subarray(0, read).toString('utf8');
    } finally {
      closeSync(fd);
    }
  }

  emitData(chunk) {
    if (!this.stopped && chunk) this.onData(chunk);
  }

  tick() {
    if (this.stopped) return;
    let size;
    try {
      size = statSync(this.path).size;
    } catch {
      return; // Datei (noch) nicht da - warten
    }
    if (size < this.offset) {
      this.offset = 0; // Datei rotiert/geleert -> neu einsteigen
    }
    if (size > this.offset) {
      this.emitData(this.readRange(this.offset, size));
      this.offset = size;
    }
  }

  kill() {
    this.stopped = true;
    clearInterval(this.timer);
    this.emit('exit', 0);
    return true;
  }
}

export function streamLogs(sword, onData, opts = {}) {
  const type = sword.logs?.type ?? 'journald';
  if (type === 'file') return streamFile(sword, onData, opts);
  if (type === 'docker') return streamDocker(sword, onData, opts);
  return streamJournald(sword, onData, opts);
}


// --- Spielbereitschaft: "startet" vs "laeuft" -------------------------------
// Warum getrennt von systemd: systemd setzt `active`, sobald der Prozess
// geforkt ist (Type=simple). Ein 7d2d braucht danach noch ~60 s bis die Welt
// geladen ist. Live gemessen am 31.10.: `activating` war nach <1 s vorbei,
// `active/running` schon da, spielbar erst eine Minute spaeter.
//
// Grundlage bleibt systemd (state aus serviceStatus). Der Log-Marker ist nur
// die Verfeinerung: steht er im Log, ist der Server bereit -> "running".
// Steht er nicht und der Prozess laeuft juenger als READY_FALLBACK_MS, ist es
// "starting". Danach faellt es auf "running" zurueck - die Anzeige behauptet
// also NIE faelschlich "gestoppt", wenn ein Spiel seinen Log-Text aendert.
//
// Die Marker stehen im Rack (readyMarkers), nicht im Code: ein neuer
// Spiel-Build mit neuem Log-Format ist ein Rack-Eintrag, kein Deploy.
export const READY_FALLBACK_MS = 90_000;

/**
 * Liest die letzten Bytes eines Logs und prueft auf die Ready-Marker.
 * @returns {Promise<{ready: boolean, matched: string|null}>}
 */
async function logHasReadyMarker(sword, markers) {
  if (!Array.isArray(markers) || markers.length === 0) {
    return { ready: false, matched: null, error: 'keine readyMarkers im Rack' };
  }
  const src = sword?.logs;
  if (!src) {
    // Kein Log im Sword -> die Bereitschaft ist NICHT pruefbar. Das darf nicht
    // stillschweigend als "kein Marker" durchgehen (live: getSword() war leer,
    // weil der Sword-Cache nicht geladen war - die Anzeige blieb ratlos auf
    // "startet", ohne dass irgendwo stand warum).
    return { ready: false, matched: null, error: 'kein log im sword definiert' };
  }
  let text = '';
  try {
    if (src?.type === 'file' && src.path) {
      const fh = await fsp.open(src.path, 'r');
      try {
        const { size } = await fh.stat();
        const TAIL = 256 * 1024;               // nur das Ende interessant
        const from = Math.max(0, size - TAIL);
        const buf = Buffer.alloc(Math.min(TAIL, size));
        const { bytesRead } = await fh.read(buf, 0, buf.length, from);
        text = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
    } else if (src?.type === 'journald') {
      const unit = src.unit ?? sword?.control?.service;
      if (unit && SERVICE_RE.test(unit)) {
        const { stdout } = await execFileAsync('sudo', ['-n', SERVICE_CTL, 'logs', unit]);
        text = String(stdout);
      }
    }
  } catch (err) {
    // Log (noch) nicht lesbar - Grund mitgeben, nicht verschlucken.
    return { ready: false, matched: null, error: `log nicht lesbar: ${err.code || err.message}` };
  }
  for (const m of markers) {
    if (m && text.includes(m)) return { ready: true, matched: m, error: null };
  }
  return { ready: false, matched: null, error: null };
}

/**
 * Verfeinert den systemd-Zustand um die Spielbereitschaft.
 * "running" -> "starting", solange der Prozess laeuft, kein Marker im Log
 * steht und er juenger als READY_FALLBACK_MS ist.
 */
export async function withReadiness(sword, status, markers) {
  if (!status || status.state !== 'running') return status;
  const hit = await logHasReadyMarker(sword, markers);
  if (hit.ready) return { ...status, ready: true, readyMarker: hit.matched, readyError: null };

  // changedAt kommt jetzt als Unix-Sekunden-String vom Helfer (@<epoch>).
  // Kein Date.parse mehr - das scheiterte am "CET"-Format (live belegt NaN).
  //
  // Bugfix 2026-11-07: Docker liefert keine Startzeit (dockerStatus() setzt
  // changedAt: null, weil `docker compose ps` keinen systemd-Zeitstempel
  // kennt). Vorher wurde daraus NaN, `NaN < READY_FALLBACK_MS` ist falsch,
  // ageMs fiel auf 0, und `new Date(NaN).toISOString()` warf
  // "RangeError: Invalid time value" - live sichtbar als 'unknown' beim
  // Sword 'nextcloud'. Deshalb: Zeitvergleich NUR bei echter Startzeit
  // (endlich und > 0). Sonst Status unveraendert durchreichen.
  // Begruendung: Ein laufender Container hat keinen "faehrt gerade hoch"-
  // Begriff wie ein 7d2d mit 60-90 s Weltladezeit. Ohne Startzeit gibt es
  // kein Zeitfenster, in dem "starting" richtig waere - also nichts erfinden.
  const changedSec = Number.parseInt(String(status.changedAt ?? ''), 10);
  const startedAt = Number.isFinite(changedSec) && changedSec > 0 ? changedSec * 1000 : NaN;
  if (Number.isFinite(startedAt)) {
    const ageMs = Date.now() - startedAt;
    // Juenger als das Fenster -> noch "startet" (systemd-Verhalten unveraendert).
    if (ageMs < READY_FALLBACK_MS) {
      return { ...status, ready: false, readyMarker: null, readyError: hit.error ?? null,
               state: 'starting',
               startedAt: new Date(startedAt).toISOString(), ageMs };
    }
  } else {
    // Keine echte Startzeit -> Status unveraendert, aber den Marker-Befund
    // (z.B. "keine readyMarkers im Rack") mitgeben.
    return { ...status, ready: false, readyMarker: null, readyError: hit.error ?? null };
  }
  // Rueckfall: laeuft lange genug -> "running", auch ohne Marker.
  return { ...status, ready: false, readyMarker: null, readyError: hit.error ?? null,
           readyByTimeout: true };
}

// ---------------------------------------------------------------------------
// Steuerart auswerten (2026-11-07)
//
// `control.type` steht seit v1.0.0 im Schema (systemd | screen | tmux | docker |
// process), wurde aber NIE gelesen: server.js holte sich blind
// `sword.control.service` und rief den systemd-Helfer. Ein Docker-Stack
// (Nextcloud: /opt/nextcloud/docker-compose.yml) hat keinen systemd-Service -
// dort kam "Ungültiger Service-Name: undefined" heraus statt einer Aussage.
//
// Gelesen wird hier nur. Start/Stop fuer Docker kommt spaeter und braucht einen
// eigenen, engen Helfer (docs/rack-schema.md:179).
// ---------------------------------------------------------------------------

const COMPOSE_RE = /^\/[A-Za-z0-9@._/-]+\.ya?ml$/;

/**
 * Welche Steuerart nutzt dieser Sword?
 * Ohne type -> systemd. Das ist Pflicht, weil alle Bestands-Swords
 * (atm11, atm10, 7d2d, teamspeak) kein type-Feld haben.
 */
export function controlKind(sword) {
  const t = sword?.control?.type;
  if (t === 'docker') return 'docker';
  return 'systemd';
}

/**
 * Zustand eines Docker-Compose-Stacks - ueber den engen Helfer.
 *
 * ERSTE FASSUNG WAR FALSCH (2026-11-07): Sie rief `docker compose ps` direkt
 * auf, in der Annahme "Lesen braucht keine Rechte". Das stimmt beim
 * Docker-Socket nicht - als armory-User kam
 *   permission denied while trying to connect to the Docker daemon socket
 * und zusaetzlich "open /opt/nextcloud/.env: permission denied".
 * Deshalb geht der Weg jetzt ueber `sudo armory-docker-ctl status`:
 * der Helfer liest als root und gibt nur die Auswertung zurueck.
 * Der compose-Pfad geht NICHT als Argument mit, er steht im Helfer.
 *
 * @param {{compose: string, services?: string[]}} control
 * @param {{run?: Function}} [deps]  Injektion fuer Tests
 */
export async function dockerStatus(control, deps = {}) {
  const run = deps.run ?? execFileAsync;
  const compose = control?.compose;
  const leer = { kind: 'docker', state: 'unknown', subState: null, changedAt: null,
    running: false, services: [] };

  if (!compose || !COMPOSE_RE.test(compose)) {
    return { ...leer, error: `Ungültiger compose-Pfad: ${compose ?? '(fehlt)'}` };
  }

  const stack = stackNameAusControl(control);
  if (!stack) {
    return { ...leer, error: `Stack aus compose-Pfad nicht ableitbar: ${compose}` };
  }

  let stdout;
  try {
    // Ueber den Helfer, NICHT direkt: der armory-User darf den Docker-Socket
    // nicht ansprechen (siehe Kopf dieser Funktion).
    ({ stdout } = await run('sudo', ['-n', DOCKER_CTL, stack, 'status']));
  } catch (err) {
    return { ...leer, error: (err.stderr || err.message || '').toString().trim() || 'docker compose ps fehlgeschlagen' };
  }

  // `docker compose ps --format json` liefert je Dienst ein JSON-Objekt,
  // zeilenweise. Aeltere Versionen liefern ein JSON-Array - beides abfangen.
  const texte = String(stdout).trim();
  let roh = [];
  if (texte.startsWith('[')) {
    try { roh = JSON.parse(texte); } catch { roh = []; }
  } else {
    for (const zeile of texte.split('\n')) {
      const z = zeile.trim();
      if (!z) continue;
      try { roh.push(JSON.parse(z)); } catch { /* Muellzeile ignorieren */ }
    }
  }

  const erwartet = Array.isArray(control?.services) && control.services.length
    ? control.services
    : roh.map((r) => r.Service ?? r.Name ?? '?');

  const dienste = erwartet.map((name) => {
    const treffer = roh.find((r) => (r.Service ?? r.Name) === name);
    const zustand = (treffer?.State ?? 'missing').toLowerCase();
    return {
      name,
      state: zustand,
      health: treffer?.Health || null,
      status: treffer?.Status || null,
      up: zustand === 'running',
    };
  });

  const laufen = dienste.filter((d) => d.up).length;
  let state;
  if (laufen === dienste.length && dienste.length > 0) state = 'running';
  else if (laufen === 0) state = 'stopped';
  else state = 'degraded';

  return {
    kind: 'docker',
    state,
    subState: `${laufen}/${dienste.length}`,
    changedAt: null,
    running: state === 'running',
    services: dienste,
  };
}

/**
 * Logs eines Docker-Dienstes ueber den Helfer.
 *
 * Der Dienstname wird hier ZUSAETZLICH geprueft (der Helfer prueft ihn auch) -
 * so startet bei einem offensichtlich falschen Namen gar kein Prozess.
 * Die Ausgabe kommt als Text, nicht als JSON: Logs sind zeilenweise.
 *
 * @param {string} service  Whitelist-Dienst (nc-app | nc-db | nc-redis)
 * @param {number} [lines]  Zeilen, Standard 200
 * @param {{control?: object, run?: Function}} [deps]  Steuerdaten und Injektion
 * @returns {Promise<string>} Log-Text oder eine Fehlermeldung als Text
 *
 * Seit 2026-11-10 (Karte 28) braucht der Helfer den Stacknamen. Er kommt aus
 * `deps.control.compose` - nicht aus einem neuen Pflichtparameter, damit die
 * Signatur fuer bestehende Aufrufer gleich bleibt.
 */
export async function dockerLogs(service, lines = 200, deps = {}) {
  const run = deps.run ?? execFileAsync;

  if (typeof service !== 'string' || !DOCKER_SERVICE_RE.test(service)) {
    return `Dienst nicht erlaubt: ${service ?? '(fehlt)'}`;
  }
  const n = Number.isFinite(Number(lines)) ? Math.max(1, Math.min(2000, Number(lines))) : 200;

  const stack = stackNameAusControl(deps.control);
  if (!stack) {
    return `Stack aus compose-Pfad nicht ableitbar: ${deps.control?.compose ?? '(fehlt)'}`;
  }

  try {
    const { stdout } = await run('sudo', ['-n', DOCKER_CTL, stack, 'logs', service, String(n)]);
    return String(stdout ?? '');
  } catch (err) {
    const grund = (err.stderr || err.message || '').toString().trim();
    return `Logs nicht abrufbar: ${grund || 'unbekannter Fehler'}`;
  }
}

/** Aktionen, die der Helfer fuer einen Docker-Stack kennt. */
const DOCKER_ACTIONS = ['start', 'stop', 'restart'];

// Image-Update (2026-11-26). Eigener Helfer, eigener Zweig: `apply` zieht ein
// Image und erstellt den Container neu - das ist keine Serversteuerung mehr,
// sondern ein Wechsel des Codes unter laufenden Daten. Deshalb NICHT in
// DOCKER_ACTIONS aufgenommen: wer `dockerAction(..., 'apply')` aufruft, bekommt
// "Nicht erlaubt", und der Weg ist bewusst umstaendlicher.
//
// Den Rueckweg (DB-Backup vor dem Update) prueft der Helfer selbst - die
// Anwendung kann ihn nicht vergessen, weil sie ihn nicht kennt.
const DOCKER_UPDATE_CTL = '/usr/local/bin/armory-docker-update';
// Ziel-Tag: nur Ziffern, Punkte und ein optionales Variant-Suffix.
// Kein Schraegstrich, kein Leerzeichen, kein Semikolon - der Wert landet in
// der Compose-Datei. Dieselbe Form wie im Helfer (dort nochmal geprueft).
const IMAGE_TAG_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[a-z0-9]+)?$/;

/**
 * Start/Stop/Restart eines Docker-Dienstes ueber den engen Helfer.
 *
 * Warum nicht direkt `docker compose`: der armory-User darf den Docker-Socket
 * nicht ansprechen (siehe dockerStatus) - und das soll so bleiben.
 *
 * Die Grenzen liegen im Helfer (Whitelist, genau ein Dienst, keine freien
 * Argumente). Hier wird VORHER geprueft, damit bei offensichtlichem Unsinn
 * gar kein Prozess startet: billiger und ehrlicher, als auf sudo zu warten.
 *
 * @param {{compose: string, services?: string[]}} control
 * @param {string} service  nc-app | nc-db | nc-redis
 * @param {string} action   start | stop | restart
 * @param {{run?: Function}} [deps]
 * @returns {Promise<{ok: boolean, action: string, service: string,
 *                    output?: string, error?: string}>}
 */
export async function dockerAction(control, service, action, deps = {}) {
  const run = deps.run ?? execFileAsync;
  const basis = { action, service };

  if (!DOCKER_ACTIONS.includes(action)) {
    return { ...basis, ok: false,
      error: `Nicht erlaubt: ${action} (erlaubt: ${DOCKER_ACTIONS.join(', ')})` };
  }

  const compose = control?.compose;
  if (!compose || !COMPOSE_RE.test(compose)) {
    return { ...basis, ok: false, error: `Ungültiger compose-Pfad: ${compose ?? '(fehlt)'}` };
  }

  if (typeof service !== 'string' || !DOCKER_SERVICE_RE.test(service)) {
    return { ...basis, ok: false, error: `Dienst nicht erlaubt: ${service ?? '(fehlt)'}` };
  }

  // Gehoert der Dienst zu DIESEM Stack? Sonst scheitert es erst im Helfer mit
  // "no such service" - eine Meldung, die dem Nutzer nicht weiterhilft.
  const erlaubt = Array.isArray(control?.services) && control.services.length
    ? control.services
    : null;
  if (erlaubt && !erlaubt.includes(service)) {
    return { ...basis, ok: false,
      error: `Dienst gehört nicht zu diesem Stack: ${service} (erwartet: ${erlaubt.join(', ')})` };
  }

  // Seit 2026-11-10 (Karte 28) braucht der Helfer den Stacknamen als erstes
  // Argument. Fehlt er, darf KEIN Prozess starten - sonst ginge ein Aufruf
  // mit falscher Argumentfolge an docker compose.
  const stack = stackNameAusControl(control);
  if (!stack) {
    return { ...basis, ok: false, error: `Stack aus compose-Pfad nicht ableitbar: ${compose}` };
  }

  try {
    const { stdout } = await run('sudo', ['-n', DOCKER_CTL, stack, action, service]);
    return { ...basis, ok: true, output: String(stdout ?? '') };
  } catch (err) {
    const grund = (err.stderr || err.message || '').toString().trim();
    return { ...basis, ok: false, error: grund || `docker compose ${action} fehlgeschlagen` };
  }
}

/**
 * Image-Update eines Docker-Dienstes: pruefen, was es gibt bzw. anwenden.
 *
 * Zwei Aktionen, bewusst weit auseinander:
 *
 *   dockerImageUpdate(control, dienst, 'check')
 *     -> liest nur. Fragt Docker Hub, liefert den Stand als JSON.
 *        Kein Container wird beruehrt.
 *
 *   dockerImageUpdate(control, dienst, 'apply', '35.0.3-apache')
 *     -> zieht das Image und erstellt den Container neu. Der Helfer
 *        verweigert, wenn kein frisches DB-Backup vorliegt: ein
 *        Nextcloud-Update zieht das DB-Schema hoch, und ein Downgrade des
 *        Images laeuft danach nicht mehr. Der Rueckweg ist das Backup,
 *        nicht das alte Image.
 *
 * Der Tag wird HIER gegen ein enges Muster geprueft (er landet in der
 * Compose-Datei) UND im Helfer nochmal. Eine Pruefung in der Anwendung
 * schuetzt den Helfer nicht - der Helfer muss eigenstaendig streng bleiben,
 * weil der armory-User ihn auch direkt aufrufen koennte.
 *
 * @param {{compose: string, services?: string[]}} control
 * @param {string} service  z.B. nc-app
 * @param {'check'|'apply'} action
 * @param {string|null} [tag]  Ziel-Image-Tag (nur bei apply)
 * @param {{run?: Function}} [deps]
 */
export async function dockerImageUpdate(control, service, action, tag = null, deps = {}) {
  const run = deps.run ?? execFileAsync;
  const basis = { action, service };

  if (!['check', 'apply'].includes(action)) {
    return { ...basis, ok: false, error: `Nicht erlaubt: ${action} (erlaubt: check, apply)` };
  }

  const stack = stackNameAusControl(control);
  if (!stack) {
    return { ...basis, ok: false,
      error: `Stack aus compose-Pfad nicht ableitbar: ${control?.compose ?? '(fehlt)'}` };
  }

  if (typeof service !== 'string' || !DOCKER_SERVICE_RE.test(service)) {
    return { ...basis, ok: false, error: `Dienst nicht erlaubt: ${service ?? '(fehlt)'}` };
  }

  const dienste = Array.isArray(control?.services) ? control.services : [];
  if (!dienste.includes(service)) {
    return { ...basis, ok: false,
      error: `Dienst gehört nicht zu diesem Stack: ${service} (erwartet: ${dienste.join(', ') || 'keine'})` };
  }

  const args = ['-n', DOCKER_UPDATE_CTL, stack, action];
  if (action === 'apply') {
    if (typeof tag !== 'string' || !IMAGE_TAG_RE.test(tag)) {
      return { ...basis, ok: false, error: `Ungültiger Image-Tag: ${tag ?? '(fehlt)'}` };
    }
    args.push(tag);
  }

  // Das Update kann ein paar Minuten brauchen (Pull + Neustart). Kein
  // Zeitlimit hier: execFileAsync hat keines, und ein kuenstliches Limit
  // wuerde den Container in einem halbfertigen Zustand zuruecklassen.
  try {
    const { stdout } = await run('sudo', args);
    const ausgabe = String(stdout ?? '');
    if (action === 'check') {
      // Der Helfer gibt eine JSON-Zeile aus. Ist sie kaputt, ist das ein
      // Fehler wert - nicht als leeres Ergebnis durchreichen.
      try {
        return { ...basis, ok: true, info: JSON.parse(ausgabe) };
      } catch {
        return { ...basis, ok: false, error: `Antwort des Helfers nicht lesbar: ${ausgabe.slice(0, 200)}` };
      }
    }
    return { ...basis, ok: true, output: ausgabe };
  } catch (err) {
    const grund = (err.stderr || err.message || '').toString().trim();
    return { ...basis, ok: false, error: grund || `docker update ${action} fehlgeschlagen` };
  }
}

/**
 * Reihenfolge fuer Start/Stop eines Docker-Stacks.
 *
 * Live erwischt am 2026-11-07: beim Start von Nextcloud lief nc-app zuerst
 * hoch, die Datenbank danach. Nextcloud oeffnete schon und bekam
 * "SQLSTATE[HY000] [2002] Connection refused" - HTTP 500 fuer rund 20
 * Sekunden. Die compose-Datei sagt es selbst: nc-app hat
 * `depends_on: [nc-db, nc-redis]`.
 *
 * Deshalb: beim Start Abhaengigkeiten (db, cache) zuerst, beim Stop
 * umgekehrt (Anwendung zuerst, damit sie keine halbtoten Verbindungen
 * hinterlaesst). Dienste, die nicht wie eine Abhaengigkeit heissen, bleiben
 * erhalten und landen in ihrer urspruenglichen Reihenfolge.
 *
 * @param {string[]} dienste
 * @param {string} action  start | stop | restart
 * @returns {string[]}
 */
export function dockerReihenfolge(dienste, action) {
  const liste = Array.isArray(dienste) ? [...dienste] : [];
  // Heuristik ueber den Namen: das ist bewusst KEIN Parser der compose-Datei.
  // Ein Parser waere genauer, wuerde aber die feste Bindung an eine Datei im
  // Helfer unterlaufen - und der Helfer prueft nur Namen.
  const istAbhaengigkeit = (n) => /(^|[-_])(db|database|redis|cache|db-|postgres|maria|mysql)/i.test(n);

  const abh = liste.filter(istAbhaengigkeit);
  const rest = liste.filter((n) => !istAbhaengigkeit(n));

  if (action === 'stop') return [...rest, ...abh];
  return [...abh, ...rest];
}

// ── RCON-Konsole (seit 2026-11-11) ─────────────────────────────────────────
//
// Schreibt EINEN Konsolen-Befehl in einen Minecraft-Server (ueber RCON) und
// gibt die Server-Antwort zurueck.
//
// Der Helfer (armory-rcon-ctl) prueft selbst: Sword registriert, rcon im
// Sword vorhanden, Zeichen-Whitelist (kein $ ` | ; & \ > < und keine
// Zeilenumbrueche), Befehls-Sperrliste (stop/restart/end), Laenge <= 256.
// Er liest das RCON-Passwort aus data/<id>-rcon.password - der armory-User
// und damit das Panel sehen es nie.
//
// Warum die Pruefung im Helfer liegt und nicht hier: Diese Datei laeuft als
// armory und ist damit selbst angreifbar. Wer die Pruefung hier ausbaut,
// gewinnt nichts, weil der Helfer als root erneut prueft.
const RCON_CTL = '/usr/local/bin/armory-rcon-ctl';
const TELNET_CTL = '/usr/local/bin/armory-telnet-ctl';
const TS6_CTL = '/usr/local/bin/armory-ts6-ctl';

/**
 * Sendet einen Konsolen-Befehl an einen Minecraft-Server.
 *
 * @param {string} swordId  Server-ID (muss als Sword registriert sein)
 * @param {string} befehl   z.B. "op Notch", "ban Griefer Griefing", "save-all"
 * @param {object} [deps]
 * @returns {Promise<{ok: boolean, antwort?: string, error?: string, code?: number}>}
 */
export async function rconBefehl(swordId, befehl, { run = execFileAsync } = {}) {
  const id = String(swordId ?? '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    return { ok: false, error: 'Ungültige Server-ID', code: 2 };
  }
  const cmd = String(befehl ?? '');
  if (!cmd.trim()) {
    return { ok: false, error: 'Leerer Befehl', code: 2 };
  }

  try {
    const { stdout } = await run('sudo', ['-n', RCON_CTL, 'send', id, cmd]);
    // Minecraft antwortet mit leerem String, wenn der Befehl keine Ausgabe hat.
    return { ok: true, antwort: String(stdout ?? '').trim() };
  } catch (err) {
    // Der Helfer gibt die Begruendung auf stderr aus (z.B. "Unzulaessige
    // Zeichen im Befehl.", "gesperrt"). exitCode zeigt, WELCHE Pruefung
    // gegriffen hat: 2 Zeichen/Laenge, 3 Sword, 4 Passwort, 5 gesperrt.
    const stderr = String(err.stderr ?? '').trim();
    const code = typeof err.code === 'number' ? err.code : null;
    const meldung = stderr || err.message;

    // Verbindungsfehler des Clients (Server aus) - klar benennen, damit der
    // Nutzer nicht "Befehl falsch" liest, wo "Server laeuft nicht" gilt.
    if (/Verbindung fehlgeschlagen|ECONNREFUSED/i.test(meldung)) {
      return { ok: false, error: 'Server nicht erreichbar (RCON) – läuft er?', code };
    }
    return { ok: false, error: meldung, code };
  }
}

// --- Spielerliste ------------------------------------------------------------
// Holt die Spielerliste ueber RCON ("list") und zerlegt sie in Zahlen + Namen.
// Minecraft antwortet in zwei Varianten:
//   There are 0 of a max of 20 players online:
//   There are 2 of a max of 20 players online: Notch, Alex
// Aeltere Versionen schreiben "max of 20 players online", ganz alte
// "There are 2/20 players online". Alle drei werden erkannt; bei einer
// unbekannten Form gibt es raw zurueck statt einer geratenen Zahl.
//
// Der Befehl ist FEST ("list") - hier kommt kein Nutzereingabe an.
export function parsePlayerList(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { online: [], count: 0, max: null, raw: '' };

  const m = text.match(/There are\s+(\d+)\s+of a max of\s+(\d+)\s+players online:?\s*(.*)$/is);
  if (m) {
    const count = Number(m[1]);
    const max = Number(m[2]);
    const rest = String(m[3] ?? '').trim();
    const online = rest ? rest.split(/,\s*/).map((s) => s.trim()).filter(Boolean) : [];
    return { online, count, max, raw: text };
  }

  const alt = text.match(/There are\s+(\d+)\/(\d+)\s+players online:?\s*(.*)$/is);
  if (alt) {
    const count = Number(alt[1]);
    const max = Number(alt[2]);
    const rest = String(alt[3] ?? '').trim();
    const online = rest ? rest.split(/,\s*/).map((s) => s.trim()).filter(Boolean) : [];
    return { online, count, max, raw: text };
  }

  // Unbekannte Form: keine geratene Zahl, nur der Rohtext.
  return { online: [], count: null, max: null, raw: text };
}

export async function serverSpieler(swordId, { run = execFileAsync } = {}) {
  const id = String(swordId ?? '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    return { ok: false, error: 'Ungültige Server-ID', code: 2 };
  }

  try {
    const { stdout } = await run('sudo', ['-n', RCON_CTL, 'players', id]);
    return { ok: true, ...parsePlayerList(stdout) };
  } catch (err) {
    const stderr = String(err.stderr ?? '').trim();
    const code = typeof err.code === 'number' ? err.code : null;
    const meldung = stderr || err.message;
    if (/Verbindung fehlgeschlagen|ECONNREFUSED/i.test(meldung)) {
      return { ok: false, error: 'Server nicht erreichbar (RCON) – läuft er?', code };
    }
    return { ok: false, error: meldung, code };
  }
}

// --- 7 Days to Die: Spielerzahl ueber Telnet --------------------------------
// 7d2d hat kein RCON. Der Befehl "lp" (= listplayers) antwortet:
//   Total of 0 in the game
// Bei Spielern haengt 7d2d die Liste an - die Form habe ich hier NICHT
// belegen koennen (niemand war online). Deshalb wird die Zahl gelesen und
// der Rest als raw mitgegeben; die Namen werden NICHT geraten.
export function parse7d2dPlayers(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { online: [], count: null, max: null, raw: '' };

  // Der Helfer stellt das Maximum aus der Config voran:
  //   MAXPLAYERS=8
  //   Total of 0 in the game
  // Der Telnet-Befehl selbst liefert es NICHT - ohne diese Zeile gaebe es
  // keine Ampel (kein Verhaeltnis ohne Nenner).
  const mm = text.match(/^MAXPLAYERS=(\d+)/im);
  const max = mm ? Number(mm[1]) : null;

  const m = text.match(/Total of\s+(\d+)\s+in the game/i);
  if (!m) return { online: [], count: null, max, raw: text };
  return { online: [], count: Number(m[1]), max, raw: text };
}

export async function telnetSpieler(swordId, { run = execFileAsync } = {}) {
  const id = String(swordId ?? '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    return { ok: false, error: 'Ungültige Server-ID', code: 2 };
  }

  try {
    const { stdout } = await run('sudo', ['-n', TELNET_CTL, 'players', id]);
    return { ok: true, ...parse7d2dPlayers(stdout) };
  } catch (err) {
    const stderr = String(err.stderr ?? '').trim();
    const code = typeof err.code === 'number' ? err.code : null;
    const meldung = stderr || err.message;
    if (/Verbindung fehlgeschlagen|ECONNREFUSED|Zeitueberschreitung/i.test(meldung)) {
      return { ok: false, error: 'Server nicht erreichbar (Telnet) – läuft er?', code };
    }
    return { ok: false, error: meldung, code };
  }
}

// --- TeamSpeak 6: Spielerzahl ueber ServerQuery -----------------------------
// TS6 hat kein RCON und kein "list". Die Nutzerliste heisst "clientlist" und
// liefert EINE Zeile pro Client:
//   cid=1 clid=16 client_database_id=1 client_nickname=serveradmin client_type=1
//   cid=3 clid=1 client_database_id=13 client_nickname=Teutates11 client_type=0
//
// client_type=1 ist der Query-Client SELBST (der gerade fragt), 0 ist ein
// echter Nutzer. Wer blind die Zeilen zaehlt, zaehlt sich immer mit - dann
// steht "1" da, wenn der Server leer ist. Deshalb NUR client_type=0.
//
// Ein "max" gibt es bei TS6 NICHT: "serverinfo" liefert kein
// virtualserver_maxclients (nur reserved_slots=0), und tsserver.yaml traegt
// keinen max_clients-Schluessel. Also count ohne max - die Karte zeigt dann
// die reine Zahl ohne Ampel, genau wie bei 7d2d. Keinen Nenner erfinden.
//
// Der Nickname ist das einzige Feld, das Leerzeichen enthalten kann. In der
// Anfrage-Antwort bleibt er damit das LETZTE Feld einer Zeile. Deshalb wird
// per Regex gelesen (key= bis zum naechsten " key=") statt per split(' ').
export function parseTs6Clientlist(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { online: [], count: null, max: null, raw: '' };

  // Keine verwertbaren Zeilen (Server antwortet etwas anderes) -> count null,
  // NICHT 0. Der Unterschied "0 Nutzer" vs "Antwort unlesbar" muss bleiben.
  if (!/client_type=/i.test(text)) return { online: [], count: null, max: null, raw: text };

  const online = [];
  for (const zeile of text.split(/\r?\n/)) {
    if (!zeile.trim()) continue;
    const typ = zeile.match(/(?:^|\s)client_type=(\d+)/i);
    if (!typ || typ[1] !== '0') continue;   // Query-Client (1) raus
    // Nickname bis zum letzten " client_type=" - das Feld folgt in der
    // TS6-Antwort immer danach. Fallback: bis Zeilenende.
    const nick = zeile.match(/(?:^|\s)client_nickname=([\s\S]*?)\s+client_type=\d+\s*$/i)
      || zeile.match(/(?:^|\s)client_nickname=([\s\S]*)$/i);
    online.push(nick ? nick[1].trim().replace(/\\s/g, ' ') : '');
  }
  return { online, count: online.length, max: null, raw: text };
}

export async function ts6Spieler(swordId, { run = execFileAsync } = {}) {
  const id = String(swordId ?? '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    return { ok: false, error: 'Ungültige Server-ID', code: 2 };
  }

  try {
    const { stdout } = await run('sudo', ['-n', TS6_CTL, 'send', id, 'clientlist']);
    return { ok: true, ...parseTs6Clientlist(stdout) };
  } catch (err) {
    const stderr = String(err.stderr ?? '').trim();
    const code = typeof err.code === 'number' ? err.code : null;
    const meldung = stderr || err.message;
    if (/Verbindung fehlgeschlagen|ECONNREFUSED|fetch failed|bad port|Zeitüberschreitung|Zeitueberschreitung/i.test(meldung)) {
      return { ok: false, error: 'Server nicht erreichbar (ServerQuery) – läuft er?', code };
    }
    if (/invalid api key|invalid apikey/i.test(meldung)) {
      return { ok: false, error: 'ServerQuery-API-Key ungültig oder abgelaufen', code };
    }
    return { ok: false, error: meldung, code };
  }
}

// --- TeamSpeak 6: ServerQuery -----------------------------------------------
// TeamSpeak kennt kein RCON. Die Schnittstelle heisst ServerQuery und laeuft
// in TS6 ausschliesslich ueber HTTP (JSON) oder SSH. Hier: HTTP auf
// 127.0.0.1:10080, nur loopback.
//
// Der TS6-Client blockt bewusst Ports wie 10080 nicht - er ist ein eigener
// Client (http.request), kein fetch. Siehe tools/ts6-query.mjs.
//
// WICHTIG: TeamSpeak-Befehle heissen anders als Minecraft-Befehle. "list"
// gibt es nicht, die Spielerliste heisst "clientlist". Die Befehle gehen
// unveraendert an den Server - der Helfer prueft Zeichen und Sperrliste.
//
// Recht: sword.console.write (admin + superuser) - ein TS-Befehl kann
// Clients kicken oder bannen.
export async function ts6Befehl(swordId, befehl, { run = execFileAsync } = {}) {
  const id = String(swordId ?? '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    return { ok: false, error: 'Ungültige Server-ID', code: 2 };
  }
  const cmd = String(befehl ?? '');
  if (!cmd.trim()) {
    return { ok: false, error: 'Leerer Befehl', code: 2 };
  }

  try {
    const { stdout } = await run('sudo', ['-n', TS6_CTL, 'send', id, cmd]);
    return { ok: true, antwort: String(stdout ?? '').trim() };
  } catch (err) {
    const stderr = String(err.stderr ?? '').trim();
    const code = typeof err.code === 'number' ? err.code : null;
    const meldung = stderr || err.message;

    // Verbindungsfehler klar benennen, damit der Nutzer nicht "Befehl falsch"
    // liest, wo "Server laeuft nicht" gilt.
    // WICHTIG: der Client meldet Verbindungsprobleme mit mehreren Wortlauten.
    // "Verbindung fehlgeschlagen" (unser Text), "fetch failed"/"bad port"
    // (Node/undici), ECONNREFUSED (Kernel). Alle muessen als "Server nicht
    // erreichbar" gelten - sonst macht die Route daraus ein 400 und der Nutzer
    // liest "Befehl falsch", wo in Wahrheit die Verbindung scheitert.
    // Genau das ist am 2026-11-12 passiert (Felix sah "HTTP 400" bei clientlist).
    if (/Verbindung fehlgeschlagen|ECONNREFUSED|fetch failed|bad port|Zeitüberschreitung|Zeitueberschreitung/i.test(meldung)) {
      return { ok: false, error: 'Server nicht erreichbar (ServerQuery) – läuft er?', code };
    }
    if (/invalid api key|invalid apikey/i.test(meldung)) {
      return { ok: false, error: 'ServerQuery-API-Key ungültig oder abgelaufen', code };
    }
    return { ok: false, error: meldung, code };
  }
}
