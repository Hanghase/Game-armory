// Test: das ERSTE Backup einer Instanz entsteht trotz ProtectSystem=strict.
//
// Live-Verlauf 2026-12-14 (Felix, Teamspeak 6), drei Meldungen:
//   1. mkdir: cannot create directory '/opt/teamspeak6/backups':
//      Read-only file system
//   2. chown: changing ownership of '/opt/teamspeak6/backups':
//      Read-only file system   (nach dem Wechsel auf mkdir-tree-rw)
//
// Ursache 1: mkdir-tree scheitert an ProtectSystem=strict.
// Ursache 2: der Helfer laeuft im Mount-Namespace des Panels. Ein
// ReadWritePaths-Eintrag wirkt nur, wenn der Ordner beim START des Dienstes
// existiert - beim ersten Backup fehlt er naturgemaess. Gemessen: Ordner
// 06:23:21 angelegt, Panel startete 06:22:14.
//
// Jetzt macht der Helfer mkdir, chown und tar in EINEM systemd-run-Scope ohne
// ProtectSystem. Kein Drop-in pro Instanz, kein Panel-Neustart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createBackup } from '../app/updater.js';

const REPO = path.resolve(import.meta.dirname, '..');
const HELFER = path.join(REPO, 'tools', 'armory-install-helper');

function helferQuelle() {
  return fs.readFileSync(HELFER, 'utf8');
}

function backupTarZweig() {
  const q = helferQuelle();
  const start = q.indexOf('  backup-tar)');
  assert.ok(start !== -1, 'backup-tar-Zweig nicht gefunden');
  const ende = q.indexOf('\n  # ', start + 5);
  assert.ok(ende > start, 'Ende des backup-tar-Zweigs nicht gefunden');
  return q.slice(start, ende);
}

