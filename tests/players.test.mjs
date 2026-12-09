// Tests fuer die Spieleranzeige (seit 2026-11-11).
//
// Geprueft wird die Kette, die eine Zahl auf die Karte bringt:
//   Helfer  -> parsePlayerList() -> Route -> Anzeige
//
// Die drei Anzeige-Zustaende sind Absicht und duerfen NICHT zusammenfallen:
//   0 Spieler     -> "0 / 20"          (Server weiss es)
//   unlesbar      -> "? / ?"           (Server antwortet etwas anderes)
//   nicht erreichbar -> "—"            (Server aus)
// Ein Test, der nur "count === 0" prueft, kann diesen Unterschied nicht
// einfangen - deshalb steht er hier explizit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlayerList, serverSpieler } from '../app/control.js';

test('parsePlayerList: niemand online', () => {
  const r = parsePlayerList('There are 0 of a max of 20 players online:');
  assert.equal(r.count, 0);
  assert.equal(r.max, 20);
  assert.deepEqual(r.online, []);
});

test('parsePlayerList: zwei Spieler', () => {
  const r = parsePlayerList('There are 2 of a max of 20 players online: Notch, Alex');
  assert.equal(r.count, 2);
  assert.equal(r.max, 20);
  assert.deepEqual(r.online, ['Notch', 'Alex']);
});

test('parsePlayerList: einer, Namen mit Ziffern/Unterstrich', () => {
  const r = parsePlayerList('There are 1 of a max of 100 players online: Spieler_1');
  assert.equal(r.count, 1);
  assert.equal(r.max, 100);
  assert.deepEqual(r.online, ['Spieler_1']);
});

test('parsePlayerList: altes Format "3/20"', () => {
  const r = parsePlayerList('There are 3/20 players online: A, B, C');
  assert.equal(r.count, 3);
  assert.equal(r.max, 20);
  assert.deepEqual(r.online, ['A', 'B', 'C']);
});

test('parsePlayerList: unbekannte Form ergibt NULL, nicht 0', () => {
  // Das ist der Kern: eine unlesbare Antwort darf nicht als "0 Spieler"
  // durchgehen. Sonst zeigt die Karte eine Zahl, die niemand gemessen hat.
  const r = parsePlayerList('Unknown or incomplete command, see below for error');
  assert.equal(r.count, null, 'unlesbare Antwort muss null sein, nicht 0');
  assert.equal(r.max, null);
  assert.match(r.raw, /Unknown/);
});

test('parsePlayerList: leerer String ergibt count 0 (Server sagt: leer)', () => {
  const r = parsePlayerList('');
  assert.equal(r.count, 0);
  assert.equal(r.max, null);
});

test('parsePlayerList: null/undefined stuerzt nicht ab', () => {
  assert.equal(parsePlayerList(null).count, 0);
  assert.equal(parsePlayerList(undefined).count, 0);
});

