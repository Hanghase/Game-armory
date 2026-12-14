// Game-Armory - Sword Loader
// Lädt alle Sword-Instanzen (*.sword.json) aus /opt/game-armory/swords/ und validiert sie.
// Sword = INSTANZ eines konkreten laufenden Servers (Port, Service, RCON, Welt-Pfad, User).
// Die Schablone (Spieltyp/Loader/Quelle) liegt separat in racks/*.rack.json (siehe racks.js).

import { readdir, readFile, writeFile, rename, stat, chown } from 'node:fs/promises';
import { join } from 'node:path';
import { getRack } from './racks.js';

// --- Schreibsperre fuer Sword-Dateien ---------------------------------------
// Alle Setter machen Read-Modify-Write auf eine ganze Datei. Laufen zwei davon
// gleichzeitig (z.B. Panel-Aktion + Versionspruefung im Hintergrund), lesen
// beide denselben alten Stand und der letzte rename gewinnt - die Aenderung des
// anderen ist still weg. rename macht das Schreiben atomar, aber nicht die
// Abfolge. Deshalb serialisiert withSwordLock() die kritischen Abschnitte.
// Bewusst prozesslokal und ohne externe Abhaengigkeit: der Panel-Prozess ist der
// einzige Schreiber, ein Datei-Lock waere hier nur eine zusaetzliche Fehlerquelle.
let swordLockTail = Promise.resolve();
function withSwordLock(fn) {
  const run = swordLockTail.then(fn, fn);
  // Kette darf nicht durch einen Fehler reissen: Ergebnis/Fehler weiterreichen,
  // fuer die naechsten Aufrufe aber immer aufgeloest weitermachen.
  swordLockTail = run.then(() => undefined, () => undefined);
  return run;
}

// Ueber ARMORY_SWORDS_DIR umlenkbar (Tests), sonst fester Betriebspfad.
const SWORDS_DIR = process.env.ARMORY_SWORDS_DIR || '/opt/game-armory/swords';
const REQUIRED_FIELDS = ['id', 'name', 'control'];

const KNOWN_FIELDS = [
  '$schema', 'id', 'rack', 'name', 'game', 'port', 'protocol', 'control',
  'logs', 'rcon', 'query', 'telnet', 'update', 'tier', 'licenseRequired',
  'javaRequired', 'javaInstalled', 'javaWarning', 'description', 'configFile',
  'installedVersion', 'installedVersionSource', 'installedVersionAt', 'installedVersionBy',
  // Ergebnis der Versions-Gegenprobe (2026-10-18): was ist laut Quelle die
  // neueste Verfuegbare Version, wann wurde geprueft, und was kam heraus.
  // state: current | outdated | unknown  (unknown = Quelle sagt nichts, nie raten)
  'availableVersion', 'versionCheckedAt', 'versionState', 'versionCheckReason',
];

let swordCache = [];
let swordErrors = [];    // Ladefehler des letzten loadSwords() - fuer die Diagnose
let swordWarnings = [];  // weiche Hinweise (z.B. unbekanntes Rack), Sword laedt trotzdem

// Exportiert seit 2026-11-10 (Karte 28), damit ein Test die Regeln der
// Adoption GEGEN das Original pruefen kann. Eine Kopie der Regeln ohne
// Gegenprobe ist keine Zusicherung - sie darf stillschweigend abweichen.
export function validateSword(sword, filename, warnings) {
  // Audit-Fix 2026-10-30 (D209): Vorher wurde nur auf `undefined` geprueft -
  // `{"id": null}` und `{"control": null}` kamen durch. Ein Sword mit id=null
  // landet im Cache, und alles Folgende (Service-Name, Pfade, Logzeilen) arbeitet
  // mit null; `control: null` laesst jeden Zugriff auf control.service als
  // TypeError irgendwo weit weg von der Ursache knallen.
  // Jetzt zaehlt: fehlend, null oder leerer String = Pflichtfeld fehlt.
  const istLeer = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  const missing = REQUIRED_FIELDS.filter((f) => istLeer(sword[f]));
  if (missing.length > 0) {
    throw new Error(`Sword ${filename}: Pflichtfelder fehlen oder sind leer: ${missing.join(', ')}`);
  }
  if (sword.tier !== undefined && !['free', 'premium'].includes(sword.tier)) {
    throw new Error(`Sword ${filename}: tier muss "free" oder "premium" sein`);
  }
  // installedVersion ist PFLICHT (Spec 2026-10-10): entweder automatisch
  // ermittelt oder im Panel von Hand nachgetragen. Ein Sword ohne Version
  // ist unzulaessig. Fehlt sie, wird der Sword NICHT geladen (harter Fehler),
  // damit die Luecke sichtbar wird statt still zu bleiben.
  if (typeof sword.installedVersion !== 'string' || sword.installedVersion.trim() === '') {
    throw new Error(
      `Sword ${filename}: installedVersion fehlt - automatisch nicht ermittelbar, `
      + 'bitte im Panel über "Version eintragen" nachtragen.',
    );
  }

  // Weiche Pruefung: unbekannte Felder sind erlaubt (Kundenracks duerfen eigene
  // Felder mitbringen), werden aber gemeldet - kein stummer Ausfall.
  const unknown = Object.keys(sword).filter((k) => !KNOWN_FIELDS.includes(k));
  if (unknown.length > 0) {
    warnings.push(`unbekannte Felder: ${unknown.join(', ')} (werden ignoriert)`);
  }
  return true;
}

