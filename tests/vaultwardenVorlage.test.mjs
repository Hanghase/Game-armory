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
// Sword-Dateien in ein Wegwerf-Verzeichnis: sonst legt ein Testlauf eine
// ECHTE Instanz unter swords/ an, und der Dienst ist nach den Tests ein anderer.
process.env.ARMORY_SWORDS_DIR = path.join(wegwerfDb, 'swords');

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

// sudo-Shim: spielt den Install-Helfer, ohne echte Rechte zu brauchen.
//
// Grund: seit der Korrektur vom 2026-12-13 legt installFromCompose sein Ziel
// ueber `mkdir-tree` des Helfers an (armory darf in /opt nicht mkdir). Im Test
// kann weder armory noch root den Wegwerfordner unter /opt anlegen - der Shim
// tut genau das, was der echte Helfer taete: Verzeichnis anlegen.
function mitSudoShim(fn) {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vw-sudo-shim-'));
  const shim = path.join(shimDir, 'sudo');
  // Der Shim spielt den ECHTEN Helfer fuer die Schritte, die der Compose-Zweig
  // braucht. Er muss sie wirklich ausfuehren, nicht nur abnicken: seit
  // 2026-12-13 gehen mkdir UND das Schreiben der Dateien ueber den Helfer
  // (ProtectSystem=strict laesst den Panel-Prozess nicht nach /opt schreiben).
  fs.writeFileSync(shim, `#!/bin/bash
printf "%s\\n" "$*" >> "${shimDir}/aufrufe.log"
# letztes Argument ist immer der Pfad
for a in "$@"; do letzte="$a"; done
case "$*" in
  *mkdir-tree-rw*) mkdir -p "$letzte" && exit 0 ;;
  *mkdir-tree*)    mkdir -p "$letzte" && exit 0 ;;
  *write-file*)    # sudo -n <helfer> write-file <user> <pfad> -> Pfad ist $5
                   ziel="$5"; mkdir -p "$(dirname "$ziel")"; cat > "$ziel"; chmod 600 "$ziel"; exit 0 ;;
esac
exit 0
`, { mode: 0o755 });
  const altPath = process.env.PATH;
  process.env.PATH = shimDir + ':' + altPath;
  return (async () => {
    try { return await fn(shimDir); } finally {
      process.env.PATH = altPath;
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  })();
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
    const res = await mitSudoShim(() => installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
    }));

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
      () => mitSudoShim(() => installFromCompose({
        id: 'gibtesnicht', name: 'X', port: 8223,
        rack: { ...rackFuer(root), id: 'gibtesnicht' },
      })),
      (err) => /Vorlage templates\/gibtesnicht\//.test(err.message),
      'Meldung muss den fehlenden Vorlagenpfad nennen',
    );
  });
});

// --- 3) Die Domain kommt an, wo sie hingehoert -----------------------------

test('Domain und Modus landen in der .env, die Modus-Angabe im Log', async () => {
  await mitFetch(async (root) => {
    const zeilen = [];
    const res = await mitSudoShim(() => installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
      zugang: { modus: 'public', domain: 'vault.example.de' },
      log: (l) => zeilen.push(l),
    }));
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
    const res = await mitSudoShim(() => installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
      zugang: { modus: 'public', domain: 'vault.example.de' },
    }));
    const rechte = fs.statSync(path.join(res.workDir, '.env')).mode & 0o777;
    assert.equal(rechte, 0o600, `erwartet 600, ist ${rechte.toString(8)}`);
  });
});

test('ohne Erreichbarkeits-Wahl wird KEINE Domain erfunden', async () => {
  await mitFetch(async (root) => {
    const res = await mitSudoShim(() => installFromCompose({
      id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
    }));
    const env = await readFile(path.join(res.workDir, '.env'), 'utf8');
    // Die Vorlage hat einen Beispielwert - der muss stehen bleiben duerfen,
    // aber er darf nicht so aussehen, als haette jemand gewaehlt.
    assert.doesNotMatch(env, /vault\.example\.de/, 'kein erfundener Domain-Wert');
  });
});

