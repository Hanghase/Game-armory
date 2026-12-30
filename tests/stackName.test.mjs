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

// ---------------------------------------------------------------------------
// Der Grund, warum das oben allein NICHT reicht (2026-12-30, zweite Runde)
//
// Nach dem Fix an stackNameAusControl startete das Panel weiter mit
// "Stack nicht erlaubt: vaultwarden". Ursache: es gibt ZWEI Helfer.
//
//   armory-docker-update  - Update        (Tabelle: vaultwarden)
//   armory-docker-ctl     - Start/Stop/   (Tabelle: vault  <- hier hing es)
//                           Status/Logs
//
// "Starten" geht ueber den ZWEITEN. Wer nur den Update-Helfer umbenennt,
// reparieren den Fehler halb - und die Meldung bleibt wortgleich.
//
// Deshalb pruefen die folgenden Tests die Tabellen der Skripte selbst.
// Sie lesen die DATEI, nicht die installierte Fassung: ein Neuauftrag aus
// dem Repo darf den alten Namen nicht zurueckbringen.
// ---------------------------------------------------------------------------

const SKRIPTE = {
  'armory-docker-ctl': new URL('../tools/armory-docker-ctl', import.meta.url),
  'armory-docker-update': new URL('../tools/armory-docker-update', import.meta.url),
};

/** Liest die STACKS-Tabelle eines Helfer-Skripts als Liste von Namen. */
function stackNamen(datei) {
  const text = fs.readFileSync(datei, 'utf8');
  const treffer = text.match(/^STACKS="\n([\s\S]*?)\n"$/m);
  assert.ok(treffer, `STACKS-Tabelle in ${datei.pathname} nicht gefunden`);
  return treffer[1]
    .split('\n')
    .filter((z) => z.trim() && !z.trim().startsWith('#'))
    .map((z) => z.split('|')[0]);
}

test('beide Helfer kennen den Stack als "vaultwarden"', () => {
  for (const [name, datei] of Object.entries(SKRIPTE)) {
    const namen = stackNamen(datei);
    assert.ok(
      namen.includes('vaultwarden'),
      `${name}: "vaultwarden" fehlt in der Tabelle (gefunden: ${namen.join(', ')})`,
    );
  }
});

test('der Ordnername "vault" ist in keiner Helfer-Tabelle mehr ein Stackname', () => {
  for (const [name, datei] of Object.entries(SKRIPTE)) {
    const namen = stackNamen(datei);
    assert.ok(
      !namen.includes('vault'),
      `${name}: "vault" steht noch als Stackname - das Panel schickt "vaultwarden", `
      + `Start/Stop scheitert dann mit "Stack nicht erlaubt: vaultwarden"`,
    );
  }
});

test('beide Helfer zeigen fuer "vaultwarden" auf dieselbe Compose-Datei', () => {
  const pfade = Object.entries(SKRIPTE).map(([name, datei]) => {
    const text = fs.readFileSync(datei, 'utf8');
    const zeile = text.split('\n').find((z) => z.startsWith('vaultwarden|'));
    assert.ok(zeile, `${name}: kein "vaultwarden"-Eintrag`);
    return [name, zeile.split('|')[1]];
  });
  const erster = pfade[0][1];
  for (const [name, pfad] of pfade) {
    assert.equal(
      pfad, erster,
      `${name} zeigt auf ${pfad}, der andere Helfer auf ${erster} - `
      + 'dann steuern Update und Start/Stop verschiedene Stacks',
    );
  }
});

test('stackNameAusControl liefert genau einen Namen, den der Helfer kennt', () => {
  // Die Kette als Ganzes: Panel rechnet um -> Helfer muss ihn akzeptieren.
  // Getrennt geprueft waeren beide gruen, die Kette aber trotzdem kaputt.
  const namen = stackNamen(SKRIPTE['armory-docker-ctl']);
  const ausPanel = stackNameAusControl({ compose: '/opt/vault/docker-compose.yml' });
  assert.ok(
    namen.includes(ausPanel),
    `Panel schickt "${ausPanel}", armory-docker-ctl kennt nur: ${namen.join(', ')}`,
  );
});
