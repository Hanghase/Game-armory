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
