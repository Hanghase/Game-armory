// Game-Armory - Installer
// Legt einen neuen Gameserver an: Zielordner, ZIP entpacken, RCON-Passwort,
// server.properties (RCON), Rack-SCHABLONE + Sword-INSTANZ und systemd-Unit.
//
// SICHERHEIT / RECHTE:
//   * Es gibt KEINE freien Shell-Aufrufe aus Nutzereingaben. Alle externen
//     Kommandos laufen ueber runCmd() (execFile, ohne Shell) mit festen
//     Argumenten.
//   * Alle systemd-Eingriffe laufen ueber die klar umgrenzten Helper
//     systemWriteService() / systemctl(), damit man spaeter sauber auf
//     sudo-Regeln umstellen kann (nur diese beiden Funktionen brauchen root).
//   * eula.txt wird NIE automatisch angefasst (Compliance) - der Betreiber
//     muss die EULA bewusst selbst akzeptieren. Der Installer meldet das
//     im Ergebnis.
//   * Validierung: id ^[a-z0-9][a-z0-9-]{1,30}$, Port 1024-65535, Name <= 60.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdir, writeFile, readFile, rm, chmod, stat, access,
} from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, isAbsolute } from 'node:path';

import { extractToTemp, extractTarballToTemp, replacePackContents, validatePackZip, PackError, listTarball } from './pack.js';
import { getRack, getRacks, loadRacks } from './racks.js';
import { getMod, getFiles, getDownloadUrl, downloadFile } from './curseforge.js';

const execFileAsync = promisify(execFile);

export const MINECRAFT_ROOT = '/opt/minecraft';
export const ARMORY_ROOT = '/opt/game-armory';
export const RACKS_DIR = join(ARMORY_ROOT, 'racks');      // Schablonen (*.rack.json)
// Ueber ARMORY_SWORDS_DIR umlenkbar, damit Tests nicht in die echte
// Instanzliste schreiben. Ein Test, der eine echte Sword-Datei hinterlaesst,
// macht aus einem gruenen Lauf einen veraenderten Dienst (2026-12-14: der
// Vaultwarden-Test legte swords/vaultwarden.sword.json mit Temp-Pfad an).
export const SWORDS_DIR = process.env.ARMORY_SWORDS_DIR || join(ARMORY_ROOT, 'swords');
export const DATA_DIR = join(ARMORY_ROOT, 'data');
export const SYSTEMD_DIR = '/etc/systemd/system';
// Privilegierter Install-Helfer (siehe /etc/sudoers.d/armory). Die Armory laeuft
// unprivilegiert; alle root-pflichtigen Install-Schritte gehen ueber dieses Skript.
export const INSTALL_HELPER = '/usr/local/bin/armory-install-helper';
// Docker-Helfer: armory hat keinen Socket-Zugriff (waere root-aequivalent).
export const DOCKER_CTL = '/usr/local/bin/armory-docker-ctl';
// Laufzeit-Steuerung (start/stop/restart/logs). Getrennt vom Install-Helfer,
// weil dieser Units schreibt und keine Dienste startet (Audit-Fix B22).
export const SERVICE_HELPER = '/usr/local/bin/armory-service-ctl';
// Privilegierter Steam-Helfer: SteamCMD-Setup + App-Installationen.
// Zugangsdaten gehen ausschliesslich per STDIN (nie als Argument -> kein ps-Leak).
export const STEAM_HELPER = '/usr/local/bin/armory-steam-helper';
export const SERVICE_CTL = '/usr/local/bin/armory-service-ctl';
const GAME_ROOTS = { minecraft: '/opt/minecraft', '7d2d': '/opt/7d2d', teamspeak6: '/opt/teamspeak6', satisfactory: '/opt/satisfactory' };
const ARMORY_SCRIPT = join(ARMORY_ROOT, 'tools', 'rcon-stop.mjs');

const ID_RE = /^[a-z0-9][a-z0-9-]{1,30}$/;
const SERVICE_RE = /^[a-zA-Z0-9@._-]+\.service$/;
const SYSTEMCTL_ACTIONS = ['daemon-reload', 'enable', 'disable', 'start', 'stop', 'restart'];

export class InstallerError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'InstallerError';
    this.status = status;
    // Marker fuer den zentralen Error-Handler (M2, 2026-10-31): nur mit
    // userMessage=true geht message nach aussen. Diese Klasse traegt eine fuer
    // Menschen geschriebene Meldung, keine Bibliotheks-Interna.
    // (Bewusst NICHT `expose`: das setzt body-parser selbst bei Parser-Fehlern.)
    this.userMessage = true;
  }
}

// --- Validierung -----------------------------------------------------------

export function validateInstallInput({ id, name, port }) {
  if (!id || !ID_RE.test(id)) {
    throw new InstallerError(
      'Ungültige ID: nur a-z, 0-9 und "-"; 2-31 Zeichen; muss mit Buchstabe/Zahl beginnen.',
    );
  }
  if (!name || String(name).trim().length === 0) {
    throw new InstallerError('Name fehlt.');
  }
  if (String(name).length > 60) {
    throw new InstallerError('Name zu lang (max. 60 Zeichen).');
  }
  // Bugfix 2026-10-26 (Audit): name landet in der systemd-Unit (Description= und
  // als Kommentarzeile). Ein Zeilenumbruch wuerde dort echte Direktiven anlegen
  // (z.B. ExecStartPre=). Steuerzeichen sind nie Teil eines Servernamens.
  if (/[\x00-\x1f\x7f]/.test(String(name))) {
    throw new InstallerError('Name enthält Steuerzeichen (Zeilenumbrüche sind nicht erlaubt).');
  }
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) {
    throw new InstallerError('Ungültiger Port (1024-65535).');
  }
  return { id, name: String(name).trim(), port: p };
}

// --- System-Helper (brauchen root) -----------------------------------------

// Feste, argumentbasierte Kommandos - nie aus Nutzereingaben zusammengesetzt.
async function runCmd(cmd, args) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args);
    return { ok: true, stdout, stderr };
  } catch (err) {
    return { ok: false, stdout: err.stdout ?? '', stderr: err.stderr ?? '', error: err.message };
  }
}

// Wie runCmd, aber schiebt `input` auf STDIN (fuer den Unit-Inhalt beim Helfer).
async function runCmdWithInput(cmd, args, input, { onLine = null } = {}) {
  const { spawn } = await import('node:child_process');
  return new Promise((resolve) => {
    const child = spawn(cmd, args);
    let stdout = '';
    let stderr = '';
    // Zeilenweise Auswertung: SteamCMD schreibt Fortschritt auf STDOUT.
    // Der Helper leitet per `tee` live weiter - hier darf also nicht
    // gepuffert werden, sonst ist der Fortschritt erst nach dem Ende da.
    let stdoutTail = '';
    const handleChunk = (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (!onLine) return;
      stdoutTail += text;
      let nl;
      while ((nl = stdoutTail.indexOf('\n')) >= 0) {
        const line = stdoutTail.slice(0, nl);
        stdoutTail = stdoutTail.slice(nl + 1);
        if (line.trim()) { try { onLine(line); } catch { /* Callback-Fehler ignorieren */ } }
      }
    };
    child.stdout.on('data', handleChunk);
    // SteamCMD schreibt Fortschritt teils auf STDERR -> auch dort auswerten.
    child.stderr.on('data', (c) => {
      const text = c.toString();
      stderr += text;
      if (onLine && text.trim()) {
        for (const line of text.split('\n')) {
          if (line.trim()) { try { onLine(line); } catch { /* ignorieren */ } }
        }
      }
    });
    child.on('error', (err) => resolve({ ok: false, stdout, stderr, error: err.message }));
    child.on('close', (code) => resolve({
      ok: code === 0, stdout, stderr, error: code === 0 ? undefined : `exit ${code}`,
    }));
    if (input !== undefined && input !== null) child.stdin.write(input);
    child.stdin.end();
  });
}

// --- SteamCMD-Fortschritt ----------------------------------------------------
// SteamCMD schreibt Zeilen wie:
//   Update state (0x61) downloading, progress: 43.21 (7612345678 / 17607545324)
//   Update state (0x81) verifying update, progress: 12.01 (...)
//   Update state (0x101) committing, progress: 90.26 (...)
//   Success! App '294420' fully installed.
// Die 0x-Prefix sind Bitmasken, keine festen Werte (0x61 = running|download|active).
// Daher auf die enthaltenen Bits pruefen, nicht auf exakte Zahlen.
const STEAM_PHASES = [
  { bit: 0x20, label: 'Download', verb: 'Lade herunter' },
  { bit: 0x80, label: 'Verifizierung', verb: 'Pruefe Dateien' },
  { bit: 0x100, label: 'Installation', verb: 'Installiere Dateien' },
  { bit: 0x200, label: 'Update', verb: 'Schliesse Update ab' },
];

// Parst eine SteamCMD-Zeile. Gibt { phase, percent } oder null zurueck.
export function parseSteamProgress(line) {
  if (!line) return null;
  const success = /Success!\s+App\s+'?\d+'?\s+fully installed/i.test(line);
  if (success) return { phase: 'Installation', percent: 100, done: true };

  const m = line.match(/Update state \((0x[0-9a-fA-F]+)\)\s*([a-z ]*?),\s*progress:\s*([0-9.]+)/i);
  if (!m) return null;
  const state = parseInt(m[1], 16);
  const percent = Math.max(0, Math.min(100, Number(m[3])));
  // Reihenfolge zaehlt: commit (0x100) vor download (0x20) pruefen, sonst
  // wuerde eine Kombination falsch als Download gedeutet.
  const ordered = [...STEAM_PHASES].reverse();
  for (const p of ordered) {
    if (state & p.bit) return { phase: p.label, percent, done: false };
  }
  // 0x0 = unknown -> nur ein Abschluss-Marker, kein Fortschritt.
  if (state === 0) return { phase: 'Installation', percent: null, done: true };
  return null;
}

// systemctl mit Whitelist - der einzige Ort, der systemctl aufruft.
// Aufrufformen: ['daemon-reload'] ODER ['enable', 'atm11.service'] etc.
// Die Aktion ist das ERSTE Argument; ein folgender Service-Name ist optional.
export async function systemctl(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new InstallerError('systemctl: leere Argumentliste');
  }
  const action = args[0];
  const target = args.length > 1 ? args[1] : null;
  if (!SYSTEMCTL_ACTIONS.includes(action)) {
    throw new InstallerError(`systemctl: unerlaubte Aktion ${action}`);
  }
  if (target !== null && !SERVICE_RE.test(target)) {
    throw new InstallerError(`systemctl: ungültiger Service-Name ${target}`);
  }
  // Ueber den Install-Helfer (sudo), da die Armory unprivilegiert laeuft.
  if (action === 'daemon-reload') {
    return runCmd('sudo', ['-n', INSTALL_HELPER, 'daemon-reload']);
  }
  if (action === 'enable' && target !== null) {
    return runCmd('sudo', ['-n', INSTALL_HELPER, 'enable', target]);
  }
  // disable gehoert ins Paar mit enable: ohne diesen Zweig warf jede Sword-
  // Loeschung hier ab (Bugfix 2026-10-26).
  if (action === 'disable' && target !== null) {
    return runCmd('sudo', ['-n', INSTALL_HELPER, 'disable', target]);
  }
  // Laufzeit-Aktionen (Audit-Fix 2026-10-31, B22). start/stop/restart standen
  // in SYSTEMCTL_ACTIONS, hatten aber keinen Zweig - jeder Klick im Panel warf
  // "Aktion nicht ueber Helfer abbildbar". Sie laufen NICHT ueber den
  // Install-Helfer (der schreibt Units, kennt aber kein start/stop), sondern
  // ueber armory-service-ctl. Der prueft zusaetzlich, dass der Service als
  // Sword registriert ist - auch hier, damit der Fehler frueh und klar kommt.
  if (action === 'start' || action === 'stop' || action === 'restart') {
    if (target === null) {
      throw new InstallerError(`systemctl: ${action} braucht einen Service-Namen`);
    }
    return runCmd('sudo', ['-n', SERVICE_HELPER, action, target]);
  }
  throw new InstallerError(`systemctl: Aktion nicht über Helfer abbildbar: ${action}`);
}

// Schreibt eine systemd-Unit nach /etc/systemd/system/<name>.service.
// Der Inhalt darf mit Kommentarzeilen (#) beginnen; entscheidend ist, dass eine
// [Unit]-Sektion vorhanden ist (sonst ist die Unit unbrauchbar).
async function systemWriteService(name, content) {
  if (!SERVICE_RE.test(name)) throw new InstallerError(`Ungültiger Unit-Name: ${name}`);
  if (typeof content !== 'string' || !content.split('\n').some((l) => l.trim() === '[Unit]')) {
    throw new InstallerError('Ungültiger Unit-Inhalt (keine [Unit]-Sektion gefunden)');
  }
  // Schreiben nach /etc/systemd/system braucht root -> ueber den Install-Helfer.
  // Der Inhalt geht per STDIN, damit nie ein Dateipfad von aussen kommt.
  const res = await runCmdWithInput('sudo', ['-n', INSTALL_HELPER, 'write-unit', name], content);
  if (!res.ok) throw new InstallerError(`Unit schreiben fehlgeschlagen: ${res.stderr || res.error}`);
  return join(SYSTEMD_DIR, name);
}

/**
 * Traegt ein Verzeichnis als ReadWritePaths-Ausnahme der Armory-Unit ein.
 *
 * WARUM DAS NOETIG IST (2026-12-13): game-armory.service laeuft mit
 * ProtectSystem=strict. Alles ausserhalb der eingetragenen ReadWritePaths ist
 * damit read-only - auch fuer den Docker-Update-Helfer, denn `sudo` erbt die
 * Sandbox des Aufrufers. Ein Compose-Stack ausserhalb der Liste konnte sein
 * eigenes Update nicht fahren ("Read-only file system" in der Schreibprobe),
 * obwohl das Verzeichnis auf dem Host rw liegt.
 *
 * WARUM ES NICHT FEST IN DER UNIT STEHT: bei einem fremden Kunden liegt der
 * Stack nicht unter /opt/nextcloud. Ein fest eingetragener Pfad waere dort
 * falsch. ReadWritePaths verlangt ausserdem, dass der Pfad EXISTIERT - fehlt
 * er, startet die Unit mit 226/NAMESPACE gar nicht mehr. Deshalb ein Drop-in
 * genau fuer das Verzeichnis, das auf diesem System wirklich benutzt wird.
 *
 * @param {string} dir  absolutes Verzeichnis, unter /opt oder /srv
 * @returns {Promise<{ok: boolean, output?: string, error?: string}>}
 */
async function sandboxRw(dir) {
  if (typeof dir !== 'string' || !dir.startsWith('/')) {
    return { ok: false, error: `sandbox-rw: Pfad muss absolut sein (${JSON.stringify(dir)})` };
  }
  if (dir.includes('..')) {
    return { ok: false, error: 'sandbox-rw: Pfad enthält ".."' };
  }
  if (!(dir.startsWith('/opt/') || dir.startsWith('/srv/'))) {
    return { ok: false, error: `sandbox-rw: Verzeichnis muss unter /opt oder /srv liegen (${dir})` };
  }
  return runCmd('sudo', ['-n', INSTALL_HELPER, 'sandbox-rw', 'game-armory.service', dir]);
}

// Datei in ein Compose-Verzeichnis schreiben - ueber den Helfer.
//
// WARUM NICHT writeFile: die Armory laeuft mit ProtectSystem=strict. /opt ist
// fuer den Dienst read-only, und sudo erbt die Sandbox. Ein direktes writeFile
// scheitert mit "Read-only file system" (live 2026-12-13, Felix' Vaultwarden:
// der Ordner wurde angelegt, die Compose-Datei dann nicht mehr geschrieben).
//
// Der Helfer laeuft als root, aber ebenfalls IN der Sandbox - deshalb wird das
// Drop-in vorher gesetzt (mkdir-tree-rw). Weil das erneute Laden der Unit den
// laufenden Prozess nicht rueckwirkend befreit, schreibt der HELFER die Datei:
// sein Prozess startet frisch, mit den dann gueltigen Rechten.
async function schreibeUeberHelfer(zielPfad, inhalt) {
  // write-file setzt umask 077 selbst - 600 fuer die .env kommt also ohne
  // eigenes Argument zustande (nachgeprueft, nicht angenommen).
  return runCmdWithInput('sudo', ['-n', INSTALL_HELPER, 'write-file', 'armory', zielPfad], inhalt);
}

