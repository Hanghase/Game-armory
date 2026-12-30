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

// ---------------------------------------------------------------------------
// `set -u` und verlorene Zuweisungen (2026-12-30, dritte Runde)
//
// Beim Umbau der Helfer-Tabelle ging die Zeile `ALT_REPO=...` verloren, die
// beiden Verwendungen im apply-Zweig blieben stehen. Unter `set -u` brach
// damit JEDES Update ab:
//
//   /usr/local/bin/armory-docker-update: line 612: ALT_REPO: unbound variable
//
// `check` war nicht betroffen - der Fehler zeigte sich erst beim ersten
// echten Update, nach dem die Schreibfreigabe endlich sass. Zwei Fehler
// hintereinander, jeder verdeckte den naechsten.
//
// Der Test prueft die Klasse, nicht den Einzelfall: jede Variable, die der
// Helfer benutzt, muss im Skript auch zugewiesen werden (oder aus der
// Umgebung kommen). Das faengt den naechsten verlorenen Block genauso.
// ---------------------------------------------------------------------------

/** Variablen, die bash selbst setzt oder die von aussen kommen duerfen. */
const VON_AUSSEN = new Set([
  // bash-intern
  'BASH_SOURCE', 'BASH_VERSION', 'BASH_REMATCH', 'BASH_SUBSHELL', 'LINENO',
  'FUNCNAME', 'RANDOM', 'SECONDS', 'UID', 'EUID', 'PPID', 'PWD', 'OLDPWD',
  'IFS', 'PATH', 'HOME', 'USER', 'HOSTNAME', 'OSTYPE', 'BASHPID', 'PIPESTATUS',
  'SHELLOPTS',
  // vom Panel gesetzt (siehe app/control.js)
  'GITHUB_TOKEN',
]);

/**
 * Schneidet Python-Heredocs heraus. Sie enthalten `$...`-aehnliche Muster
 * (z.B. `${VAR:-default}`) und Variablennamen wie VERSION - das ist kein
 * Shell-Code und darf nicht als benutzte Shell-Variable gezaehlt werden.
 */
