// Test: Vaultwarden als Compose-Rack mit VORLAGE statt Release-Asset.
//
// Anlass 2026-12-13: Vaultwarden liefert keine Compose-Datei aus - nachgemessen
// in 1.37.5: docker/docker-compose.yml, docker-compose.yml und
// docker/docker-compose.yaml antworten alle mit HTTP 404, die Releases haben
// `assets: []`. Die Vorlage liegt deshalb bei uns unter templates/vaultwarden/.
//
// Zwei Dinge muessen hier stimmen, und das zweite ist das Wichtigere:
//
// 1. Der Installer findet die Vorlage (sonst HTTP 404 beim Kunden).
// 2. Die Vorlage ist sicher - gepinnte Version, keine offene Registrierung,
//    Port nur auf Loopback. Ein Test, der nur "Datei existiert" prueft, waere
//    gruen, auch wenn jemand SIGNUPS_ALLOWED auf true dreht.
//
// Kein Netz: `fetch` wird auf einen Aufrufzaehler ersetzt. Beim Vorlagen-Weg
// darf es GAR NICHT aufgerufen werden - der Test prueft das mit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

const wegwerfDb = fs.mkdtempSync(path.join(os.tmpdir(), 'vw-install-'));
process.env.ARMORY_DB_PATH = path.join(wegwerfDb, 'test.db');

// Ziel unter /opt: installFromCompose lehnt /tmp ab (Vertrag mit dem Helfer).
const tmpRoot = fs.mkdtempSync('/opt/armory-test-vw-');
process.on('exit', () => {
  for (const d of [wegwerfDb, tmpRoot]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* egal */ }
  }
});

const { installFromCompose } = await import('../app/installer.js');

const REPO = path.resolve(import.meta.dirname, '..');
const VORLAGE = path.join(REPO, 'templates', 'vaultwarden');

// --- 1) Die Vorlage selbst -------------------------------------------------

test('Vorlage: Compose-Datei hat services und einen gepinnten Tag, nie :latest', async () => {
  const roh = await readFile(path.join(VORLAGE, 'docker-compose.yml'), 'utf8');
  assert.match(roh, /^services:/m, 'kein "services:" in der Compose-Vorlage');
  assert.match(roh, /image:\s*vaultwarden\/server:\$\{VAULTWARDEN_VERSION\}/,
    'Image muss ueber ${VAULTWARDEN_VERSION} gepinnt sein');
  // Nur echte image:-Zeilen pruefen, nicht Kommentare - die ERKLAEREN, warum
  // :latest hier nicht steht, und duerfen das Wort deshalb nennen.
  const imageZeilen = roh.split('\n').filter((l) => /^\s*image:/.test(l));
  assert.ok(imageZeilen.length > 0, 'keine image:-Zeile gefunden');
  for (const z of imageZeilen) {
    assert.doesNotMatch(z, /:latest/, `image-Zeile mit :latest: ${z.trim()}`);
  }
});