async function pathExists(p) {
  try { await access(p); return true; } catch { return false; }
}

// --- RCON & server.properties ----------------------------------------------

function randomPassword(len = 32) {
  // URL-safe ohne Sonderzeichen, damit es gefahrlos in Properties-Datei passt.
  return randomBytes(len).toString('base64').replace(/[+/=]/g, '').slice(0, len);
}

async function writeRconPassword(id, serviceUser) {
  const path = join(DATA_DIR, `${id}-rcon.password`);
  await mkdir(DATA_DIR, { recursive: true });
  const pw = randomPassword(32);
  // Schreiben UND Eigentuemer setzen in EINEM Schritt ueber den Helfer.
  // Grund: Nach dem ersten Install gehoert die Datei dem Service-User (600);
  // armory kann sie dann nicht mehr selbst ueberschreiben.
  const res = await runCmdWithInput('sudo', ['-n', INSTALL_HELPER, 'write-file', serviceUser, path], pw);
  if (!res.ok) {
    throw new InstallerError(`RCON-Passwort konnte nicht geschrieben werden: ${res.stderr || res.error}`);
  }
  return { path, password: pw };
}

// Numerische uid/gid eines Users ermitteln ('id -u' / 'id -g').
// Hinweis: Nach der Umstellung auf den Install-Helfer werden uid/gid nicht mehr
// gebraucht (chown laeuft ueber den Helfer und arbeitet mit Usernamen). Funktion
// bleibt als kleine Lesehilfe erhalten, ist aber derzeit ungenutzt.
// eslint-disable-next-line no-unused-vars
async function userIds(username) {
  const [{ stdout: u }, { stdout: g }] = await Promise.all([
    runCmd('id', ['-u', username]),
    runCmd('id', ['-g', username]),
  ]);
  const uid = Number(String(u).trim());
  const gid = Number(String(g).trim());
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) {
    throw new InstallerError(`Konnte uid/gid für ${username} nicht ermitteln`);
  }
  return { uid, gid };
}

// Setzt/ergaenzt RCON- UND Spielport-Zeilen in server.properties. Fuer den
// Neu-Install wird die Datei IMMER geschrieben (es gibt noch keine User-Datei).
// Bei vorhandener Datei wird nur ergaenzt, was fehlt (bestehende Werte bleiben).
//
// WICHTIG: server-port wird ebenfalls gesetzt. Ohne das behaelt jedes Pack
// seinen Standardport (25565) aus dem Modpack, und jeder weitere Server auf
// demselben Host kollidiert beim Start mit "Address already in use".
export async function ensureRconProperties(propertiesPath, { port, password, serverPort = null }) {
  let content = '';
  let existed = false;
  try {
    content = await readFile(propertiesPath, 'utf8');
    existed = true;
  } catch { /* neu anlegen */ }

  // Audit-Fix 2026-10-30 (B04): query.port stand auf dem RCON-Port. Bei atm11
  // belegt: rcon.port=25576, server-port=25566, query.port=25576. Minecrafts
  // Query laeuft ueber UDP, RCON ueber TCP - der Server startet deshalb, aber
  // Query antwortet auf dem RCON-Port statt auf dem Spielport, und jeder
  // Portscanner sieht dort den falschen Dienst.
  // Der Parameter 'port' ist der RCON-Port; der Spielport kommt als serverPort.
  const want = {
    'enable-rcon': 'true',
    'rcon.password': password,
    'rcon.port': String(port),
    'enable-query': 'true',
  };
  // Spielport nur setzen, wenn ausdruecklich uebergeben. Ohne Angabe bleibt
  // das Pack-Verhalten erhalten (Rueckwaertskompatibilitaet fuer Aufrufer,
  // die nur RCON pflegen wollen).
  if (serverPort !== null && serverPort !== undefined) {
    want['server-port'] = String(serverPort);
    // Query lauscht auf dem Spielport; RCON bleibt separat.
    want['query.port'] = String(serverPort);
  }

  const seen = new Set();
  const lines = content.split(/\r?\n/).map((line) => {
    const m = line.match(/^\s*([^#=]+?)\s*=/);
    if (m) {
      const key = m[1].trim();
      if (key in want && !seen.has(key)) {
        seen.add(key);
        return `${key}=${want[key]}`;
      }
    }
    return line;
  });

  for (const [key, val] of Object.entries(want)) {
    if (!seen.has(key)) lines.push(`${key}=${val}`);
  }

  await writeFile(propertiesPath, lines.filter((l, i, a) => !(i === a.length - 1 && l === '')).join('\n') + '\n');
  return { existed, updated: [...Object.keys(want)] };
}

// --- systemd-Unit ----------------------------------------------------------

// Optionales Environment=-Feld fuer die Java-Version des Servers. Muster:
//   Environment=<ID_UPPER>_JAVA=/pfad/zu/java
// Wird beim Install NICHT gesetzt (der Pack startet ueber PATH-java), aber beim
// Lesen eines BESTEHENDEN Racks beruecksichtigt (siehe detectRequiredJavaVersion
// bzw. resolveInstalledJavaVersion), damit auch Server mit eigener JVM korrekt
// geprueft werden.
// Setzt {ports.<name>} in Startargumenten ein (2026-11-02).
// Warum ein harter Fehler bei unbekanntem Platzhalter: ein woertliches
// "-Port={ports.game}" wuerde den Server mit falschem Port starten - oder
// gar nicht. Ein Abbruch beim Bauen der Unit ist billiger als ein Server,
// der scheinbar laeuft und auf einem Port horcht, den niemand erwartet.
function resolveStartArgs(args, ports) {
  const map = ports && typeof ports === 'object' ? ports : {};
  return args.map((a) => String(a).replace(/\{ports\.([A-Za-z0-9_-]+)\}/g, (_m, key) => {
    const v = map[key];
    if (!Number.isInteger(v)) {
      throw new InstallerError(`Startargument "${a}": Port "${key}" ist im Rack nicht definiert`);
    }
    return String(v);
  }).replace(/\{ports\.[^}]*\}/g, (m) => {
    throw new InstallerError(`Startargument "${a}": unbekannter Platzhalter ${m}`);
  }));
}

// Einfaches Quoting fuer die Unit-Zeile: Worte ohne Sonderzeichen bleiben nackt,
// alles andere wird in Anfuehrungszeichen gesetzt (systemd zerlegt ExecStart an
// Leerzeichen, fuehrt aber KEINE Shell-Expansion aus).
function shellQuote(a) {
  const str = String(a);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(str) ? str : `"${str.replace(/"/g, '\\"')}"`;
}

function buildUnit({ id, name, user, workingDir, startScript, startArgs = null, ports = null }) {
  // Argumente aus dem Rack (2026-11-02). Warum das noetig wurde: die Unit stand
  // fest auf 'startserver.sh -configfile=...'. Satisfactory heisst aber
  // 'FactoryServer.sh' und braucht -Port=/-ReliablePort= statt -configfile.
  // Ohne Rack-Angabe bleibt es beim alten Verhalten (Rueckwaertsvertraeglich).
  const argLine = Array.isArray(startArgs) && startArgs.length > 0
    ? ' ' + resolveStartArgs(startArgs, ports).map(shellQuote).join(' ')
    : '';
  return `# Game-Armory: automatisch erzeugte Unit fuer ${name}
[Unit]
Description=${name} Minecraft Server (Game-Armory)
After=network.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${workingDir}
ExecStart=/bin/bash ${join(workingDir, startScript)}${argLine}

# Sauberer Stop via RCON (Welt speichern), danach SIGTERM als Fallback.
# Audit-Fix 2026-10-30 (B05): systemd fuehrt KEINE Shell-Substitution aus. Das
# frueher hier stehende $(cat ...) kam woertlich an, der RCON-Stop schlug fehl
# und der Server wurde nur per SIGTERM beendet (Welt nicht gespeichert).
# Jetzt wird der DATEIPFAD uebergeben; tools/rcon-stop.mjs liest ihn selbst.
ExecStop=/usr/bin/node ${ARMORY_SCRIPT} --password-file /opt/game-armory/data/${id}-rcon.password

Restart=on-abnormal
RestartSec=10
StandardOutput=append:/var/log/${id}/${id}.log
StandardError=append:/var/log/${id}/${id}.err

TimeoutStopSec=180
KillSignal=SIGTERM

[Install]
WantedBy=multi-user.target
`;
}

// --- Rack-Schablone + Sword-Instanz ----------------------------------------

// Rack-SCHABLONE (Spieltyp-Adapter): id, name, tier, game + Loader/Quelle/Java.
// KEIN port/control/logs/rcon - das ist Sache der Sword-Instanz.
function buildRackTemplate({ id, name, javaVersion = null, projectId = null }) {
  return {
    $schema: './rack.schema.json',
    id,
    name,
    description: `Von Game-Armory installiert (${new Date().toISOString()})`,
    icon: 'minecraft',
    game: 'minecraft',
    loader: 'neoforge',
    tier: 'free',
    licenseRequired: false,
    source: {
      type: 'curseforge',
      // Audit-Fix 2026-10-30 (B06): stand hier fest auf null. Folge: atm10/atm11
      // meldeten dauerhaft "keine projectId im Rack" und die Versionspruefung
      // lief nie. Die modId kennt der Aufrufer - sie muss nur durchgereicht werden.
      projectId: projectId ?? null,
    },
    // Vom Pack verlangte Java-Hauptversion (aus startserver.sh/-.bat); null = unbekannt.
    javaRequired: javaVersion,
  };
}

// Sword-INSTANZ: konkreter laufender Server (Port, Service, RCON, Welt-Pfad, User).
// Hinweis: game steht NICHT mehr hier - es wird beim Laden aus dem Rack abgeleitet
// (siehe swords.js). Das Rack ist die einzige Quelle fuer das Spiel.
function buildSword({ id, name, port, user, workingDir, startScript, rconPort, javaVersion = null, javaInstalled = null, javaWarning = null, installedVersion = null, installedVersionSource = null }) {
  return {
    $schema: './sword.schema.json',
    id,
    rack: id,
    name,
    port: Number(port),
    protocol: 'tcp',
    control: {
      type: 'systemd',
      service: `${id}.service`,
      user,
      workingDir,
      startScript,
    },
    logs: {
      type: 'file',
      path: `/var/log/${id}/${id}.log`,
    },
    rcon: {
      host: '127.0.0.1',
      port: rconPort,
      passwordFile: `/opt/game-armory/data/${id}-rcon.password`,
    },
    update: {
      source: 'curseforge',
      // Audit-Fix 2026-10-30 (B06): stand hier fest auf null. updater.js:464
      // liest sword.update.projectId, installRoutes.js:663 ebenso - ohne Wert
      // scheitert jedes Update mit "Kein CurseForge-Projekt (modId) vorhanden".
      projectId: projectId ?? null,
      enabled: true,
      keep: ['world', 'server.properties', 'ops.json', 'whitelist.json', 'banned-ips.json', 'banned-players.json', 'eula.txt'],
      backupBeforeUpdate: true,
      keepGenerations: 2,
    },
    tier: 'free',
    // Java-Stand beim Install persistieren (Spec 2026-09-24):
    // javaRequired = vom Pack verlangte Hauptversion, javaInstalled = erkannte
    // installierte Hauptversion, javaWarning = Klartext-Warnung oder null.
    javaRequired: javaVersion,
    javaInstalled,
    javaWarning,
    // Version der installierten Instanz (Spec 2026-10-10): ATM-Pack-Version aus
    // dem ServerFiles-Dateinamen, GitHub-Release-Tag (TS6) oder Neoforge-Fallback.
    // installedVersionSource = woher sie stammt, installedVersionAt = wann.
    installedVersion,
    installedVersionSource,
    installedVersionAt: installedVersion ? Date.now() : null,
  };
}
// --- Java-Versionspruefung -------------------------------------------------

// Liest die im startserver.sh/-.bat GENANNTE Java-Mindestversion.
// Real vorkommendes Muster (ATM-Packs):
//   JAVA_VERSION=$(... -fullversion ... | ... | cut -d'.' -f1)
//   if [ ! "$JAVA_VERSION" -ge 21 ]; then
//       echo "Minecraft 26.1.2 requires Java 25 - found Java $JAVA_VERSION"
// Es gibt also ZWEI Zahlen: die im -ge-Vergleich getestete Minimalzahl (21) und
// die im Echo-Text genannte tatsaechlich geforderte Version (25). Fuer die
// Warnung zaehlt die im Text genannte Zahl; Fallback ist die Vergleichszahl.
// Wird nichts gefunden, gibt die Funktion null zurueck (kein Raten!).
export async function detectRequiredJavaVersion(startScriptPath) {
  let content;
  try {
    content = await readFile(startScriptPath, 'utf8');
  } catch {
    return null;
  }

  // 1) Bevorzugt: "requires Java N" aus dem Echo-Text.
  const echo = content.match(/requires\s+Java\s+(\d+)/i);
  if (echo) return Number(echo[1]);

  // 2) Fallback: die im -ge-Vergleich getestete Zahl.
  const ge = content.match(/-ge\s+(\d+)/);
  if (ge) return Number(ge[1]);

  return null;
}

// Liest die NEOFORGE_VERSION aus einem startserver.sh (ATM-Packs).
//   NEOFORGE_VERSION=21.1.251   ->   "21.1.251"
// Dient als Versions-Fallback, wenn keine Pack-Version (Dateiname/CurseForge)
// bekannt ist. Rueckgabe: Version-String oder null (kein Raten).
export async function detectRequiredNeoforgeVersion(startScriptPath) {
  let content;
  try {
    content = await readFile(startScriptPath, 'utf8');
  } catch {
    return null;
  }
  const m = content.match(/NEOFORGE_VERSION=\s*([0-9][^\s"']*)/);
  return m ? m[1] : null;
}

// Ermittelt die installierte Java-Hauptversion. Reihenfolge:
//   (a) Environment=<ID_UPPER>_JAVA=/pfad/zu/java in der systemd-Unit des Racks
//       (der Pack bevorzugt diese JVM via ${ID_JAVA:-java}),
//   (b) sonst das java auf dem PATH (`java -fullversion` / `java -version`).
// Rueckgabe: { version, source, javaPath } oder null, wenn nichts lesbar ist.
export async function resolveInstalledJavaVersion(rack = null, { log = () => {} } = {}) {
  // (a) Eigene JVM aus der Unit? Environment=<ID_UPPER>_JAVA=/pfad/zu/java
  if (rack?.id && rack?.control?.service) {
    const unitPath = join(SYSTEMD_DIR, rack.control.service);
    let unitContent = '';
    try {
      unitContent = await readFile(unitPath, 'utf8');
    } catch { /* Unit evtl. nicht lesbar */ }
    if (unitContent) {
      const envKey = `${String(rack.id).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_JAVA`;
      const m = unitContent.match(new RegExp(`Environment\\s*=\\s*${envKey}\\s*=\\s*(\\S+)`));
      const envJava = m ? m[1] : null;
      if (envJava) {
        const v = await readJavaMajorVersion(envJava);
        if (v !== null) return { version: v, source: 'unit-environment', javaPath: envJava };
        log(`[java] ${envKey}=${envJava} gesetzt, aber Version nicht lesbar - Fallback auf PATH`);
      }
    }
  }

  // (b) java auf dem PATH.
  const v = await readJavaMajorVersion('java');
  if (v !== null) return { version: v, source: 'path', javaPath: 'java' };
  return null;
}

// Liest die Java-Hauptversion eines ausfuehrbaren java-Binaries.
// "openjdk version \"25.0.4.1\"" bzw. full version "25.0.4.1+1" -> 25.
// "1.8.0_401" -> 8 (altes Schema).
async function readJavaMajorVersion(javaPath) {
  // -fullversion zuerst (eine Zeile), sonst -version (stderr).
  let out = await runCmd(javaPath, ['-fullversion']);
  if (!out.ok || !out.stdout) {
    const alt = await runCmd(javaPath, ['-version']);
    out = { ok: alt.ok, stdout: `${alt.stdout}\n${alt.stderr}` };
  }
  if (!out.ok || !out.stdout) return null;
  const m = out.stdout.match(/version\s+"([0-9][^"]*)"/);
  if (!m) return null;
  const parts = m[1].split('.');
  if (parts[0] === '1' && parts[1]) return Number(parts[1]); // 1.8 -> 8
  return Number(parts[0]);
}

// Vergleicht geforderte und installierte Java-Hauptversion.
// Rueckgabe: { javaVersion, javaInstalled, javaSource, javaPath, javaWarning }.
// javaWarning ist null, wenn alles passt ODER keine Anforderung erkannt wurde.
export async function checkJavaVersion({ startScriptPath, rack = null, id = null, log = () => {} }) {
  const javaVersion = await detectRequiredJavaVersion(startScriptPath);
  if (javaVersion === null) {
    return { javaVersion: null, javaInstalled: null, javaSource: null, javaPath: null, javaWarning: null };
  }

  const installed = await resolveInstalledJavaVersion(rack, { log });
  const prefix = id ? `[install:${id}]` : '[java]';
  if (!installed) {
    const javaWarning = `Pack verlangt Java ${javaVersion}, installierte Java-Version konnte nicht ermittelt werden`;
    log(`${prefix} WARN ${javaWarning}`);
    return { javaVersion, javaInstalled: null, javaSource: null, javaPath: null, javaWarning };
  }

  if (installed.version < javaVersion) {
    const javaWarning = `Pack verlangt Java ${javaVersion}, installiert ist Java ${installed.version}`;
    log(`${prefix} WARN ${javaWarning} (Quelle: ${installed.source} ${installed.javaPath})`);
    return { javaVersion, javaInstalled: installed.version, javaSource: installed.source, javaPath: installed.javaPath, javaWarning };
  }

  log(`${prefix} Java ok: verlangt ${javaVersion}, installiert ${installed.version} (${installed.source})`);
  return { javaVersion, javaInstalled: installed.version, javaSource: installed.source, javaPath: installed.javaPath, javaWarning: null };
}

// --- Gemeinsamer Kern ------------------------------------------------------

export async function ensureUser(id, { workingDir = null } = {}) {
  // Service-User anlegen, falls nicht vorhanden (idempotent, kein Shell).
  // ueber den Install-Helfer, da useradd root braucht.
  const check = await runCmd('id', ['-u', id]);
  if (check.ok) return;
  const add = await runCmd('sudo', ['-n', INSTALL_HELPER, 'useradd', id, ...(workingDir ? [workingDir] : [])]);
  if (!add.ok && !/already exists/.test(add.stderr)) {
    throw new InstallerError(`Service-User ${id} konnte nicht angelegt werden: ${add.stderr || add.error}`);
  }
}

// Handgriffe nach einem abgebrochenen Install (Audit-Fix 2026-10-30, B09).
//
// Problem vorher: brach eine Installation ab, nachdem Service-User und
// Zielordner angelegt waren, blieben beide liegen. Der naechste Versuch scheiterte
// dann an "Zielordner existiert bereits" - und die Meldung sagte nicht, dass ein
// userdel und ein rm -rf noetig sind. Der Betreiber kam ohne Handarbeit nicht weiter.
//
// Bewusst KEIN automatisches Loeschen: ein rm -rf als root ueber das Panel ist mehr
// Risiko als Nutzen. Die Meldung nennt die zwei Zeilen, die helfen.
//
// Gilt ab dem Moment, in dem der Service-User angelegt ist - vorher gibt es nichts
// aufzuraeumen.
function anleitungZumAufraeumen(serviceUser, workDir, { userAngelegt = true } = {}) {
  const zeilen = [''];
  if (userAngelegt) {
    zeilen.push('Angelegt wurde bereits:');
    zeilen.push(`  - Service-User  ${serviceUser}`);
    zeilen.push(`  - Verzeichnis   ${workDir}`);
    zeilen.push('');
    zeilen.push('Vor einem neuen Versuch von Hand entfernen (als root):');
    zeilen.push(`  userdel ${serviceUser}`);
    zeilen.push(`  rm -rf ${workDir}`);
  } else {
    zeilen.push('Vor einem neuen Versuch von Hand entfernen (als root):');
    zeilen.push(`  rm -rf ${workDir}`);
  }
  zeilen.push('');
  zeilen.push('Das Panel hat nichts gelöscht - bewusst, weil ein Löschvorgang als root');
  zeilen.push('über das Panel mehr Risiko traegt als der Nutzen.');
  return zeilen.join('\n');
}

async function installFromSource({ id, name, port, sourceDir, workDir, log, acceptEula = false, acceptedBy = null, packVersion = null, packVersionSource = null, projectId = null }) {
  const service = `${id}.service`;
  const serviceUser = id;
  const rconPort = Number(port) + 10; // Standard: RCON = Spielport + 10
  const startScript = 'startserver.sh';

  // Version der Instanz ermitteln (Spec 2026-10-10): bevorzugt die vom Aufrufer
  // uebergebene Pack-Version (z.B. ATM "8.1" aus ServerFiles-8.1.zip bzw. aus der
  // CurseForge-Datei). Fehlt sie, faellt sie auf die Neoforge-Version aus
  // startserver.sh zurueck - so steht IMMER etwas in der Anzeige.
  let installedVersion = packVersion || null;
  let installedVersionSource = packVersion ? (packVersionSource || 'filename') : null;
  if (!installedVersion) {
    try {
      const nf = await detectRequiredNeoforgeVersion(join(workDir, startScript));
      if (nf) {
        installedVersion = `neoforge ${nf}`;
        installedVersionSource = 'neoforge-startscript';
      }
    } catch { /* kein startserver.sh oder kein NEOFORGE_VERSION -> bleibt null */ }
  }

  log(`[install] Ziel: ${workDir} (User ${serviceUser})`);

  await ensureUser(serviceUser);
  // Workdir anlegen UND dem Service-User geben - ueber den Helfer, weil armory
  // im Game-Root nicht selbst mkdir darf (Owner ist der Service-User).
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-tree', serviceUser, workDir]);
    if (!res.ok) {
      throw new InstallerError(`Arbeitsverzeichnis ${workDir} konnte nicht angelegt werden: ${res.stderr || res.error}`);
    }
  }

  // Pack-Inhalte kopieren (alles aus dem Pack ausser geschuetzten Pfaden;
  // keepConfigs=false -> auch config wird aus dem Pack uebernommen).
  await replacePackContents(sourceDir, workDir, { id: serviceUser, keepConfigs: false, log });

  // RCON-Passwort + server.properties (nur ergaenzen, nie ueberschreiben).
  const { path: pwPath, password } = await writeRconPassword(id, serviceUser);
  log(`[install] RCON-Passwort geschrieben: ${pwPath}`);
  await ensureRconProperties(join(workDir, 'server.properties'), { port: rconPort, password, serverPort: port });

  // eula.txt: wird NUR auf ausdrueckliche Zustimmung (acceptEula === true) gesetzt.
  // Ohne Zustimmung bleibt die Datei unangetastet (Compliance).
  const eulaPath = join(workDir, 'eula.txt');
  let eulaAccepted = false;
  if (acceptEula === true) {
    const stamp = new Date().toISOString();
    const agreedBy = acceptedBy ? ` (${acceptedBy})` : '';
    // Audit-Fix 2026-10-30 (B07): ueber den Helfer schreiben, nicht direkt.
    // workDir gehoert dem Service-User (700); die Armory laeuft als 'armory'
    // und bekommt dort EACCES. Vorher fiel das erst NACH dem Schreibversuch
    // auf - die Erstinstallation brach ab.
    const eulaContent =
      `# Minecraft EULA akzeptiert via Game-Armory am ${stamp}${agreedBy}\n`
      + `# Quelle: https://aka.ms/MinecraftEULA\n`
      + `eula=true\n`;
    const eulaRes = await runCmdWithInput(
      'sudo', ['-n', INSTALL_HELPER, 'write-file', serviceUser, eulaPath], eulaContent,
    );
    if (!eulaRes.ok) {
      throw new InstallerError(
        `eula.txt konnte nicht geschrieben werden: ${eulaRes.stderr || eulaRes.error}`,
      );
    }
    eulaAccepted = true;
    log('[install] eula.txt auf eula=true gesetzt (Betreiber-Zustimmung liegt vor)');
  } else {
    eulaAccepted = await pathExists(eulaPath);
  }

  // Rechte auf den Service-User uebertragen (rekursiv) - ueber den Helfer.
  // Fehler hier ist fatal: sonst kann der Server seine Dateien nicht schreiben.
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'chown-tree', serviceUser, workDir]);
    if (!res.ok) throw new InstallerError(`Rechte auf ${workDir} konnten nicht gesetzt werden: ${res.stderr || res.error}`);
  }
  try { await chmod(join(workDir, startScript), 0o755); } catch { /* Script evtl. nicht vorhanden */ }

  // Java-Mindestversion pruefen (aus startserver.sh/-.bat) BEVOR das Rack-JSON
  // geschrieben wird. Pack kann eine eigene JVM in der Unit nutzen; beim Erst-
  // Install gibt es noch keine Unit, daher wird das PATH-java geprueft.
  const javaCheck = await checkJavaVersion({
    startScriptPath: join(workDir, startScript),
    rack: { id, control: { service, workingDir: workDir } },
    id,
    log,
  });

  // Log-Verzeichnis anlegen + Eigentuemer setzen - ueber den Helfer (ein Schritt, der beide erledigt).
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-logdir', id]);
    if (!res.ok) throw new InstallerError(`Log-Verzeichnis /var/log/${id} konnte nicht angelegt werden: ${res.stderr || res.error}`);
  }

  // Rack-SCHABLONE (nur falls noch nicht vorhanden) + Sword-INSTANZ.
  const rackTemplate = buildRackTemplate({
    id, name, javaVersion: javaCheck.javaVersion, projectId,
  });
  await mkdir(RACKS_DIR, { recursive: true });
  const rackPath = join(RACKS_DIR, `${id}.rack.json`);
  if (await pathExists(rackPath)) {
    log(`[install] Rack-Schablone existiert bereits: ${id}.rack.json (unverändert)`);
  } else {
    await writeFile(rackPath, JSON.stringify(rackTemplate, null, 2) + '\n');
    log(`[install] Rack-Schablone geschrieben: ${id}.rack.json`);
  }

  // Spiel der Instanz kommt vom Rack (Pflichtfeld 'game'), damit ein
  // Sword nicht versehentlich als anderes Spiel gefuehrt wird.
  if (getRacks().length === 0) await loadRacks();
  const parentRack = getRack(id);
  const sword = buildSword({
    id, name, port, user: serviceUser, workingDir: workDir, startScript, rconPort,
    javaVersion: javaCheck.javaVersion,
    javaInstalled: javaCheck.javaInstalled,
    javaWarning: javaCheck.javaWarning,
    installedVersion: packVersion,
    installedVersionSource: packVersionSource,
  });
  await mkdir(SWORDS_DIR, { recursive: true });
  const swordPath = join(SWORDS_DIR, `${id}.sword.json`);
  await writeFile(swordPath, JSON.stringify(sword, null, 2) + '\n');
  log(`[install] Sword-Instanz geschrieben: ${id}.sword.json`);

  // systemd-Unit.
  const unit = buildUnit({ id, name, user: serviceUser, workingDir: workDir, startScript });
  const unitPath = await systemWriteService(service, unit);
  log(`[install] systemd-Unit geschrieben: ${unitPath}`);

  // Aktivieren (kein Start - der Betreiber entscheidet bzw. muss EULA akzeptieren).
  const reload = await systemctl(['daemon-reload']);
  if (!reload.ok) log(`[install] WARN daemon-reload: ${reload.stderr || reload.error}`);
  const enable = await systemctl(['enable', service]);
  if (!enable.ok) log(`[install] WARN enable: ${enable.stderr || enable.error}`);

  return {
    id,
    service,
    workingDir: workDir,
    rconPort,
    rconPasswordFile: pwPath,
    rackPath,
    swordPath,
    unitPath,
    eulaAccepted,
    javaVersion: javaCheck.javaVersion,
    javaInstalled: javaCheck.javaInstalled,
    javaWarning: javaCheck.javaWarning,
    warnings: [
      eulaAccepted
        ? 'EULA wurde auf Zustimmung des Betreibers gesetzt (eula=true).'
        : 'eula.txt wurde NICHT automatisch akzeptiert - EULA bewusst setzen (eula=true) bevor der Server startet.',
      'Service wurde enabled, aber NICHT gestartet.',
      ...(javaCheck.javaWarning ? [javaCheck.javaWarning] : []),
    ],
  };
}

