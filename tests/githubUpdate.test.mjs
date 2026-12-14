// Tests fuer das GitHub-Binary-Update (2026-11-19).
//
// Gegenstand: POST /api/swords/:id/update mit {type:'github'} und
// updateFromGithub() in updater.js.
//
// Warum diese Datei existiert: Der Erstinstall kannte GitHub-Racks
// (installMethod 'github', z.B. TeamSpeak 6), die Update-Route kannte nur
// zip/upload/curseforge/steam. Folge: bei einer neuen TS6-Version musste die
// Binary von Hand getauscht werden - live erlebt am 2026-11-19 bei
// beta13.1 -> beta14.
//
// Die Tests haengen an der WAHRNEHMBAREN Route und an der Funktion, nicht an
// einer Kopie der Logik (Projektregel: "ein Test fuer die Funktion beweist
// nicht, dass die Route sie nutzt" - beide pruefen).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const REPO = new URL('..', import.meta.url).pathname;
const quelle = async (pfad) => readFile(`${REPO}${pfad}`, 'utf8');

// ---------------------------------------------------------------------------
// 1. Die Route kennt den github-Zweig
// ---------------------------------------------------------------------------

test('die Update-Route ruft updateFromGithub fuer type=github', async () => {
  const src = await quelle('app/installRoutes.js');

  // Der Zweig muss existieren UND auf dem richtigen Weg aufgerufen werden.
  const block = src.slice(
    src.indexOf("body.type === 'github'"),
    src.indexOf("body.type === 'steam'"),
  );
  assert.ok(block.length > 0, 'kein github-Zweig vor dem steam-Zweig');
  assert.match(block, /updateFromGithub\(sword/, 'github-Zweig ruft updateFromGithub nicht');
});

test('der github-Zweig steht VOR dem steam-Zweig', async () => {
  const src = await quelle('app/installRoutes.js');
  const iGithub = src.indexOf("body.type === 'github'");
  const iSteam = src.indexOf("body.type === 'steam'");
  assert.ok(iGithub > 0, 'github-Zweig fehlt');
  assert.ok(iSteam > 0, 'steam-Zweig fehlt');
  // Ein github-Rack kann ebenfalls Felder tragen, die den steam-Zweig
  // ausloesen (body.appId). Die eindeutigere Aussage muss zuerst greifen,
  // sonst landet ein GitHub-Update ueber SteamCMD.
  assert.ok(iGithub < iSteam, 'github-Zweig steht nach dem steam-Zweig');
});

test('updateFromGithub ist importiert (sonst ReferenceError beim echten Start)', async () => {
  const src = await quelle('app/installRoutes.js');
  const importZeile = src.split('\n').find((l) => l.startsWith('import') && l.includes('./updater.js'));
  assert.ok(importZeile, 'kein Import aus ./updater.js');
  assert.match(importZeile, /\bupdateFromGithub\b/, 'updateFromGithub fehlt in der Import-Liste');
});

test('die Fehlermeldung nennt den github-Weg', async () => {
  const src = await quelle('app/installRoutes.js');
  assert.match(
    src,
    /Quelle fehlt:[^'"`]*type:github/,
    'die 400-Meldung nennt {type:github} nicht - der Aufrufer erfaehrt den Weg nicht',
  );
});

// ---------------------------------------------------------------------------
// 2. updateFromGithub tut das Richtige (und nur das)
// ---------------------------------------------------------------------------

test('updateFromGithub ist exportiert und nimmt repo/assetPattern an', async () => {
  const src = await quelle('app/updater.js');
  assert.match(src, /export async function updateFromGithub\(sword,/);
  assert.match(src, /updateFromGithub\(sword, \{ repo = null, assetPattern = null/);
});

test('updateFromGithub tauscht ueber replace-tree, damit Daten stehen bleiben', async () => {
  const src = await quelle('app/updater.js');
  const start = src.indexOf('export async function updateFromGithub');
  const ende = src.indexOf('\nasync function ', start + 10);
  const block = src.slice(start, ende > 0 ? ende : undefined);

  // replace-tree kopiert die QUELLE ueber das Ziel: was im Release fehlt
  // (files/, *.sqlitedb, *.yaml, Keys), bleibt unberuehrt. Ein replace-pack
  // oder rm waere hier falsch - es wuerde die Datendateien mitloeschen.
  assert.match(block, /runHelper\('replace-tree'/, 'replace-tree wird nicht benutzt');
  assert.doesNotMatch(block, /remove-tree/, 'remove-tree wuerde die Datendateien loeschen');
});

test('updateFromGithub sichert die im Sword genannten Pfade, nicht eine feste Liste', async () => {
  const src = await quelle('app/updater.js');
  const start = src.indexOf('export async function updateFromGithub');
  const ende = src.indexOf('\nasync function ', start + 10);
  const block = src.slice(start, ende > 0 ? ende : undefined);

  assert.match(block, /sword\.update\?\.keep/, 'die keep-Liste des Swords wird nicht gelesen');
  assert.match(block, /createBackup\(/, 'kein Backup-Aufruf');
});

test('updateFromGithub stoppt NICHT, wenn schon aktuell', async () => {
  const src = await quelle('app/updater.js');
  const start = src.indexOf('export async function updateFromGithub');
  const block = src.slice(start);

  // Der Punkt ist der RUECKGABEPFAD, nicht eine Textposition: bevor der
  // already-current-Zweig zurueckkehrt, darf gar nichts passiert sein - kein
  // Stop, kein setState, kein Backup, kein Download. Ein Stop fuer "nichts zu
  // tun" waere unnoetiger Ausfall.
  //
  // Ein Vergleich "Index von already-current < Index von stop" reichte NICHT:
  // wird der Stop hinter den already-current-Return gezogen, bleibt die
  // Reihenfolge wahr, obwohl jetzt jeder Aufruf den Dienst anhaelt. Diese
  // Schwaeche ist am 2026-11-19 durch eine Mutation aufgefallen.
  const iSkip = block.indexOf('already-current');
  assert.ok(iSkip > 0, 'kein already-current-Zweig');
  const vorDemReturn = block.slice(0, iSkip);
  for (const aufruf of ['serviceAction(', 'setState(', 'createBackup(', 'downloadGithubAsset(']) {
    assert.equal(
      vorDemReturn.includes(aufruf), false,
      `${aufruf} steht VOR der Versionspruefung - der Dienst wird also auch bei "schon aktuell" angefasst`,
    );
  }
});

test('updateFromGithub startet den Dienst wieder, wenn das Update scheitert', async () => {
  const src = await quelle('app/updater.js');
  const start = src.indexOf('export async function updateFromGithub');
  const ende = src.indexOf('\nasync function ', start + 10);
  const block = src.slice(start, ende > 0 ? ende : undefined);

  // Ein gestoppter Dienst darf bei einem Fehler nicht unten bleiben.
  const catchBlock = block.slice(block.indexOf('} catch (err) {'));
  assert.match(catchBlock, /serviceAction\(service, 'start'\)/, 'kein Wiederstart im Fehlerfall');
});

test('updateFromGithub schreibt die Version ueber setInstalledVersion', async () => {
  const src = await quelle('app/updater.js');
  const start = src.indexOf('export async function updateFromGithub');
  const ende = src.indexOf('\nasync function ', start + 10);
  const block = src.slice(start, ende > 0 ? ende : undefined);

  // Direktes writeFile laesst den Modul-Cache veraltet (Lehre 2026-11-07):
  // das Panel zeigt dann weiter die alte Zahl.
  assert.match(block, /setInstalledVersion\(/, 'setInstalledVersion fehlt');
});

// ---------------------------------------------------------------------------
// 3. Die Hilfsfunktionen (repoPath, getLatestGithubRelease)
//
// Diese werden aus der Datei EXTRAHIERT und ausgefuehrt, nicht nachgebaut.
// Ein Nachbau wuerde nur beweisen, dass eine Kopie funktioniert.
// ---------------------------------------------------------------------------

async function ladeHelfer() {
  const src = await quelle('app/updater.js');
  const m1 = src.match(/function repoPath\(url\) \{[\s\S]*?\n\}/);
  const m2 = src.match(/async function getLatestGithubRelease\(url\) \{[\s\S]*?\n\}/);
  assert.ok(m1, 'repoPath nicht in updater.js gefunden');
  assert.ok(m2, 'getLatestGithubRelease nicht in updater.js gefunden');
  const { writeFile, unlink } = await import('node:fs/promises');
  const pfad = `/tmp/ts6-test-${process.pid}.cjs`;
  await writeFile(pfad, `${m1[0]}\n${m2[0]}\nmodule.exports = { repoPath, getLatestGithubRelease };\n`);
  const mod = await import(`file://${pfad}`);
  await unlink(pfad).catch(() => {});
  return mod;
}

test('repoPath liest owner/repo aus der Rack-URL', async () => {
  const { repoPath } = await ladeHelfer();
  assert.equal(repoPath('https://github.com/teamspeak/teamspeak6-server'), 'teamspeak/teamspeak6-server');
  assert.equal(repoPath('https://github.com/a/b.git'), 'a/b');
  assert.equal(repoPath('https://github.com/a/b/releases/tag/v1'), 'a/b');
  assert.equal(repoPath('https://example.com/x'), null, 'fremde Hosts duerfen nicht durchgehen');
  assert.equal(repoPath(null), null);
});

test('getLatestGithubRelease liefert null statt zu werfen, wenn die URL kein Repo ist', async () => {
  const { getLatestGithubRelease } = await ladeHelfer();
  assert.equal(await getLatestGithubRelease('https://example.com/nichts'), null);
  assert.equal(await getLatestGithubRelease(null), null);
});

// ---------------------------------------------------------------------------
// 4. Das Frontend: ein GitHub-Rack darf nicht den ZIP-Tab anbieten
//
// Ohne diesen Tab muesste der Nutzer eine ZIP selbst auf den Server legen -
// obwohl das Panel die Datei laengst selbst laden kann. Der Tab wird aus der
// ECHTEN app.js extrahiert und ausgefuehrt, nicht nachgebaut.
// ---------------------------------------------------------------------------

async function ladeTabLogik() {
  const src = await quelle('public/app.js');
  const mTab = src.match(/const METHOD_TO_TAB = \{[^}]*\};/);
  // Seit 2026-11-26 heisst die Funktion tabsForStack und kennt das Sword: der
  // Tab haengt am Stack (sword.control.type), nicht am Rack. tabsForRack ist
  // nur noch die Rueckwaerts-Huelle fuer die Neu-Anlage.
  // Zwischen der Konstante und der Funktion steht seit 2026-11-26 ein
  // Kommentarblock - der Regex darf nicht verlangen, dass beide direkt
  // hintereinander stehen.
  const mTfr = src.match(/const ARCHIVE_TAB = 'upload';[\s\S]*?function tabsForStack\(sword, rack\) \{[\s\S]*?\n    \}/);
  assert.ok(mTab, 'METHOD_TO_TAB nicht in app.js gefunden');
  assert.ok(mTfr, 'tabsForStack nicht in app.js gefunden');

  const { writeFile, unlink } = await import('node:fs/promises');
  const p1 = `/tmp/ts6-m2t-${process.pid}.cjs`;
  const p2 = `/tmp/ts6-tfr-${process.pid}.cjs`;
  await writeFile(p1, `${mTab[0]}\nmodule.exports = METHOD_TO_TAB;\n`);
  // tabsForStack erwartet das Sword als erstes Argument. Die Tests unten
  // rufen weiter mit dem Rack allein - dafuer wird hier eine Huelle gebaut,
  // die genau das tut, was tabsForRack im Panel tut.
  await writeFile(p2, `const METHOD_TO_TAB = require('${p1}');\n${mTfr[0]}\n`
    + `module.exports = (rack) => tabsForStack(null, rack);\n`);
  const tabsForRack = (await import(`file://${p2}?v=${Date.now()}`)).default;
  await unlink(p1).catch(() => {});
  await unlink(p2).catch(() => {});
  return { tabsForRack, methodToTab: mTab[0] };
}

test('ein GitHub-Rack bekommt den github-Tab, nicht den ZIP-Tab', async () => {
  const { tabsForRack, methodToTab } = await ladeTabLogik();
  assert.match(methodToTab, /github:\s*'github'/, 'METHOD_TO_TAB mappt github nicht auf github');
  const tabs = tabsForRack({ installMethod: 'github' });
  assert.equal(tabs[0], 'github', `erster Tab ist "${tabs[0]}" statt "github"`);
  assert.ok(!tabs.includes('zip'), 'der ZIP-Pfad-Tab wird fuer GitHub-Racks angeboten');
});

test('ein Steam-Rack bekommt weiterhin den Steam-Tab (Normalfall unveraendert)', async () => {
  const { tabsForRack } = await ladeTabLogik();
  assert.equal(tabsForRack({ installMethod: 'steamcmd' })[0], 'steam');
});

test('buildSource kennt den github-Weg und schickt repo + assetPattern', async () => {
  const src = await quelle('public/app.js');
  assert.match(src, /if \(tab === 'github'\)/, 'kein github-Zweig in buildSource');
  assert.match(src, /type: 'github', rackId: rack\.id, repo: rack\.source\.url/, 'buildSource schickt repo nicht mit');
});

test('der Dialog befuellt die GitHub-Anzeige aus dem Rack', async () => {
  const src = await quelle('public/app.js');
  assert.match(src, /upGhRepo/, 'upGhRepo wird nicht befuellt');
  assert.match(src, /swordRack\.source\.assetPattern/, 'der Asset-Name wird nicht angezeigt');
});

test('der github-Tab existiert im HTML', async () => {
  const html = await quelle('public/app.html');
  assert.match(html, /data-tab="github"/, 'kein github-Tab im Update-Dialog');
  assert.match(html, /id="upTabGithub"/, 'kein Inhaltsbereich fuer den github-Tab');
});

// ---------------------------------------------------------------------------
// 6. Der Download-Rueckgabewert ist ein OBJEKT - extractToTemp will einen String
// ---------------------------------------------------------------------------
//
// Live 2026-12-14 (Felix, TeamSpeak 6): Das Backup lief sauber durch, dann
//   The "path" argument must be of type string or an instance of Buffer or URL.
//   Received an instance of Object
//
// downloadGithubAsset() gibt { path, url, tag, asset, size } zurueck. Der
// Aufrufer legte das GANZE Objekt in dlPath und gab es an extractToTemp und
// spaeter an rm() - beide erwarten einen Pfad-String. Die Meldung oben ist
// exakt die von node, wenn ein Objekt statt eines Pfades ankommt (nachgestellt
// mit dem echten Objekt: identischer Wortlaut).
//
// Seit 1.7.13 betroffen, aber nur bei Releases mit Update-Pfad - vorher fiel es
// nicht auf, weil der Update-Weg selten lief.

test('updateFromGithub uebergibt den PFAD, nicht das Download-Objekt', async () => {
  const src = await quelle('app/updater.js');
  const start = src.indexOf('export async function updateFromGithub');
  assert.ok(start !== -1, 'updateFromGithub nicht gefunden');
  const ende = src.indexOf('\nexport ', start + 10);
  const rumpf = src.slice(start, ende === -1 ? undefined : ende);

  // Der Aufruf darf auf zwei Zeilen stehen (Objekt + Zuweisung), deshalb wird
  // das Ergebnis geprueft, nicht die Formatierung: irgendwo muss
  // "dlPath = <etwas>.path" stehen, nie "dlPath = await downloadGithubAsset()".
  const zuweisungen = rumpf.split('\n').filter((z) => /dlPath\s*=/.test(z));
  assert.ok(zuweisungen.length > 0, 'keine Zuweisung an dlPath gefunden');
  const direkte = zuweisungen.filter((z) => !/\.path\b/.test(z) && /downloadGithubAsset/.test(z));
  assert.deepEqual(direkte, [], `dlPath bekommt das Objekt statt des Pfades: ${direkte.join(' | ').trim()}`);
  assert.match(rumpf, /dlPath\s*=\s*\w+\.path\b/, 'dlPath muss aus .path zugewiesen werden');

  // Und die Weitergabe muss den String benutzen - nicht das Objekt.
  assert.match(rumpf, /extractToTemp\(dlPath[,\s)]/, 'extractToTemp bekommt nicht dlPath');
  assert.doesNotMatch(
    rumpf,
    /extractToTemp\(\s*(dl|dlInfo|download)\b/,
    'extractToTemp bekommt das Download-OBjekt statt des Pfades',
  );
});

test('der finally-Block raeumt den Pfad weg, kein Objekt', async () => {
  const src = await quelle('app/updater.js');
  const start = src.indexOf('export async function updateFromGithub');
  const ende = src.indexOf('\nexport ', start + 10);
  const rumpf = src.slice(start, ende === -1 ? undefined : ende);
  const rmZeile = rumpf.split('\n').find((z) => /rm\(dlPath/.test(z));
  assert.ok(rmZeile, 'rm(dlPath) im finally nicht gefunden');
});

// ---------------------------------------------------------------------------
// Nach einem erfolgreichen GitHub-Update muss auch der Versions-STATUS
// fortgeschrieben werden, nicht nur installedVersion.
//
// Live 2026-12-14: Felix' Update lief durch (ctime der Dateien 06:39:55,
// installedVersion 6.0.0-beta15), aber der Badge blieb rot - versionState
// stand noch auf "outdated" vom Prueflauf am 12.12. Der Docker-Weg setzt
// 'current' seit jeher, der GitHub-Weg hatte es vergessen.
// ---------------------------------------------------------------------------

test('GitHub-Update setzt versionState auf current', async () => {
  const quelle = await readFile(path.join(REPO, 'app', 'updater.js'), 'utf8');
  const start = quelle.indexOf('export async function updateFromGithub');
  assert.ok(start !== -1, 'updateFromGithub nicht gefunden');
  const ende = quelle.indexOf('\nexport ', start + 10);
  const rumpf = quelle.slice(start, ende === -1 ? undefined : ende);

  assert.match(rumpf, /setVersionCheck\(/, 'updateFromGithub ruft setVersionCheck nicht auf');
  // Der Aufruf muss im Erfolgszweig stehen (state: 'current'), nicht irgendwo.
  const block = rumpf.match(/setVersionCheck\([^)]*\)/);
  assert.ok(block, 'setVersionCheck-Aufruf nicht gefunden');
  assert.match(block[0], /state:\s*'current'/, 'setVersionCheck ohne state current');
});

test('setVersionCheck ist importiert, nicht nur lokal aufgerufen', async () => {
  const quelle = await readFile(path.join(REPO, 'app', 'updater.js'), 'utf8');
  assert.match(quelle, /import\s*\{[^}]*setVersionCheck[^}]*\}\s*from\s*'\.\/swords\.js'/,
    'setVersionCheck fehlt im Import aus swords.js');
});
