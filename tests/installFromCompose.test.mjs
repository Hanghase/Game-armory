// Test: installFromCompose legt einen Compose-Stack an - und zwar mit den
// Sicherungen, die er behauptet.
//
// Anlass 2026-12-05 (Immich): der Adapter kam neu hinzu. Getestet wird die
// FUNKTION, nicht der Quelltext: ein grep auf "DB_PASSWORD" bliebe gruen, auch
// wenn der Wert danach ueberschrieben wuerde. Nur was auf der Platte liegt,
// zaehlt.
//
// Wichtig - kein Netz im Test: `fetch` wird ersetzt. Sonst haenge der Test an
// GitHub und waere bei jedem Ausfall rot, ohne dass sich am Code etwas
// geaendert haette.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

// Wegwerf-DB VOR dem ersten Import (die Verbindung entsteht beim Import).
const wegwerfDb = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-install-'));
process.env.ARMORY_DB_PATH = path.join(wegwerfDb, 'test.db');

// Das Ziel MUSS unter /opt liegen: installFromCompose lehnt alles andere ab
// (die Grenze ist Teil des Vertrags mit dem Helfer). Ein Test in /tmp wuerde
// deshalb nicht den Adapter pruefen, sondern die Grenze - und in jedem Test
// mit derselben Meldung scheitern (live erlebt beim ersten Lauf).
const tmpRoot = fs.mkdtempSync('/opt/armory-test-compose-');
process.on('exit', () => {
  for (const d of [wegwerfDb, tmpRoot]) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* egal */ }
  }
});

const { installFromCompose, InstallerError } = await import('../app/installer.js');

const COMPOSE_GUT = `name: immich
services:
  immich-server:
    image: ghcr.io/immich-app/immich-server:v3.4.2
    ports:
      - '2283:2283'
  database:
    image: postgres
volumes:
  model-cache:
`;
const ENV_GUT = `UPLOAD_LOCATION=./library
DB_DATA_LOCATION=./postgres
IMMICH_VERSION=v3
DB_PASSWORD=postgres
DB_USERNAME=postgres
DB_DATABASE_NAME=immich
`;

// Ein fetch-Ersatz, der genau die Release-Antwort und die beiden Dateien
// liefert. `dateien` laesst einen Test einzelne Antworten verbiegen.
function fetchErsatz({ tag = 'v3.4.2', compose = COMPOSE_GUT, env = ENV_GUT, releaseStatus = 200 } = {}) {
  const aufrufe = [];
  const f = async (url) => {
    aufrufe.push(String(url));
    if (String(url).includes('/releases/latest')) {
      if (releaseStatus !== 200) return { ok: false, status: releaseStatus, text: async () => '' };
      return { ok: true, status: 200, json: async () => ({ tag_name: tag }), text: async () => '' };
    }
    if (String(url).endsWith('/docker-compose.yml')) {
      return { ok: true, status: 200, text: async () => compose };
    }
    if (String(url).endsWith('/example.env')) {
      return { ok: true, status: 200, text: async () => env };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  f.aufrufe = aufrufe;
  return f;
}

function rackFuer(root) {
  return {
    id: 'immich',
    kind: 'compose',
    defaultRoot: root,
    source: {
      type: 'compose',
      repo: 'immich-app/immich',
      composeAsset: 'docker-compose.yml',
      envAsset: 'example.env',
    },
  };
}

// Jeder Test bekommt sein eigenes Zielverzeichnis - sonst bricht der zweite
// am "existiert bereits" des ersten ab (und der Test waere gruen aus dem
// falschen Grund).
let zaehler = 0;
async function mitFetch(opts, fn) {
  const orig = globalThis.fetch;
  const ersatz = fetchErsatz(opts);
  globalThis.fetch = ersatz;
  const root = path.join(tmpRoot, `ziel${++zaehler}`);
  try {
    return await fn(root, ersatz);
  } finally {
    globalThis.fetch = orig;
  }
}

test('legt Compose-Datei, .env und Datenordner an', async () => {
  await mitFetch({}, async (root) => {
    const res = await installFromCompose({
      id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root),
    });

    assert.equal(res.workDir, path.join(root, 'immich'));
    assert.equal(res.installedVersion, 'v3.4.2', 'Version muss aus dem Release kommen');
    assert.equal(res.installedVersionSource, 'github-release');

    const work = res.workDir;
    assert.ok(fs.existsSync(path.join(work, 'docker-compose.yml')), 'docker-compose.yml fehlt');
    assert.ok(fs.existsSync(path.join(work, '.env')), '.env fehlt');
    // Die Datenordner kommen aus den ./-Pfaden der .env, nicht aus einer Liste.
    assert.ok(fs.statSync(path.join(work, 'library')).isDirectory(), 'library/ fehlt');
    assert.ok(fs.statSync(path.join(work, 'postgres')).isDirectory(), 'postgres/ fehlt');
  });
});

test('die .env bekommt ein ECHTES Zufallspasswort, nie den Platzhalter', async () => {
  await mitFetch({}, async (root) => {
    const res = await installFromCompose({
      id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root),
    });
    const env = await readFile(path.join(res.workDir, '.env'), 'utf8');
    const m = env.match(/^DB_PASSWORD=(.*)$/m);
    assert.ok(m, 'DB_PASSWORD fehlt in der .env');

    // DER Punkt: der Platzhalter der Vorlage ist "postgres". Bliebe er stehen,
    // waere jedes Immich im Netz mit dem Standardpasswort erreichbar.
    assert.notEqual(m[1], 'postgres', 'DB_PASSWORD ist noch der Platzhalter der Vorlage');
    assert.ok(m[1].length >= 24, `Passwort zu kurz: ${m[1].length} Zeichen`);
    // Nur A-Za-z0-9 - die Vorlage sagt das ausdruecklich, sonst bricht der
    // Postgres-Start an Sonderzeichen.
    assert.match(m[1], /^[A-Za-z0-9]+$/, `Passwort enthält Sonderzeichen: ${m[1]}`);

    // Versions-Pin: ohne ihn zieht der Stack beim naechsten Start ein
    // beliebiges "release" - also nicht das, was der Test eben geprueft hat.
    assert.match(env, /^IMMICH_VERSION=v3\.4\.2$/m, 'Version nicht gepinnt');
  });
});

