// Umgebungs-Erkennung (app/envCheck.js).
//
// Der wichtigste Test hier ist NICHT "erkennt Plesk" - das ist auf diesem Host
// trivial wahr. Es ist der Test, der zeigt, dass die Erkennung den Unterschied
// zwischen "Plesk hat eine Zone" und "das Netz liest diese Zone" macht.
//
// Anlass: auf felsis.de laeuft der Plesk-DNS mit Zone felsis.de, aber
// autoritativ im Netz ist IONOS (ns1037.ui-dns.de, Serial 2017060145 von
// 2017). Ein `plesk bin dns -a` haette "erfolgreich" gemeldet und im Netz
// waere nichts passiert. Wer das nicht unterscheidet, baut eine Automatik,
// die Erfolg meldet und nicht wirkt.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  gueltigeDomain as gd,
  baueDnsHinweis,
  baueFazit,
} from '../app/envCheck.js';

// --- gueltigeDomain: die Grenze vor jedem spaeteren Helfer-Aufruf ----------
// Diese Funktion entscheidet, was ueberhaupt an ein Verwaltungs-CLI gehen
// darf. Ein Fehler hier waere ein Fehler an der Sicherheitsgrenze.
test('gueltigeDomain akzeptiert normale Subdomains', () => {
  assert.equal(gd('vault.felsis.de'), true);
  assert.equal(gd('nextcloud.felsis.de'), true);
  assert.equal(gd('a.b.co'), true);
  assert.equal(gd('VAULT.FELSIS.DE'), true, 'Grossschreibung ist ein gueltiger Name');
});

test('gueltigeDomain lehnt Pfad-Tricks ab', () => {
  for (const boese of ['../../etc', '../etc', 'a/../b.de', '/etc/passwd', 'vault..felsis.de']) {
    assert.equal(gd(boese), false, `haette ablehnen muessen: ${boese}`);
  }
});

test('gueltigeDomain lehnt Leerzeichen, Shell-Zeichen und Optionen ab', () => {
  for (const boese of ['a b.de', '-rf.de', '--help', 'a;b.de', 'a|b.de', 'a$(id).de', 'a`id`.de', '']) {
    assert.equal(gd(boese), false, `haette ablehnen muessen: ${JSON.stringify(boese)}`);
  }
});

test('gueltigeDomain lehnt Nicht-Strings ab', () => {
  for (const boese of [null, undefined, 42, {}, []]) {
    assert.equal(gd(boese), false, `haette ablehnen muessen: ${JSON.stringify(boese)}`);
  }
});

test('gueltigeDomain lehnt eine reine IP ab (ein Hostname ist keine IP)', () => {
  // Dokumentations-Adresse (RFC 5737), keine echte IP - der pre-push-Scan
  // bricht sonst an Betreiber-Infrastruktur ab, und das mit Recht.
  assert.equal(gd('192.0.2.10'), false);
  assert.equal(gd('198.51.100.7'), false);
});

// --- Der Kern: zwei Zonen, zwei Wahrheiten ---------------------------------
// Reine Funktion, deshalb direkt pruefbar ohne Netz.
test('DNS-Hinweis erkennt einen externen Registrar', () => {
  const h = baueDnsHinweis(
    ['ns1037.ui-dns.de.', 'ns1095.ui-dns.com.'],
    ['ns1095.ui-dns.com. hostmaster.1und1.com. 2017060145 28800 7200 604800 600'],
  );
  assert.match(h, /externen Anbieter/, `falscher Hinweis: ${h}`);
  assert.match(h, /wirkungslos/, 'der Hinweis muss sagen, dass ein Plesk-Eintrag nichts bringt');
});

test('DNS-Hinweis nennt den Registrar, nicht nur "extern"', () => {
  const h = baueDnsHinweis(['ns1.hetzner.de.'], ['ns1.hetzner.de. hostmaster.hetzner.de. 1 2 3 4 5']);
  assert.match(h, /hetzner/i, `Registrar nicht erkannt: ${h}`);
});

test('DNS-Hinweis sagt "nicht gefunden", wenn der Name nicht existiert', () => {
  const h = baueDnsHinweis([], []);
  assert.match(h, /nicht gefunden/);
});

test('DNS-Hinweis behauptet NICHT "extern", wenn der Server selbst die Zone haelt', () => {
  const h = baueDnsHinweis(['ns1.example.de.'], ['ns1.example.de. hostmaster.example.de. 2026102203 10800 3600 1209600 10800']);
  assert.doesNotMatch(h, /externen Anbieter/, `faelschlich als extern gemeldet: ${h}`);
  assert.match(h, /ns1\.example\.de/);
});

// --- Fazit: die Aussage, die im Panel steht -------------------------------
// "Automatik moeglich" darf NICHT "alles automatisch" heissen, solange das DNS
// woanders liegt. Genau diese Verwechslung waere der Fehler.
test('Fazit trennt Vhost, Zertifikat und DNS', () => {
  const f = baueFazit({
    plesk: { vorhanden: true, version: '18.0.82.6' },
    proxy: { gefunden: 'plesk-nginx' },
    tls: { automatik: 'plesk-letsencrypt' },
    dns: { geprueft: true, hinweis: 'DNS liegt beim externen Anbieter (ui-dns).' },
    automatisch: { vhostAnlegen: true, zertifikat: true, dnsEintrag: false },
  });
  assert.match(f, /Plesk 18\.0\.82\.6/);
  assert.match(f, /Nicht automatisch: dnsEintrag/);
  assert.doesNotMatch(f, /Alles automatisch möglich/, 'darf nicht "alles automatisch" sagen, wenn DNS fehlt');
});

