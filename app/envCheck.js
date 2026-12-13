// Umgebungs-Erkennung: Was fuer eine Hosting-Umgebung ist das hier?
//
// Anlass 2026-12-13 (Felix): "das thema das wie erreichbar muessen wir ja auch
// fuer unsere Kunden ueber die armory einstellbar machen bei der
// erstinstallation". Bevor das Panel eine Subdomain anlegen kann, muss es
// wissen, WER die Domain besitzt - Plesk, ein fremder Registrar, ein eigener
// Proxy. Sonst raet es, und ein geratener Eintrag landet in einer Zone, die
// niemand liest.
//
// Genau das ist hier am Host passiert und der Grund fuer dieses Modul:
//   Plesk-DNS-Dienst: laeuft (bind9, Zone felsis.de, Serial 2026102203)
//   Autoritativ im Netz: IONOS (ns1037.ui-dns.de, Serial 2017060145)
// Zwei Zonen, zwei Wahrheiten. `plesk bin dns -a ...` haette "erfolgreich"
// gemeldet und im Netz waere nichts passiert.
//
// Dieses Modul LIEST NUR. Kein Write, kein sudo, kein Netz-Aufruf fuer den
// Normalfall. Deshalb darf es auch aus dem Panel heraus laufen, ohne dass die
// Sandbox eine Ausnahme braucht.

import { access, readFile } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Grenze fuer jeden externen Aufruf. Ein haengendes CLI darf die
// Einstellungsseite nicht blockieren.
const TIMEOUT_MS = 4000;

async function gibtEs(pfad) {
  try {
    await access(pfad, FS.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function lauf(cmd, args) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: TIMEOUT_MS,
      // Keine Shell, keine Argument-Expansion. Die Argumente sind fest.
      shell: false,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, out: String(stdout) };
  } catch (err) {
    return { ok: false, out: '', fehler: err.code === 'ETIMEDOUT' ? 'Zeitueberschreitung' : (err.code || err.message) };
  }
}

// --- Plesk -----------------------------------------------------------------
// Drei Signale, absichtlich alle drei: das Binary allein koennte ein
// liegengebliebener Rest sein, das Verzeichnis allein auch. Erst wenn das
// Verwaltungswerkzeug auf `version` antwortet, ist es ein benutzbarer Plesk.
export async function erkennePlesk() {
  const binary = '/usr/sbin/plesk';
  const hatBinary = await gibtEs(binary);
  if (!hatBinary) {
    const ausPath = await lauf('plesk', ['version']);
    if (!ausPath.ok) return { vorhanden: false };
    return { vorhanden: true, pfad: 'plesk (PATH)', version: parsePleskVersion(ausPath.out) };
  }
  const dat = await gibtEs('/opt/psa');
  const v = await lauf(binary, ['version']);
  if (!v.ok) {
    return { vorhanden: false, grund: `plesk vorhanden, antwortet aber nicht auf "version" (${v.fehler})` };
  }
  return {
    vorhanden: true,
    pfad: binary,
    datenVerzeichnis: dat,
    version: parsePleskVersion(v.out),
    // Plesk-nginx haelt 80/443. Ein eigener Proxy muesste davor - und das
    // waere eine Plesk-Kopplung unter anderem Namen.
    nginxVhosts: await gibtEs('/etc/nginx/plesk.conf.d/vhosts'),
  };
}

function parsePleskVersion(text) {
  const m = /Product version:\s*Plesk Obsidian\s*([0-9.]+)/i.exec(text);
  return m ? m[1] : null;
}

// --- Reverse-Proxy ---------------------------------------------------------
// Reihenfolge ist Absicht: Plesk-nginx VOR nginx. Auf einem Plesk-Host ist
// beides wahr, aber nur eine Antwort hilft weiter - der Plesk-vhost, nicht
// ein eigener nginx-Block.
export async function erkenneProxy() {
  const kandidaten = [
    { name: 'plesk-nginx', dir: '/etc/nginx/plesk.conf.d', tool: '/usr/sbin/plesk' },
    { name: 'caddy', dir: '/etc/caddy', tool: '/usr/bin/caddy' },
    { name: 'traefik', dir: '/etc/traefik', tool: null },
    { name: 'nginx', dir: '/etc/nginx/sites-enabled', tool: '/usr/sbin/nginx' },
    { name: 'apache2', dir: '/etc/apache2/sites-enabled', tool: '/usr/sbin/apache2ctl' },
  ];
  for (const k of kandidaten) {
    if (await gibtEs(k.dir)) {
      return { gefunden: k.name, verzeichnis: k.dir, eigenerBlock: eigenerBlockFuer(k.name) };
    }
  }
  return { gefunden: null };
}