function ohnePython(text) {
  // Zwei Schritte, beide noetig (2026-12-30 gemessen):
  //   1) python3 -c '...'" entfernen - sonst zaehlen Variablen aus dem
  //      Python-Code (VERSION, VAR) als "in der Shell benutzt".
  //   2) Kommentarzeilen entfernen - sie nennen Variablen zur Erklaerung
  //      und werden nie ausgewertet. Ohne diesen Schritt meldet der Test
  //      "${VERSION} bzw. ${IMMICH_VERSION:-release}" aus einem Kommentar.
  return text
    .replace(/python3 -c '[\s\S]*?'\"/g, '')
    .split('\n')
    .map((z) => z.replace(/^\s*#.*$/, ''))
    .join('\n');
}

/** Sammelt benutzte und zugewiesene Variablen eines Shell-Skripts. */
function variablenPruefung(text) {
  text = ohnePython(text);
  const benutzt = new Set(
    [...text.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]),
  );
  const zugewiesen = new Set();
  const merke = (re) => {
    for (const m of text.matchAll(re)) zugewiesen.add(m[1]);
  };
  // `name=...` auch nach `local`, `export`, `!` und `if !` - Letzteres ist der
  // Normalfall fuer "Befehl ausfuehren und Ausgabe merken":
  //   if ! out=$(compose ps 2>&1); then ...
  // Ohne diese Form meldet der Test `out` und `dienste` als ungesetzt, obwohl
  // beide sauber zugewiesen werden - ein Fehlalarm, der den echten Befund
  // unlesbar macht.
  merke(/^\s*(?:(?:local|export|readonly|declare)\s+(?:-\w+\s+)*)?(?:!\s*)?([A-Za-z_][A-Za-z0-9_]*)=/gm);
  merke(/\bif\s+!\s*([A-Za-z_][A-Za-z0-9_]*)=/g);
  merke(/\b(?:if|while|until)\s+([A-Za-z_][A-Za-z0-9_]*)=/g);
  // Mehrfach-Zuweisung in einer Zeile: `local name="$1" feld="$2"` oder
  // `local xi="..." yi="..."`. Nur innerhalb einer local/declare-Zeile, sonst
  // wuerde `a=$b c=$d` als Shell-Kommando falsch gedeutet.
  for (const zeile of text.matchAll(/^\s*(?:local|declare)\s+(.*)$/gm)) {
    for (const m of zeile[1].matchAll(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=/g)) zugewiesen.add(m[1]);
  }
  merke(/\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\b/g);
  merke(/\b(?:local|declare)\s+([A-Za-z_][A-Za-z0-9_]*)/g);
  merke(/\bread\s+-\w+\s+([A-Za-z_][A-Za-z0-9_]*)/g);
  merke(/\bcase\s+"?\$\{?([A-Za-z_][A-Za-z0-9_]*)/g);
  merke(/\bread\s+(?:-\w+\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*<</g);
  merke(/\bfor\s+\(\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/g);
  return { benutzt, zugewiesen };
}

test('kein Helfer benutzt eine Variable, die er nirgends setzt (set -u)', () => {
  for (const [name, datei] of Object.entries(SKRIPTE)) {
    const text = fs.readFileSync(datei, 'utf8');
    const { benutzt, zugewiesen } = variablenPruefung(text);
    const fehlend = [...benutzt]
      .filter((v) => !zugewiesen.has(v) && !VON_AUSSEN.has(v))
      // Array-Elemente wie A[i] erscheinen als "A" und werden per
      // `read -r -a A` gefuellt - das faengt der read-Ausdruck unten nicht
      // immer. Einbuchstabige Namen sind hier durchweg Zaehler/Elemente.
      .filter((v) => v.length > 1 || /[A-Z]/.test(v));

    assert.deepEqual(
      fehlend, [],
      `${name}: Variablen ohne Zuweisung (unter "set -u" ein Abbruch): ${fehlend.join(', ')}`,
    );
  }
});

test('der apply-Zweig setzt ALT_REPO vor der ersten Verwendung', () => {
  // Genau der Fehler vom 2026-12-30: Verwendung ja, Zuweisung nein.
  const text = fs.readFileSync(SKRIPTE['armory-docker-update'], 'utf8');
  const zuweisung = text.indexOf('ALT_REPO="$CURRENT_REPO"');
  assert.ok(zuweisung > 0, 'ALT_REPO wird nirgends gesetzt - apply bricht mit "unbound variable" ab');

  const ersteVerwendung = text.search(/\$ALT_REPO\b/);
  assert.ok(
    ersteVerwendung > zuweisung,
    'ALT_REPO wird VOR der Zuweisung benutzt - unter "set -u" ein Abbruch',
  );
});

test('ein fehlgeschlagener Pull schickt den docker-Fehlertext mit', () => {
  // Fehler vom 2026-12-30: Felix sah im Panel nur
  //   "Pull fehlgeschlagen - Compose zurueckgesetzt, Container unveraendert."
  // Die Ursache stand nirgends - der Helfer schickte die Ausgabe von
  // `compose pull` durch eine Pipe, die nur im Terminal des Panels landete.
  //
  // Geprueft wird die KLASSE: bei jedem fehlgeschlagenen docker-Aufruf
  // (pull und up) muss die Ausgabe in der Fehlermeldung erscheinen.
  const text = fs.readFileSync(SKRIPTE['armory-docker-update'], 'utf8');

  for (const befehl of ['pull', 'up -d']) {
    const zeile = text.split('\n').find((z) => z.includes(`compose ${befehl}`) && z.includes('if !'));
    assert.ok(zeile, `kein "if ! compose ${befehl} ..." gefunden`);

    // Die Ausgabe muss in eine Datei gehen - dann ist sie danach lesbar.
    assert.match(
      zeile, />(| )"?\$\w*[Ll]og"?/,
      `compose ${befehl}: Ausgabe geht nicht in eine Datei - der Fehlertext ist im Panel nicht sichtbar`,
    );
    assert.doesNotMatch(
      zeile, /\| sed/,
      `compose ${befehl}: Ausgabe laeuft durch eine Pipe - der Fehlertext erreicht die Meldung nicht`,
    );
  }
});

test('der Fehlertext wird bei Abbruch wirklich ausgegeben', () => {
  const text = fs.readFileSync(SKRIPTE['armory-docker-update'], 'utf8');
  // Nach der Meldung muss ein sed auf die Logdatei folgen - sonst ist das
  // Protokoll geschrieben, aber niemand liest es.
  const meldungen = [
    'Pull fehlgeschlagen - Compose zurueckgesetzt',
    'Container-Erstellung fehlgeschlagen.',
  ];
  for (const meldung of meldungen) {
    const pos = text.indexOf(meldung);
    assert.ok(pos > 0, `Meldung nicht gefunden: ${meldung}`);
    // Nur bis zum `exit 8` schauen. Mit einem festen Fenster (700 Zeichen)
    // fand der Test das `sed` aus dem ERFOLGSFALL weiter unten und blieb
    // gruen, obwohl der Abbruch-Zweig das Protokoll nie ausgab.
    const ende = text.indexOf('exit 8', pos);
    assert.ok(ende > pos, `${meldung}: kein exit 8 danach gefunden`);
    const umfeld = text.slice(pos, ende);
    assert.match(
      umfeld, /sed 's\/\^\/      \/' "\$\w*[Ll]og"/,
      `${meldung}: der Mitschnitt wird nicht ausgegeben - Felix sieht die Ursache nicht`,
    );
  }
});