export async function loadSwords() {
  const swords = [];
  const errors = [];
  const warnings = [];

  let files;
  try {
    files = await readdir(SWORDS_DIR);
  } catch (err) {
    // Der Fehler MUSS in errors landen: sonst meldet die Diagnose im Panel
    // "keine Fehler" bei leerer Liste, und das sieht aus wie "keine Swords
    // vorhanden". Genau diese Verwechslung soll die Diagnose ausschliessen.
    errors.push({ file: SWORDS_DIR, message: `Sword-Verzeichnis nicht lesbar: ${err.message}` });
    console.error(`[swords] Sword-Verzeichnis nicht lesbar: ${err.message}`);
    swordCache = []; swordErrors = errors; swordWarnings = warnings;
    return { swords: [], errors, warnings };
  }

  const gesehen = new Map(); // id -> Datei, fuer die Doppel-ID-Pruefung

  for (const file of files.filter((f) => f.endsWith('.sword.json'))) {
    const path = join(SWORDS_DIR, file);
    try {
      const raw = await readFile(path, 'utf8');
      const sword = JSON.parse(raw);
      const fileWarnings = [];
      validateSword(sword, file, fileWarnings);

      // Audit-Fix 2026-10-30 (D211): sword.id und der Dateiname waren nicht
      // verbunden. Eine Datei atm11.sword.json mit "id":"atm10" wurde als atm10
      // geladen - getSword('atm11') fand nichts, getSword('atm10') traf den
      // falschen Eintrag. Zwei Dateien mit derselben id ueberschrieben sich
      // gegenseitig im Cache, ohne dass es auffiel.
      // Jetzt: der Dateiname bestimmt die Datei, die id muss dazu passen.
      const ausDatei = file.slice(0, -'.sword.json'.length);
      if (sword.id !== ausDatei) {
        throw new Error(
          `Sword ${file}: id "${String(sword.id)}" passt nicht zum Dateinamen `
          + `(erwartet "${ausDatei}"). Der Dateiname bestimmt die Instanz - `
          + 'bitte id in der Datei korrigieren oder die Datei passend umbenennen.',
        );
      }
      if (gesehen.has(sword.id)) {
        throw new Error(
          `Sword ${file}: id "${sword.id}" ist bereits von ${gesehen.get(sword.id)} belegt.`,
        );
      }
      gesehen.set(sword.id, file);
      // Sperrlogik vorgesehen: Premium-Swords werden geladen, aber markiert.
      // Aktive Sperre (Lizenzprüfung) wird später aktiviert.
      sword.locked = sword.tier === 'premium' && sword.licenseRequired === true;
      // Spiel IMMER aus dem Rack ableiten (einheitliche Quelle). Das Feld
      // game wird nicht mehr in der Sword-Datei gepflegt - eine Kopie waere
      // eine zweite Wahrheit, die auseinanderlaufen kann. Minecraft ist der
      // Default nur fuer Alt-Swords ohne passendes Rack.
      const rack = getRack(sword.rack);
      sword.game = rack?.game ?? 'minecraft';
      if (!rack) {
        fileWarnings.push(`kein Rack "${sword.rack}" gefunden - game faellt auf 'minecraft' zurück`);
      }
      // EULA-Schritt aus dem Rack ableiten (einheitliche Quelle). So weiss
      // das Frontend pro Sword, ob der EULA-Button ueberhaupt sinnvoll ist.
      sword.eula = rack?.eula ?? 'none';
      // Auf welchem Arsenal liegt dieser Sword?
      //
      // Fehlt das Feld, liegt er LOKAL auf der Armory - das ist der Normalfall
      // und die Vorgabe. Ich setze bewusst kein 'arsenal: 0' und kein
      // 'unbekannt': beides waere eine Angabe, die niemand gemacht hat, und die
      // Anzeige wuerde einen Unterschied behaupten, den es nicht gibt.
      //
      // Das Feld kommt aus der Sword-Datei (gesetzt beim install auf einem
      // Arsenal). Es wird NICHT aus der Rack hergeleitet: dasselbe Rack kann
      // auf mehreren Arsenalen laufen.
      if (sword.arsenal !== undefined && sword.arsenal !== null) {
        // Nur eine Zahl ist eine Arsenal-Kennung. Ein Name hier waere eine
        // zweite Wahrheit, die auseinanderlaufen kann - die ID ist stabil.
        if (!Number.isInteger(sword.arsenal) || sword.arsenal <= 0) {
          fileWarnings.push(`arsenal "${String(sword.arsenal)}" ist keine Kennung - ignoriert`);
          delete sword.arsenal;
        }
      }

      swords.push(sword);
      for (const w of fileWarnings) {
        warnings.push({ file, message: w });
        console.warn(`[swords] Hinweis bei ${file}: ${w}`);
      }
    } catch (err) {
      errors.push({ file, message: err.message });
      console.error(`[swords] Fehler bei ${file}: ${err.message}`);
    }
  }

  swordCache = swords;
  swordErrors = errors;
  swordWarnings = warnings;
  return { swords, errors, warnings };
}