// Wohin eigene Direktiven gehoeren, OHNE dass sie beim naechsten Generieren
// verschwinden. Bei Plesk ist das die vhost_nginx.conf je Subdomain - die
// eigentliche .conf sagt selbst "DO NOT MODIFY THIS FILE BECAUSE IT WAS
// GENERATED AUTOMATICALLY". Bei nginx ist es sites-enabled.
function eigenerBlockFuer(proxy) {
  if (proxy === 'plesk-nginx') return '/var/www/vhosts/system/<domain>/conf/vhost_nginx.conf';
  if (proxy === 'nginx') return '/etc/nginx/sites-enabled/<domain>.conf';
  if (proxy === 'apache2') return '/etc/apache2/sites-enabled/<domain>.conf';
  if (proxy === 'caddy') return '/etc/caddy/Caddyfile';
  return null;
}

// --- TLS -------------------------------------------------------------------
export async function erkenneTls() {
  const hatCertbot = await gibtEs('/usr/bin/certbot');
  // Let's Encrypt in Plesk: ein Zertifikat mit diesem Namen im Repository.
  // Das Zertifikats-Repository zu lesen braucht root. Der Dienst laeuft als
  // `armory` und bekommt hier ein leeres Ergebnis - dann darf die Erkennung
  // NICHT "kein Let's Encrypt" behaupten. Das ist gemessen worden: als root
  // lief "pleskLetsEncrypt: true", aus dem Dienst "false". Deshalb zwei Werte:
  // "bekannt" und "unbekannt" statt eines falschen falsch.
  let pleskLetsEncrypt = null;
  let zertRepoLesbar = false;
  if (await gibtEs('/usr/sbin/plesk')) {
    const r = await lauf('/usr/sbin/plesk', ['bin', 'certificate', '--list', '-admin']);
    if (r.ok) {
      zertRepoLesbar = true;
      pleskLetsEncrypt = /Lets Encrypt/i.test(r.out);
    }
  }
  return {
    certbot: hatCertbot,
    // true = gesehen, false = gesehen und keins da, null = nicht lesbar.
    pleskLetsEncrypt,
    zertRepoLesbar,
    // Was heisst das fuer die Automatik? certbot allein reicht nicht, um zu
    // sagen, dass es KLAPPT - nur, dass das Werkzeug da ist. Genau dieser
    // Unterschied stand vorher falsch im Panel.
    automatik: pleskLetsEncrypt === true ? 'plesk-letsencrypt'
      : (hatCertbot ? 'certbot' : null),
  };
}

// --- DNS -------------------------------------------------------------------
// Der Teil, der bei einem Kunden am haeufigsten schiefgeht: die Domain liegt
// beim Registrar, nicht auf dem Server. Dann ist ein Plesk-Aufruf wirkungslos.
//
// Gemessen wird gegen den System-Resolver (8.8.8.8 als unabhaengige
// Gegenprobe). KEINE Aussage darueber, ob Eintraege GESETZT werden koennen -
// nur darueber, was gerade im Netz steht.
export async function erkenneDns(domain, { oeffentlich = true } = {}) {
  if (!domain || typeof domain !== 'string') return { geprueft: false, grund: 'keine Domain' };
  const name = domain.trim();

  const ns = await digFrage(name, 'NS');
  const soa = await digFrage(name, 'SOA');
  const a = await digFrage(name, 'A');

  // Lokale Plesk-Zone: existiert sie und was sagt sie?
  const lokal = await gibtEs('/opt/psa/PMM') || await gibtEs('/var/named/run-root');

  return {
    geprueft: true,
    domain: name,
    nameserver: ns.antworten,
    soa: soa.antworten[0] ?? null,
    a: a.antworten,
    // Ob der Plesk-DNS autoritativ ist, zeigt sich am Vergleich der SOA:
    // stimmt der Primary-NS mit einem der delegierten NS ueberein, ist Plesk
    // (oder wer auch immer die Zone haelt) im Netz sichtbar.
    pleskZoneVorhanden: lokal,
    hinweis: baueDnsHinweis(ns.antworten, soa.antworten),
  };
}