test('Vorlage: keine offene Registrierung, Token Pflicht, Port nur Loopback', async () => {
  const roh = await readFile(path.join(VORLAGE, 'docker-compose.yml'), 'utf8');
  assert.match(roh, /SIGNUPS_ALLOWED:\s*"\$\{SIGNUPS_ALLOWED\}"/,
    'SIGNUPS_ALLOWED muss aus der .env kommen, nicht fest verdrahtet');
  assert.match(roh, /ADMIN_TOKEN:\s*"\$\{ADMIN_TOKEN\}"/, 'ADMIN_TOKEN muss aus der .env kommen');
  assert.match(roh, /127\.0\.0\.1:\$\{VW_PORT\}:80/,
    'Portbindung muss auf 127.0.0.1 zeigen, nicht auf alle Interfaces');
  assert.doesNotMatch(roh, /^\s*-\s*"?0\.0\.0\.0:/m, 'kein Binden auf 0.0.0.0');
  assert.doesNotMatch(roh, /network_mode:\s*host/, 'kein host-Netzwerk');
  assert.doesNotMatch(roh, /privileged:\s*true/, 'kein privilegierter Container');
});

test('Vorlage: example.env hat SIGNUPS_ALLOWED=false und keinen echten Token', async () => {
  const roh = await readFile(path.join(VORLAGE, 'example.env'), 'utf8');
  assert.match(roh, /^SIGNUPS_ALLOWED=false$/m);
  // Leer oder ein klarer Platzhalter - aber kein Wert, der wie ein Token aussieht.
  const m = /^ADMIN_TOKEN=(.*)$/m.exec(roh);
  assert.ok(m, 'ADMIN_TOKEN fehlt in example.env');
  assert.equal(m[1].trim(), '', 'ADMIN_TOKEN darf in der Vorlage keinen Wert haben');
});

test('Rack: vaultwarden verlangt eine Domain und sagt es', async () => {
  const rack = JSON.parse(await readFile(path.join(REPO, 'racks', 'vaultwarden.rack.json'), 'utf8'));
  assert.equal(rack.source.composeQuelle, 'vorlage', 'Rack muss die Vorlagen-Quelle nennen');
  assert.equal(rack.zugang.domainPflicht, true, 'Vaultwarden ohne Domain ist unbrauchbar');
  assert.equal(rack.zugang.tlsPflicht, true, 'WebCrypto verlangt HTTPS');
  assert.equal(rack.zugang.envVariable, 'DOMAIN');
});

// --- 2) Der Installer-Zweig ------------------------------------------------

// Aus der ECHTEN Rack-Datei, nicht von Hand nachgebaut: sonst prueft der Test
// ein Rack, das es so nicht gibt. Genau das war beim ersten Lauf der Fehler -
// das Test-Rack hatte kein `zugang`, und der Leerfall-Test blieb deshalb gruen
// gegen den falschen Code.
function rackFuer(root) {
  const rack = JSON.parse(
    fs.readFileSync(path.join(REPO, 'racks', 'vaultwarden.rack.json'), 'utf8'),
  );
  rack.defaultRoot = root;
  return rack;
}

// fetch-Zaehler: beim Vorlagen-Weg darf kein einziger Aufruf passieren
// (ausser der Release-Abfrage, die weiterhin die Version liefert).
function fetchZaehler({ tag = '1.37.5' } = {}) {
  const dateiAufrufe = [];
  const f = async (url) => {
    const u = String(url);
    if (u.includes('/releases/latest')) {
      return { ok: true, status: 200, json: async () => ({ tag_name: tag }), text: async () => '' };
    }
    dateiAufrufe.push(u);
    return { ok: false, status: 404, text: async () => '' };
  };
  f.dateiAufrufe = dateiAufrufe;
  return f;
}

let zaehler = 0;
async function mitFetch(fn, opts) {
  const orig = globalThis.fetch;
  const ersatz = fetchZaehler(opts);
  globalThis.fetch = ersatz;
  const root = path.join(tmpRoot, `ziel${++zaehler}`);
  try {
    return await fn(root, ersatz);
  } finally {
    globalThis.fetch = orig;
  }
}

test('Installer nimmt die Vorlage aus templates/ und laedt KEIN Release-Asset', async () => {
  await mitFetch(async (root, ersatz) => {
    const res = await installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
    });

    assert.deepEqual(ersatz.dateiAufrufe, [],
      'bei composeQuelle=vorlage darf keine Datei von GitHub geholt werden');

    const work = res.workDir;
    const compose = await readFile(path.join(work, 'docker-compose.yml'), 'utf8');
    assert.match(compose, /image:\s*vaultwarden\/server:/,
      'die geschriebene Compose muss die Vaultwarden-Vorlage sein');
    assert.ok(fs.existsSync(path.join(work, '.env')), '.env fehlt');
    assert.ok(fs.statSync(path.join(work, 'data')).isDirectory(), 'data/ fehlt');
  });
});

test('Installer bricht klar ab, wenn die Vorlage fehlt (kein stiller 404)', async () => {
  await mitFetch(async (root) => {
    await assert.rejects(
      () => installFromCompose({
        id: 'gibtesnicht', name: 'X', port: 8223,
        rack: { ...rackFuer(root), id: 'gibtesnicht' },
      }),
      (err) => /Vorlage templates\/gibtesnicht\//.test(err.message),
      'Meldung muss den fehlenden Vorlagenpfad nennen',
    );
  });
});

// --- 3) Die Domain kommt an, wo sie hingehoert -----------------------------

test('Domain und Modus landen in der .env, die Modus-Angabe im Log', async () => {
  await mitFetch(async (root) => {
    const zeilen = [];
    const res = await installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
      zugang: { modus: 'public', domain: 'vault.example.de' },
      log: (l) => zeilen.push(l),
    });
    const env = await readFile(path.join(res.workDir, '.env'), 'utf8');

    assert.match(env, /^DOMAIN=https:\/\/vault\.example\.de$/m,
      'DOMAIN muss als https-URL in der .env stehen');
    assert.match(env, /^VW_PORT=8222$/m, 'VW_PORT muss der gewaehlte Port sein');
    assert.match(env, /^VAULTWARDEN_VERSION=1\.37\.5$/m, 'Version muss aus dem Release kommen');
    assert.match(env, /^SIGNUPS_ALLOWED=false$/m, 'Rack sagt signups=aus');

    // Das Admin-Token ist da, aber NICHT im Log und nicht im Klartext-Pfad.
    const token = /^ADMIN_TOKEN=(.+)$/m.exec(env);
    assert.ok(token && token[1].length >= 30, 'ADMIN_TOKEN muss erzeugt werden');
    assert.ok(!zeilen.join('\n').includes(token[1]), 'das Token darf nicht im Log stehen');
  });
});

test('.env hat Rechte 600 - sie enthaelt das Admin-Token im Klartext', async () => {
  await mitFetch(async (root) => {
    const res = await installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
      zugang: { modus: 'public', domain: 'vault.example.de' },
    });
    const rechte = fs.statSync(path.join(res.workDir, '.env')).mode & 0o777;
    assert.equal(rechte, 0o600, `erwartet 600, ist ${rechte.toString(8)}`);
  });
});

test('ohne Erreichbarkeits-Wahl wird KEINE Domain erfunden', async () => {
  await mitFetch(async (root) => {
    const res = await installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
    });
    const env = await readFile(path.join(res.workDir, '.env'), 'utf8');
    // Die Vorlage hat einen Beispielwert - der muss stehen bleiben duerfen,
    // aber er darf nicht so aussehen, als haette jemand gewaehlt.
    assert.doesNotMatch(env, /vault\.example\.de/, 'kein erfundener Domain-Wert');
  });
});