test('die .env ist nur fuer den Eigentuemer lesbar (600)', async () => {
  await mitFetch({}, async (root) => {
    const res = await installFromCompose({
      id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root),
    });
    const modus = fs.statSync(path.join(res.workDir, '.env')).mode & 0o777;
    // 0644 hiesse: jeder Leser des Hosts sieht das DB-Passwort.
    assert.equal(modus, 0o600, `.env hat Rechte ${modus.toString(8)}, nicht 600`);
  });
});

test('ein vorhandenes Zielverzeichnis wird NICHT ueberschrieben', async () => {
  await mitFetch({}, async (root) => {
    const ziel = path.join(root, 'immich');
    fs.mkdirSync(ziel, { recursive: true });
    fs.writeFileSync(path.join(ziel, 'meine-datei.txt'), 'bitte behalten');

    await assert.rejects(
      () => installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root) }),
      (err) => err instanceof InstallerError && /existiert bereits/.test(err.message),
      'haette abbrechen muessen',
    );

    // Der eigentliche Beweis: die vorhandene Datei lebt noch.
    assert.equal(fs.readFileSync(path.join(ziel, 'meine-datei.txt'), 'utf8'), 'bitte behalten');
    // Und es wurde nichts dazugeschrieben.
    assert.equal(fs.existsSync(path.join(ziel, '.env')), false);
  });
});

test('ein Netzfehler bei der Release-Abfrage laesst kein Verzeichnis zurueck', async () => {
  await mitFetch({ releaseStatus: 503 }, async (root) => {
    await assert.rejects(
      () => installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root) }),
      /Release-Abfrage/,
    );
    // Reihenfolge-Beweis: haette der Code erst mkdir gemacht und dann geladen,
    // staende hier ein leerer Ordner - und der zweite Versuch braeche am
    // "existiert bereits" ab, ohne dass je etwas installiert wurde.
    assert.equal(fs.existsSync(path.join(root, 'immich')), false, 'leeres Zielverzeichnis geblieben');
  });
});

test('eine HTML-Fehlerseite wird nicht als Compose-Datei gespeichert', async () => {
  await mitFetch({ compose: '<!DOCTYPE html><html><body>404</body></html>' }, async (root) => {
    await assert.rejects(
      () => installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root) }),
      /services/,
    );
    assert.equal(fs.existsSync(path.join(root, 'immich')), false);
  });
});

test('ein Zielpfad ausserhalb von /opt wird abgelehnt', async () => {
  await mitFetch({}, async () => {
    await assert.rejects(
      () => installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack: rackFuer('/usr/local') }),
      /unter \/opt/,
    );
  });
});

test('ein Rack ohne kind "compose" wird abgelehnt', async () => {
  await mitFetch({}, async (root) => {
    const rack = { ...rackFuer(root), kind: 'game' };
    await assert.rejects(
      () => installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack }),
      /kind "compose"/,
    );
  });
});

test('ein unsauberes source.repo wird abgelehnt (kein Pfad-Trick)', async () => {
  await mitFetch({}, async (root) => {
    const rack = rackFuer(root);
    rack.source = { ...rack.source, repo: '../../etc/passwd' };
    await assert.rejects(
      () => installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack }),
      /ungültig/,
    );
  });
});

test('fehlt DB_PASSWORD in einer kuenftigen Vorlage, wird es ergaenzt', async () => {
  // Eine Vorlage ohne die Zeile darf NICHT dazu fuehren, dass der Stack ohne
  // Passwort startet - dann naemlich nimmt Postgres sein Standardverhalten.
  const envOhne = 'UPLOAD_LOCATION=./library\nDB_DATA_LOCATION=./postgres\nIMMICH_VERSION=v3\n';
  await mitFetch({ env: envOhne }, async (root) => {
    const res = await installFromCompose({
      id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root),
    });
    const env = await readFile(path.join(res.workDir, '.env'), 'utf8');
    assert.match(env, /^DB_PASSWORD=[A-Za-z0-9]{24,}$/m, 'DB_PASSWORD wurde nicht ergaenzt');
  });
});