test('serverSpieler: ungueltige ID wird abgelehnt, ohne sudo', async () => {
  let gerufen = false;
  const r = await serverSpieler('../etc/passwd', {
    run: async () => { gerufen = true; return { stdout: '' }; },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /Ungültige Server-ID/);
  assert.equal(gerufen, false, 'bei ungueltiger ID darf sudo nie laufen');
});

test('serverSpieler: gibt stdout an den Parser weiter', async () => {
  const r = await serverSpieler('atm10', {
    run: async (cmd, args) => {
      assert.equal(cmd, 'sudo');
      assert.deepEqual(args, ['-n', '/usr/local/bin/armory-rcon-ctl', 'players', 'atm10']);
      return { stdout: 'There are 2 of a max of 20 players online: Notch, Alex\n' };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.deepEqual(r.online, ['Notch', 'Alex']);
});

test('serverSpieler: Server aus ergibt klare Meldung', async () => {
  const err = new Error('Command failed');
  err.stderr = '[rcon-send] Verbindung fehlgeschlagen (127.0.0.1:25575): ECONNREFUSED';
  err.code = 2;
  const r = await serverSpieler('atm10', { run: async () => { throw err; } });
  assert.equal(r.ok, false);
  assert.match(r.error, /nicht erreichbar/);
});

test('serverSpieler: Helfer-Fehler wird durchgereicht', async () => {
  const err = new Error('Command failed');
  err.stderr = 'Server teamspeak6 hat keine rcon-Konfiguration im Sword.';
  err.code = 3;
  const r = await serverSpieler('teamspeak6', { run: async () => { throw err; } });
  assert.equal(r.ok, false);
  assert.match(r.error, /keine rcon-Konfiguration/);
});

// --- Farbe nach Auslastung (Felix, 2026-11-11) -------------------------------
//
// Die Grenze ist genau der Punkt, an dem ein Test etwas wert ist:
// 10/20 ist NICHT "unter der Haelfte" -> gelb. Ohne diesen Fall wuerde eine
// Off-by-one-Variante (c <= m/2) unbemerkt durchgehen.

// playerColor() steht im Browser-Teil (public/app.js). Wir schneiden die
// Funktion heraus, statt eine Kopie zu pflegen - sonst testen wir eine
// zweite Wahrheit, die vom echten Code abweichen kann.
import { readFileSync } from 'node:fs';

const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const start = appJs.indexOf('function playerColor(');
assert.notEqual(start, -1, 'playerColor() muss in public/app.js stehen');
// Ende der Funktion: die erste Zeile, die nur "    }" ist.
const rest = appJs.slice(start);
const ende = rest.search(/\n    \}\n/);
assert.notEqual(ende, -1, 'playerColor() Ende nicht gefunden');
const quelltext = rest.slice(0, ende + '\n    }'.length);

// eslint-disable-next-line no-new-func
const playerColor = new Function(quelltext + '\nreturn playerColor;')();

// Ampel (Felix, 2026-11-11, wieder aktiv seit 2026-12-09): mit Maximum nach
// Auslastung. Grenze genau bei max/2: 10/20 ist NICHT "unter der Haelfte".
test('playerColor: unter der Haelfte ist gruen', () => {
  assert.equal(playerColor(0, 20), 'p-low');
  assert.equal(playerColor(1, 20), 'p-low');
  assert.equal(playerColor(9, 20), 'p-low');
});

test('playerColor: GENAU die Haelfte ist gelb, nicht gruen', () => {
  assert.equal(playerColor(10, 20), 'p-mid');
});

test('playerColor: halb bis fast voll ist gelb', () => {
  assert.equal(playerColor(11, 20), 'p-mid');
  assert.equal(playerColor(19, 20), 'p-mid');
});

test('playerColor: voll ist rot', () => {
  assert.equal(playerColor(20, 20), 'p-full');
});

test('playerColor: ueber max (Config gesenkt) ist rot, kein Absturz', () => {
  assert.equal(playerColor(22, 20), 'p-full');
});

test('playerColor: andere Maximalwerte rechnen mit', () => {
  assert.equal(playerColor(49, 100), 'p-low');
  assert.equal(playerColor(50, 100), 'p-mid');
  assert.equal(playerColor(99, 100), 'p-mid');
  assert.equal(playerColor(100, 100), 'p-full');
  assert.equal(playerColor(1, 4), 'p-low');
  assert.equal(playerColor(2, 4), 'p-mid');
  assert.equal(playerColor(4, 4), 'p-full');
});

// TeamSpeak 6 (Felix, 2026-12-09): die Max-Zahl steht in der Config des
// virtuellen Servers, nicht bei uns. Deshalb keine geratene Ampel - die Zahl
// ist einheitlich gruen, egal wie voll der Server ist.
test('playerColor: TeamSpeak (via query) ist immer gruen', () => {
  // Auch dann, wenn doch mal ein max mitkommt: die TS6-Regel gilt vorrangig.
  assert.equal(playerColor(0, null, 'query'), 'p-low');
  assert.equal(playerColor(1, null, 'query'), 'p-low');
  assert.equal(playerColor(32, null, 'query'), 'p-low');
  assert.equal(playerColor(999, null, 'query'), 'p-low');
  assert.equal(playerColor(50, 50, 'query'), 'p-low', 'TS6 nie rot, auch mit max');
  assert.equal(playerColor(null, null, 'query'), null, 'unlesbar bleibt farblos');
});

test('playerColor: ohne max und ohne query (7d2d) bleibt gruen', () => {
  assert.equal(playerColor(0, null, 'telnet'), 'p-low');
  assert.equal(playerColor(2, null, 'telnet'), 'p-low');
  assert.equal(playerColor(7, 0, 'rcOn'), 'p-low');
});

test('playerColor: unbekannt ergibt KEINE Farbe', () => {
  // Lieber keine Farbe als eine geratene Auslastung.
  assert.equal(playerColor(null, 20), null, 'unbekannte Anzahl ist keine Farbe wert');
  assert.equal(playerColor(undefined, undefined), null);
  assert.equal(playerColor('x', 'y'), null);
});



// --- 7 Days to Die (Telnet, seit 2026-11-11) ---------------------------------
//
// 7d2d hat kein RCON. "lp" (= listplayers) antwortet "Total of N in the game".
// Das Maximum steht NICHT in der Antwort - deshalb ist max hier null, und die
// Karte zeigt nur die Zahl ohne "/20".

import { parse7d2dPlayers, telnetSpieler } from '../app/control.js';

test('parse7d2dPlayers: echte Antwort mit 0 Spielern', () => {
  // Woertlich so vom laufenden Server gekommen (der Helfer stellt MAXPLAYERS
  // aus der Config voran - der Telnet-Befehl selbst liefert es nicht).
  const r = parse7d2dPlayers('MAXPLAYERS=8\nTotal of 0 in the game');
  assert.equal(r.count, 0);
  assert.equal(r.max, 8, 'Max kommt aus der Config (ServerMaxPlayerCount)');
  assert.deepEqual(r.online, []);
});

test('parse7d2dPlayers: ohne MAXPLAYERS bleibt max null (keine geratene Zahl)', () => {
  const r = parse7d2dPlayers('Total of 0 in the game');
  assert.equal(r.count, 0);
  assert.equal(r.max, null);
});

test('parse7d2dPlayers: MAXPLAYERS allein reicht nicht fuer eine Ampel', () => {
  // Max bekannt, Zahl nicht -> count null, KEINE Farbe. Die Karte zeigt "?".
  const r = parse7d2dPlayers('MAXPLAYERS=8\n*** ERROR: unknown command');
  assert.equal(r.count, null);
  assert.equal(r.max, 8);
});

test('parse7d2dPlayers: Zahl mit Spielern', () => {
  const r = parse7d2dPlayers('Total of 3 in the game');
  assert.equal(r.count, 3);
});

test('parse7d2dPlayers: Namen werden NICHT geraten', () => {
  // Die Form der Spielerliste bei 7d2d habe ich nicht belegen koennen.
  // Lieber keine Namen als erfundene.
  const r = parse7d2dPlayers('Total of 2 in the game\n0. id=123, Name, steamid');
  assert.equal(r.count, 2);
  assert.deepEqual(r.online, []);
});

test('parse7d2dPlayers: unlesbare Antwort ergibt null, nicht 0', () => {
  assert.equal(parse7d2dPlayers('*** ERROR: unknown command').count, null);
  assert.equal(parse7d2dPlayers('').count, null);
  assert.equal(parse7d2dPlayers(null).count, null);
});

test('telnetSpieler: ungueltige ID wird abgelehnt', async () => {
  let gerufen = false;
  const r = await telnetSpieler('../etc/passwd', {
    run: async () => { gerufen = true; return { stdout: '' }; },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /Ungültige Server-ID/);
  assert.equal(gerufen, false);
});

test('telnetSpieler: ruft den Telnet-Helfer, nicht den RCON-Helfer', async () => {
  const r = await telnetSpieler('7d2d', {
    run: async (cmd, args) => {
      assert.equal(cmd, 'sudo');
      assert.deepEqual(args, ['-n', '/usr/local/bin/armory-telnet-ctl', 'players', '7d2d']);
      return { stdout: 'Total of 1 in the game\n' };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.count, 1);
});

test('telnetSpieler: Server aus ergibt klare Meldung', async () => {
  const err = new Error('Command failed');
  err.stderr = '[telnet] Verbindung fehlgeschlagen (127.0.0.1:8081): ECONNREFUSED';
  err.code = 3;
  const r = await telnetSpieler('7d2d', { run: async () => { throw err; } });
  assert.equal(r.ok, false);
  assert.match(r.error, /nicht erreichbar \(Telnet\)/);
});

test('telnetSpieler: Helfer-Meldung wird durchgereicht', async () => {
  const err = new Error('Command failed');
  err.stderr = 'Telnet verlangt ein Passwort - der Helfer unterstuetzt das nicht (bewusst).';
  err.code = 4;
  const r = await telnetSpieler('7d2d', { run: async () => { throw err; } });
  assert.equal(r.ok, false);
  assert.match(r.error, /Passwort/);
});

// --- TeamSpeak 6 (ServerQuery, seit 2026-12-09) ------------------------------
//
// TS6 hat kein RCON. Die Nutzerliste ist "clientlist". Der Query-Client selbst
// steht in DERSELBEN Antwort mit client_type=1 - wer die Zeilen blind zaehlt,
// zeigt auf einem leeren Server "1". Genau diese Falle ist der Kern der Tests.

import { parseTs6Clientlist, ts6Spieler } from '../app/control.js';

const TS6_LEER = 'cid=1 clid=16 client_database_id=1 client_nickname=serveradmin client_type=1';

test('parseTs6Clientlist: leerer Server zaehlt 0, nicht 1', () => {
  // Woertlich so vom laufenden Server gekommen (nur der Query-Client).
  const r = parseTs6Clientlist(TS6_LEER);
  assert.equal(r.count, 0, 'der Query-Client selbst darf NICHT mitzaehlen');
  assert.deepEqual(r.online, []);
});

test('parseTs6Clientlist: echte Nutzer werden gezaehlt, Query-Client nicht', () => {
  const r = parseTs6Clientlist([
    'cid=1 clid=16 client_database_id=1 client_nickname=serveradmin client_type=1',
    'cid=3 clid=1 client_database_id=13 client_nickname=Teutates11 client_type=0',
    'cid=3 clid=5 client_database_id=14 client_nickname=Alex client_type=0',
  ].join('\n'));
  assert.equal(r.count, 2);
  assert.deepEqual(r.online, ['Teutates11', 'Alex']);
});

test('parseTs6Clientlist: Nickname mit Leerzeichen bleibt ganz', () => {
  // Der Nickname ist das einzige Feld mit Leerzeichen und steht VOR
  // client_type. Wer per split(' ') liest, haengt "client_type=0" an den Namen.
  const r = parseTs6Clientlist(
    'cid=3 clid=2 client_database_id=14 client_nickname=Anna Lustig client_type=0',
  );
  assert.equal(r.count, 1);
  assert.deepEqual(r.online, ['Anna Lustig']);
});

test('parseTs6Clientlist: max ist bei TS6 immer null (kein Nenner erfinden)', () => {
  const r = parseTs6Clientlist('cid=3 clid=2 client_nickname=Alex client_type=0');
  assert.equal(r.max, null);
  // Ohne max liefert playerColor() keine Ampel - die Karte zeigt die Zahl pur.
});

test('parseTs6Clientlist: unlesbare Antwort ergibt NULL, nicht 0', () => {
  // "0 Nutzer" und "weiss ich nicht" muessen unterscheidbar bleiben.
  const r = parseTs6Clientlist('{"status":{"code":1538,"message":"invalid parameter"}}');
  assert.equal(r.count, null);
  assert.equal(r.max, null);
});

test('parseTs6Clientlist: leerer String / null stuerzt nicht ab', () => {
  assert.equal(parseTs6Clientlist('').count, null);
  assert.equal(parseTs6Clientlist(null).count, null);
  assert.equal(parseTs6Clientlist(undefined).count, null);
});

test('ts6Spieler: ruft den TS6-Helfer mit clientlist, nicht die Konsole', async () => {
  const r = await ts6Spieler('teamspeak6', {
    run: async (cmd, args) => {
      assert.equal(cmd, 'sudo');
      assert.deepEqual(args, ['-n', '/usr/local/bin/armory-ts6-ctl', 'send', 'teamspeak6', 'clientlist']);
      return { stdout: TS6_LEER + '\n' };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.count, 0);
});

test('ts6Spieler: ungueltige ID wird abgelehnt, ohne sudo', async () => {
  let gerufen = false;
  const r = await ts6Spieler('../etc/passwd', {
    run: async () => { gerufen = true; return { stdout: '' }; },
  });
  assert.equal(r.ok, false);
  assert.match(r.error, /Ungültige Server-ID/);
  assert.equal(gerufen, false);
});

test('ts6Spieler: Server aus ergibt klare Meldung', async () => {
  const err = new Error('Command failed');
  err.stderr = '[ts6-query] Verbindung fehlgeschlagen (127.0.0.1:10080)';
  err.code = 4;
  const r = await ts6Spieler('teamspeak6', { run: async () => { throw err; } });
  assert.equal(r.ok, false);
  assert.match(r.error, /nicht erreichbar \(ServerQuery\)/);
});

test('ts6Spieler: ungueltiger Key wird benannt', async () => {
  const err = new Error('Command failed');
  err.stderr = 'ServerQuery antwortete 5122 invalid api key';
  err.code = 5;
  const r = await ts6Spieler('teamspeak6', { run: async () => { throw err; } });
  assert.equal(r.ok, false);
  assert.match(r.error, /API-Key/);
});

// --- Beschriftung der Zahl auf der Karte (2026-12-09) ------------------------
//
// Felix wollte "1 User" statt "1" bei TeamSpeak. Die Beschriftung steht im
// Browser-Teil; der Test schneidet sie heraus, statt eine Kopie zu pflegen.
// Mit Maximum bleibt es "3/20" (Minecraft), ohne Maximum bei query "3 User".
const startPlayerLabel = appJs.indexOf('function playerLabel(');
assert.notEqual(startPlayerLabel, -1, 'playerLabel() muss in public/app.js stehen');
const restLabel = appJs.slice(startPlayerLabel);
const endeLabel = restLabel.search(/\n    \}\n/);
assert.notEqual(endeLabel, -1, 'playerLabel() Ende nicht gefunden');
// eslint-disable-next-line no-new-func
const playerLabel = new Function(restLabel.slice(0, endeLabel + '\n    }'.length) + '\nreturn playerLabel;')();

test('playerLabel: TS6 ohne max -> "1 User"', () => {
  assert.equal(playerLabel({ count: 1, max: null, via: 'query' }), '1 User');
  assert.equal(playerLabel({ count: 0, max: null, via: 'query' }), '0 User');
  assert.equal(playerLabel({ count: 3, max: null, via: 'query' }), '3 User');
});

test('playerLabel: Minecraft mit max bleibt "1/20"', () => {
  assert.equal(playerLabel({ count: 1, max: 20, via: 'rcon' }), '1/20');
});

test('playerLabel: 7d2d ohne max und ohne query bleibt reine Zahl', () => {
  assert.equal(playerLabel({ count: 2, max: null, via: 'telnet' }), '2');
});

// --- Der Aufrufer (2026-12-09) ----------------------------------------------
//
// playerColor() zu testen beweist nicht, dass die Karte die TS6-Regel nutzt:
// ohne `data.via` faellt der Aufruf in den Ampel-Zweig, und alle Tests oben
// bleiben gruen. Genau diese Luecke hat die Mutationsprobe gezeigt.
test('refreshPlayers reicht via an playerColor durch', () => {
  const i = appJs.indexOf('async function refreshPlayers(');
  assert.notEqual(i, -1, 'refreshPlayers() muss in public/app.js stehen');
  const rest = appJs.slice(i);
  const ende = rest.indexOf('\n    function fmtSince(');
  assert.notEqual(ende, -1, 'Ende von refreshPlayers() nicht gefunden');
  const rumpf = rest.slice(0, ende);
  assert.match(rumpf, /playerColor\(\s*data\.count\s*,\s*data\.max\s*,\s*data\.via\s*\)/,
    'playerColor() muss data.via als drittes Argument bekommen');
});