// Akzeptiert die Minecraft-EULA fuer einen BESTEHENDEN Server nachtraeglich.
// Wird nur auf ausdrueckliche Zustimmung des Betreibers aufgerufen (Route).
// Schreibt <workingDir>/eula.txt mit eula=true, setzt Besitz auf den Service-
// User und gibt den Pfad zurueck. Der Aufrufer verantwortet die Zustimmung.
export async function acceptEulaForRack(rack, { acceptedBy = null, log = () => {} } = {}) {
  const id = rack?.id;
  const workingDir = rack?.control?.workingDir;
  const serviceUser = rack?.control?.user ?? id;
  if (!id || !workingDir) throw new InstallerError('Rack ohne id/control.workingDir');

  const eulaPath = join(workingDir, 'eula.txt');
  const stamp = new Date().toISOString();
  const agreedBy = acceptedBy ? ` (${acceptedBy})` : '';
  await writeFile(
    eulaPath,
    `# Minecraft EULA akzeptiert via Game-Armory am ${stamp}${agreedBy}\n`
      + `# Quelle: https://aka.ms/MinecraftEULA\n`
      + `eula=true\n`,
    'utf8',
  );

  const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'chown-file', serviceUser, eulaPath]);
  if (!res.ok) log(`[eula] chown ${eulaPath} fehlgeschlagen: ${res.stderr || res.error}`);
  log(`[eula] eula.txt gesetzt: ${eulaPath}`);
  return { eulaPath, acceptedAt: stamp };
}

// --- Oeffentliche API ------------------------------------------------------