export function getSwords() {
  return swordCache;
}

export function getSword(id) {
  return swordCache.find((s) => s.id === id) ?? null;
}

// Ladefehler/Hinweise des letzten loadSwords() - fuer die Diagnose im Panel.
export function getSwordDiagnostics() {
  return { errors: swordErrors, warnings: swordWarnings };
}

// Traegt die installierte Version haendisch nach (Spec 2026-10-10).
// Gedacht fuer Faelle, in denen die Automatik keine Version findet (z.B.
// Kundenpack mit unbekanntem Dateinamen). Schreibt atomar (tmp + rename),
// damit nie eine halbe Datei sichtbar ist. Rueckgabe: das aktualisierte Sword.
export async function setInstalledVersion(id, { version, source = 'manual', by = null }) {
  return withSwordLock(async () => {
    const v = typeof version === 'string' ? version.trim() : '';
    if (!v) throw new Error('Version darf nicht leer sein');

    const sword = swordCache.find((s) => s.id === id);
    if (!sword) {
      const err = new Error('Sword nicht gefunden');
      err.status = 404;
      throw err;
    }

    const path = join(SWORDS_DIR, `${id}.sword.json`);
    let data;
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch (err) {
      throw new Error(`Sword-Datei nicht lesbar (${id}): ${err.message}`);
    }

    data.installedVersion = v;
    data.installedVersionSource = source;
    data.installedVersionAt = Date.now();
    data.installedVersionBy = by;

    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
    await rename(tmp, path);   // atomar

    // Besitz erhalten: der Panel-Prozess laeuft als 'armory'. Wird die Datei von
    // einem anderen User (z.B. root) neu geschrieben, faellt sie sonst auf
    // root:root und 'armory' kann sie beim naechsten Speichern nicht mehr
    // ueberschreiben. Deshalb den urspruenglichen Besitzer wiederherstellen.
    try {
      const st = await stat(path);
      if (st.uid !== process.getuid() || st.gid !== process.getgid()) {
        await chown(path, process.getuid(), process.getgid());
      }
    } catch { /* Besitz nicht aenderbar: Schreibzugriff prueft der Aufrufer */ }

    // Cache aktualisieren, damit die API sofort den neuen Wert liefert.
    sword.installedVersion = v;
    sword.installedVersionSource = source;
    sword.installedVersionAt = data.installedVersionAt;
    sword.installedVersionBy = by;
    return sword;
  });
}

// Schreibt die Soll-Version (update.availableVersion) in die Sword-Datei.
// Nur noetig fuer Quellen OHNE Abfragemoeglichkeit (z.B. CurseForge ohne Key):
// dort ist das die einzige Wahrheit, gegen die verglichen werden kann.
// Leerer Wert entfernt sie wieder (dann gilt: keine Soll-Version eingetragen).
export async function setTargetVersion(id, { version = null, by = null }) {
  return withSwordLock(async () => {
    const v = typeof version === 'string' ? version.trim() : '';

    const sword = swordCache.find((s) => s.id === id);
    if (!sword) {
      const err = new Error('Sword nicht gefunden');
      err.status = 404;
      throw err;
    }

    const path = join(SWORDS_DIR, `${id}.sword.json`);
    let data;
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch (err) {
      throw new Error(`Sword-Datei nicht lesbar (${id}): ${err.message}`);
    }

    data.update = data.update ?? {};
    if (v) {
      data.update.availableVersion = v;
      data.targetVersionAt = Date.now();
      data.targetVersionBy = by;
    } else {
      delete data.update.availableVersion;
      delete data.targetVersionAt;
      delete data.targetVersionBy;
    }

    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
    await rename(tmp, path);   // atomar

    // Besitz erhalten (Panel-Prozess = 'armory'), sonst kein Schreiben mehr.
    try {
      const st = await stat(path);
      if (st.uid !== process.getuid() || st.gid !== process.getgid()) {
        await chown(path, process.getuid(), process.getgid());
      }
    } catch { /* Besitz nicht aenderbar: Schreibzugriff prueft der Aufrufer */ }

    // Cache aktualisieren, damit die API sofort den neuen Wert liefert.
    sword.update = data.update;
    sword.targetVersionAt = data.targetVersionAt ?? null;
    sword.targetVersionBy = data.targetVersionBy ?? null;
    return sword;
  });
}

