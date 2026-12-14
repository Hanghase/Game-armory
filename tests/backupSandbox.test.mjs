// Test: das ERSTE Backup einer Instanz entsteht trotz ProtectSystem=strict.
//
// Live 2026-12-14 (Felix, Teamspeak 6):
//   Backup fehlgeschlagen: mkdir: cannot create directory
//   '/opt/teamspeak6/backups': Read-only file system
//
// Ursache: createBackup legte den Ordner mit `mkdir-tree` an. Die Armory
// laeuft mit ProtectSystem=strict, und /opt/teamspeak6 steht nicht in
// ReadWritePaths. Bei bestehenden Instanzen fiel es nie auf - der Ordner war
// von frueher da. Der Fehler kommt genau beim ERSTEN Backup.
//
// Loesung: `mkdir-tree-rw`, das die Sandbox-Ausnahme mitbringt (wie beim
// Compose-Zweig seit 2026-12-13).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createBackup } from '../app/updater.js';

const REPO = path.resolve(import.meta.dirname, '..');

// Shim: protokolliert die Helfer-Aufrufe und spielt sie.
function mitShim(fn) {
  const dir = fs.mkdtempSync('/tmp/backup-shim-');
  const log = path.join(dir, 'aufrufe.log');
  fs.writeFileSync(path.join(dir, 'sudo'), `#!/bin/bash
printf "%s\\n" "$*" >> "${log}"
for a in "$@"; do letzte="$a"; done
case "$*" in
  *mkdir-tree-rw*)  mkdir -p "$letzte" && exit 0 ;;
  *mkdir-tree*)     mkdir -p "$letzte" && exit 0 ;;
  *backup-tar*)     # Format des Helfers: "backup ok <pfad>"
                    echo "backup ok /tmp/probe-backup.tar.gz" ; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  const alt = process.env.PATH;
  process.env.PATH = dir + ':' + alt;
  return (async () => {
    try { return await fn(log); } finally {
      process.env.PATH = alt;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })();
}

test('createBackup nutzt mkdir-tree-rw, nicht mkdir-tree', async () => {
  const quelle = fs.readFileSync(path.join(REPO, 'app', 'updater.js'), 'utf8');
  const start = quelle.indexOf('export async function createBackup');
  assert.ok(start !== -1, 'createBackup nicht gefunden');
  const ende = quelle.indexOf('\nexport ', start + 10);
  const rumpf = quelle.slice(start, ende === -1 ? undefined : ende);

  // Der Aufruf muss -rw sein: mkdir-tree scheitert an der Sandbox.
  assert.match(rumpf, /'mkdir-tree-rw'/, 'createBackup muss mkdir-tree-rw benutzen');
  assert.doesNotMatch(rumpf, /'mkdir-tree'/, 'mkdir-tree scheitert bei /opt/teamspeak6 (read-only)');
});

test('das erste Backup legt seinen Ordner ueber den -rw-Weg an', async () => {
  const work = fs.mkdtempSync('/tmp/instanz-');
  fs.mkdirSync(path.join(work, 'files'), { recursive: true });
  fs.writeFileSync(path.join(work, 'files', 'ts3server.ini'), 'x');
  try {
    await mitShim(async (log) => {
      const zeilen = [];
      await createBackup(work, {
        id: 'teamspeak6',
        paths: ['files'],
        log: (l) => zeilen.push(l),
      });
      const aufrufe = fs.readFileSync(log, 'utf8');
      assert.match(aufrufe, /mkdir-tree-rw/, `kein mkdir-tree-rw: ${aufrufe}`);
      // Kein nackter mkdir-tree-Aufruf fuer das backups-Verzeichnis.
      const nackt = aufrufe.split('\n').filter((z) => /mkdir-tree(?!-rw)/.test(z));
      assert.deepEqual(nackt, [], `mkdir-tree ohne -rw: ${nackt.join(' | ')}`);
    });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