export async function installFromZip({ id, name, port, zipPath, acceptEula = false, acceptedBy = null, packVersion = null, packVersionSource = null, projectId = null }, { log = () => {} } = {}) {
  const v = validateInstallInput({ id, name, port });
  if (!zipPath || !(await pathExists(zipPath))) {
    throw new InstallerError(`ZIP nicht gefunden: ${zipPath}`);
  }
  const check = await validatePackZip(zipPath);
  if (!check.ok) throw new InstallerError('ZIP sieht nicht wie ein Serverpack aus (keine mods/libraries/startserver).');
  log(`[install] ZIP ok: ${check.entryCount} Einträge`);

  const workDir = join(MINECRAFT_ROOT, v.id);
  if (await pathExists(workDir)) {
    // Audit-Fix 2026-10-30 (B09): Ein liegengebliebener Ordner ist meist die Folge
    // eines abgebrochenen Versuchs - dann gibt es auch den Service-User schon.
    // Die Meldung nennt die zwei Handgriffe, sonst dreht sich der Betreiber im Kreis.
    const userDa = await new Promise((res) => {
      execFile('id', [v.id], (err) => res(!err));
    });
    throw new InstallerError(
      `Zielordner existiert bereits: ${workDir}`
        + anleitungZumAufraeumen(v.id, workDir, { userAngelegt: userDa }),
    );
  }

  // Audit-Fix 2026-10-30: extractToTemp verlangt die Instanz-id (es entpackt mit
  // den Rechten des Server-Users und legt das Temp in dessen Namen an). Ohne id
  // warf es PackError, bevor User oder Zielordner existierten - jede
  // ZIP-Installation brach sofort ab.
  // Die id allein genuegt aber nicht: der User muss VORHER existieren, sonst
  // scheitert der chown im Helfer ("invalid user"). installFromSource legt ihn
  // erst NACH dem Entpacken an - deshalb hier vorziehen (idempotent).
  await ensureUser(v.id);
  const { tmpRoot, sourceDir } = await extractToTemp(zipPath, { id: v.id, log });
  try {
    return await installFromSource({ ...v, sourceDir, workDir, log, acceptEula, acceptedBy, packVersion, packVersionSource, projectId });
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
}

// --- GitHub-Release (url-Racks, z.B. TeamSpeak 6) ---------------------------
// Laedt das AKTUELLE Release-Asset eines GitHub-Repos nach /tmp (der einzige
// Pfad, den der Install-Helfer fuer Tarballs akzeptiert). Die Aufloesung
// "latest" ist wichtig: ein Kunde soll nie eine fest eingetragene Altversion
// bekommen. Fehlt ein Asset mit dem Muster, bricht es mit klarer Meldung ab.
// Audit-Fix 2026-10-31 (M7): Macht aus einem fremden Asset-Namen einen
// harmlosen Dateinamen. Bewusst mit einer Erlaubnisliste fuer Zeichen statt
// einer Verbotsliste - sonst vergisst man beim naechsten Mal ein Zeichen.
// Beispiele:
//   'pack.zip'                 -> 'pack.zip'
//   'a/../../etc/cron.d/evil'  -> '.._.._etc_cron.d_evil'
//   '/etc/passwd'              -> 'etc_passwd'
function sanitizeAssetName(name) {
  const base = String(name ?? '').split(/[\\/]/).pop() || 'asset';
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'asset';
  return cleaned.slice(0, 120);
}

export async function downloadGithubAsset({ repo, assetPattern, log = () => {} }) {
  if (!repo || !assetPattern) throw new InstallerError('repo und assetPattern erforderlich');
  const api = `https://api.github.com/repos/${repo}/releases/latest`;
  log(`[url] frage Release ab: ${api}`);
  let rel;
  try {
    const res = await fetch(api, {
      headers: { 'User-Agent': 'game-armory/0.1', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    rel = await res.json();
  } catch (err) {
    throw new InstallerError(`GitHub-Release nicht abrufbar (${repo}): ${err.message}`);
  }
  const asset = (rel.assets ?? []).find((a) => a.name === assetPattern)
    ?? (rel.assets ?? []).find((a) => a.name.endsWith(assetPattern));
  if (!asset) {
    throw new InstallerError(
      `Asset "${assetPattern}" nicht im Release ${rel.tag_name} gefunden. `
      + `Vorhanden: ${(rel.assets ?? []).map((a) => a.name).join(', ')}`,
    );
  }
  // Audit-Fix 2026-10-31 (M7): asset.name kommt von der GitHub-API, also von
  // aussen - und wurde ungefiltert in einen Pfad gesetzt. Belegt:
  //   'a/../../etc/cron.d/evil'  ->  join('/tmp', 'armory-<ts>-' + name)
  //                              ->  '/etc/cron.d/evil'
  // Der Download laeuft als root; ein Release-Asset mit einem solchen Namen
  // haette also ausserhalb von /tmp geschrieben. Erreichbar ist der Zweig nur
  // ueber POST /api/installs mit sword.create (admin/superuser), und der Name
  // kommt von GitHub - aber ein Name gehoert nie ungeprueft in einen Pfad.
  // Deshalb: nur der reine Dateiname, Sonderzeichen ersetzt.
  const safeName = sanitizeAssetName(asset.name);
  const dest = join('/tmp', `armory-${Date.now()}-${safeName}`);
  const erwartet = Number.isInteger(asset.size) && asset.size > 0 ? asset.size : null;
  log(`[url] Release ${rel.tag_name}: lade ${safeName} (${Math.round((erwartet ?? 0) / 1024 / 1024)} MB)`);
  const { createWriteStream } = await import('node:fs');
  const { pipeline } = await import('node:stream/promises');
  const { Readable } = await import('node:stream');
  try {
    const res = await fetch(asset.browser_download_url, {
      headers: { 'User-Agent': 'game-armory/0.1' },
      signal: AbortSignal.timeout(30 * 60_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
  } catch (err) {
    await rm(dest, { force: true }).catch(() => {});
    throw new InstallerError(`Download fehlgeschlagen (${asset.name}): ${err.message}`);
  }

  // Audit-Fix 2026-10-30 (B21): Groesse pruefen. Vorher wurde asset.size nur fuer
  // die Log-Zeile benutzt. Ein abgebrochener Download (fetch liefert res.ok mit
  // Teil-Body) landete vollstaendig auf der Platte und wurde danach als root
  // entpackt - das Ziel wurde ersetzt, ohne dass jemand die Vollstaendigkeit
  // geprueft haette. Jetzt: Abweichung ist ein Fehler, und die Datei verschwindet.
  const { stat } = await import('node:fs/promises');
  const geschrieben = (await stat(dest)).size;
  if (erwartet !== null && geschrieben !== erwartet) {
    await rm(dest, { force: true }).catch(() => {});
    throw new InstallerError(
      `Download unvollstaendig (${asset.name}): ${geschrieben} von ${erwartet} Bytes. `
      + 'Verbindung abgebrochen oder Release beschaedigt - nichts entpackt.',
    );
  }
  log(`[url] gespeichert: ${dest} (${geschrieben} Bytes, geprüft)`);
  return { path: dest, url: asset.browser_download_url, tag: rel.tag_name, asset: asset.name, size: geschrieben };
}

// --- Admin-Schluessel aus dem Log (TeamSpeak 3/6) ---------------------------
// TS3 und TS6 loggen beim ersten Start denselben Einmal-Schluessel:
//   "ServerAdmin privilege key created, please use the line below"
//   "token=XXXXXXXXXXXXXXXXXXXX"
// Der Key ist nur EINMAL gueltig und verschwindet nach der Nutzung. Wir lesen
// ihn ueber den Service-Ctl-Helfer (journalctl) aus der Unit. Mehrfach-Versuche,
// weil der Server ein paar Sekunden braucht. Kein Key gefunden = kein Fehler.
export async function waitForPrivilegeKey({ id, attempts = 15, delayMs = 2000, log = () => {} }) {
  const unit = `${id}.service`;
  const TOKEN_RE = /token=([A-Za-z0-9+/=_-]{10,})/;
  for (let i = 0; i < attempts; i += 1) {
    await new Promise((r) => setTimeout(r, delayMs));
    const res = await runCmd('sudo', ['-n', SERVICE_CTL, 'logs', unit]);
    const text = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const m = text.match(TOKEN_RE);
    if (m) {
      log('[install] Admin-Schlüssel erkannt (nur einmal sichtbar).');
      return m[1];
    }
  }
  log('[install] Kein Admin-Schlüssel im Log gefunden (evtl. nicht der Erststart).');
  return null;
}

// --- Konfigurations-Vorlagen (url-Racks) ------------------------------------
// Vorlagen liegen unter <armory>/templates/<game>.<datei> und enthalten
// {platzhalter}. Sie werden aus einer ECHTEN, vom Hersteller-Binary erzeugten
// Config abgeleitet - nicht von Hand geraten (Lehre 2026-09-27).
export const TEMPLATES_DIR = join(ARMORY_ROOT, 'templates');

export async function renderConfigTemplate(templateName, vars) {
  const path = join(TEMPLATES_DIR, templateName);
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    throw new InstallerError(`Konfigurations-Vorlage nicht gefunden: ${path} (${err.message})`);
  }
  return raw.replace(/\{(\w+)\}/g, (m, key) => {
    if (!(key in vars)) throw new InstallerError(`Platzhalter {${key}} in Vorlage ${templateName} hat keinen Wert.`);
    return String(vars[key]);
  });
}

// --- Tarball (fuer url-Racks, z.B. TeamSpeak 6) -----------------------------
// Anders als ZIP/CurseForge/SteamCMD: ein Release-Tarball hat keine Modpack-,
// keine RCON- und keine eula-Struktur. Er enthaelt ein Binary, geteilte Libs
// und SQL-Schemata. Deshalb ein eigener, schlanker Pfad statt installFromSource.
//
// Wichtig (Betreiber-Entscheidung 2026-09-27): existiert das Zielverzeichnis
// bereits, wird ABGEBROCHEN - es wird nie ueberschrieben. Damit ist eine von
// Hand installierte Instanz im selben Pfad geschuetzt.
export async function installFromTarball(
  { id, name, port, tarballPath, workDir, configFile = 'tsserver.yaml', configTemplate = null, log = () => {}, installedVersion = null, installedVersionSource = null, repo = null },
  { log: log2 = () => {} } = {},
) {
  const logFn = (m) => { log(m); log2(m); };
  const v = validateInstallInput({ id, name, port });

  if (!workDir) throw new InstallerError('workDir erforderlich (Zielpfad der Instanz).');
  if (!tarballPath || !(await pathExists(tarballPath))) {
    throw new InstallerError(`Tarball nicht gefunden: ${tarballPath}`);
  }
  // Option a: NIE ein vorhandenes Zielverzeichnis ueberschreiben.
  if (await pathExists(workDir)) {
    throw new InstallerError(
      `Zielordner existiert bereits: ${workDir}. Ein bestehendes Verzeichnis wird nie überschrieben - `
      + 'bitte vorher entfernen oder einen anderen Pfad waehlen.',
    );
  }

  // Vorabpruefung des Tarballs, BEVOR irgendetwas am System geaendert wird.
  // Grund (live gefunden 2026-09-27): der Pfad-Check im Helfer laeuft erst beim
  // Entpacken - also NACH ensureUser und mkdir-tree. Bei einem ungueltigen Pfad
  // blieben ein angelegter User und ein leerer Zielordner zurueck. Diese Pruefung
  // ist billig (kein root, nur lesen) und stellt die Fehlerreihenfolge richtig:
  // erst validieren, dann anfassen.
  // Zwei Bedingungen, beide VOR jeder Systemaenderung:
  // a) Der Helfer akzeptiert nur Tarballs unter /tmp oder im Upload-Ordner.
  //    Diese Regel muss hier gespiegelt werden - sonst laeuft die Pruefung ins
  //    Leere und der Abbruch kommt erst nach ensureUser/mkdir-tree.
  const TARBALL_ALLOWED = [/^\/tmp\//, /^\/opt\/game-armory\/data\/uploads\//];
  if (!TARBALL_ALLOWED.some((re) => re.test(tarballPath))) {
    throw new InstallerError(
      `Tarball-Pfad nicht erlaubt: ${tarballPath} (nur /tmp/... oder der Upload-Ordner).`,
    );
  }
  // b) Lesbarkeit/Struktur (kein root noetig).
  try {
    await listTarball(tarballPath);
  } catch (err) {
    throw new InstallerError(`Tarball nicht lesbar: ${tarballPath} (${err.message})`);
  }

  const service = `${v.id}.service`;
  const serviceUser = v.id;
  logFn(`[install] Ziel: ${workDir} (User ${serviceUser})`);

  // 1) Service-User (idempotent).
  await ensureUser(serviceUser);

  // 2) Zielordner anlegen UND dem Service-User geben (armory darf im Game-Root
  //    nicht selbst mkdir - Owner ist der Service-User).
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-tree', serviceUser, workDir]);
    if (!res.ok) throw new InstallerError(`Arbeitsverzeichnis ${workDir} konnte nicht angelegt werden: ${res.stderr || res.error}`);
  }

  // 3) Tarball in ein Temp entpacken, das dem Service-User gehoert.
  //    Sicherheit (Tar-Slip, Links) laeuft in extractTarballToTemp.
  const { tmpRoot, sourceDir } = await extractTarballToTemp(tarballPath, { id: serviceUser, log: logFn });

  let result;
  try {
    // 4) Inhalte kopieren (Ganzes Verzeichnis, flache Archivstruktur).
    {
      const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'replace-tree', serviceUser, workDir, sourceDir]);
      if (!res.ok) throw new InstallerError(`Tarball-Inhalt konnte nicht kopiert werden: ${res.stderr || res.error}`);
    }
    logFn('[install] Tarball-Inhalt kopiert.');

    // 5) Konfiguration aus der RACK-VORLAGE rendern - nicht erfinden.
    //    Lehre vom 2026-09-27: selbst geratene Keys (acceptLicense, port) liessen
    //    den Server nicht starten. Die Schluessel stammen aus dem echten
    //    tsserver --write-config-file.
    //
    //    Audit-Fix 2026-10-30 (B19): vorher stand 'teamspeak6.tsserver.yaml' FEST
    //    im Code. Da installMethod 'github' an kein Spiel gebunden ist, haette ein
    //    Rack fuer ein anderes Spiel die TeamSpeak-Vorlage bekommen - geschrieben
    //    nach <workDir>/<configFile>, und die Unit haette sie erwartet.
    //    Jetzt nennt das Rack die Vorlage (rack.configTemplate). Fehlt sie, wird
    //    das ehrlich abgelehnt statt geraten.
    const configPath = join(workDir, configFile);
    if (!configTemplate) {
      throw new InstallerError(
        `Rack für "${id}" nennt keine configTemplate - ohne Vorlage kann die `
        + 'Konfiguration nicht geschrieben werden. Erwartet: '
        + 'templates/<datei> als Feld "configTemplate" im Rack.',
      );
    }
    const templateVars = {
      workDir,
      port: Number(port),
      fileTransferPort: Number(port) + 1,
      logDir: `/var/log/${v.id}`,
    };
    // Platzhalter, die die Vorlage nicht kennt, sind erlaubt; fehlende Werte
    // wirft renderConfigTemplate selbst.
    const configContent = await renderConfigTemplate(configTemplate, templateVars);
    {
      const res = await runCmdWithInput('sudo', ['-n', INSTALL_HELPER, 'write-file', serviceUser, configPath], configContent);
      if (!res.ok) throw new InstallerError(`Konfiguration konnte nicht geschrieben werden: ${res.stderr || res.error}`);
    }
    logFn(`[install] Konfiguration geschrieben: ${configPath}`);

    // 6) Log-Verzeichnis + Spiel-Logdatei (dem Server-User, NICHT dem Unit-Log).
    //    Kein /var/lib-Statedir mehr: die TS6-Datenbank entsteht als
    //    <workDir>/tsserver.sqlitedb direkt im Instanzordner (Clean Install).
    const logFilePath = `/var/log/${v.id}/${v.id}.log`;
    {
      const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-logdir', v.id]);
      if (!res.ok) throw new InstallerError(`Log-Verzeichnis /var/log/${v.id} konnte nicht angelegt werden: ${res.stderr || res.error}`);
    }
    {
      const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'touch-logfile', v.id, `${v.id}.log`]);
      if (!res.ok) logFn(`[install] WARN Logdatei ${logFilePath}: ${res.stderr || res.error}`);
      else logFn(`[install] Logdatei vorbereitet: ${logFilePath} (Eigentümer ${v.id})`);
    }

    // 7) Sword-Instanz (kein RCON, kein Java; game kommt aus dem Rack).
    const sword = {
      $schema: './sword.schema.json',
      id: v.id,
      rack: v.id,
      name,
      port: Number(port),
      protocol: 'udp',
      control: {
        type: 'systemd',
        service,
        user: serviceUser,
        workingDir: workDir,
        startScript: null,          // kein Shell-Skript: binaeres Release
        execStart: join(workDir, 'tsserver'),
        configFile,
      },
      logs: { type: 'file', path: logFilePath },
      rcon: null,
      update: {
        // 2026-11-26: hier stand 'url'. Das ist KEINE Update-Quelle - siehe
        // versionCheck.js (steam|github|docker|curseforge|modrinth|ftb|local)
        // und updater.js. Folge live am TS6-Sword: der Dispatcher fiel in den
        // manual-Zweig und meldete "Pruefung unbekannt", obwohl das Rack die
        // Release-URL laengst kannte. Der Updater kam nur durch, weil er
        // zusaetzlich rack.source.url liest - deshalb fiel es lange nicht auf.
        //
        // Die Quelle wird mitgeschrieben, nicht nur der Typ: damit steht im
        // Sword, WOHER die Version kommt, ohne dass man das Rack nachschlagen
        // muss. Ohne repo (Aufruf ohne Angabe) bleibt url leer und Rack gilt.
        source: 'github',
        url: repo ?? null,
        enabled: true,
        keep: [configFile, 'files', 'sql'],
        backupBeforeUpdate: true,
        keepGenerations: 2,
      },
      tier: 'free',
      javaRequired: null,
      javaInstalled: null,
      javaWarning: null,
      // Version der Instanz (Spec 2026-10-10): GitHub-Release-Tag, z.B.
      // "6.0.0-beta1" fuer TeamSpeak 6. Quelle = Asset-Release.
      installedVersion,
      installedVersionSource: installedVersion ? (installedVersionSource || 'github-release') : null,
      installedVersionAt: installedVersion ? Date.now() : null,
    };
    await mkdir(SWORDS_DIR, { recursive: true });
    const swordPath = join(SWORDS_DIR, `${v.id}.sword.json`);
    await writeFile(swordPath, JSON.stringify(sword, null, 2) + '\n');
    logFn(`[install] Sword-Instanz geschrieben: ${v.id}.sword.json`);

    // 8) systemd-Unit. Startet das Binary direkt (kein Skript), Log via
    //    StandardOutput=append (Unit-Log als root) - der Server schreibt sein
    //    eigenes Log selbst (logFilePath), beide Ziele sind getrennte Dateien.
    const unit = buildTarballUnit({ id: v.id, name, user: serviceUser, workingDir: workDir, configFile, port });
    const unitPath = await systemWriteService(service, unit);
    logFn(`[install] systemd-Unit geschrieben: ${unitPath}`);

    const reload = await systemctl(['daemon-reload']);
    if (!reload.ok) logFn(`[install] WARN daemon-reload: ${reload.stderr || reload.error}`);
    const enable = await systemctl(['enable', service]);
    if (!enable.ok) logFn(`[install] WARN enable: ${enable.stderr || enable.error}`);

    // 9) Erststart + Admin-Key (nur TeamSpeak 3/6). TS erzeugt beim ersten
    //    Start einer leeren DB einen Einmal-Schluessel ("ServerAdmin privilege
    //    key created" -> "token=..."). Der ist nur EINMAL sichtbar, deshalb
    //    starten wir hier direkt, warten kurz auf den Key und legen ihn ins
    //    Ergebnis. Ist der Key noch nicht da, ist das kein Fehler - er bleibt
    //    in der Panel-Konsole sichtbar.
    let adminKey = null;
    // Kriterium: die TS-Config (tsserver.yaml). Ein frueherer Zusatzcheck auf
    // v.game war wirkungslos - validateInstallInput() liefert kein game-Feld.
    // Audit-Fix (B19): jetzt an der VORLAGE festgemacht. Vorher entschied der
    // Dateiname der Config - ein Rack mit anderer Vorlage, aber 'tsserver.yaml'
    // als configFile, waere faelschlich als TeamSpeak behandelt worden.
    const isTeamspeak = String(configTemplate ?? '').endsWith('teamspeak6.tsserver.yaml');
    if (isTeamspeak) {
      // Start ueber den Service-Ctl-Helfer - der Install-Helfer kann nur
      // daemon-reload/enable (der Wrapper lehnt 'start' zu Recht ab).
      const started = await runCmd('sudo', ['-n', SERVICE_CTL, 'start', service]);
      if (!started.ok) {
        logFn(`[install] WARN Start fehlgeschlagen: ${started.stderr || started.error}`);
      } else {
        adminKey = await waitForPrivilegeKey({ id: v.id, log: logFn });
      }
    }

    result = {
      id: v.id,
      service,
      workingDir: workDir,
      swordPath,
      unitPath,
      configFile: configPath,
      adminKey,
      adminKeyArt: adminKey ? 'teamspeak' : null,
      warnings: isTeamspeak
        ? [
          adminKey
            ? 'Server gestartet. Admin-Schlüssel erzeugt (nur einmal sichtbar!).'
            : 'Server gestartet, aber noch kein Admin-Schlüssel im Log - in der Konsole prüfen.',
          'Config liegt als ' + configFile + ' vor - im Panel editierbar.',
        ]
        : [
          'Service wurde enabled, aber NICHT gestartet.',
          'Config liegt als ' + configFile + ' vor - im Panel editierbar.',
        ],
    };
  } catch (err) {
    // Audit-Fix 2026-10-30 (B09): Wenn es NACH dem Anlegen von Service-User und
    // Zielordner scheitert, bleibt beides liegen - der naechste Versuch scheitert
    // dann an "Zielordner existiert bereits". Bewusst KEIN automatisches Loeschen:
    // ein rm -rf als root ueber das Panel ist mehr Risiko als Nutzen. Stattdessen
    // eine Meldung, mit der der Betreiber in zwei Zeilen weiterkommt.
    const hinweis = `\nDie Installation wurde abgebrochen.${anleitungZumAufräumen(serviceUser, workDir)}`;
    logFn(hinweis);
    if (err instanceof InstallerError) {
      throw new InstallerError(`${err.message}${hinweis}`);
    }
    throw err;
  } finally {
    // Temp IMMER wegraeumen, auch bei Fehler - kein Artefakt bleibt liegen.
    await rm(tmpRoot, { recursive: true, force: true });
  }
  return result;
}

// systemd-Unit fuer ein binaeres Release-Rack (startet das Binary direkt).
function buildTarballUnit({ id, name, user, workingDir, configFile, port }) {
  const bin = join(workingDir, 'tsserver');
  return `# Game-Armory: automatisch erzeugte Unit fuer ${name}
[Unit]
Description=${name} Dedicated Server (Game-Armory)
After=network.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${workingDir}
ExecStart=${bin} --config-file=${configFile}

Restart=on-abnormal
RestartSec=15

# Log via journald (wie die migrierte Referenz-Instanz). Vorteil: die
# Panel-Konsole liest ueber den Service-Ctl-Helfer journalctl, und der
# Erststart kann den Admin-Schluessel ("token=...") daraus holen. Der Server
# schreibt seine rotierten Dateien zusaetzlich selbst unter log-path.
StandardOutput=journal
StandardError=journal
SyslogIdentifier=${id}

TimeoutStopSec=60
KillSignal=SIGTERM

[Install]
WantedBy=multi-user.target
`;
}

// --- SteamCMD (fuer steamcmd-Racks, z.B. 7 Days to Die) --------------------

// Stellt sicher, dass SteamCMD vorhanden und funktionsfaehig ist.
// Idempotent: der Helfer installiert nur, wenn es fehlt. Nur fuer steamcmd-Racks.
export async function ensureSteamCmd({ log = () => {} } = {}) {
  const status = await runCmd('sudo', ['-n', STEAM_HELPER, 'steam-status']);
  if (status.ok && /steamcmd: present/.test(status.stdout)) {
    log('[steam] SteamCMD bereits vorhanden.');
    return { installed: false, present: true };
  }
  log('[steam] SteamCMD fehlt - wird eingerichtet (i386, lib32, Valve-Tarball)...');
  const setup = await runCmd('sudo', ['-n', STEAM_HELPER, 'steam-setup']);
  if (!setup.ok) {
    throw new InstallerError(`SteamCMD-Einrichtung fehlgeschlagen: ${setup.stderr || setup.error}`);
  }
  const lines = setup.stdout.split('\n').filter(Boolean);
  for (const l of lines) log(`[steam] ${l}`);
  return { installed: true, present: true };
}

// Installiert ein Spiel per SteamCMD in einen game-spezifischen Root.
// Zugangsdaten (optional) gehen per STDIN an den Helfer - NIE als Argument.
export async function installFromSteam(
  { id, name, port, appId, branch = 'public', rootDir = null, credentials = null, acceptEula = false, acceptedBy = null, rackId = null },
  { log = () => {}, onProgress = null } = {},
) {
  // Live-Fortschritt an den Aufrufer melden (Panel-Balken). onProgress ist
  // optional - fehlt es, verhaelt sich der Installer wie vorher.
  let lastPhase = null;
  let lastPercent = null;
  const reportProgress = (patch) => {
    if (!onProgress) return;
    try { onProgress(patch); } catch { /* Panel-Fehler nie fatal fuer den Install */ }
  };
  const v = validateInstallInput({ id, name, port });
  if (!Number.isInteger(Number(appId)) || Number(appId) < 100) {
    throw new InstallerError(`Ungültige Steam-App-ID: ${appId}`);
  }
  const root = rootDir ?? GAME_ROOTS['7d2d'];
  const workDir = join(root, v.id);
  if (await pathExists(workDir)) {
    throw new InstallerError(`Zielordner existiert bereits: ${workDir}`);
  }

  // 1) SteamCMD sicherstellen (idempotent, nur hier fuer steamcmd-Racks).
  await ensureSteamCmd({ log });

  // 2) Service-User + Zielordner vorbereiten.
  //    Wichtig: mkdir-tree bekommt das WORKDIR (root/<id>), nicht den Root -
  //    die Helfer-Pruefung erlaubt nur Pfade UNTER einem erlaubten Root.
  await ensureUser(v.id, { workingDir: workDir });
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-tree', v.id, workDir]);
    if (!res.ok) throw new InstallerError(`Arbeitsverzeichnis ${workDir} konnte nicht angelegt werden: ${res.stderr || res.error}`);
  }

  // 3) SteamCMD-Download. Credentials per STDIN: Zeile 1 = user, Zeile 2 = pass.
  log(`[steam] Lade App ${appId} (${branch}) -> ${workDir} ...`);
  const stdin = credentials && credentials.username
    ? `${credentials.username}\n${credentials.password}\n`
    : '\n\n'; // beide leer -> Helfer nutzt 'login anonymous'
  // Live-Zeilen mitschneiden: jede Fortschrittszeile wandert sofort in den
  // Job (phase/progress), damit die Anzeige waehrend des Downloads laeuft.
  const steamLines = [];
  const onSteamLine = (line) => {
    steamLines.push(line);
    if (steamLines.length > 400) steamLines.shift();
    const p = parseSteamProgress(line);
    if (!p) return;
    // Nur echte Aenderungen melden (Steam wiederholt Zeilen sehr oft).
    if (p.phase === lastPhase && p.percent === lastPercent) return;
    lastPhase = p.phase;
    lastPercent = p.percent;
    reportProgress({
      phase: 'running',
      progress: p.percent === null ? undefined : p.percent,
      message: p.percent === null
        ? `${p.phase} läuft`
        : `${p.phase}: ${p.percent.toFixed(1)} %`,
      steamPhase: p.phase,
      steamPercent: p.percent,
    });
  };

  reportProgress({ phase: 'running', progress: 0, message: 'SteamCMD gestartet' });
  const dl = await runCmdWithInput(
    'sudo', ['-n', STEAM_HELPER, 'steam-install', v.id, String(appId), branch, root], stdin,
    { onLine: onSteamLine },
  );
  if (!dl.ok) throw new InstallerError(`SteamCMD-Installation fehlgeschlagen: ${dl.stderr || dl.error}`);
  for (const l of dl.stdout.split('\n').filter(Boolean).slice(-15)) log(`[steam] ${l}`);

  // Ziel ist nach SteamCMD-Download evtl. root-owned -> Service-User uebernehmen.
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'chown-tree', v.id, workDir]);
    if (!res.ok) throw new InstallerError(`Rechte auf ${workDir} konnten nicht gesetzt werden: ${res.stderr || res.error}`);
  }

  // 4) Startskript ausfuehrbar machen (haeufigster 7d2d-Startfehler) + Config-Kopie.
  // 2026-11-02: Startskript kommt aus dem Rack. Vorher stand hier fest
  // 'startserver.sh' - Satisfactory heisst 'FactoryServer.sh', und die Unit
  // zeigte auf eine Datei, die es nicht gibt. Ohne Rack-Angabe bleibt der
  // alte Name (7d2d/Minecraft unveraendert).
  // 2026-11-02: das Rack wird jetzt auch fuer Startskript und Startargumente
  // gebraucht, deshalb hier einmal auf Funktions-Ebene laden (vorher blocklokal).
  let rackDef = null;
  try { rackDef = getRack(v.rackId ?? v.id) ?? null; } catch { /* Racks evtl. nicht geladen */ }

  const rackStartScript = (rackDef && typeof rackDef.startScript === 'string' && rackDef.startScript.trim())
    ? rackDef.startScript.trim()
    : null;
  let startScript = rackStartScript ?? 'startserver.sh';
  const configFile = 'serverconfig.xml';
  const startPath = join(workDir, startScript);
  try { await chmod(startPath, 0o755); } catch { /* evtl. anders benannt */ }

  // 4a) Live-Konsole: Rack kann einen festen logFile-Pfad vorgeben. 7d2d schreibt
  // sonst in output_log__<zeitstempel>.txt - ein Name, dem die Konsole nicht folgen
  // kann. Dann zeigt die Unit auf die Armory-Kopie des Startskripts.
  let logFilePath = null;
  {
    const rack = rackDef;
    const template = rack?.logFile ?? null;
    if (typeof template === 'string' && template.trim()) {
      logFilePath = template.replaceAll('{id}', v.id);
      const copied = await writeArmoryStartScript({
        id: v.id, workDir, startScript, logFile: logFilePath, log,
      });
      if (copied) startScript = copied;
    }
  }
  const userConfig = join(workDir, 'serversettings.xml');
  const origConfig = join(workDir, configFile);
  if (await pathExists(origConfig)) {
    // Eigene Config-Kopie, damit Updates die Datei nicht ueberschreiben.
    try {
      const content = await readFile(origConfig, 'utf8');
      await writeFile(userConfig, content, 'utf8');
      const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'chown-file', v.id, userConfig]);
      if (!res.ok) log(`[install] WARN chown ${userConfig}: ${res.stderr || res.error}`);
      log('[install] Config-Kopie angelegt: serversettings.xml (wird per -configfile genutzt)');
    } catch (err) {
      log(`[install] WARN Config-Kopie: ${err.message}`);
    }
  }

  // 5) Log-Verzeichnis.
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-logdir', v.id]);
    if (!res.ok) throw new InstallerError(`Log-Verzeichnis /var/log/${v.id} konnte nicht angelegt werden: ${res.stderr || res.error}`);
  }

  // 5a) Spiel-Logdatei dem Server-User geben. Sie ist NICHT das Unit-Log
  // (systemd legt unit.log als root an): der Server oeffnet diese Datei selbst
  // ueber -logfile. Ohne diesen Schritt scheitert der Start mit
  // "Unable to open log file" (exit 127).
  if (logFilePath) {
    const { dirname, basename } = await import('node:path');
    const logDir = dirname(logFilePath);
    const logName = basename(logFilePath);
    if (logDir === `/var/log/${v.id}`) {
      const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'touch-logfile', v.id, logName]);
      if (!res.ok) log(`[install] WARN Logdatei ${logFilePath}: ${res.stderr || res.error}`);
      else log(`[install] Logdatei vorbereitet: ${logFilePath} (Eigentümer ${v.id})`);
    } else {
      log(`[install] WARN logFile außerhalb /var/log/${v.id}: ${logFilePath} - Rechte bitte manuell prüfen`);
    }
  }

  // Steam-Build-ID lesen (Audit-Fix B27). steamcmd legt appmanifest unter
  // <workDir>/steamapps/ ab; die Datei traegt "buildid". Lesefehler sind kein
  // Grund, den Install zu verwerfen - dann bleibt die Version eben leer und der
  // Betreiber traegt sie nach.
  let steamVersion = null;
  try {
    const { readSteamBuildId } = await import('./versionCheck.js');
    const manifest = join(workDir, 'steamapps', `appmanifest_${Number(appId)}.acf`);
    const build = await readSteamBuildId(manifest);
    // Schreibweise wie versionCheck.js:114 ("steam build <id>"). Vorher stand
    // hier `steam ${build}` - compareVersions verglich das gegen
    // "steam build <id>" und meldete immer 'differ' ("veraltet").
    if (build) steamVersion = `steam build ${build}`;
  } catch (err) {
    log(`[install] Steam-Build-ID nicht lesbar (${err.message}) - Version bleibt offen.`);
  }

  // 6) Sword-Instanz (kein Java, kein Minecraft-RCON; Telnet optional).
  //    game kommt aus dem Rack, nicht aus dieser Datei.
  const service = `${v.id}.service`;
  const sword = {
    $schema: './sword.schema.json',
    id: v.id,
    // Audit-Fix 2026-10-30 (B11): stand hier fest auf v.id. Die Signatur nimmt
    // aber ein rackId entgegen - ein Steam-Install mit rackId='7d2d' wurde also
    // als rack='<id>' persistiert und zeigte damit auf ein Rack, das es nicht
    // gibt. Das Rack traegt Spiel, Quelle und Java-Version; alles Folgende
    // (Versionspruefung, game-Ableitung) liest daran vorbei.
    rack: v.rackId ?? v.id,
    name,
    port,
    protocol: 'udp',
    control: {
      type: 'systemd',
      service,
      user: v.id,
      workingDir: workDir,
      startScript,
      startArgs: ['-configfile=serversettings.xml'],
    },
    logs: { type: 'file', path: logFilePath ?? `/var/log/${v.id}/${v.id}.log` },
    telnet: { host: '127.0.0.1', port: 8081, passwordFile: null },
    update: { source: 'steam', appId: Number(appId), branch, enabled: true, keep: ['serversettings.xml', 'Saves', 'serverconfig.xml'], backupBeforeUpdate: true, keepGenerations: 2 },
    tier: 'free',
    javaRequired: null,
    javaInstalled: null,
    javaWarning: null,
    // Version der Instanz (Spec 2026-10-10).
    // Audit-Fix 2026-10-31 (B27): hier stand `installedVersion: null`. Das war
    // doppelt falsch:
    //   1) swords.js:64 lehnt alles ab, was kein nicht-leerer String ist -
    //      die Datei wurde beim naechsten Laden NICHT geladen, und die Instanz
    //      verschwand aus dem Panel, obwohl systemd sie weiter betrieb.
    //   2) Die Bewertung "Steam-Racks haben keine Version" war schlicht falsch:
    //      steamcmd schreibt steamapps/appmanifest_<appId>.acf mit "buildid".
    // Deshalb: Build-ID lesen, als `steam <buildid>` eintragen. Ist sie (noch)
    // nicht lesbar, bleibt installedVersion null - dann greift die Meldung in
    // swords.js, die den Betreiber bittet, die Version nachzutragen. Das ist
    // ehrlicher als eine geratene Zahl.
    installedVersion: steamVersion,
    installedVersionSource: steamVersion ? 'steam-buildid' : null,
    installedVersionAt: steamVersion ? new Date().toISOString() : null,
  };
  await mkdir(SWORDS_DIR, { recursive: true });
  const swordPath = join(SWORDS_DIR, `${v.id}.sword.json`);
  await writeFile(swordPath, JSON.stringify(sword, null, 2) + '\n');
  log(`[install] Sword-Instanz geschrieben: ${v.id}.sword.json`);

  // 7) systemd-Unit (7d2d-spezifisch: kein RCON-Stop).
  const unit = buildSteamUnit({
    id: v.id, name, user: v.id, workingDir: workDir, startScript, port,
    startArgs: rackDef?.startArgs ?? null,
    ports: rackDef?.ports ?? null,
  });
  const unitPath = await systemWriteService(service, unit);
  log(`[install] systemd-Unit geschrieben: ${unitPath}`);

  const reload = await systemctl(['daemon-reload']);
  if (!reload.ok) log(`[install] WARN daemon-reload: ${reload.stderr || reload.error}`);
  const enable = await systemctl(['enable', service]);
  if (!enable.ok) log(`[install] WARN enable: ${enable.stderr || enable.error}`);

  return {
    id: v.id,
    service,
    workingDir: workDir,
    swordPath,
    unitPath,
    configFile: userConfig,
    steamAppId: Number(appId),
    warnings: [
      'Service wurde enabled, aber NICHT gestartet.',
      'Config liegt als serversettings.xml vor (Update-sicher) - im Panel editierbar.',
    ],
  };
}