test('backup-tar legt Ordner und Datei ausserhalb der Sandbox an', () => {
  const zweig = backupTarZweig();
  // Der Aufruf muss ein ECHTER systemd-run sein, und er muss --wait tragen:
  // sonst ist die Datei beim Erfolgsbericht noch nicht fertig geschrieben.
  //
  // Die erste Fassung dieses Tests suchte nur nach "systemd-run" irgendwo im
  // Zweig - das blieb auch beim Zurueckbauen gruen, weil das Wort in den
  // Kommentaren steht. Eine Mutation mit /bin/true statt systemd-run lief
  // durch. Jetzt wird die Aufrufzeile selbst geprueft, Kommentare zaehlen
  // nicht: jeder Mutationsversuch muss dieses Muster brechen.
  const aufruf = zweig.split('\n').find((z) => /systemd-run/.test(z) && !/^\s*#/.test(z));
  assert.ok(aufruf, 'keine echte systemd-run-Aufrufzeile (nur Kommentare?)');
  assert.match(aufruf, /\/usr\/bin\/systemd-run/, `kein echter systemd-run-Aufruf: ${aufruf}`);
  assert.match(aufruf, /--wait/, 'systemd-run ohne --wait');
  assert.match(aufruf, /-p ProtectSystem=no/, 'Scope muss ProtectSystem=no setzen');
  // mkdir/chown duerfen NICHT mehr ausserhalb des Scopes stehen: genau das
  // erzeugte die zweite Fehlermeldung.
  const vorSkript = zweig.slice(0, zweig.indexOf('skript='));
  assert.doesNotMatch(vorSkript, /^\s*mkdir -p/m, 'mkdir laeuft noch in der Sandbox');
  assert.doesNotMatch(vorSkript, /^\s*chown /m, 'chown laeuft noch in der Sandbox');
});

test('backup-tar raeumt ein leeres Archiv weg statt Erfolg zu melden', () => {
  const zweig = backupTarZweig();
  assert.match(zweig, /\[\[ -s "\$file" \]\]/, 'leere Datei muss erkannt werden');
  assert.match(zweig, /rm -f "\$file"/, 'halbfertiges Archiv muss weg');
  assert.match(zweig, /exit 6|exit 7/, 'Fehler muss als Fehler enden');
});

test('createBackup nutzt mkdir-tree-rw, nicht mkdir-tree', async () => {
  const quelle = fs.readFileSync(path.join(REPO, 'app', 'updater.js'), 'utf8');
  const start = quelle.indexOf('export async function createBackup');
  assert.ok(start !== -1, 'createBackup nicht gefunden');
  const ende = quelle.indexOf('\nexport ', start + 10);
  const rumpf = quelle.slice(start, ende === -1 ? undefined : ende);
  assert.match(rumpf, /'mkdir-tree-rw'/, 'createBackup muss mkdir-tree-rw benutzen');
  assert.doesNotMatch(rumpf, /'mkdir-tree'/, 'mkdir-tree scheitert bei /opt/teamspeak6 (read-only)');
});

test('das erste Backup legt seinen Ordner ueber den -rw-Weg an', async () => {
  const work = fs.mkdtempSync('/tmp/instanz-');
  fs.mkdirSync(path.join(work, 'files'), { recursive: true });
  fs.writeFileSync(path.join(work, 'files', 'ts3server.ini'), 'x');
  const dir = fs.mkdtempSync('/tmp/backup-shim-');
  const log = path.join(dir, 'aufrufe.log');
  fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash
printf "%s\\n" "$*" >> "${log}"
for a in "$@"; do letzte="$a"; done
case "$*" in
  *backup-tar*) echo "backup ok /tmp/probe-backup.tar.gz"; exit 0 ;;
  *)            mkdir -p "$letzte" 2>/dev/null; exit 0 ;;
esac
`, { mode: 0o755 });
  const alt = process.env.PATH;
  process.env.PATH = dir + ':' + alt;
  try {
    await createBackup(work, { id: 'teamspeak6', paths: ['files'], log: () => {} });
    const aufrufe = fs.readFileSync(log, 'utf8');
    assert.match(aufrufe, /mkdir-tree-rw/, `kein mkdir-tree-rw: ${aufrufe}`);
    const nackt = aufrufe.split('\n').filter((z) => /mkdir-tree(?!-rw)/.test(z));
    assert.deepEqual(nackt, [], `mkdir-tree ohne -rw: ${nackt.join(' | ')}`);
  } finally {
    process.env.PATH = alt;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Release-Dateien ersetzen (replace-tree / replace-pack), 2026-12-14
//
// Dritte Meldung von Felix am selben Tag:
//   cp: cannot create regular file '/opt/teamspeak6/./CHANGELOG':
//   Read-only file system   ... fuer JEDE Datei des Release
//   replace-tree fehlgeschlagen: /tmp/armory-tarball-1LamlN -> /opt/teamspeak6
//
// Ursache: replace-tree kopierte direkt im Helfer - also im Panel-Namespace
// mit ProtectSystem=strict. Dieselbe Ursache wie beim Backup, nur ein Schritt
// spaeter. Nach dem Auslagern in den Scope kam sofort die NAECHSTE Falle:
//   cp: cannot stat '/tmp/rp-quelle': No such file or directory
// Der Scope sieht das Panel-eigene /tmp NICHT (PrivateTmp=yes), er bekommt
// den Host-/tmp. Ein Pfad-Argument zeigt damit ins Leere.
//
// Deshalb geht der INHALT per stdin (tar-Stream) in den Scope. Diese Tests
// halten beide Punkte fest, damit keiner beim naechsten Umbau zurueckfaellt.

function zweig(name) {
  const q = helferQuelle();
  const start = q.indexOf(`  ${name})`);
  assert.ok(start !== -1, `${name}-Zweig nicht gefunden`);
  // Ende ist der naechste case-Zweig (Zweizeilen-Einrueckung "  name)") oder
  // ein Kommentar-Block davor. Beides gehoert nicht mehr zum Zweig.
  const kandidaten = [q.indexOf('\n  ;;', start), q.indexOf('\n  # ', start + 5)]
    .filter((i) => i > start);
  const ende2 = kandidaten.length ? Math.min(...kandidaten) : q.length;
  assert.ok(ende2 > start, `Ende des ${name}-Zweigs nicht gefunden`);
  return q.slice(start, ende2);
}

for (const name of ['replace-tree', 'replace-pack']) {
  test(`${name} kopiert ueber den Scope, nicht im Panel-Namespace`, () => {
    const z = zweig(name);
    // Die echte Aufrufzeile (kein Kommentar) muss ausserhalb_sandbox nutzen.
    // Ohne das laeuft cp direkt im read-only /opt - exakt Felix' Meldung.
    const aufruf = z.split('\n').find((zeile) => /ausserhalb_sandbox/.test(zeile) && !/^\s*#/.test(zeile));
    assert.ok(aufruf, `${name} ruft ausserhalb_sandbox nicht auf`);
    // Und es darf kein direkter cp/sudo -u ausserhalb des Skripts stehen.
    const vorSkript = z.slice(0, z.indexOf('ausserhalb_sandbox'));
    assert.doesNotMatch(vorSkript, /^\s*sudo -u /m, `${name}: sudo -u steht noch in der Sandbox`);
  });

  test(`${name} reicht die Quelle als Stream statt als Pfad`, () => {
    const z = zweig(name);
    // tar ... -czf - | ausserhalb_sandbox  -> Inhalt ueber stdin.
    // Ein Pfad-Argument scheitert an PrivateTmp=yes (Scope sieht Panel-/tmp nicht).
    assert.match(z, /tar -C "\$src" -czf - \. \|/, `${name}: Quelle kommt nicht als Stream`);
    assert.match(z, /mktemp -d \/var\/tmp\//, `${name}: kein Staging ausserhalb des Panel-/tmp`);
    assert.match(z, /trap 'rm -rf/, `${name}: Staging wird nicht aufgeraeumt`);
  });
}

test('ausserhalb_sandbox setzt ProtectSystem=no und gibt stdin durch', () => {
  const q = helferQuelle();
  const start = q.indexOf('ausserhalb_sandbox() {');
  assert.ok(start !== -1, 'ausserhalb_sandbox nicht gefunden');
  const ende3 = q.indexOf('\n}\n', start);
  const rumpf = q.slice(start, ende3);
  assert.match(rumpf, /-p ProtectSystem=no/, 'ProtectSystem=no fehlt - /opt bleibt read-only');
  assert.match(rumpf, /--wait/, 'ohne --wait ist das Ergebnis nicht abgewartet');
  assert.match(rumpf, /--pipe/, '--pipe noetig, sonst kommt stdin nicht an');
  assert.match(rumpf, /ReadWritePaths=\//, 'ReadWritePaths=/ fehlt');
});

test('mkdir-tree schreibt ueber ausserhalb_sandbox', () => {
  const z = zweig('mkdir-tree');
  assert.match(z, /ausserhalb_sandbox mkdir-tree/, 'mkdir-tree laeuft noch in der Sandbox');
  const vor = z.slice(0, z.indexOf('ausserhalb_sandbox'));
  assert.doesNotMatch(vor, /^\s*mkdir -p /m, 'mkdir -p steht noch ausserhalb des Scopes');
});

test('cleanup-path kennt die Pfade, die der Updater selbst anlegt', () => {
  // Live 2026-12-14 gesehen (End-to-End-Update):
  //   [helper] cleanup-path: Pfad nicht erlaubt: /tmp/armory-tarball-HvBcs3
  // Das entpackte Release blieb im Panel-/tmp liegen. Der Updater raeumt mit
  // genau diesen Namen auf - der Helfer muss sie also kennen.
  const z = zweig('cleanup-path');
  for (const muster of ['/tmp/armory-tarball-*', '/tmp/armory-pack-*']) {
    assert.ok(z.includes(muster), `cleanup-path kennt ${muster} nicht`);
  }
});
