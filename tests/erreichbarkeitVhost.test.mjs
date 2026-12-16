import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vhostZielFuer, vhostBlock } from '../app/installer.js';

// ---------------------------------------------------------------------------
// Erreichbarkeit herstellen (1.8.0)
//
// Felix am 2026-12-14: unter vault.felsis.de lag die Plesk-Standardseite, der
// Tresor lauschte auf 127.0.0.1:8222 und niemand wusste davon. Der Dialog
// schrieb die Domain in die .env - die Domain lieferte trotzdem nichts.
//
// Der Block darf NICHT in die generierte vhost-Datei: die sagt selbst
// "DO NOT MODIFY ... WILL BE LOST THE NEXT TIME". Er gehoert in die Datei,
// die Plesk einbindet.
// ---------------------------------------------------------------------------

test('Zieldatei ist die eingebundene, nicht die generierte (Plesk)', () => {
  const ziel = vhostZielFuer('vault.felsis.de', 'plesk-nginx');
  assert.equal(ziel, '/var/www/vhosts/system/vault.felsis.de/conf/vhost_nginx.conf');

  // Die generierte Hauptdatei ist tabu - sonst waere die Aenderung beim
  // naechsten `plesk repair web` weg.
  assert.ok(!ziel.endsWith('/conf/nginx.conf'), 'Block landet in der generierten Datei');
  assert.ok(!ziel.includes('plesk.conf.d/vhosts'), 'Block landet in der generierten nginx.conf');
});

test('Zieldatei ohne Plesk: sites-enabled', () => {
  assert.equal(vhostZielFuer('example.org', 'nginx'), '/etc/nginx/sites-enabled/example.org.conf');
});

test('Unbekannte Umgebung liefert kein Ziel statt eines falschen', () => {
  assert.equal(vhostZielFuer('example.org', 'apache2'), null);
  assert.equal(vhostZielFuer('example.org', null), null);
});

test('Block leitet auf den Port des Dienstes, nicht auf Plesk-Apache', () => {
  const block = vhostBlock({ port: 8222, dienst: 'vaultwarden' });
  assert.match(block, /proxy_pass http:\/\/127\.0\.0\.1:8222;/);
  // Der Plesk-Apache ist das Ziel, das die Standardseite ausliefert. Er darf
  // hier nicht mehr auftauchen.
  assert.doesNotMatch(block, /7081/, 'zeigt noch auf den Plesk-Apache');
});

test('Block setzt die Header, ohne die der Dienst falsche Links baut', () => {
  const block = vhostBlock({ port: 8222, dienst: 'vaultwarden' });
  assert.match(block, /proxy_set_header X-Forwarded-Proto \$scheme;/);
  assert.match(block, /proxy_set_header Host \$host;/);
  assert.match(block, /proxy_set_header X-Real-IP \$remote_addr;/);
  assert.match(block, /proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
});

test('WebSocket-Pfad ist dabei, sonst bleibt die Live-Synchronisation stumm', () => {
  const block = vhostBlock({ port: 8222, dienst: 'vaultwarden' });
  assert.match(block, /location \/notifications\/hub \{/);
  assert.match(block, /proxy_http_version 1\.1;/);
  assert.match(block, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(block, /proxy_set_header Connection "Upgrade";/);
});

test('kein map im server-Block (nginx verbietet es dort)', () => {
  const block = vhostBlock({ port: 8222, dienst: 'vaultwarden' });
  assert.doesNotMatch(block, /^\s*map\s/m, 'map ist im server-Block ungueltig');
});

test('ohne WebSocket-Wunsch faellt der Block weg', () => {
  const block = vhostBlock({ port: 8222, dienst: 'x', websocket: false });
  assert.doesNotMatch(block, /notifications\/hub/);
  assert.match(block, /proxy_pass http:\/\/127\.0\.0\.1:8222;/);
});

// ---------------------------------------------------------------------------
// Der Aufrufer: es reicht nicht, den Block zu KENNEN - er muss auch
// geschrieben werden, wenn eine Domain gewaehlt wurde.
//
// Dieselbe Falle wie beim Badge: eine Funktion gruen zu testen beweist nicht,
// dass irgendwer sie aufruft.
// ---------------------------------------------------------------------------

test('installFromCompose ruft die Vhost-Einrichtung auf, wenn eine Domain gewaehlt ist', async () => {
  const { installFromCompose } = await import('../app/installer.js');
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');

  // Der Aufruf muss im Kompose-Zweig stehen und von der Domain abhaengen.
  const stelle = quelle.indexOf('richteVhostEin({');
  assert.ok(stelle > 0, 'installFromCompose ruft richteVhostEin nie auf - die Domain bliebe folgenlos');

  const umfeld = quelle.slice(stelle - 260, stelle + 120);
  assert.match(umfeld, /zugang\s*&&\s*zugang\.domain/, 'Aufruf haengt nicht an der gewaehlten Domain');
});