// Erzeugt eine Kopie des Startskripts, die den Server-Log auf einen FESTEN
// Pfad zwingt. Hintergrund: startserver.sh ruft das Binary mit
//   -logfile <workdir>/output_log__<datum>__<zeit>.txt
// auf. Der Dateiname wechselt bei JEDEM Start, und das Spiel ignoriert ein
// spaeteres -logfile (das ERSTE gewinnt). Die Live-Konsole im Panel kann einem
// wechselnden Namen nicht folgen - daher schreibt die Kopie auf logFile.
//
// Die Kopie heisst startserver.armory.sh und wird bei jedem Install neu
// erzeugt; ein Steam-Update, das startserver.sh ueberschreibt, ist damit egal.
async function writeArmoryStartScript({ id, workDir, startScript, logFile, log = () => {} }) {
  if (!logFile) return null;
  const srcPath = join(workDir, startScript);
  let content;
  try {
    content = await readFile(srcPath, 'utf8');
  } catch (err) {
    log(`[install] WARN Startskript-Kopie: ${srcPath} nicht lesbar (${err.message})`);
    return null;
  }

  // Die Aufrufzeile endet mit: ... -logfile "$SERVERDIR"/output_log__`date ...`.txt ...
  // Wir ersetzen NUR den -logfile-Wert durch den festen Pfad. Alles andere
  // (Config-Check, LD_LIBRARY_PATH, cd) bleibt unveraendert.
  // Wert und Argumentgrenze: der -logfile-Wert besteht aus mehreren Teilen
  // ("$SERVERDIR"/output_log__`date ...`.txt). Ein Muster nur auf den ersten
  // Teil wuerde einen kaputten Pfad hinterlassen. Deshalb alles bis zum
  // naechsten Argument (-quit) ersetzen.
  const replaced = content.replace(
    /-logfile\s+.*?\s-quit/,
    `-logfile ${logFile} -quit`,
  );
  if (replaced === content) {
    log('[install] WARN Startskript-Kopie: kein -logfile im Skript gefunden - unverändert übernommen');
  }

  const dstName = startScript.replace(/\.sh$/, '.armory.sh');
  const dstPath = join(workDir, dstName);
  await writeFile(dstPath, replaced, 'utf8');
  try { await chmod(dstPath, 0o755); } catch { /* Helfer setzt Rechte ohnehin */ }
  const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'chown-file', id, dstPath]);
  if (!res.ok) log(`[install] WARN chown ${dstPath}: ${res.stderr || res.error}`);
  log(`[install] Startskript-Kopie erzeugt: ${dstName} -> Log ${logFile}`);
  return dstName;
}

