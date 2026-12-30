// Tests fuer die Umrechnung Sword -> Stackname des Helfers (2026-12-30).
//
// Warum diese Datei existiert:
// Das Panel hat IMMICH und VAULTWARDEN nie updaten koennen. Zwei Ursachen,
// beide auf dieser Ebene sichtbar:
//
//   1) Der Helfer kannte die Stacks gar nicht (Tabelle) - das ist nicht hier
//      pruefbar, sondern am Skript.
//   2) Diese Funktion leitet den Stacknamen aus dem VERZEICHNIS ab. Bei
//      Vaultwarden heisst das Verzeichnis `/opt/vault`, der Helfer kennt den
//      Stack als `vaultwarden`. Ergebnis: das Panel schickte `vault`, der
//      Helfer antwortete "Stack nicht erlaubt: vault". Der Knopf konnte nie
//      funktionieren.
//
// Der Test haelt beide Richtungen fest:
//   - die Ausnahme-Tabelle greift (vault -> vaultwarden)
//   - die normale Regel bleibt unveraendert (sonst waere der Fix ein Bruch)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const wegwerfDb = fs.mkdtempSync(path.join(os.tmpdir(), 'stackname-'));
process.env.ARMORY_DB_PATH = path.join(wegwerfDb, 'test.db');
process.on('exit', () => {
  try { fs.rmSync(wegwerfDb, { recursive: true, force: true }); } catch { /* egal */ }
});

const { stackNameAusControl } = await import('../app/control.js');

test('Verzeichnisname ist der Stackname (unveraendertes Verhalten)', () => {
  assert.equal(
    stackNameAusControl({ compose: '/opt/nextcloud/docker-compose.yml' }),
    'nextcloud',
  );
  assert.equal(
    stackNameAusControl({ compose: '/opt/immich/docker-compose.yml' }),
    'immich',
  );
  // Auch andere Compose-Schreibweisen bleiben ableitbar.
  assert.equal(
    stackNameAusControl({ compose: '/srv/apps/compose.yaml' }),
    'apps',
  );
});

test('Vaultwarden: /opt/vault wird zu vaultwarden (der eigentliche Fehler)', () => {
  // Ohne diese Zuordnung schickt das Panel "vault" an den Helfer, und der
  // antwortet "Stack nicht erlaubt: vault". Genau das ist passiert.
  const name = stackNameAusControl({ compose: '/opt/vault/docker-compose.yml' });
  assert.equal(name, 'vaultwarden',
    'Panel schickt sonst "vault" - der Helfer kennt nur "vaultwarden"');
  assert.notEqual(name, 'vault');
});

test('Die Ausnahme gilt auch fuer compose.yaml im selben Ordner', () => {
  assert.equal(
    stackNameAusControl({ compose: '/opt/vault/compose.yaml' }),
    'vaultwarden',
  );
});

test('Die Ausnahme greift nur fuer den genauen Ordner', () => {
  // Ein "vault" irgendwo anders darf NICHT umgeschrieben werden - sonst
  // steuert ein falscher Pfad am Ende einen anderen Stack.
  assert.equal(
    stackNameAusControl({ compose: '/opt/vault-backup/docker-compose.yml' }),
    'vault-backup',
  );
  assert.equal(
    stackNameAusControl({ compose: '/home/vault/docker-compose.yml' }),
    'vault',
  );
});

test('Unbrauchbare Eingaben liefern null statt eines geratenen Namens', () => {
  assert.equal(stackNameAusControl({}), null);
  assert.equal(stackNameAusControl({ compose: '' }), null);
  assert.equal(stackNameAusControl({ compose: '   ' }), null);
  // Kein Compose-Dateiname -> keine Ableitung.
  assert.equal(stackNameAusControl({ compose: '/opt/vault/irgendwas.yml' }), null);
});

test('Ein Name mit Grossbuchstaben wird abgelehnt', () => {
  // Dieselbe Form wie pruefe_stack im Helfer: nur Kleinbuchstaben.
  assert.equal(
    stackNameAusControl({ compose: '/opt/Vault/docker-compose.yml' }),
    null,
  );
});
