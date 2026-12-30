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
import { spawnSync } from 'node:child_process';

// Wegwerf-DB VOR dem ersten Import (die Verbindung entsteht beim Import).
const wegwerfDb = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-install-'));
process.env.ARMORY_DB_PATH = path.join(wegwerfDb, 'test.db');
// Sword-Dateien in ein Wegwerf-Verzeichnis: sonst legt ein Testlauf eine
// ECHTE Instanz unter swords/ an, und der Dienst ist nach den Tests ein anderer.
process.env.ARMORY_SWORDS_DIR = path.join(wegwerfDb, 'swords');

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
  // Helfer-Shim fuer diese Suite: der ECHTE Helfer lehnt Testverzeichnisse
  // absichtlich ab ("Wegwerf-Verzeichnis wird nicht eingetragen") - eine
  // Schutzregel aus dem Vorfall, bei dem ein Testlauf dem Panel die Sandbox-
  // Ausnahme wegzog. Diese Regel bleibt; der Test spielt den Helfer deshalb
  // selbst. Getestet wird hier der AUFRUF, nicht der Helfer (den decken
  // tests/helperWurzeln.test.mjs und der Live-Lauf ab).
  const shimDir = fs.mkdtempSync('/tmp/compose-shim-');
  fs.writeFileSync(path.join(shimDir, 'sudo'), `#!/bin/bash
for a in "$@"; do letzte="$a"; done
case "$*" in
  *mkdir-tree-rw*|*mkdir-tree*) mkdir -p "$letzte" && exit 0 ;;
  *write-file*) mkdir -p "$(dirname "$5")"; cat > "$5"; chmod 600 "$5"; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  const altPath = process.env.PATH;
  process.env.PATH = shimDir + ':' + altPath;
  try {
    return await fn(root, ersatz);
  } finally {
    process.env.PATH = altPath;
    fs.rmSync(shimDir, { recursive: true, force: true });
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

// --- Sandbox-Ausnahme (2026-12-13) -----------------------------------------
//
// Anlass: ein Nextcloud-Update brach ab mit "Read-only file system" auf
// /opt/nextcloud. Ursache war nicht das Dateisystem, sondern ProtectSystem=
// strict in game-armory.service. sudo erbt die Sandbox - der Helfer ist root
// und darf trotzdem nicht schreiben.
//
// Fuer neue Compose-Stacks muss deshalb das Zielverzeichnis in die Sandbox-
// Ausnahme. Getestet wird der AUFRUF (dass der Helfer mit dem richtigen Pfad
// gerufen wird), nicht dass irgendwo der String "sandbox-rw" steht: eine
// Zeile im Kommentar bliebe gruen, ohne dass etwas passiert.
test('der Stack-Pfad wird als Sandbox-Ausnahme eingetragen', async () => {
  await mitFetch({}, async (root) => {
    const aufrufe = [];
    // runCmd ist modul-privat; beobachtet wird ueber einen PATH-Shim auf
    // `sudo`. Der Shim protokolliert die Argumente und tut so, als sei alles
    // gut - so bleibt der Test unabhaengig von der echten sudoers-Regel.
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudo-shim-'));
    const shim = path.join(shimDir, 'sudo');
    // Der Shim muss auch das ZIEL ANLEGEN, nicht nur protokollieren: seit
    // 2026-12-13 entsteht der Stack-Ordner ueber `mkdir-tree` des Helfers
    // (armory darf in /opt kein mkdir). Ohne das mkdir liefe der Test in eine
    // Meldung, die mit der Sandbox-Ausnahme nichts zu tun hat.
    fs.writeFileSync(shim, '#!/bin/bash\nprintf "%s\\n" "$*" >> "' + shimDir + '/aufrufe.log"\n'
      + 'if [[ "$*" == *mkdir-tree* ]]; then for a in "$@"; do letzte="$a"; done; mkdir -p "$letzte"; fi\n'
      + 'if [[ "$*" == *write-file* ]]; then mkdir -p "$(dirname "$5")"; cat > "$5"; chmod 600 "$5"; fi\n'
      + 'exit 0\n', { mode: 0o755 });
    const altPath = process.env.PATH;
    process.env.PATH = shimDir + ':' + altPath;
    try {
      await installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root) });
    } finally {
      process.env.PATH = altPath;
    }
    const logDatei = path.join(shimDir, 'aufrufe.log');
    assert.ok(fs.existsSync(logDatei), 'sudo wurde nie gerufen - keine Sandbox-Ausnahme');
    const zeilen = fs.readFileSync(logDatei, 'utf8').trim().split('\n');
    const erwartet = path.join(root, 'immich');
    const treffer = zeilen.find((z) => z.includes('sandbox-rw') && z.includes(erwartet));
    assert.ok(treffer, `kein sandbox-rw fuer ${erwartet}. Aufrufe:\n${zeilen.join('\n')}`);
    // Die Unit muss die Armory sein, nicht irgendeine.
    assert.match(treffer, /game-armory\.service/, `falsche Unit im Aufruf: ${treffer}`);
    fs.rmSync(shimDir, { recursive: true, force: true });
  });
});

test('ein Fehlschlag der Sandbox-Ausnahme bricht die Installation NICHT ab', async () => {
  await mitFetch({}, async (root) => {
    // Der Stack ist angelegt und startbar; nur das spaetere Update waere
    // betroffen. Ein Abbruch hier wuerde eine funktionierende Installation
    // wegwerfen - und der zweite Lauf scheiterte dann an "existiert bereits".
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sudo-shim-fail-'));
    const shim = path.join(shimDir, 'sudo');
    // mkdir-tree gelingt (sonst gaebe es keinen Stack, an dem die Sandbox-
    // Ausnahme ueberhaupt scheitern koennte); NUR die sandbox-rw-Aktion
    // scheitert. Genau das ist der Fall, den der Test meint.
    fs.writeFileSync(shim, '#!/bin/bash\n'
      + 'if [[ "$*" == *mkdir-tree* ]]; then for a in "$@"; do letzte="$a"; done; mkdir -p "$letzte"; exit 0; fi\n'
      + 'if [[ "$*" == *write-file* ]]; then mkdir -p "$(dirname "$5")"; cat > "$5"; exit 0; fi\n'
      // create (Stack starten) gehoert NICHT zu dem, was hier scheitern soll -
      // der Test meint die sandbox-rw-Ausnahme. Ohne diesen Zweig faengt der
      // breite "boese"-Zweig den Start ab und der Test misst das Falsche.
      + 'if [[ "$*" == *" create" ]]; then exit 0; fi\n'
      + 'echo "boese" >&2\nexit 1\n', { mode: 0o755 });
    const altPath = process.env.PATH;
    process.env.PATH = shimDir + ':' + altPath;
    let res;
    try {
      res = await installFromCompose({ id: 'immich', name: 'Immich', port: 2283, rack: rackFuer(root) });
    } finally {
      process.env.PATH = altPath;
    }
    assert.ok(res.workDir, 'installFromCompose haette trotzdem durchlaufen muessen');
    assert.ok(fs.existsSync(path.join(res.workDir, '.env')), '.env fehlt trotz Warnung');
    fs.rmSync(shimDir, { recursive: true, force: true });
  });
});

// Der Helfer ist ein eigener Prozess mit eigenen Regeln. Geprueft wird er
// direkt: dass `app/installer.js` ihn mit "sandbox-rw" ruft, beweist nichts
// ueber das, was er daraus macht. Dieselbe Lehre wie bei Funktion + Aufrufer.
const HELFER = path.resolve(import.meta.dirname, '../tools/armory-install-helper');

// Der Helfer wird mit einer ERSETZTEN systemd-Wurzel ausgefuehrt.
//
// Anlass 2026-12-13, live: ein frueherer Testlauf rief den Helfer mit
// /opt/armory-test-compose-XXXX/ziel1/immich. Das Drop-in landete echt in
// /etc/systemd/system/game-armory.service.d/, der Test raeumte seinen Ordner
// ab - und `systemctl restart game-armory` brach mit 226/NAMESPACE ab, weil
// ReadWritePaths ein Verzeichnis nannte, das es nicht mehr gab. Das Panel war
// fuer Minuten weg. Ein Test, der den Dienst ausschalten kann, ist kein Test.
//
// Deshalb: SYSTEMD_DIR/DAEMON_RELOAD aus der Umgebung, und die Tests richten
// ihre eigene Attrappe ein. Was echt in /etc/systemd/system passiert, prueft
// kein Test - das macht der Installer, einmal, mit Ansage.
function helferLauf(args, { dir = null } = {}) {
  const umgebung = { ...process.env };
  if (dir) {
    umgebung.ARMORY_SYSTEMD_DIR = dir;
    umgebung.ARMORY_SYSTEMCTL = path.join(dir, 'systemctl-attrappe');
    // `cat <unit>` sagt, dass die Unit existiert (nur game-armory.service),
    // `daemon-reload` ist folgenlos. Kein echter systemd-Aufruf.
    fs.writeFileSync(
      umgebung.ARMORY_SYSTEMCTL,
      '#!/bin/bash\n'
        + 'if [[ "$1" == "cat" ]]; then\n'
        + '  [[ "${2##*/}" == "game-armory.service" ]] && exit 0\n'
        + '  exit 1\n'
        + 'fi\n'
        + 'exit 0\n',
      { mode: 0o755 },
    );
  }
  return spawnSync(HELFER, args, { encoding: 'utf8', env: umgebung });
}

// Jeder dieser Tests laeuft gegen eine EIGENE Attrappe von
// /etc/systemd/system. Kein Aufruf hier darf echte Drop-ins schreiben - genau
// das hat am 2026-12-13 das Panel fuer Minuten ausgeschaltet (226/NAMESPACE).
function mitAttrappe(fn) {
  const dir = fs.mkdtempSync('/tmp/armory-systemd-attrappe-');
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Helfer lehnt Verzeichnisse ausserhalb von /opt und /srv ab', () => {
  mitAttrappe((dir) => {
    const r = helferLauf(['sandbox-rw', 'game-armory.service', '/etc'], { dir });
    assert.notEqual(r.status, 0, 'haette ablehnen muessen');
    assert.match(r.stderr, /nicht erlaubt/, `falscher Grund: ${r.stderr}`);
  });
});

test('Helfer lehnt Pfade mit ".." ab', () => {
  mitAttrappe((dir) => {
    const r = helferLauf(['sandbox-rw', 'game-armory.service', '/opt/../etc'], { dir });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Ungueltiger Pfad|nicht erlaubt/, `falscher Grund: ${r.stderr}`);
  });
});

test('Helfer lehnt einen nicht existierenden Unit-Namen ab', () => {
  mitAttrappe((dir) => {
    // Die Attrappe ist eine ANDERE Wurzel - dort gibt es die Unit nicht, und
    // genau das soll der Helfer merken. (Gegen /etc/systemd/system wuerde er
    // game-armory.service finden und weitermachen.)
    const r = helferLauf(['sandbox-rw', 'gibtsnicht.service', '/opt/game-armory'], { dir });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Unit nicht vorhanden/, `falscher Grund: ${r.stderr}`);
  });
});

test('Helfer lehnt einen Unit-Namen mit Schraegstrich ab', () => {
  mitAttrappe((dir) => {
    const r = helferLauf(['sandbox-rw', '../../etc/passwd', '/opt/game-armory'], { dir });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Ungueltiger Unit-Name/, `falscher Grund: ${r.stderr}`);
  });
});

// DER Test zum Ausfall vom 2026-12-13: ein Wegwerf-Verzeichnis (wie es die
// Testsuite selbst anlegt) darf NIE in eine echte Unit-Ausnahme wandern. Ohne
// diese Regel schrieb der Test ein Drop-in, raeumte sein Verzeichnis ab, und
// systemd verweigerte danach den Start der Armory (226/NAMESPACE).
test('Wegwerf-Verzeichnisse werden nicht als Sandbox-Ausnahme eingetragen', () => {
  mitAttrappe((dir) => {
    const ziel = fs.mkdtempSync('/opt/armory-test-compose-');
    try {
      fs.mkdirSync(path.join(ziel, 'ziel1'));
      const r = helferLauf(['sandbox-rw', 'game-armory.service', path.join(ziel, 'ziel1')], { dir });
      // Das Verzeichnis existiert (sonst kaeme "Verzeichnis fehlt"), aber der
      // Name verraet Testmaterial - also Ablehnung.
      assert.notEqual(r.status, 0, 'Wegwerf-Pfad wurde akzeptiert');
      assert.match(r.stderr, /Wegwerf-Verzeichnis/, `falscher Grund: ${r.stderr}`);
      // Und nichts geschrieben.
      const dropinDir = path.join(dir, 'game-armory.service.d');
      assert.equal(fs.existsSync(dropinDir) && fs.readdirSync(dropinDir).length > 0, false,
        'trotz Ablehnung wurde ein Drop-in geschrieben');
    } finally {
      fs.rmSync(ziel, { recursive: true, force: true });
    }
  });
});

// Gegenprobe zur Attrappe: der Helfer darf seine Schreibwurzel NICHT
// ausserhalb von /tmp oder /var/tmp legen. Sonst waere "nur fuer Tests" eine
// Behauptung ohne Deckung.
test('die systemd-Wurzel laesst sich nicht auf /etc umbiegen', () => {
  const r = spawnSync(HELFER, ['sandbox-rw', 'game-armory.service', '/opt/game-armory'], {
    encoding: 'utf8',
    env: { ...process.env, ARMORY_SYSTEMD_DIR: '/etc/systemd/system' },
  });
  assert.notEqual(r.status, 0, 'Umbiegen auf /etc wurde akzeptiert');
  assert.match(r.stderr, /muss unter \/tmp oder \/var\/tmp liegen/, `falscher Grund: ${r.stderr}`);
});

// ---------------------------------------------------------------------------
// Datenordner entstehen ueber den Helfer, nicht per mkdir()
//
// Live 2026-12-14 (Felix' Vaultwarden, sechster Versuch):
//   ENOENT: no such file or directory, mkdir '/opt/vault/data'
//
// Dieselbe Ursache wie beim Zielordner selbst am 2026-12-13: die Armory
// laeuft als User armory und darf in /opt nichts anlegen. "ENOENT" ist hier
// EACCES in Verkleidung - mkdir(recursive) meldet den fehlenden Elternpfad,
// nicht das fehlende Recht.
//
// Der Ordner muss ausserdem dem Service-User gehoeren: legt docker ihn an,
// gehoert er root und der Stack schreibt spaeter mit falschem Besitzer.
// ---------------------------------------------------------------------------

test('Datenordner aus der Compose werden ueber mkdir-tree angelegt', () => {
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const start = quelle.indexOf('export async function installFromCompose');
  assert.ok(start !== -1, 'installFromCompose nicht gefunden');
  const rest = quelle.slice(start);
  const ende = rest.indexOf('\nexport ', 10);
  const rumpf = ende === -1 ? rest : rest.slice(0, ende);

  // Der mkdir()-Aufruf in den Spielordner darf nicht mehr vorkommen.
  assert.ok(!/await\s+mkdir\(\s*join\(workDir/.test(rumpf),
    'installFromCompose ruft mkdir() in den Spielordner - als User armory scheitert das mit ENOENT');
  // Stattdessen mkdir-tree, mit dem Service-User als Besitzer.
  assert.match(rumpf, /INSTALL_HELPER,\s*'mkdir-tree',\s*serviceUser/,
    'Datenordner wird nicht ueber mkdir-tree mit dem Service-User angelegt');
});

// ---------------------------------------------------------------------------
// Nach der Installation muss der Stack LAUFEN und im Panel auftauchen
//
// Live 2026-12-14 (Felix' Vaultwarden): die Installation meldete "abgeschlossen",
// der Ordner lag da - aber im Panel erschien nichts und kein Container lief.
//
// Zwei fehlende Stuecke, unabhaengig voneinander:
//   a) keine Sword-Datei -> das Panel kennt den Stack nicht
//   b) kein `compose up` -> die Dateien liegen da, der Dienst laeuft nicht
// ---------------------------------------------------------------------------

test('installFromCompose schreibt eine Sword-Datei', () => {
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const start = quelle.indexOf('export async function installFromCompose');
  const rest = quelle.slice(start);
  const ende = rest.indexOf('\nexport ', 10);
  const rumpf = ende === -1 ? rest : rest.slice(0, ende);

  assert.match(rumpf, /swordPath\s*=\s*join\(SWORDS_DIR/,
    'installFromCompose schreibt keine Sword-Datei - die Instanz erscheint dann nicht im Panel');
  assert.match(rumpf, /await\s+writeFile\(swordPath/,
    'Sword-Pfad berechnet, aber nicht geschrieben');
});

test('installFromCompose startet den Stack ueber den Docker-Helfer', () => {
  const quelle = fs.readFileSync(new URL('../app/installer.js', import.meta.url), 'utf8');
  const start = quelle.indexOf('export async function installFromCompose');
  const rest = quelle.slice(start);
  const ende = rest.indexOf('\nexport ', 10);
  const rumpf = ende === -1 ? rest : rest.slice(0, ende);

  assert.match(rumpf, /DOCKER_CTL,\s*v\.id,\s*'create'/,
    'der Stack wird nach dem Anlegen nicht gestartet - "angelegt" ist nicht "laeuft"');
});

test('armory-docker-ctl kennt create und nur erlaubte Stacks', () => {
  const helfer = fs.readFileSync(new URL('../tools/armory-docker-ctl', import.meta.url), 'utf8');
  // create muss in der Aktionsliste stehen, sonst exit 2.
  assert.match(helfer, /ALLOWED_ACTIONS="[^"]*\bcreate\b/,
    'create fehlt in ALLOWED_ACTIONS');
  // und der Zweig muss up -d aufrufen, nicht start (start greift nur auf
  // bereits existierende Container).
  assert.match(helfer, /compose up -d --no-color/,
    'create-Zweig ruft kein "compose up -d"');
  // vaultwarden muss in der Stack-Tabelle stehen, sonst exit 9.
  //
  // 2026-12-30: Hier stand "/^vault\|/m" - der Test zementierte den Fehler.
  // Das Panel leitet den Stacknamen ueber stackNameAusControl ab und schickt
  // seit heute "vaultwarden"; der Helfer kannte aber nur "vault". Starten
  // endete in "Stack nicht erlaubt". Der Test war gruen, weil der Fehler
  // in ihm selbst stand - er pruefte die Tabelle gegen den falschen Sollwert.
  assert.match(helfer, /^vaultwarden\|/m, 'Stack vaultwarden fehlt in der Tabelle');
});
