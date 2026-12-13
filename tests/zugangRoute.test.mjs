// Test: die Route prueft die Erreichbarkeits-Wahl GEGEN DAS RACK.
//
// Warum das eine eigene Datei braucht: das Frontend prueft auch - aber die
// Formularpruefung ist Bequemlichkeit, nicht die Zusicherung. Ein Request, der
// am Formular vorbei geht (curl, alter Tab, manipulierter Aufruf), darf keinen
// Dienst ohne Domain anlegen, der eine braucht.
//
// Geprueft wird die Funktion, die die Route aufruft - und dass die Route sie
// wirklich aufruft (das ist die Stelle, an der die Kette am ehesten reisst:
// Funktion gruen, Aufrufer vergessen).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const wegwerfDb = fs.mkdtempSync(path.join(os.tmpdir(), 'zugang-route-'));
process.env.ARMORY_DB_PATH = path.join(wegwerfDb, 'test.db');
process.on('exit', () => { try { fs.rmSync(wegwerfDb, { recursive: true, force: true }); } catch { /* egal */ } });

const { pruefeZugangWahl } = await import('../app/installRoutes.js');

const RACK = JSON.parse(fs.readFileSync(
  path.resolve(import.meta.dirname, '..', 'racks', 'vaultwarden.rack.json'), 'utf8'));

test('Vaultwarden ohne Domain wird abgelehnt (domainPflicht)', () => {
  assert.throws(
    () => pruefeZugangWahl(RACK, { type: 'compose' }, { id: 'vaultwarden' }),
    /braucht eine eigene Domain/,
  );
});

test('ungueltige Domain wird abgelehnt, nicht durchgereicht', () => {
  assert.throws(
    () => pruefeZugangWahl(RACK, { type: 'compose', zugangDomain: 'kein host' }, { id: 'v' }),
    /Ungültiger Domainname/,
  );
  assert.throws(
    () => pruefeZugangWahl(RACK, { type: 'compose', zugangDomain: '192.0.2.10' }, { id: 'v' }),
    /Ungültiger Domainname/,
  );
});

test('ein Modus ausserhalb von erlaubteModi wird abgelehnt', () => {
  assert.throws(
    () => pruefeZugangWahl(RACK, { type: 'compose', zugangModus: 'port', zugangDomain: 'vault.example.de' }, { id: 'v' }),
    /nicht vorgesehen|kann nicht im Modus/,
  );
});

test('gueltige Domain + erlaubter Modus werden angenommen', () => {
  const r = pruefeZugangWahl(RACK, {
    type: 'compose', zugangModus: 'public', zugangDomain: 'Vault.Example.de',
  }, { id: 'v' });
  assert.deepEqual(r, { modus: 'public', domain: 'vault.example.de' },
    'Domain muss normalisiert (klein) zurueckkommen');
});

test('Rack ohne zugang: keine Wahl, aber auch kein Fehler', () => {
  const ohne = { id: 'x', name: 'X', kind: 'compose' };
  assert.equal(pruefeZugangWahl(ohne, { type: 'compose' }, { id: 'x' }), null);
});

test('die Route ruft pruefeZugangWahl auch wirklich auf', async () => {
  // Die Kette reisst am ehesten zwischen Funktion und Aufrufer.
  const quelle = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'app', 'installRoutes.js'), 'utf8');
  const stelle = quelle.indexOf("source.type === 'compose'");
  assert.ok(stelle !== -1, 'Compose-Zweig nicht gefunden');
  const zweig = quelle.slice(stelle, stelle + 1600);
  assert.match(zweig, /pruefeZugangWahl\(rack/,
    'der Compose-Zweig muss pruefeZugangWahl aufrufen - sonst laeuft die Pruefung ins Leere');
  assert.match(zweig, /zugang/,
    'das Ergebnis muss an installFromCompose weitergegeben werden');
});
