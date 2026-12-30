// Begleitdienste mit derselben Version (2026-12-30)
//
// Der Fall: Immich-Update ueber das Panel meldete "fertig", aber
// immich_server lief auf v4.0.1 und immich_machine_learning noch auf
// v3.4.2. Der ML-Dienst zieht seinen Tag aus ${IMMICH_VERSION} in der .env;
// der Helfer schrieb nur die image-Zeile von immich-server um.
//
// Folge: Server und ML-Server eine Hauptversion auseinander. Aufgefallen ist
// es erst beim Nachschauen - im Update-Log stand nichts. Smart Search und
// Gesichtserkennung haetten daran scheitern koennen.
//
// Diese Tests pruefen die beiden Formen, die im Betrieb vorkommen:
//   a) Begleitdienst mit ${VAR} -> die .env wird mitgezogen, die
//      image-Zeile bleibt Platzhalter (sonst ist die .env entkoppelt)
//   b) Begleitdienst mit festem Tag -> nur diese image-Zeile aendert sich
// Und sie pruefen, dass fremde Dienste unangetastet bleiben.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HELFER = path.join(import.meta.dirname, '..', 'tools', 'armory-docker-update');

/** Schneidet einen Funktionsblock bzw. den 3b-Abschnitt aus dem Helfer. */
function abschnitt(startMuster, endMuster) {
  const text = fs.readFileSync(HELFER, 'utf8');
  const start = text.indexOf(startMuster);
  assert.ok(start > 0, `Abschnitt nicht gefunden: ${startMuster}`);
  const ende = text.indexOf(endMuster, start);
  assert.ok(ende > start, `Abschnittsende nicht gefunden: ${endMuster}`);
  return text.slice(start, ende + endMuster.length);
}

/** Baut ein Wegwerf-Verzeichnis mit Compose und .env. */
function umgebung(compose, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'begl-'));
  fs.writeFileSync(path.join(dir, 'compose.yml'), compose);
  if (env !== null) fs.writeFileSync(path.join(dir, '.env'), env);
  // Die Sicherung legt im Betrieb 3a an; die Abbruch-Zweige in 3b kopieren
  // daraus zurueck. Ohne sie schlaegt der Rollback fehl und der Test sieht
  // einen cp-Fehler statt der erwarteten Meldung.
  fs.writeFileSync(path.join(dir, 'compose.yml.bak-test'), fs.readFileSync(path.join(dir, 'compose.yml')));
  return dir;
}