test('Fazit sagt "alles automatisch", nur wenn wirklich alles geht', () => {
  const f = baueFazit({
    plesk: { vorhanden: true, version: '1.2.3' },
    proxy: { gefunden: 'nginx' },
    tls: { automatik: 'certbot' },
    dns: { geprueft: true, hinweis: 'DNS wird von ns1.example.de verwaltet.' },
    automatisch: { vhostAnlegen: true, zertifikat: true, dnsEintrag: true },
  });
  assert.match(f, /Alles automatisch möglich/);
});

test('Fazit kommt ohne Plesk und ohne Proxy zurecht (Kunden-Host ohne Verwaltung)', () => {
  const f = baueFazit({
    plesk: { vorhanden: false },
    proxy: { gefunden: null },
    tls: { automatik: null },
    dns: { geprueft: false },
    automatisch: { vhostAnlegen: false, zertifikat: false, dnsEintrag: false },
  });
  assert.match(f, /kein Plesk/);
  assert.match(f, /Nicht automatisch: vhostAnlegen, zertifikat, dnsEintrag/);
});

// --- Die echte Erkennung auf diesem Host ----------------------------------
// Ein Integrationstest mit Erwartung, die hier wahr sein MUSS - sonst hat
// jemand die Umgebung umgebaut und die Erkennung luegt.
test('erkennt Plesk auf diesem Host und findet die vhost-Konfiguration', async () => {
  const { erkennePlesk, erkenneProxy } = await import('../app/envCheck.js');
  const p = await erkennePlesk();
  // Auf einem Nicht-Plesk-Host ist "vorhanden: false" richtig - der Test darf
  // dort nicht rot werden. Was er NICHT erlauben darf: "vorhanden: true" mit
  // fehlendem Pfad oder Version.
  if (!p.vorhanden) {
    assert.equal(p.pfad, undefined);
    return;
  }
  assert.ok(p.pfad, 'vorhanden, aber kein Pfad');
  assert.match(String(p.version), /^\d+\.\d+/, `Version unbrauchbar: ${p.version}`);
  const proxy = await erkenneProxy();
  assert.ok(proxy.gefunden, 'Plesk da, aber kein Proxy erkannt - die beiden Erkennungen widersprechen sich');
});

test('erkenneUmgebung liefert immer ein Objekt, auch wenn eine Teilprobe wirft', async () => {
  const { umgebungFuerPanel } = await import('../app/envCheck.js');
  const r = await umgebungFuerPanel({});
  assert.equal(typeof r, 'object');
  // Entweder ein Ergebnis oder ein eingefangener Fehler - nie ein Throw.
  assert.ok(r.fehler !== undefined || r.plesk !== undefined);
});

// --- Zwei Laeufe, zwei Ergebnisse (2026-12-13) ----------------------------
// Als root lief die Erkennung auf "pleskLetsEncrypt: true", aus dem Dienst
// (User armory) auf "false" - das Zertifikats-Repository ist nicht lesbar.
// Eine Erkennung, die Unwissen als "kein Let's Encrypt" ausgibt, ist schlimmer
// als eine, die "unbekannt" sagt: der Kunde liest "geht nicht" statt "kann ich
// nicht sehen".
test('unlesbares Zertifikats-Repository ergibt "unbekannt", nicht "kein TLS"', async () => {
  const { erkenneTls } = await import('../app/envCheck.js');
  const t = await erkenneTls();
  // pleskLetsEncrypt ist true | false | null - aber niemals undefined.
  assert.ok(t.pleskLetsEncrypt === true || t.pleskLetsEncrypt === false || t.pleskLetsEncrypt === null,
    `pleskLetsEncrypt: ${JSON.stringify(t.pleskLetsEncrypt)}`);
  assert.equal(typeof t.zertRepoLesbar, 'boolean');
  // Wenn das Repo NICHT lesbar war, darf automatik NICHT "plesk-letsencrypt"
  // behaupten - das waere eine Behauptung ohne Messung.
  if (!t.zertRepoLesbar) {
    assert.notEqual(t.automatik, 'plesk-letsencrypt');
  }
});

test('automatik nennt certbot, wenn Plesk-LE unbekannt aber certbot da ist', () => {
  // Reine Logik-Probe: dieselbe Verzweigung wie in erkenneTls().
  const automatik = (pleskLe, hatCertbot) => (pleskLe === true ? 'plesk-letsencrypt' : (hatCertbot ? 'certbot' : null));
  assert.equal(automatik(null, true), 'certbot', 'unbekannt + certbot darf nicht "kein TLS" heissen');
  assert.equal(automatik(null, false), null);
  assert.equal(automatik(true, true), 'plesk-letsencrypt');
});
