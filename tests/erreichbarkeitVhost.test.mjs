import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { vhostZielFuer, vhostBlock } from '../app/installer.js';

const readFileSync = fs.readFileSync;
const REPO = new URL('../', import.meta.url).pathname;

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
  assert.match(block, /location = \/notifications\/hub \{/);
  assert.match(block, /proxy_http_version 1\.1;/);
  assert.match(block, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(block, /proxy_set_header Connection "Upgrade";/);
});

test('kein "location /" - Plesk hat schon einen, nginx bricht sonst ab', () => {
  // Anlass 2026-12-14: der erste Entwurf schrieb "location /". Plesk legt in
  // der generierten Hauptdatei bereits einen an, und nginx verweigert den
  // Reload mit "duplicate location \"/\"" - alle Seiten des Servers, nicht nur
  // diese. Der Fehler zeigt sich erst beim naechsten Reload, also nachdem die
  // Installation laengst "fertig" gemeldet wurde.
  const block = vhostBlock({ port: 8222, dienst: 'vaultwarden' });
  assert.doesNotMatch(block, /^location \/ \{/m, 'location / wirft duplicate location');
  assert.match(block, /location ~ \^\/\(\?!internal-nginx-static-location\)\.\*\$/,
    'Regex-Location fehlt - die ist das Muster, das Plesk vertraegt');
});

test('der allgemeine Regex traegt WebSocket, sonst reisst er den Hub-Block mit', () => {
  // Der Hub-Block steht VOR dem allgemeinen Regex, weil nginx den ersten
  // passenden nimmt. Vertauscht man die Reihenfolge, landet der Hub im
  // allgemeinen Block und handel kein Upgrade aus - die Live-Konsole bleibt
  // stumm, ohne dass ein Fehler auftaucht.
  const block = vhostBlock({ port: 8222, dienst: 'vaultwarden' });
  const hub = block.indexOf('location = /notifications/hub');
  const allgemein = block.indexOf('location ~ ^/');
  assert.ok(hub > 0 && allgemein > 0, 'beide Bloecke muessen da sein');
  assert.ok(hub < allgemein, 'Hub-Block muss vor dem allgemeinen Regex stehen');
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

// ---------------------------------------------------------------------------
// Die Reihenfolge in richteVhostEin (2026-12-16).
//
// Plesk erzeugt die Domain-Conf aus Beilagen. vhost_nginx.conf steht NICHT
// fuer sich - sie wird eingebunden, wenn die Conf neu zusammengesetzt wird.
// Ohne httpdmng --reconfigure-domain sieht nginx beim Reload den alten Stand
// und meldet Erfolg fuer nichts. Und der Test muss VOR dem Reload liegen:
// eine kaputte Config nimmt alle Seiten des Servers mit.
// ---------------------------------------------------------------------------

test('richteVhostEin setzt die Domain-Conf neu zusammen, bevor getestet wird', () => {
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const start = quelle.indexOf('async function richteVhostEin');
  assert.ok(start > 0, 'Funktion nicht gefunden');
  const rumpf = quelle.slice(start, quelle.indexOf('\n}', quelle.indexOf('return { ok: true, datei: ziel', start)));

  // Die Bedingung muss WIRKLICH plesk-nginx pruefen. Ein blosses Vorhandensein
  // des Wortes "httpdmng" sagt nichts: schaltet man den Zweig auf "if (false)"
  // um, bleibt der Text stehen und der Test bliebe gruen - er hat es am
  // 2026-12-16 auch getan.
  assert.match(rumpf, /if \(proxyArt === 'plesk-nginx'\) \{\s*\n\s*const reconf = await runCmd\(/,
    'der httpdmng-Zweig haengt nicht an proxyArt === plesk-nginx');
  const reconf = rumpf.indexOf('httpdmng');
  const test_ = rumpf.indexOf('nginx-config');
  const reload = rumpf.indexOf('nginx_control');

  assert.ok(reconf > 0, 'httpdmng --reconfigure-domain fehlt - die Beilage kommt nie an');
  assert.ok(test_ > 0, 'Config-Test fehlt');
  assert.ok(reload > 0, 'Reload fehlt');

  assert.ok(reconf < test_, 'erst Domain-Conf bauen, dann testen - sonst prueft man die alte');
  assert.ok(test_ < reload, 'erst testen, dann reload - eine kaputte Config nimmt alle Seiten mit');
});

test('richteVhostEin nimmt bei abgelehnter Konfiguration die Datei wieder weg', () => {
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const start = quelle.indexOf('async function richteVhostEin');
  const rumpf = quelle.slice(start, start + 4200);
  // Ein abgelehnter Test darf keine halbe Aenderung stehen lassen.
  assert.match(rumpf, /if \(!test\.ok\)/, 'kein Zweig fuer abgelehnte Konfiguration');
  const zweig = rumpf.slice(rumpf.indexOf('if (!test.ok)'), rumpf.indexOf('logFn(\'Erreichbarkeit: nginx-Konfiguration'));
  assert.match(zweig, /cleanup-path/, 'abgelehnte Config bleibt liegen');
});

test('richteVhostEin entfernt die Datei auch, wenn die Domain-Conf scheitert', () => {
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const start = quelle.indexOf('async function richteVhostEin');
  const rumpf = quelle.slice(start, start + 4200);
  const zweig = rumpf.slice(rumpf.indexOf('if (!reconf.ok)'), rumpf.indexOf('logFn(`Erreichbarkeit: Domain-Konfiguration'));
  assert.ok(zweig.length > 0, 'kein Zweig fuer gescheiterte Domain-Conf');
  assert.match(zweig, /cleanup-path/, 'Datei bleibt liegen, obwohl die Domain-Conf nicht neu kam');
});

// ---------------------------------------------------------------------------
// Immich: Vhost ohne WebSocket-Block (2026-12-16)
//
// Immich laeuft auf ghcr.io und hat keinen Socket.IO-Endpunkt - am laufenden
// Container liefert /socket.io/ die normale HTML-Seite. Ein fest verdrahteter
// Hub-Block (aus Vaultwarden) waere fuer Immich eine Umleitung auf einen Pfad,
// den es dort nicht gibt.
// ---------------------------------------------------------------------------

test('WebSocket-Pfad kommt vom Aufrufer, nicht fest verdrahtet', () => {
  const block = vhostBlock({ port: 2283, dienst: 'immich', websocket: true, websocketPfad: '/api/socket' });
  assert.match(block, /location = \/api\/socket \{/);
  assert.doesNotMatch(block, /notifications\/hub/,
    'der Vaultwarden-Pfad darf bei anderem Wunsch nicht mitgeschrieben werden');
});

test('Immich-Rack wuenscht keinen WebSocket-Block', () => {
  const rack = JSON.parse(readFileSync(`${REPO}racks/immich.rack.json`, 'utf8'));
  assert.equal(rack.zugang?.websocket, false,
    'Immich hat keinen Socket.IO-Endpunkt - der Block waere eine Umleitung ins Nichts');
  assert.match(vhostBlock({ port: rack.ports.web, dienst: rack.id, websocket: rack.zugang.websocket }),
    /proxy_pass http:\/\/127\.0\.0\.1:2283;/);
});

test('vom Rack bis in den Block: websocket:false erzeugt keinen Hub-Eintrag', () => {
  // Der Aufrufer in installer.js liest rack.zugang.websocket. Diese Kette
  // (Rack -> Aufrufer -> Block) ist der Teil, der leicht ungeprueft bleibt.
  const rack = JSON.parse(readFileSync(`${REPO}racks/immich.rack.json`, 'utf8'));
  const block = vhostBlock({
    port: rack.ports.web,
    dienst: rack.id,
    websocket: rack.zugang?.websocket !== false,
    websocketPfad: rack.zugang?.websocketPfad ?? '/notifications/hub',
  });
  assert.doesNotMatch(block, /location = /, 'kein eigener location-Block fuer Immich');
  assert.match(block, /location ~ \^\/\(\?!internal-nginx-static-location\)/, 'der allgemeine Regex muss bleiben');
});

test('Vaultwarden behaelt seinen Hub-Pfad als Standard', () => {
  // Gegenprobe: die Verallgemeinerung darf den bestehenden Dienst nicht
  // verschlechtern. Ohne websocketPfad muss weiter /notifications/hub stehen.
  const rack = JSON.parse(readFileSync(`${REPO}racks/vaultwarden.rack.json`, 'utf8'));
  const block = vhostBlock({ port: 8222, dienst: 'vaultwarden', websocket: rack.zugang?.websocket !== false });
  assert.match(block, /location = \/notifications\/hub \{/);
});

// ---------------------------------------------------------------------------
// Die Nutzung, nicht nur die Funktion (2026-12-16).
//
// M2/M3 sind durchgelaufen: ich hatte den Block und das Rack geprueft, aber
// nicht die Zeile in installer.js, die beides verbindet. Mit
// "websocket: true" fest verdrahtet blieben alle Tests gruen - und Immich
// haette einen Hub-Block auf einen Pfad bekommen, den es nicht gibt.
// Genau das Muster aus AGENTS.md: die Kette ist so stark wie ihr
// ungepruefter Abschnitt.
// ---------------------------------------------------------------------------

test('der Aufrufer liest websocket und websocketPfad aus dem Rack', () => {
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const start = quelle.indexOf('vhost = await richteVhostEin({');
  assert.ok(start > 0, 'Aufruf von richteVhostEin nicht gefunden');
  const rumpf = quelle.slice(start, quelle.indexOf('});', start));

  // Die Bedingung muss am Rack haengen, nicht an einem Literal.
  assert.match(rumpf, /websocket: rack\.zugang\?\.websocket !== false/,
    'websocket wird nicht aus dem Rack gelesen (Literal statt Bedingung?)');
  assert.match(rumpf, /websocketPfad: rack\.zugang\?\.websocketPfad \?\? '\/notifications\/hub'/,
    'websocketPfad wird nicht aus dem Rack gelesen');
});

test('der Aufruf reicht beide Werte an richteVhostEin weiter', () => {
  // richteVhostEin muss sie auch ANNEHMEN - sonst ist die Zeile im Aufrufer
  // wirkungslos, und der Block faellt still auf den Standard zurueck.
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const sig = quelle.slice(quelle.indexOf('async function richteVhostEin({'));
  assert.match(sig.slice(0, 300), /websocket = true/,
    'richteVhostEin nimmt websocket nicht an');
  assert.match(sig.slice(0, 300), /websocketPfad = '\/notifications\/hub'/,
    'richteVhostEin nimmt websocketPfad nicht an');
  // und den Block damit bauen, nicht mit true.
  assert.match(sig.slice(0, 2000), /vhostBlock\(\{ port, dienst, websocket, websocketPfad \}\)/,
    'der Block wird nicht mit den durchgereichten Werten gebaut');
});