/** Fuehrt den 3b-Abschnitt in einer Shell aus und gibt dessen Ausgabe zurueck. */
function laufen(dir, { tag, begleit, repo }) {
  const funktionen =
    abschnitt('dienst_zeile() {', '\n}') + '\n' +
    abschnitt('dienst_zeile_ende() {', '\n}');
  // Ende des 3b-Blocks: das `fi` auf EINER Ebene (vier Leerzeichen) NACH der
  // letzten Zeile, die noch zu 3b gehoert. Ein einfaches indexOf('    fi\n')
  // trifft das erste innere `fi` des `if [[ -z "$begl_von" ]]` und schneidet
  // den Block mitten entzwei - die Shell bricht dann mit einem Syntaxfehler
  // ab, der wie ein Fehler des Helfers aussieht.
  const volltext = fs.readFileSync(HELFER, 'utf8');
  const anfang = volltext.indexOf('    # 3b) Begleitdienste');
  assert.ok(anfang > 0, '3b-Abschnitt nicht gefunden');
  // Ende von 3b: die letzte Zeile VOR dem 3a-Pruefblock. Ein Anker auf '# 4)'
  // nimmt den Pruefblock aus 3a mit ("Compose-Aenderung nicht angekommen") -
  // der schlaegt im Test an, weil 3a hier nicht gelaufen ist.
  const ENDE_MARKE = '    if ! grep -qE "^[[:space:]]*image:';
  const blockEnde = volltext.indexOf(ENDE_MARKE, anfang);
  assert.ok(blockEnde > anfang, 'Ende von 3b nicht gefunden');
  const block = volltext.slice(anfang, blockEnde);

  const skript = `
set -euo pipefail
COMPOSE_FILE=${JSON.stringify(path.join(dir, 'compose.yml'))}
DIENST=haupt
TAG_NEU=${JSON.stringify(tag)}
BEGLEIT=${JSON.stringify(begleit)}
ALT_REPO=${JSON.stringify(repo)}
NEUES_IMAGE=${JSON.stringify(`${repo}:${tag}`)}
stamp=test
${funktionen}
f() {
${block}
}
f
`;
  return execFileSync('bash', ['-c', skript], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('Begleitdienst mit ${VAR}: die .env wandert mit, die Bildzeile bleibt Platzhalter', () => {
  const dir = umgebung(
    [
      'services:',
      '  haupt:',
      '    image: ghcr.io/x/haupt:v1.0.0',
      '  begleit:',
      '    image: ghcr.io/x/haupt:${MEINE_VERSION:-release}',
      '',
    ].join('\n'),
    'MEINE_VERSION=v1.0.0\n',
  );

  laufen(dir, { tag: 'v2.0.0', begleit: 'begleit', repo: 'ghcr.io/x/haupt' });

  const compose = fs.readFileSync(path.join(dir, 'compose.yml'), 'utf8');
  const env = fs.readFileSync(path.join(dir, '.env'), 'utf8');

  // Die Bildzeile MUSS Platzhalter bleiben - sonst ist die .env entkoppelt
  // und der naechste Versionswechsel ginge an ihr vorbei.
  assert.match(compose, /image: ghcr\.io\/x\/haupt:\$\{MEINE_VERSION:-release\}/);
  assert.match(env, /^MEINE_VERSION=v2\.0\.0$/m);
  // Andere Variablen bleiben unberuehrt.
  assert.equal(env.split('\n').filter((z) => z.includes('MEINE_VERSION')).length, 1);
});

test('Begleitdienst mit festem Tag: nur diese Zeile aendert sich', () => {
  const dir = umgebung(
    [
      'services:',
      '  haupt:',
      '    image: ghcr.io/x/haupt:v1.0.0',
      '  begleit:',
      '    image: ghcr.io/x/haupt:v1.0.0',
      '  fremd:',
      '    image: ghcr.io/y/fremd:v1.0.0',
      '',
    ].join('\n'),
    null,
  );

  laufen(dir, { tag: 'v2.0.0', begleit: 'begleit', repo: 'ghcr.io/x/haupt' });

  const zeilen = fs.readFileSync(path.join(dir, 'compose.yml'), 'utf8').split('\n');
  assert.equal(zeilen.filter((z) => z.includes('ghcr.io/x/haupt:v2.0.0')).length, 1);
  // Der Hauptdienst wird vom 3b-Abschnitt NICHT angefasst - das macht 3a.
  assert.equal(zeilen.filter((z) => z.includes('ghcr.io/x/haupt:v1.0.0')).length, 1);
  // Fremde Repos bleiben stehen.
  assert.ok(zeilen.some((z) => z.includes('ghcr.io/y/fremd:v1.0.0')));
});

test('Begleitdienst ohne Treffer bricht ab, statt halb zu schreiben', () => {
  const dir = umgebung(
    ['services:', '  haupt:', '    image: ghcr.io/x/haupt:v1.0.0', ''].join('\n'),
    null,
  );

  assert.throws(
    () => laufen(dir, { tag: 'v2.0.0', begleit: 'gibtesnicht', repo: 'ghcr.io/x/haupt' }),
    /nicht in der Compose gefunden/,
  );
});

test('${VAR} ohne Eintrag in der .env bricht ab - kein stiller Teilerfolg', () => {
  const dir = umgebung(
    [
      'services:',
      '  haupt:',
      '    image: ghcr.io/x/haupt:v1.0.0',
      '  begleit:',
      '    image: ghcr.io/x/haupt:${MEINE_VERSION:-release}',
      '',
    ].join('\n'),
    'ANDERES=1\n',
  );

  assert.throws(
    () => laufen(dir, { tag: 'v2.0.0', begleit: 'begleit', repo: 'ghcr.io/x/haupt' }),
    /setzt sie nicht/,
  );
});

test('im selben Dienst bleibt ein fremdes Image stehen', () => {
  // Ein Dienst kann mehr als eine image-Zeile haben (Seitwagen-Container,
  // Init-Container). Der Helfer darf nur die Zeilen mit dem Repo des
  // Hauptdienstes anfassen - sonst zieht er fremde Images auf den Tag des
  // Hauptdienstes und die Anwendung startet mit einem falschen Abbild.
  const dir = umgebung(
    [
      'services:',
      '  haupt:',
      '    image: ghcr.io/x/haupt:v1.0.0',
      '  begleit:',
      '    image: ghcr.io/x/haupt:v1.0.0',
      '  fremd:',
      '    image: ghcr.io/x/haupt:v1.0.0',
      '',
    ].join('\n'),
    null,
  );

  laufen(dir, { tag: 'v2.0.0', begleit: 'begleit,fremd', repo: 'ghcr.io/x/haupt' });

  const zeilen = fs.readFileSync(path.join(dir, 'compose.yml'), 'utf8').split('\n');
  // Beide eingetragenen Begleitdienste werden angefasst...
  assert.equal(zeilen.filter((z) => z.includes('ghcr.io/x/haupt:v2.0.0')).length, 2);
  // ...der Hauptdienst nicht (das ist 3a).
  assert.equal(zeilen.filter((z) => z.includes('ghcr.io/x/haupt:v1.0.0')).length, 1);
});

test('das Ersetzungsmuster fasst nur das exakte Repo an', () => {
  // Der Ersatz laeuft mit sed auf einer Zeile; die Schleife erreicht nur
  // Zeilen, die mit `image:` beginnen. Ein fremdes Abbild im selben Dienst
  // laesst sich also nicht ueber die Schleife erzeugen. Darum wird hier das
  // Muster selbst auf eine Probe angewendet: es muss auf das exakte Repo
  // festgenagelt sein, sonst zoege es ein aehnlich benanntes Abbild
  // (ghcr.io/x/haupt-tools) mit und der Container startet mit einer Version,
  // die es nicht gibt.
  const volltext = fs.readFileSync(HELFER, 'utf8');
  const zeile = volltext.split('\n').find((z) => z.includes('s|^(.*image:[[:space:]]*)'));
  assert.ok(zeile, 'Ersetzungszeile nicht gefunden');

  // Probe: das fremde Abbild muss stehen bleiben.
  const dir = umgebung('    image: ghcr.io/x/haupt-tools:v1.0.0\n', null);
  const probe = path.join(dir, 'probe.sh');
  fs.writeFileSync(probe, `#!/bin/bash\nCOMPOSE_FILE=${JSON.stringify(path.join(dir, 'compose.yml'))}\n`
    + `ALT_REPO="ghcr.io/x/haupt"\nTAG_NEU="v2.0.0"\nbegl_nr=1\n`
    + zeile.trim() + '\n');
  execFileSync('bash', [probe], { stdio: 'pipe' });

  assert.match(
    fs.readFileSync(path.join(dir, 'compose.yml'), 'utf8'),
    /ghcr\.io\/x\/haupt-tools:v1\.0\.0/,
    'das fremde Bild wurde umgeschrieben - das Muster ist nicht auf das exakte Repo festgenagelt',
  );
});

test('immich hat immich-machine-learning als Begleitdienst eingetragen', () => {
  const text = fs.readFileSync(HELFER, 'utf8');
  const zeile = text.split('\n').find((z) => z.startsWith('immich|'));
  assert.ok(zeile, 'keine immich-Zeile in der STACKS-Tabelle');
  const felder = zeile.split('|');
  assert.equal(felder.length, 7, 'die Tabelle muss sieben Felder haben');
  assert.equal(felder[6].trim(), 'immich-machine-learning');
});

test('nextcloud und vaultwarden haben keinen Begleitdienst - Feld bleibt leer', () => {
  const text = fs.readFileSync(HELFER, 'utf8');
  for (const name of ['nextcloud', 'vaultwarden']) {
    const zeile = text.split('\n').find((z) => z.startsWith(`${name}|`));
    assert.ok(zeile, `keine ${name}-Zeile`);
    const felder = zeile.split('|');
    assert.equal(felder.length, 7, `${name}: sieben Felder erwartet`);
    assert.equal(felder[6].trim(), '', `${name} darf keinen Begleitdienst haben`);
  }
});