// --- 4) Das Zielverzeichnis entsteht ueber den Helfer, nicht per mkdir() -----
//
// Live-Fehler 2026-12-13 (erstes echtes Vaultwarden durch Felix): der
// Compose-Zweig rief `mkdir()` als User armory auf, der in /opt nichts anlegen
// darf. Meldung: "ENOENT: mkdir '/opt/vault'" - das Gegenteil von
// "Permission denied", weil Node fehlende Rechte im parents-Zweig als ENOENT
// meldet. Und ein vorhandenes Zielverzeichnis waere still ueberschrieben
// worden.
//
// Getestet wird die FUNKTION: dass der Weg ueber den Helfer geht, ist an
// dieser Stelle keine Formsache - nur er laeuft als root und setzt den
// Eigentuemer richtig.

test('legt das Ziel NICHT selbst an, sondern ueber mkdir-tree des Helfers', async () => {
  const quelle = await readFile(path.join(REPO, 'app', 'installer.js'), 'utf8');
  const start = quelle.indexOf('export async function installFromCompose');
  assert.ok(start !== -1, 'installFromCompose nicht gefunden');
  const ende = quelle.indexOf('\nexport ', start + 10);
  const rumpf = quelle.slice(start, ende === -1 ? undefined : ende);

  // mkdir-tree-rw, nicht mkdir-tree: der einfache Aufruf scheitert an
  // ProtectSystem=strict ("Read-only file system"), weil er das Drop-in erst
  // NACH dem mkdir setzt. Die -rw-Variante legt den Ordner ausserhalb der
  // Sandbox an und setzt die Ausnahme danach.
  assert.match(rumpf, /'mkdir-tree-rw'/, 'der Compose-Zweig muss mkdir-tree-rw benutzen (sandbox-fest)');
  assert.match(rumpf, /ensureUser\(/, 'ohne Service-User kein chown durch den Helfer');
  // Kein nacktes mkdir() auf workDir mehr: das war der Fehler.
  assert.doesNotMatch(rumpf, /await mkdir\(workDir/,
    'workDir darf nicht mehr direkt per mkdir() entstehen - armory darf das nicht');
});

test('ein vorhandenes Zielverzeichnis bricht ab, bevor etwas geschrieben wird', async () => {
  await mitFetch(async (root) => {
    const ziel = path.join(root, 'vaultwarden');
    fs.mkdirSync(ziel, { recursive: true });
    fs.writeFileSync(path.join(ziel, 'wertvoll.txt'), 'nicht anfassen');

    await assert.rejects(
      () => installFromCompose({
        id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack: rackFuer(root),
        zugang: { modus: 'public', domain: 'vault.example.de' },
      }),
      /existiert bereits/,
    );
    // Die vorhandene Datei muss unberuehrt sein.
    assert.equal(fs.readFileSync(path.join(ziel, 'wertvoll.txt'), 'utf8'), 'nicht anfassen');
  });
});

// ---------------------------------------------------------------------------
// Die Dienstliste in der Sword-Datei darf nur ECHTE Dienste enthalten
//
// Live 2026-12-14: der erste Entwurf zog jede eingerueckte Zeile mit
// Doppelpunkt ein und schrieb ["vaultwarden","environment","ports"] in die
// Sword-Datei, bei Immich zusaetzlich "model-cache". Das sind YAML-Schluessel
// INNERHALB eines Dienstes. Der Docker-Helfer haette sie abgelehnt
// (pruefe_dienst), und im Panel waeren sie als Dienste erschienen.
// ---------------------------------------------------------------------------

test('Sword-Dienstliste enthaelt nur echte Dienste, keine YAML-Schluessel', async () => {
  const { installFromCompose } = await import('../app/installer.js');
  const ziel = path.join(tmpRoot, `dienste${Date.now()}`);
  const shimVerzeichnis = path.join(tmpRoot, `shim${Date.now()}`);
  fs.mkdirSync(shimVerzeichnis, { recursive: true });
  fs.writeFileSync(path.join(shimVerzeichnis, 'sudo'), '#!/bin/bash\n'
    + 'if [[ "$*" == *mkdir-tree* ]]; then for a in "$@"; do letzte="$a"; done; mkdir -p "$letzte"; exit 0; fi\n'
    + 'if [[ "$*" == *write-file* ]]; then mkdir -p "$(dirname "$5")"; cat > "$5"; exit 0; fi\n'
    + 'exit 0\n', { mode: 0o755 });
  const altPath = process.env.PATH;
  process.env.PATH = shimVerzeichnis + ':' + altPath;
  const rack = {
    kind: 'compose', id: 'vaultwarden', name: 'Vaultwarden', tier: 'premium',
    defaultRoot: ziel, source: { type: 'compose', repo: 'dani-garcia/vaultwarden', image: 'vaultwarden/server', versionPattern: '^v?[0-9]+\\.[0-9]+\\.[0-9]+$', composeQuelle: 'vorlage' },
    ports: { web: 8222 },
  };
  try {
    await installFromCompose({ id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack });
  } finally {
    process.env.PATH = altPath;
  }
  const sword = JSON.parse(fs.readFileSync(path.join(process.env.ARMORY_SWORDS_DIR, 'vaultwarden.sword.json'), 'utf8'));
  assert.deepEqual(sword.control.services, ['vaultwarden'],
    `Dienstliste enthaelt keine echten Dienste: ${JSON.stringify(sword.control.services)}`);
});

// ---------------------------------------------------------------------------
// Der Admin-Token muss beim Kunden ANKOMMEN, aber nicht im Log stehen
//
// Live 2026-12-14: der Installer erzeugte den Token, schrieb ihn in die .env
// - und zeigte ihn nirgends. /admin war damit fuer den Kunden unerreichbar,
// solange er nicht per SSH eine 600er-Datei las. Bei einem Passwort-Tresor
// ist das die Haelfte der Installation.
//
// Gleichzeitig darf er NICHT in den Logzeilen auftauchen: das Log geht nach
// journald und in die Panel-Konsole.
// ---------------------------------------------------------------------------

test('Vaultwarden-Install liefert den Admin-Token im Ergebnis und nicht im Log', async () => {
  const { installFromCompose } = await import('../app/installer.js');
  const ziel = path.join(tmpRoot, `token${Date.now()}`);
  const shimVerzeichnis = path.join(tmpRoot, `shimtok${Date.now()}`);
  fs.mkdirSync(shimVerzeichnis, { recursive: true });
  fs.writeFileSync(path.join(shimVerzeichnis, 'sudo'), '#!/bin/bash\n'
    + 'if [[ "$*" == *mkdir-tree* ]]; then for a in "$@"; do letzte="$a"; done; mkdir -p "$letzte"; exit 0; fi\n'
    + 'if [[ "$*" == *write-file* ]]; then mkdir -p "$(dirname "$5")"; cat > "$5"; exit 0; fi\n'
    + 'exit 0\n', { mode: 0o755 });
  const altPath = process.env.PATH;
  process.env.PATH = shimVerzeichnis + ':' + altPath;
  const zeilen = [];
  const rack = {
    kind: 'compose', id: 'vaultwarden', name: 'Vaultwarden', tier: 'premium',
    defaultRoot: ziel, source: { type: 'compose', repo: 'dani-garcia/vaultwarden', image: 'vaultwarden/server', versionPattern: '^v?[0-9]+\\.[0-9]+\\.[0-9]+$', composeQuelle: 'vorlage' },
    ports: { web: 8222 }, zugang: { signups: 'aus' },
  };
  let res;
  try {
    res = await installFromCompose(
      { id: 'vaultwarden', name: 'Vaultwarden', port: 8222, rack },
      { log: (z) => zeilen.push(z) },
    );
  } finally {
    process.env.PATH = altPath;
  }

  assert.ok(res.adminKey, 'kein adminKey im Ergebnis - der Kunde kommt nicht an /admin');
  assert.equal(res.adminKeyArt, 'admin_token', 'falsche Art - das UI zeigt dann den TeamSpeak-Text');

  // Der Token steht in der .env ...
  const env = fs.readFileSync(path.join(res.workDir, '.env'), 'utf8');
  assert.match(env, new RegExp(`^ADMIN_TOKEN=${res.adminKey}$`, 'm'), 'Token fehlt in der .env');

  // ... aber in KEINER Logzeile.
  const imLog = zeilen.filter((z) => String(z).includes(res.adminKey));
  assert.equal(imLog.length, 0, `Token steht im Log: ${imLog[0]}`);
});
