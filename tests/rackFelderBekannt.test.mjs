// Test: kein mitgeliefertes Rack meldet "unbekannte Felder".
//
// Anlass 2026-12-13, live gesehen: `zugang` war in rack.schema.json und in
// app/racks.js vollstaendig validiert - aber NICHT im KNOWN-Set des Loaders.
// Folge: das Panel warnte "vaultwarden.rack.json: unbekannte Felder: zugang
// (werden ignoriert)". Die Validierung lief, die Warnung behauptete das
// Gegenteil, und der Dialog haette je nach Lesepfad auf ein leeres Feld
// geschaut.
//
// Das ist exakt derselbe Fehler wie bei `kind` am 2026-11-07 - es steht als
// Kommentar ueber der Zeile. Ein Kommentar hat ihn nicht verhindert, ein Test
// soll es.
//
// Die Luecke entsteht, weil es ZWEI Listen gibt: das Schema (JSON) und KNOWN
// (JS). Beide muessen mitgezogen werden, wenn ein Feld dazukommt.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const wegwerfDb = fs.mkdtempSync(path.join(os.tmpdir(), 'rackfelder-'));
process.env.ARMORY_DB_PATH = path.join(wegwerfDb, 'test.db');
process.on('exit', () => { try { fs.rmSync(wegwerfDb, { recursive: true, force: true }); } catch { /* egal */ } });

const { loadRacks } = await import('../app/racks.js');

test('kein mitgeliefertes Rack erzeugt eine "unbekannte Felder"-Warnung', async () => {
  const { racks, warnings, errors } = await loadRacks();

  assert.deepEqual(errors, [], 'ein Rack laedt nicht');

  // Die Warnung ist das Fruehwarnsystem fuer "Feld vergessen". Wenn sie fuer
  // ein EIGENES Rack kommt, ist nicht das Rack falsch, sondern der Loader.
  const eigene = warnings.filter((w) => !/\.local\.rack\.json/.test(w) && !/kunde/i.test(w));
  assert.deepEqual(eigene, [],
    `Ein mitgeliefertes Rack nutzt ein Feld, das der Loader nicht kennt: ${eigene.join(' | ')}`);
});

test('jedes Feld aus rack.schema.json steht im KNOWN-Set des Loaders', async () => {
  const schema = JSON.parse(fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'racks', 'rack.schema.json'), 'utf8'));
  const felder = Object.keys(schema.properties ?? {}).filter((f) => !f.startsWith('$'));

  // Ein Rack mit ALLEN Schema-Feldern bauen: was fehlt, meldet sich als
  // "unbekannt". So prueft der Test die Liste selbst, nicht nur den Zufall,
  // dass die vorhandenen Racks zufaellig alle Felder benutzen.
  const quelle = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'app', 'racks.js'), 'utf8');
  const i = quelle.indexOf('const KNOWN = new Set([');
  const j = quelle.indexOf(']);', i);
  assert.ok(i !== -1 && j !== -1, 'KNOWN-Set nicht gefunden');
  const block = quelle.slice(i, j);

  // Der Loader baut KNOWN aus MEHREREN Listen (BASE_REQUIRED_FIELDS,
  // GAME_REQUIRED_FIELDS, INSTALLER_FIELDS, KNOWN selbst). Statt sie hier
  // nachzubauen, wird JEDE const-Liste der Datei eingesammelt - sonst meldet
  // der Test Pflichtfelder als fehlend, die laengst drin sind.
  const listen = [];
  for (const m of quelle.matchAll(/const (\w+_?FIELDS|KNOWN) = (?:new Set\()?\[([^\]]*)\]/g)) {
    listen.push(m[2]);
  }
  assert.ok(listen.length >= 3, `erwartet mehrere Feldlisten, gefunden: ${listen.length}`);
  const alleListen = [...listen, block].join(' ');

  const fehlend = felder.filter((f) => !new RegExp(`'${f}'`).test(alleListen));
  assert.deepEqual(fehlend, [],
    `Diese Schema-Felder fehlen im KNOWN-Set von app/racks.js: ${fehlend.join(', ')}`);
});

test('vaultwarden kommt mit zugang durch den Loader', async () => {
  const { racks } = await loadRacks();
  const vw = racks.find((r) => r.id === 'vaultwarden');
  assert.ok(vw, 'vaultwarden.rack.json wird nicht geladen');
  assert.equal(vw.zugang?.envVariable, 'DOMAIN', 'zugang muss beim Laden erhalten bleiben');
  assert.equal(vw.zugang?.domainPflicht, true);
});