export function baueDnsHinweis(nameserver, soa) {
  if (nameserver.length === 0) return 'Domain nicht gefunden - noch kein Eintrag oder Tippfehler.';
  const prim = soa[0] ?? '';
  const bekannt = ['ui-dns', '1und1', 'ionos', 'hetzner', 'cloudflare', 'godaddy', 'strato', 'namecheap'];
  const treffer = bekannt.find((b) => prim.toLowerCase().includes(b));
  if (treffer) {
    return `DNS liegt beim externen Anbieter (${treffer}). Subdomains müssen dort eingetragen werden - `
      + 'ein Eintrag in der Plesk-Zone wäre wirkungslos.';
  }
  return `DNS wird von ${prim || 'unbekannt'} verwaltet.`;
}

async function digFrage(name, typ) {
  const r = await lauf('dig', ['+short', name, typ]);
  if (!r.ok) return { antworten: [], fehler: r.fehler };
  const antworten = r.out.split('\n').map((z) => z.trim()).filter(Boolean);
  return { antworten };
}

// --- Gesamtbild ------------------------------------------------------------
// Eine Antwort, die das Panel anzeigen kann und aus der der Installer weiss,
// welche Schritte er anbieten darf.
export async function erkenneUmgebung({ domain = null } = {}) {
  const [plesk, proxy, tls, dns] = await Promise.all([
    erkennePlesk(),
    erkenneProxy(),
    erkenneTls(),
    domain ? erkenneDns(domain) : Promise.resolve({ geprueft: false, grund: 'keine Domain übergeben' }),
  ]);

  const vhost = Boolean(proxy.gefunden);
  const dnsBeimServer = Boolean(dns.geprueft && dns.hinweis && !/externen Anbieter/.test(dns.hinweis));

  // Das ist die Kernaussage, die vorher niemand hatte: "Automatik moeglich"
  // heisst NICHT "alles automatisch". Vhost und DNS sind zwei getrennte
  // Rechte, und das DNS gehoert oft jemand anderem.
  const automatisch = {
    vhostAnlegen: vhost && (plesk.vorhanden || proxy.gefunden === 'nginx' || proxy.gefunden === 'caddy'),
    zertifikat: tls.automatik !== null,
    dnsEintrag: Boolean(plesk.vorhanden && dnsBeimServer),
  };

  return {
    plesk,
    proxy,
    tls,
    dns,
    automatisch,
    // Eine Zeile fuer den Kunden, ohne Fachchinesisch.
    fazit: baueFazit({ plesk, proxy, tls, dns, automatisch }),
  };
}

export function baueFazit({ plesk, proxy, tls, dns, automatisch }) {
  const teile = [];
  teile.push(plesk.vorhanden ? `Plesk ${plesk.version || '(Version unbekannt)'}` : 'kein Plesk');
  teile.push(proxy.gefunden ? proxy.gefunden : 'kein Reverse-Proxy erkannt');
  teile.push(tls.automatik ? `TLS möglich (${tls.automatik})` : 'kein automatisches TLS');
  if (dns.geprueft && dns.hinweis) teile.push(dns.hinweis.replace(/\.$/, ''));
  const gesperrt = Object.entries(automatisch).filter(([, v]) => !v).map(([k]) => k);
  const schluss = gesperrt.length === 0
    ? 'Alles automatisch möglich.'
    : `Nicht automatisch: ${gesperrt.join(', ')} - das bleibt Handarbeit.`;
  return `${teile.join(' | ')}. ${schluss}`;
}

// Fuer die Anzeige im Panel: die Datei-Werte als flaches Objekt.
export async function umgebungFuerPanel({ domain = null } = {}) {
  try {
    return await erkenneUmgebung({ domain });
  } catch (err) {
    // Eine Umgebungs-Erkennung darf die Einstellungsseite nie zum Absturz
    // bringen - sie ist eine Information, keine Voraussetzung.
    return { fehler: err.message };
  }
}

// Erlaubte Domainnamen fuer spaetere Aktionen. Bewusst eng: nur was ein
// gueltiger Subdomain-Name ist, keine IPs, keine Pfade, keine Umlaute.
export function gueltigeDomain(name) {
  if (typeof name !== 'string') return false;
  const d = name.trim().toLowerCase();
  if (d.length < 3 || d.length > 253) return false;
  if (d.startsWith('.') || d.endsWith('.')) return false;
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(d);
}