// CurseForge-Pack-Nummer (update.projectId) setzen oder entfernen.
// Warum ein eigenes Feld: Die Pack-Nummer ist ein CURSE-Thema und steht NICHT
// im Serverpack/Manifest - sie laesst sich also nicht beim Install erraten.
// Wer sie kennt (und einen eigenen API-Key hat), traegt sie hier ein; dann
// kann der Versionscheck direkt gegen CurseForge laufen statt gegen eine
// handgepflegte Soll-Version.
// Zulaessig: Zahl oder Slug-String (Racks erlauben beides). Leer = entfernen.
export async function setSwordProjectId(id, { projectId = null, by = null }) {
  return withSwordLock(async () => {
    const raw = typeof projectId === 'string' ? projectId.trim() : (projectId ?? '');
    const pid = raw === '' ? null : (/^\d+$/.test(String(raw)) ? Number(raw) : String(raw));

    if (pid !== null) {
      // Nur harmlose Zeichen: CurseForge-Slugs sind a-z0-9-_, Zahlen pur.
      if (typeof pid === 'string' && !/^[a-zA-Z0-9._-]{1,80}$/.test(pid)) {
        const err = new Error('projectId darf nur Buchstaben, Zahlen, Punkt, _ und - enthalten');
        err.status = 400;
        throw err;
      }
      if (typeof pid === 'number' && (!Number.isSafeInteger(pid) || pid <= 0)) {
        const err = new Error('projectId als Zahl muss eine positive Ganzzahl sein');
        err.status = 400;
        throw err;
      }
    }

    const sword = swordCache.find((s) => s.id === id);
    if (!sword) {
      const err = new Error('Sword nicht gefunden');
      err.status = 404;
      throw err;
    }

    const path = join(SWORDS_DIR, `${id}.sword.json`);
    let data;
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch (err) {
      throw new Error(`Sword-Datei nicht lesbar (${id}): ${err.message}`);
    }

    data.update = data.update ?? {};
    if (pid !== null) {
      data.update.projectId = pid;
      data.projectIdAt = Date.now();
      data.projectIdBy = by;
    } else {
      delete data.update.projectId;
      delete data.projectIdAt;
      delete data.projectIdBy;
    }

    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
    await rename(tmp, path);   // atomar

    try {
      const st = await stat(path);
      if (st.uid !== process.getuid() || st.gid !== process.getgid()) {
        await chown(path, process.getuid(), process.getgid());
      }
    } catch { /* Besitz nicht aenderbar: Schreibzugriff prueft der Aufrufer */ }

    sword.update = data.update;
    sword.projectIdAt = data.projectIdAt ?? null;
    sword.projectIdBy = data.projectIdBy ?? null;
    return sword;
  });
}

// Schreibt die Ergebnis-Prüfung der Versions-Gegenprobe in die Sword-Datei.
// Eigene Funktion (statt in setInstalledVersion hinein), weil das zwei
// verschiedene Dinge sind: installedVersion = was laeuft,
// availableVersion = was es gibt. Atomar wie oben, Besitz bleibt erhalten.
export async function setVersionCheck(id, { state, available = null, reason = null }) {
  return withSwordLock(async () => {
    const allowed = new Set(['current', 'outdated', 'unknown']);
    const st = allowed.has(state) ? state : 'unknown';

    const sword = swordCache.find((s) => s.id === id);
    if (!sword) {
      const err = new Error('Sword nicht gefunden');
      err.status = 404;
      throw err;
    }

    const path = join(SWORDS_DIR, `${id}.sword.json`);
    let data;
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch (err) {
      throw new Error(`Sword-Datei nicht lesbar (${id}): ${err.message}`);
    }

    data.versionState = st;
    data.availableVersion = available;
    data.versionCheckReason = reason;
    data.versionCheckedAt = Date.now();

    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
    await rename(tmp, path);

    try {
      const s = await stat(path);
      if (s.uid !== process.getuid() || s.gid !== process.getgid()) {
        await chown(path, process.getuid(), process.getgid());
      }
    } catch { /* Besitz nicht aenderbar */ }

    sword.versionState = st;
    sword.availableVersion = available;
    sword.versionCheckReason = reason;
    sword.versionCheckedAt = data.versionCheckedAt;
    return sword;
  });
}