// systemd-Unit fuer native (SteamCMD-)Server. Kein Java, kein RCON-Stop via Node.
// startScript zeigt bei 7d2d auf die Armory-KOPIE (startserver.armory.sh), die
// den Server-Log auf einen festen Pfad zwingt - sonst schreibt das Spiel in
// output_log__<zeitstempel>.txt und die Live-Konsole bleibt leer.
function buildSteamUnit({ id, name, user, workingDir, startScript, port, startArgs = null, ports = null }) {
  // 2026-11-02: Vorher stand hier fest "-configfile=serversettings.xml" - das
  // ist ein 7d2d-Argument. Satisfactory heisst 'FactoryServer.sh' und braucht
  // -Port=/-ReliablePort=. Ohne Rack-Angabe bleibt das alte Verhalten, damit
  // bestehende 7d2d-Installationen identisch starten.
  const argLine = Array.isArray(startArgs) && startArgs.length > 0
    ? ' ' + resolveStartArgs(startArgs, ports).map(shellQuote).join(' ')
    : ' -configfile=serversettings.xml';
  return `# Game-Armory: automatisch erzeugte Unit fuer ${name}
[Unit]
Description=${name} Dedicated Server (Game-Armory)
After=network.target

[Service]
Type=simple
User=${user}
WorkingDirectory=${workingDir}
ExecStart=/bin/bash ${join(workingDir, startScript)}${argLine}

Restart=on-abnormal
RestartSec=15

# Getrennte Ziele: systemd schreibt seine eigenen Zeilen (Startfehler von bash,
# Hinweise) als root nach unit.log. Das SPIEL schreibt selbst in ${id}.log
# (fester -logfile-Pfad aus dem Rack) - beide Ziele duerfen NICHT dieselbe Datei
# sein, sonst kann der als ${user} laufende Server sie nicht oeffnen.
StandardOutput=append:/var/log/${id}/unit.log
StandardError=append:/var/log/${id}/unit.err

TimeoutStopSec=60
KillSignal=SIGTERM

[Install]
WantedBy=multi-user.target
`;
}

// ---------------------------------------------------------------------------

// Ermittelt die Pack-Version aus einem CurseForge-Dateiobjekt (Spec 2026-10-10).
//   displayName "All the Mods 10 - 8.1"       -> "8.1"
//   fileName    "ServerFiles-8.1.zip"        -> "8.1"
// Rueckgabe: Version-String oder null (kein Raten).
export function extractCurseForgeVersion(file) {
  if (!file) return null;
  // Release-Suffixe, die zur Version gehoeren duerfen (Allowlist statt "alles
  // was kein Punkt ist" - sonst schluckt das Muster "beta.zip" mit).
  const REL = 'alpha|beta|rc|pre|preview|snapshot';
  const reServerFiles = new RegExp(
    `(?:ServerFiles|serverfiles)[-_]?([0-9]+(?:\\.[0-9]+)+(?:-(?:${REL})(?:\\.?[0-9]+)?)?)\\s*$`, 'i');
  const reTrailing = new RegExp(
    `-\\s*([0-9]+(?:\\.[0-9]+)+(?:-(?:${REL})(?:\\.?[0-9]+)?)?)\\s*$`, 'i');
  const reAny = /(?:^|[^0-9A-Za-z])([0-9]+\.[0-9]+(?:\.[0-9]+)*)(?:[^0-9A-Za-z]|$)/;

  for (const field of [file.displayName, file.fileName]) {
    if (typeof field !== 'string') continue;
    // Endung strippen: sie darf nie Teil der Version werden (Bug: "0.12.0-beta.zip").
    const s = field.replace(/\.(zip|jar)$/i, '');
    for (const re of [reServerFiles, reTrailing]) {
      const m = s.match(re);
      if (m) return m[1];
    }
    // Upload-Namen (upload-<uuid>) tragen keine Pack-Version - nicht raten.
    if (/\bupload[-_]/i.test(s)) continue;
    const m = s.match(reAny);
    if (m) return m[1];
  }
  return null;
}

export async function installFromCurseForge({ id, name, modId, fileId, port, acceptEula = false, acceptedBy = null }, { log = () => {} } = {}) {
  const v = validateInstallInput({ id, name, port });
  if (!modId) throw new InstallerError('modId fehlt');
  if (!(await getMod(modId))) throw new InstallerError('Modpack nicht gefunden');

  let file;
  if (fileId) {
    const files = await getFiles(modId, { pageSize: 50 });
    file = files.find((f) => f.id === Number(fileId));
    if (!file) throw new InstallerError(`Datei ${fileId} nicht im Projekt gefunden`);
  } else {
    const files = await getFiles(modId, { pageSize: 50 });
    const releases = files.filter((f) => f.releaseType === 1)
      .sort((a, b) => String(b.fileDate).localeCompare(String(a.fileDate)));
    file = releases[0];
    if (!file) throw new InstallerError('Keine Release-Datei gefunden');
  }

  let url = file.downloadUrl;
  if (!url) url = await getDownloadUrl(modId, file.id);

  // Version ermitteln (Spec 2026-10-10): CurseForge nennt sie im displayName
  // (z.B. "All the Mods 10 - 8.1") oder im Dateinamen ("ServerFiles-8.1.zip").
  // Beides ist die Pack-Version; Neoforge bleibt der Fallback in installFromSource.
  const fileVersion = extractCurseForgeVersion(file);

  const workDir = join(MINECRAFT_ROOT, v.id);
  if (await pathExists(workDir)) throw new InstallerError(`Zielordner existiert bereits: ${workDir}`);
  // /opt/minecraft selbst muss existieren und beschreibbar fuer den Helfer sein;
  // anlegen ueber den Helfer (armory darf dort nicht mkdir).
  {
    const res = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-tree', v.id, MINECRAFT_ROOT]);
    if (!res.ok) throw new InstallerError(`/opt/minecraft konnte nicht vorbereitet werden: ${res.stderr || res.error}`);
  }

  const tmpZip = join(MINECRAFT_ROOT, `.${v.id}-download-${Date.now()}.zip`);
  log(`[install] Lade CurseForge-Datei ${file.fileName} ...`);
  try {
    await downloadFile(url, tmpZip);
    return await installFromZip(
      { ...v, zipPath: tmpZip, acceptEula, acceptedBy, packVersion: fileVersion, packVersionSource: fileVersion ? 'curseforge' : null, projectId: modId },
      { log },
    );
  } finally {
    await rm(tmpZip, { force: true }).catch(() => {});
  }
}

