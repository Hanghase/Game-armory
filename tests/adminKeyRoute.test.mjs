// Tests fuer die Admin-Token-Route (2026-12-14).
//
// Gegenstand: POST /api/swords/:id/admin-key und das Recht
// sword.adminkey.read.
//
// Der Anlass: der Installer gibt den Token EINMAL im Installationsergebnis
// zurueck. Wer den Dialog schliesst, kommt nie wieder heran - beim von Hand
// angelegten Vaultwarden-Rack war er damit unerreichbar.
//
// Hier geht es NICHT um das Auslesen selbst (das macht der Helfer, geprueft in
// helperWurzeln.test.mjs), sondern um die Naht dazwischen:
//   - existiert das Recht, und hat es nur superuser?
//   - prueft die Route es ueberhaupt (Funktion UND Aufrufer)?
//   - landet der Wert im Fehlerfall oder im Log?
//   - steht der Wert in der URL (GET) statt im Body (POST)?

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const REPO = new URL('..', import.meta.url).pathname;

async function quelle(pfad) {
  return await readFile(`${REPO}${pfad}`, 'utf8');
}

test('das Recht sword.adminkey.read existiert im Katalog', async () => {
  const src = await quelle('app/permissions.js');
  assert.match(src, /perm:\s*'sword\.adminkey\.read'/, 'Recht fehlt im Katalog');
});

test('sword.adminkey.read steht NICHT in ADMIN_PERMS (Zugangsdatum, nur superuser)', async () => {
  const src = await quelle('app/permissions.js');
  const start = src.indexOf('const ADMIN_PERMS');
  assert.ok(start > 0, 'ADMIN_PERMS nicht gefunden');
  const ende = src.indexOf('];', start);
  const block = src.slice(start, ende);
  assert.ok(
    !block.includes('sword.adminkey.read'),
    'Zugangsdaten gehoeren nicht in die Admin-Startbelegung',
  );
});

test('die Route existiert und prueft das Recht', async () => {
  const src = await quelle('app/server.js');
  const start = src.indexOf("'/api/swords/:id/admin-key'");
  assert.ok(start > 0, 'Route fehlt');
  // Nur den Rumpf der Route ansehen, nicht die ganze Datei: sonst wuerde ein
  // roleHasPerm irgendwo weiter unten den Test gruen faerben.
  const rumpf = src.slice(start, src.indexOf('\n});', start) + 4);
  assert.match(rumpf, /roleHasPerm\(req\.user\.role,\s*'sword\.adminkey\.read'\)/,
    'Route prueft das Recht nicht');
  assert.match(rumpf, /requireAuth/, 'Route hat keine Anmeldepruefung');
});

test('die Route ist POST, nicht GET (Wert nicht in URL/Log/History)', async () => {
  const src = await quelle('app/server.js');
  assert.match(src, /app\.post\('\/api\/swords\/:id\/admin-key'/,
    'Route muss POST sein');
});

test('der Wert landet im Fehlerfall NICHT in der Antwort', async () => {
  const src = await quelle('app/server.js');
  const start = src.indexOf("'/api/swords/:id/admin-key'");
  const rumpf = src.slice(start, src.indexOf('\n});', start) + 4);
  // Der Fehlerzweig darf nur stderr nennen. Wuerde dort stdout stehen, ginge
  // der Token bei einem Teilfehler doch hinaus.
  const fehlerzweig = rumpf.slice(rumpf.indexOf('if (!ergebnis.ok)'), rumpf.indexOf('const token'));
  assert.ok(fehlerzweig.length > 0, 'Fehlerzweig nicht gefunden');
  assert.ok(!/ergebnis\.stdout/.test(fehlerzweig),
    'Fehlerzweig darf stdout (den Token) nicht zurueckgeben');
  assert.match(fehlerzweig, /ergebnis\.stderr/, 'Fehlerzweig soll stderr nennen');
});

test('die Route ruft den Helfer mit read-admin-token auf', async () => {
  const src = await quelle('app/server.js');
  const start = src.indexOf("'/api/swords/:id/admin-key'");
  const rumpf = src.slice(start, src.indexOf('\n});', start) + 4);
  assert.match(rumpf, /armory-install-helper/,
    'Route nutzt den Helfer nicht - sie kaeme nicht an die root-eigene .env');
  assert.match(rumpf, /'read-admin-token'/,
    'Route ruft nicht die read-admin-token-Aktion auf');
});

test('die Route loggt den Token nicht', async () => {
  const src = await quelle('app/server.js');
  const start = src.indexOf("'/api/swords/:id/admin-key'");
  const rumpf = src.slice(start, src.indexOf('\n});', start) + 4);
  // console.* und audit(...) duerfen den Token nicht nennen.
  for (const zeile of rumpf.split('\n')) {
    if (/\bconsole\.|\baudit\(/.test(zeile)) {
      assert.ok(!/token/i.test(zeile),
        `Log-Zeile nennt den Token: ${zeile.trim()}`);
    }
  }
});

test('server.js importiert spawn (die Route braucht es wirklich)', async () => {
  const src = await quelle('app/server.js');
  // Anlass 2026-12-14: die Route rief spawn() auf, der Import fehlte. Node
  // warf erst zur LAUFZEIT "spawn is not defined" - Syntaxpruefung und alle
  // anderen Tests blieben gruen, der Klick im Panel lief in einen haengenden
  // Request. Ein Test, der nur die Route liest, faengt das nicht.
  assert.match(src, /import\s*\{[^}]*\bspawn\b[^}]*\}\s*from\s*'node:child_process'/,
    'spawn wird benutzt, aber nicht importiert');
});

test('der Helfer kennt read-admin-token und lehnt fremde Instanzen ab', async () => {
  const src = await quelle('tools/armory-install-helper');
  assert.match(src, /^\s*read-admin-token\)/m, 'Aktion fehlt im Helfer');
  // Der Pfad muss fest verdrahtet sein: der Helfer laeuft als root, ein
  // Aufrufer-gelieferter Pfad waere ein Lesegerät fuer jede Datei.
  const start = src.indexOf('read-admin-token)');
  const rumpf = src.slice(start, src.indexOf('\n    ;;', start));
  assert.match(rumpf, /\/opt\/vault\/\.env/, 'Pfad nicht fest verdrahtet');
  assert.ok(!/\$\{2:-\}/.test(rumpf), 'Aktion darf keinen Pfad vom Aufrufer nehmen');
  assert.match(rumpf, /\)\s*echo "Fuer diese Instanz/, 'unbekannte ID muss abgelehnt werden');
});

test('der Helfer schreibt den Token NICHT nach stderr', async () => {
  const src = await quelle('tools/armory-install-helper');
  const start = src.indexOf('read-admin-token)');
  const rumpf = src.slice(start, src.indexOf('\n    ;;', start));
  // Der Panel-Code zeigt stderr im Fehlerfall an. Stuende der Wert dort,
  // waere er schon durch die Fehlermeldung hinaus. Gemeint ist der TEXT der
  // Ausgabe, nicht die Bedingung davor: `[[ -n "$token" ]] || echo "..."`
  // nennt den Wert nicht, nur die Pruefung.
  const stderrZeilen = rumpf.split('\n').filter((z) => /echo\s+.*>&2/.test(z));
  for (const z of stderrZeilen) {
    const text = z.slice(z.indexOf('echo'), z.indexOf('>&2'));
    assert.ok(!/\$\{?token/.test(text), `stderr-Ausgabe nennt den Wert: ${z.trim()}`);
  }
});