// --- Compose-Stack (kind "compose", 2026-12-05: Immich) --------------------
// Ein Stack, den die Armory SELBST anlegt. Das ist bewusst ein anderer Weg als
// das Uebernehmen eines laufenden Stacks (adopt.js): dort liest das Panel nur,
// hier schreibt es - Compose-Datei, .env mit Datenbank-Passwort, Datenordner.
//
// Reihenfolge nach der Lehre aus installFromTarball: erst ALLES pruefen (Pfad,
// Quelle, Abbruch bei vorhandenem Ziel), dann anfassen. Bei einem Compose-Stack
// waere ein halb angelegter Zustand besonders unangenehm: eine .env mit
// Passwort und ein leeres Postgres-Verzeichnis sehen aus wie "fast fertig" und
// ein zweiter Lauf bricht dann an "existiert bereits" ab.
//
// Sicherheitsgrenzen:
//   * Zielpfad MUSS unter /opt liegen (gleiche Regel wie der Rack-Validator).
//   * Die Compose-Datei kommt aus einem festen Release des Repos im Rack; der
//     Aufrufer nennt keine URL.
//   * Das DB-Passwort wird zufaellig erzeugt, nie vom Aufrufer uebernommen.
//   * Die .env wird NIE ueberschrieben, wenn sie schon existiert.
export async function installFromCompose(
  { id, name, port, rack, zugang = null, log = () => {} },
  { log: log2 = () => {} } = {},
) {
  const logFn = (m) => { log(m); log2(m); };
  const v = validateInstallInput({ id, name, port });

  if (!rack || rack.kind !== 'compose') {
    throw new InstallerError('installFromCompose braucht ein Rack mit kind "compose".');
  }
  const repo = rack.source?.repo;
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new InstallerError(`Rack ${rack.id}: source.repo fehlt oder ist ungültig (${JSON.stringify(repo)}).`);
  }

  const root = rack.defaultRoot;
  if (!root || !(root === '/opt' || root.startsWith('/opt/'))) {
    throw new InstallerError(`Zielpfad muss unter /opt liegen (ist: ${root}).`);
  }
  if (root.includes('..')) throw new InstallerError('Zielpfad enthält "..".');

  const workDir = join(root, v.id);

  // 1) Vorpruefung: vorhandenes Ziel wird NIE ueberschrieben. Dieselbe Regel
  //    wie bei Tarball und Steam - eine von Hand gebaute Instanz bleibt heil.
  if (await pathExists(workDir)) {
    throw new InstallerError(
      `Zielordner existiert bereits: ${workDir}. Ein bestehendes Verzeichnis wird nie überschrieben - `
      + 'bitte vorher entfernen oder einen anderen Pfad waehlen.',
    );
  }

  // 2) Release holen, BEVOR irgendetwas geschrieben wird. Ein Netzfehler darf
  //    kein leeres Verzeichnis hinterlassen.
  logFn(`Lade Release-Info für ${repo} …`);
  const relRes = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { 'User-Agent': 'game-armory/0.1', Accept: 'application/vnd.github+json' },
  });
  if (!relRes.ok) {
    throw new InstallerError(`Release-Abfrage für ${repo} fehlgeschlagen: HTTP ${relRes.status}`);
  }
  const rel = await relRes.json();
  const version = String(rel.tag_name || '').trim();
  if (!version) throw new InstallerError(`Release von ${repo} hat kein tag_name.`);

  const base = `https://github.com/${repo}/releases/download/${version}/`;
  const composeName = rack.source?.composeAsset || 'docker-compose.yml';
  const envName = rack.source?.envAsset || 'example.env';

  // 2b) Woher kommen die Dateien? (2026-12-13, Vaultwarden/1.8.0)
  //
  // Zwei Quellen, weil nicht jedes Projekt Compose-Dateien ausliefert:
  //   'release'  - wie Immich: Datei liegt als Release-Asset.
  //   'vorlage'  - wie Vaultwarden: das Projekt hat GAR KEINE Compose-Datei
  //                (nachgemessen: docker-compose.yml im Tag -> 404), die
  //                Vorlage liegt deshalb bei uns unter templates/<id>/.
  //
  // Der Unterschied ist keine Bequemlichkeit: bei 'vorlage' ist der Inhalt
  // unsere Verantwortung (gepinnte Version, kein SIGNUPS_ALLOWED=true), und er
  // kann beim Kunden nicht durch ein fremdes Update kippen.
  const quelle = rack.source?.composeQuelle === 'vorlage' ? 'vorlage' : 'release';

  const hole = async (datei) => {
    const res = await fetch(base + datei, { headers: { 'User-Agent': 'game-armory/0.1' } });
    if (!res.ok) throw new InstallerError(`${datei} nicht ladbar (HTTP ${res.status}) für ${version}`);
    return res.text();
  };

  let composeText;
  let envText;
  if (quelle === 'vorlage') {
    // Kein Netz: die Vorlage liegt neben dem Code. Sie wird mit der Armory
    // versioniert - ein fehlendes Release-Asset kann uns hier nicht treffen.
    const vorlagenWurzel = join(ARMORY_ROOT, 'templates', rack.id);
    logFn(`Nehme Vorlage aus templates/${rack.id}/ (Version ${version}) …`);
    try {
      composeText = await readFile(join(vorlagenWurzel, composeName), 'utf8');
      envText = await readFile(join(vorlagenWurzel, envName), 'utf8');
    } catch (err) {
      throw new InstallerError(
        `Vorlage templates/${rack.id}/${composeName} bzw. ${envName} nicht lesbar: ${err.code || err.message}`,
      );
    }
  } else {
    logFn(`Hole ${composeName} und ${envName} für ${version} …`);
    composeText = await hole(composeName);
    envText = await hole(envName);
  }

  // 3) Plausibilitaet der Compose, bevor sie auf die Platte geht. Eine leere
  //    oder HTML-Fehlerseite wuerde sonst als YAML gespeichert und der Fehler
  //    kommt erst beim `up` - nach dem Anlegen des Ordners.
  if (!/services:\s*\n/.test(composeText)) {
    throw new InstallerError(`${composeName} sieht nicht nach einer Compose-Datei aus (kein "services:").`);
  }

  // 3b) Zielverzeichnis: NIE ein vorhandenes ueberschreiben.
  //
  // Live-Fehler 2026-12-13 (Felix, erstes echtes Vaultwarden): der Zweig rief
  // hier `mkdir()` auf - als User armory, der in /opt nichts anlegen darf. Die
  // Meldung war "ENOENT: no such file or directory, mkdir '/opt/vault'", also
  // das Gegenteil der Wahrheit (Permission denied). Und ein vorhandener Ordner
  // waere still ueberschrieben worden.
  //
  // Der Service-Zweig macht es seit jeher richtig: ensureUser + mkdir-tree
  // ueber den Install-Helfer. Hier fehlte beides - nicht "falsch", sondern
  // schlicht nie gebraucht, weil der einzige Compose-Test unter einem
  // Test-Account lief.
  if (await pathExists(workDir)) {
    throw new InstallerError(
      `Zielordner existiert bereits: ${workDir}. Ein bestehendes Verzeichnis wird nie überschrieben - `
      + 'bitte vorher entfernen oder einen anderen Pfad waehlen.',
    );
  }

  // 4) Jetzt erst anfassen.
  const serviceUser = v.id;
  logFn(`Lege ${workDir} an …`);
  await ensureUser(serviceUser);
  // 4-zuvor) Sandbox-Ausnahme HOLEN, nicht hinterher.
  //
  // Live 2026-12-13 (Felix' Vaultwarden): "mkdir: cannot create directory
  // '/opt/vault': Read-only file system". Die Armory laeuft mit
  // ProtectSystem=strict; /opt ist fuer den Dienst (und fuer sudo daraus)
  // read-only, ausser wo ReadWritePaths es erlaubt. Der Stack-Ordner stand
  // aber nirgends drin - und der Helfer kann das Drop-in erst schreiben, wenn
  // das Verzeichnis EXISTIERT (ReadWritePaths verlangt das, sonst startet die
  // Unit mit 226/NAMESPACE nicht mehr).
  //
  // Also: ein ZWEITER Helferaufruf, der beides in einem Schritt erledigt.
  // Das mkdir passiert dabei im Kindprozess des Helfers, der von systemd mit
  // den NEU GELADENEN Rechten gestartet wird.
  //
  // Scheitert die Ausnahme, ist der Stack nicht betreibbar - hier ist ein
  // Abbruch richtig (anders als beim reinen Backup-Recht des Update-Helfers).
  const angelegt = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-tree-rw', serviceUser, workDir]);
  if (!angelegt.ok) {
    // Hier steht die WAHRHEIT ueber den Grund. Der Helfer sagt "Permission
    // denied" oder "useradd fehlgeschlagen" - nicht ein nacktes ENOENT.
    throw new InstallerError(
      `Zielordner ${workDir} konnte nicht angelegt werden: ${angelegt.stderr || angelegt.error || 'unbekannt'}`,
    );
  }
  const composeGeschrieben = await schreibeUeberHelfer(join(workDir, 'docker-compose.yml'), composeText);
  if (!composeGeschrieben.ok) {
    throw new InstallerError(
      `docker-compose.yml konnte nicht geschrieben werden: ${composeGeschrieben.stderr || composeGeschrieben.error || 'unbekannt'}`,
    );
  }

  // 4a) .env ZUERST: das DB-Passwort braucht keine Sandbox und ist das
  //     einzige Stueck, dessen Verlust nicht reparierbar waere (ein zweiter
  //     Lauf bricht an "Zielordner existiert" ab). Erst danach die
  //     Sandbox-Ausnahme einholen.

  // .env: Passwort zufaellig, NIE vom Aufrufer. Nur A-Za-z0-9, weil das
  // Postgres-Passwort sonst beim URL-Bau bricht (Vorgabe der Vorlage selbst).
  const dbPassword = randomBytes(24).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 28);
  let env = envText
    .replace(/^DB_PASSWORD=.*$/m, `DB_PASSWORD=${dbPassword}`)
    .replace(/^IMMICH_VERSION=.*$/m, `IMMICH_VERSION=${version}`)
    .replace(/^# TZ=.*$/m, 'TZ=Europe/Berlin');
  // Fehlt eine der Zeilen in einer kuenftigen Vorlage, wird sie ergaenzt -
  // sonst startet der Stack mit dem Platzhalter-Passwort "postgres".
  if (!/^DB_PASSWORD=/m.test(env)) env += `\nDB_PASSWORD=${dbPassword}\n`;
  if (!/^IMMICH_VERSION=/m.test(env)) env += `\nIMMICH_VERSION=${version}\n`;

  // Vorlagen-Variablen (2026-12-13, Vaultwarden): eine Vorlage aus
  // templates/ benutzt eigene Platzhalter. Gesetzt werden sie NUR, wenn sie in
  // der Vorlage vorkommen - eine fremde Release-Datei (Immich) darf keine
  // Variablen angedichtet bekommen, die sie nie gelesen haette.
  // Vorlagen-Variablen: nur setzen, was in der Vorlage steht. Eine Vorlage aus
  // templates/ benutzt eigene Platzhalter; eine fremde Release-Datei (Immich)
  // bekommt keine Variablen angedichtet, die sie nie gelesen haette.
  const setzeVar = (name, wert) => {
    const zeile = new RegExp(`^${name}=.*$`, 'm');
    if (zeile.test(envText)) env = env.replace(zeile, `${name}=${wert}`);
  };
  setzeVar('VAULTWARDEN_VERSION', version);
  setzeVar('VW_PORT', port);

  // Admin-Token: zufaellig, NIE aus einer Vorlage, nie im Log. Ohne ihn ist
  // die /admin-Oberflaeche von Vaultwarden gar nicht erreichbar - dann kommt
  // niemand an Benutzerverwaltung und Backup-Optionen.
  let adminToken = null;
  if (/^ADMIN_TOKEN=/m.test(envText)) {
    adminToken = randomBytes(32).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
    env = env.replace(/^ADMIN_TOKEN=.*$/m, `ADMIN_TOKEN=${adminToken}`);
    // NICHT im Log: das Log landet in journald und in der Panel-Konsole.
    logFn('Admin-Token erzeugt (liegt in der .env, Rechte 600 — nicht im Log).');
  }

  // Registrierung: das RACK entscheidet, nicht die Vorlage. Wer den Dienst
  // allein nutzt, will keine offene Anmeldung.
  const signups = rack.zugang?.signups;
  if (signups) {
    const wert = signups === 'offen' ? 'true' : 'false';
    if (/^SIGNUPS_ALLOWED=/m.test(env)) {
      env = env.replace(/^SIGNUPS_ALLOWED=.*$/m, `SIGNUPS_ALLOWED=${wert}`);
    } else {
      env += `\nSIGNUPS_ALLOWED=${wert}\n`;
    }
  }

  // Erreichbarkeit (1.8.0): die oeffentliche URL in die Variable, die das Rack
  // benennt. Das ist der Punkt, an dem Vaultwarden seine eigenen Links richtig
  // baut - ohne ihn landet der Web-Vault auf einer Adresse, die es nicht gibt.
  // Ohne Wahl: die Domain-Variable NICHT mit einem Beispielwert stehen lassen.
  // Sonst baut Vaultwarden seine Links auf "vault.example.de" - eine Adresse,
  // die es beim Kunden nicht gibt. Lieber leer, dann sagt der Dienst beim Start
  // deutlich, dass DOMAIN fehlt.
  if ((!zugang || !zugang.domain) && rack.zugang?.envVariable) {
    const name = rack.zugang.envVariable;
    env = env.replace(new RegExp(`^${name}=.*$`, 'm'), `${name}=`);
    logFn(`${name} bleibt leer — ohne Domain baut der Dienst keine Links (Handarbeit nötig).`);
  }

  if (zugang && zugang.domain && rack.zugang?.envVariable) {
    const name = rack.zugang.envVariable;
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
      throw new InstallerError(`Rack ${rack.id}: zugang.envVariable ist kein Variablenname (${name}).`);
    }
    const wert = `https://${zugang.domain}`;
    const zeile = new RegExp(`^${name}=.*$`, 'm');
    env = zeile.test(env) ? env.replace(zeile, `${name}=${wert}`) : `${env}\n${name}=${wert}\n`;
    logFn(`Domain eingetragen: ${name}=${wert} (Modus: ${zugang.modus ?? 'unbekannt'}).`);
  }

  const envGeschrieben = await schreibeUeberHelfer(join(workDir, '.env'), env);
  if (!envGeschrieben.ok) {
    throw new InstallerError(
      `.env konnte nicht geschrieben werden: ${envGeschrieben.stderr || envGeschrieben.error || 'unbekannt'}`,
    );
  }

  // 3c) Die Domain muss auch LIEFERN (2026-12-14).
  //
  // Die .env zu fuellen reicht nicht: Felix hat unter vault.felsis.de die
  // Plesk-Standardseite gesehen, waehrend der Tresor auf 127.0.0.1:8222 lief.
  // Der Dialog fragte nach der Domain, die Domain war eingerichtet, das
  // Zertifikat aktiv - und niemand verband beides.
  //
  // Wir schreiben den Reverse-Proxy in die Datei, die Plesk einbindet. Ein
  // Fehler hier ist NICHT toedlich: der Dienst laeuft lokal, nur eben nicht
  // oeffentlich. Das wird gemeldet, nicht verschluckt.
  let vhost = null;
  if (zugang && zugang.domain) {
    vhost = await richteVhostEin({
      domain: zugang.domain,
      port,
      dienst: rack.id,
      proxyArt: rack.zugang?.proxyArt ?? 'plesk-nginx',
      // NICHT JEDER DIENST HAT EINEN WEBSOCKET-ENDPUNKT (2026-12-16).
      // Vaultwarden synchronisiert ueber /notifications/hub; ohne den Block
      // bleibt die Live-Sync stumm. Immich hat keinen solchen Pfad - dort
      // liefert /socket.io/ die normale HTML-Seite (am laufenden Dienst geprueft).
      // Ein Block auf einen Pfad, den der Dienst nicht kennt, ist kein
      // WebSocket, sondern eine Umleitung ins Nichts.
      websocket: rack.zugang?.websocket !== false,
      websocketPfad: rack.zugang?.websocketPfad ?? '/notifications/hub',
      logFn,
    });
  }

  // 4b) Sandbox-Ausnahme fuer dieses Verzeichnis (2026-12-13).
  //     Ohne sie kann der Update-Helfer den Stack spaeter nicht aktualisieren:
  //     die Armory laeuft mit ProtectSystem=strict und darf ausserhalb ihrer
  //     ReadWritePaths nicht schreiben - /opt/nextcloud ist so aufgefallen.
  //     Bewusst NACH dem mkdir (ReadWritePaths verlangt ein existierendes
  //     Verzeichnis) und NACH der .env (deren Inhalt ist nicht wiederholbar).
  //     Ein Fehler ist NICHT toedlich fuer die Installation (der Stack ist
  //     angelegt und startbar), aber er wird gemeldet - ein stilles
  //     "Update geht nicht" waere genau der Zustand, der zu dem Fehler gefuehrt
  //     hat.
  const sandbox = await sandboxRw(workDir);
  if (sandbox.ok) {
    logFn(`Sandbox: ${workDir} für die Armory freigegeben (Update-Helfer).`);
  } else {
    logFn(`Warnung: Sandbox-Ausnahme für ${workDir} nicht gesetzt `
      + `(${sandbox.error || sandbox.stderr || 'unbekannt'}) - Image-Update wird voraussichtlich abbrechen.`);
  }

  // Datenordner anlegen, sonst legt docker sie als root an und der Stack
  // laeuft spaeter mit falschen Besitzern.
  //
  // Zwei Quellen, weil die eine die andere nicht ersetzt (2026-12-13):
  //   a) .env-Variablen wie UPLOAD_LOCATION - Projekte, die ihre Pfade
  //      konfigurierbar machen (Immich).
  //   b) ./-Bind-Mounts direkt aus der Compose-Datei - Projekte, deren Vorlage
  //      den Pfad festschreibt (Vaultwarden: `./data:/data`).
  //
  // Vorher stand hier nur (a), fest auf Immichs Variablennamen. Bei
  // Vaultwarden haette `data/` gefehlt: docker haette es als root angelegt,
  // und der Tresor haette danach mit falschem Besitzer geschrieben.
  const datenOrdner = new Set();
  for (const feld of ['UPLOAD_LOCATION', 'DB_DATA_LOCATION']) {
    const m = env.match(new RegExp(`^${feld}=(.*)$`, 'm'));
    const wert = m ? m[1].trim() : null;
    if (wert && wert.startsWith('./')) datenOrdner.add(wert.slice(2));
  }
  for (const m of composeText.matchAll(/^\s*-\s*["']?(\.\/[^:"'\s]+):[^\n]*$/gm)) {
    datenOrdner.add(m[1].slice(2));
  }
  for (const ordner of datenOrdner) {
    // Kein Ausbrechen aus dem Zielordner - die Compose-Datei kommt notfalls
    // aus einem fremden Release.
    if (ordner.includes('..') || isAbsolute(ordner)) continue;
    const voll = join(workDir, ordner);
    // Ueber den Helfer, NICHT per mkdir().
    //
    // Live 2026-12-14 (Felix' Vaultwarden, sechster Versuch):
    //   ENOENT: no such file or directory, mkdir '/opt/vault/data'
    // Dieselbe Ursache wie eine Zeile weiter oben beim Zielordner selbst
    // (2026-12-13): die Armory laeuft als User armory und darf in /opt nichts
    // anlegen. Das "ENOENT" ist irrefuehrend - es ist EACCES, verkleidet.
    //
    // mkdir-tree legt im Scope an und setzt den Besitzer auf den Service-User;
    // ohne das gehoerte data/ root, sobald docker es anfasste.
    const angelegt = await runCmd('sudo', ['-n', INSTALL_HELPER, 'mkdir-tree', serviceUser, voll]);
    if (!angelegt.ok) {
      throw new InstallerError(
        `Datenordner ${voll} konnte nicht angelegt werden: ${angelegt.stderr || angelegt.error || 'unbekannt'}`,
      );
    }
  }

  // 6) Sword-Instanz schreiben. Ohne diese Datei kennt das Panel den Stack
  //    nicht - live 2026-12-14 (Felix' Vaultwarden): die Installation meldete
  //    "abgeschlossen", der Ordner lag da, aber im Panel erschien nichts.
  //    Jeder andere Installer-Pfad schreibt sein Sword; hier fehlte es.
  // Dienste = die Schluessel GENAU eine Ebene unter "services:".
  //
  // Erster Versuch zog jede 2-4-fach eingerueckte Zeile mit Doppelpunkt ein -
  // live 2026-12-14 in der Sword-Datei gelandet: ["vaultwarden","environment",
  // "ports"], bei Immich zusaetzlich "model-cache". Das sind YAML-Schluessel
  // INNERHALB eines Dienstes, keine Dienste. Der Docker-Helfer haette sie
  // abgelehnt (pruefe_dienst), und im Panel waeren sie als Dienste gelistet.
  //
  // Deshalb: erst den services:-Block finden, dann dessen Unterbloecke auf
  // der Einrueckungsebene der ersten Dienst-Zeile sammeln. Das ist ein
  // bewusst kleiner Parser - die Vorlagen sind einfach gehalten, und eine
  // YAML-Bibliothek waere fuer eine Drei-Zeilen-Regel zu viel.
  const dienste = [];
  {
    const zeilen = composeText.split('\n');
    let imServices = false;
    let ebene = null;
    for (const zeile of zeilen) {
      if (/^services:\s*$/.test(zeile)) { imServices = true; ebene = null; continue; }
      if (!imServices) continue;
      if (zeile.trim() === '' || zeile.trim().startsWith('#')) continue;
      const einzug = zeile.length - zeile.trimStart().length;
      if (einzug === 0) { imServices = false; continue; }   // naechster Top-Level-Schluessel
      const treffer = /^([a-z0-9][a-z0-9_-]*):\s*(#.*)?$/.exec(zeile.trim());
      if (!treffer) continue;
      if (ebene === null) ebene = einzug;
      if (einzug === ebene) dienste.push(treffer[1]);
    }
  }
  const sword = {
    $schema: './sword.schema.json',
    id: v.id,
    rack: rack.id,
    name,
    port: Number(port) || rack.ports?.web || null,
    protocol: 'tcp',
    control: {
      type: 'docker',
      compose: join(workDir, 'docker-compose.yml'),
      services: dienste,
      workingDir: workDir,
    },
    logs: {
      type: 'docker',
      service: rack.logs?.service ?? dienste[0] ?? null,
      lines: 500,
    },
    update: {
      source: 'docker',
      image: `${rack.source?.image ?? ''}:${version}`,
      enabled: false,
    },
    tier: rack.tier ?? 'free',
    javaWarning: false,
    installedVersion: version,
    installedVersionSource: 'github-release',
    installedVersionAt: new Date().toISOString(),
  };
  await mkdir(SWORDS_DIR, { recursive: true });
  const swordPath = join(SWORDS_DIR, `${v.id}.sword.json`);
  await writeFile(swordPath, JSON.stringify(sword, null, 2) + '\n');
  logFn(`Sword-Instanz geschrieben: ${v.id}.sword.json`);

  // 7) Stack hochfahren. "Angelegt" ist nicht "laeuft" - der Kunde erwartet
  //    nach der Installation einen erreichbaren Dienst, nicht drei Dateien.
  //    Ueber den Docker-Helfer, weil armory keinen Socket-Zugriff hat (und
  //    haben soll: Docker-Zugriff ist root-aequivalent).
  const start = await runCmd('sudo', ['-n', DOCKER_CTL, v.id, 'create']);
  if (!start.ok) {
    throw new InstallerError(
      `Stack ${v.id} wurde angelegt, aber nicht gestartet: ${start.stderr || start.error || 'unbekannt'}`,
    );
  }
  logFn(`Stack gestartet: ${v.id}`);

  return {
    workDir,
    swordPath,
    installedVersion: version,
    installedVersionSource: 'github-release',
    composeFile: join(workDir, 'docker-compose.yml'),
    services: dienste,
    started: true,
    // Einmalwert an den Install-Dialog. Bis 2026-12-14 wurde der Token nur in
    // die .env geschrieben - der Kunde kam an die /admin-Oberflaeche seines
    // eigenen Passwort-Tresors also gar nicht heran, ohne per SSH eine
    // 600er-Datei zu lesen. Das Feld adminKey zeigt app.js im Ergebnis an
    // (bisher nur fuer den TeamSpeak-Privilege-Key genutzt).
    adminKey: adminToken,
    adminKeyArt: adminToken ? 'admin_token' : null,
  };
}
// --- Erreichbarkeit herstellen (1.8.0) --------------------------------------
//
// Felix am 2026-12-14: "waren wir uns nicht einig, dass das die armory hin
// bekommen sollte?" - Ja. Der Kunde soll die Domain im Install-Dialog
// eintragen; danach muss sie auch liefern, nicht nur in der .env stehen.
//
// Wo der Block hingehoert, ist NICHT die generierte vhost-Datei: die sagt
// selbst "DO NOT MODIFY ... WILL BE LOST". Plesk bindet je Domain eine eigene
// Datei ein (customNginxConfigFile, im Template als letzte Zeile im
// server-Block) - bei Plesk heisst sie vhost_nginx.conf. Sie ueberlebt das
// naechste `plesk repair web`, weil Plesk sie liest und nicht erzeugt.
//
// Ohne Plesk (reines nginx): sites-enabled/<domain>.conf.
export function vhostZielFuer(domain, art) {
  if (art === 'plesk-nginx') return `/var/www/vhosts/system/${domain}/conf/vhost_nginx.conf`;
  if (art === 'nginx') return `/etc/nginx/sites-enabled/${domain}.conf`;
  return null;
}

// Der Block selbst. Bewusst mit den Headern, die Vaultwarden braucht: ohne
// X-Forwarded-Proto baut es Links mit http, ohne Host kommt das WebSocket-
// Upgrade nicht durch und die Live-Synchronisation bleibt stumm.
//
// Der WebSocket-Block ist OPTIONAL (2026-12-16): Vaultwarden braucht
// /notifications/hub, Immich nicht. Der Pfad kommt vom Aufrufer, weil er
// dienstspezifisch ist - ein fest verdrahteter Pfad waere fuer jedes andere
// Rack eine Umleitung auf einen Endpunkt, den es dort nicht gibt.
//
// `upgradeMap` wird einmal pro nginx-Config gebraucht, nicht pro Domain -
// deshalb steht die Variable im Block nur dann, wenn der Aufrufer sie
// ausserhalb setzt. Innerhalb eines server-Blocks ist `map` verboten.
export function vhostBlock({ port, dienst, websocket = true, websocketPfad = '/notifications/hub' }) {
  const kopf = [
    '# Von Game-Armory geschrieben (Erreichbarkeit bei der Erstinstallation).',
    '# Diese Datei wird von Plesk EINGEBUNDEN, nicht erzeugt - sie uebersteht',
    '# "plesk repair web". Aenderungen hier sind Absicht; die generierte',
    '# Hauptdatei daneben bleibt unangetastet.',
  ];

  // REIHENFOLGE IST TRAGEND: nginx nimmt den ERSTEN passenden Regex. Steht der
  // allgemeine Block vor dem Hub, landet der WebSocket in ihm und handelt kein
  // Upgrade aus - die Live-Synchronisation bleibt stumm, ohne Fehlermeldung.
  const hub = websocket ? [
    '# WebSocket. MUSS VOR dem allgemeinen Regex stehen: nginx nimmt den ersten',
    '# passenden Regex, und alles andere faellt sonst in den Block darunter, der',
    '# kein Upgrade aushandelt.',
    `location = ${websocketPfad} {`,
    `    proxy_pass http://127.0.0.1:${port};`,
    '    proxy_http_version 1.1;',
    '    proxy_set_header Upgrade $http_upgrade;',
    '    proxy_set_header Connection "Upgrade";',
    '    proxy_set_header Host $host;',
    '    proxy_set_header X-Real-IP $remote_addr;',
    '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '    proxy_set_header X-Forwarded-Proto $scheme;',
    '    proxy_read_timeout 300s;',
    '}',
    '',
  ] : [];

  const allgemein = [
    '# WARUM KEIN "location /": Plesk legt in der generierten Hauptdatei bereits',
    '# einen an. Zwei gleiche Locations im selben server-Block brechen nginx mit',
    '# "duplicate location "/"" ab - und zwar erst beim naechsten Reload, also',
    '# nachdem die Installation schon "fertig" gemeldet wurde.',
    '#',
    '# Die Regex-Location trifft alles AUSSER dem internen Static-Pfad von Plesk.',
    '# Der Ausschluss ist nötig, sonst würden Plesk-Statikdateien und das',
    '# Webmail-Theme durch den Dienst geleitet und kaemen nie an.',
    'location ~ ^/(?!internal-nginx-static-location).*$ {',
    `    proxy_pass http://127.0.0.1:${port};`,
    '    proxy_http_version 1.1;',
    '    proxy_set_header Host $host;',
    '    proxy_set_header X-Real-IP $remote_addr;',
    '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    '    proxy_set_header X-Forwarded-Proto $scheme;',
    '    proxy_buffering off;',
    '    proxy_read_timeout 300s;',
    '}',
  ];

  return [...kopf, ...hub, ...allgemein].join('\n') + '\n';
}

// --- Vhost einrichten (1.8.0) ----------------------------------------------
//
// Schreibt den Proxy-Block und laedt nginx neu. Die Reihenfolge ist bewusst:
// erst schreiben, dann TESTEN, dann neu laden. Ein `nginx -s reload` mit
// kaputter Config nimmt alle Seiten des Servers mit, nicht nur diese eine -
// das ist ein Vorfall, den der Kunde nicht bestellt hat.
//
// Beim Testen wird die Config NICHT neu geladen: `nginx -t` liest sie, mehr
// nicht. Erst wenn nginx sie akzeptiert, bekommt es das Signal.
async function richteVhostEin({ domain, port, dienst, proxyArt, websocket = true, websocketPfad = '/notifications/hub', logFn }) {
  const ziel = vhostZielFuer(domain, proxyArt);
  if (!ziel) {
    return {
      ok: false,
      grund: `Für "${proxyArt}" ist kein Ort bekannt, an dem eigene Direktiven das Neugenerieren überstehen. `
        + 'Die Domain ist eingerichtet, der Dienst läuft lokal — die Verbindung dazwischen fehlt.',
    };
  }

  const block = vhostBlock({ port, dienst, websocket, websocketPfad });

  // Das Verzeichnis muss existieren. write-file scheitert bei fehlendem
  // Elternverzeichnis (ENOENT), und das liest sich wie ein Rechteproblem.
  const ordner = ziel.slice(0, ziel.lastIndexOf('/'));
  if (!(await pathExists(ordner))) {
    return {
      ok: false,
      grund: `Für ${domain} fehlt das Verzeichnis ${ordner} — die Domain ist in der Serververwaltung `
        + 'offenbar nicht (mehr) angelegt. Erst die Domain anlegen, dann erneut installieren.',
    };
  }

  const geschrieben = await schreibeUeberHelfer(ziel, block);
  if (!geschrieben.ok) {
    return {
      ok: false,
      grund: `Vhost-Datei ${ziel} konnte nicht geschrieben werden: `
        + `${geschrieben.stderr || geschrieben.error || 'unbekannt'}`,
    };
  }
  logFn(`Erreichbarkeit: ${domain} zeigt jetzt auf 127.0.0.1:${port} (${ziel}).`);

  // Bei Plesk muss die Domain-Conf neu zusammengesetzt werden, BEVOR nginx
  // sie liest. vhost_nginx.conf ist eine Beilage, die Plesk in die generierte
  // Hauptdatei EINBINDET - sie steht nicht fuer sich. Ohne diesen Schritt
  // sieht nginx beim Reload nur den alten Stand und meldet Erfolg fuer eine
  // Aenderung, die nicht angekommen ist.
  if (proxyArt === 'plesk-nginx') {
    const reconf = await runCmd('sudo', ['-n', '/usr/local/psa/admin/bin/httpdmng',
      '--reconfigure-domain', domain]);
    if (!reconf.ok) {
      const weg = await runCmd('sudo', ['-n', INSTALL_HELPER, 'cleanup-path', ziel]);
      return {
        ok: false,
        grund: `Die Domain-${'Konfiguration'} von ${domain} wurde nicht neu erzeugt: `
          + `${reconf.stderr || reconf.out || 'unbekannt'}. `
          + (weg.ok ? 'Die Datei wurde wieder entfernt.' : 'Zurücknehmen fehlgeschlagen.'),
      };
    }
    logFn(`Erreichbarkeit: Domain-Konfiguration für ${domain} neu erzeugt.`);
  }

  // Testen. Bei Plesk ist das offizielle Werkzeug nginx-config -T; ein
  // direktes "nginx -t" wuerde an der Plesk-Topologie vorbeipruefen.
  const test = proxyArt === 'plesk-nginx'
    ? await runCmd('sudo', ['-n', '/usr/local/psa/admin/bin/nginx-config', '-T'])
    : await runCmd('sudo', ['-n', 'nginx', '-t']);
  if (!test.ok) {
    // Zuruecknehmen, damit nicht eine halbe Aenderung stehen bleibt.
    const weg = await runCmd('sudo', ['-n', INSTALL_HELPER, 'cleanup-path', ziel]);
    const ruecknahme = weg.ok ? 'Die Datei wurde wieder entfernt.' : `Zurücknehmen fehlgeschlagen (${weg.stderr || 'unbekannt'}).`;
    return {
      ok: false,
      grund: `nginx hat die Konfiguration abgelehnt: ${test.stderr || test.out || 'unbekannt'}. ${ruecknahme}`,
    };
  }
  logFn('Erreichbarkeit: nginx-Konfiguration geprüft und angenommen.');

  const reload = proxyArt === 'plesk-nginx'
    // --reload, nicht reload: nginx_control kennt nur die Optionsform.
    ? await runCmd('sudo', ['-n', '/usr/local/psa/admin/bin/nginx_control', '--reload'])
    : await runCmd('sudo', ['-n', 'systemctl', 'reload', 'nginx']);
  if (!reload.ok) {
    return {
      ok: false,
      grund: `Die Konfiguration ist geschrieben und gültig, aber nginx nahm sie nicht an: `
        + `${reload.stderr || reload.out || 'unbekannt'}. Ein Neustart von nginx oder des Servers holt sie nach.`,
    };
  }

  return { ok: true, datei: ziel, url: `https://${domain}` };
}
