// Tests fuer die Docker-Versionspruefung (2026-11-26).
//
// Gegenstand: checkDocker(), parseImageRef(), dockerTagFamily() in
// versionCheck.js - und der Weg ueber den Dispatcher.
//
// Warum: Nextcloud stand im Sword mit installedVersion 34.0.5, waehrend
// nc-app live nextcloud:35.0.2-apache faehrt (occ status: 35.0.2). Die
// Pruefung fiel in den manual-Zweig ("keine Soll-Version eingetragen"), weil
// es fuer update.source "docker" gar keinen Zweig gab. Live gemessen am
// 2026-11-26: Docker Hub fuehrt 35.0.3-apache (24.11.), also ein echtes
// Update.
//
// Die Hub-Antwort ist eine Attrappe mit der echten Tagliste (Stand 24.11.),
// damit der Test ohne Netz laeuft und trotzdem die realen Fallen enthaelt:
//   * Alias-Tags (stable-apache, apache) ohne Version
//   * Hauptversionen 32/33/34/35 durcheinander
//   * zweistellige Patch-Nummer (35.0.10) - als String kleiner als 35.0.9
//
// Mutation, die diesen Test rot macht: Sortierung als String statt numerisch
// (dann gewinnt 35.0.9 statt 35.0.10), oder Filter auf Hauptversion entfernen.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const REPO = new URL('..', import.meta.url).pathname;
const quelle = async (pfad) => readFile(`${REPO}${pfad}`, 'utf8');

const { checkDocker, parseImageRef, dockerTagFamily, checkSwordVersion, checkGithub } = await import(`${REPO}app/versionCheck.js`);

const HUB_TAGS = {
  results: [
    'stable-apache', 'production-apache', 'apache',
    '35.0.3-apache', '35.0-apache', '35-apache',
    '34.0.6-apache', '34.0-apache', '34-apache',
    '33.0.11-apache', '33-apache',
    '32.0.15-apache', '32-apache',
    '35.0.2-apache', '34.0.5-apache', '33.0.10-apache',
    '35.0.1-apache', '34.0.4-apache', '33.0.9-apache',
    '35.0.0-apache', '34.0.3-apache', '33.0.8-apache',
  ].map((name) => ({ name })),
};

function mitDockerHub(antwort, fn) {
  const original = globalThis.fetch;
  const aufrufe = [];
  globalThis.fetch = async (url) => {
    aufrufe.push(String(url));
    return { ok: true, status: 200, json: async () => antwort };
  };
  return Promise.resolve(fn(aufrufe)).finally(() => { globalThis.fetch = original; });
}

// --- Bildname zerlegen ------------------------------------------------------

test('parseImageRef liest offizielle Images und User-Images', () => {
  // registry seit 2026-12-16 dabei: ohne die Trennung machte parseImageRef aus
  // "ghcr.io/immich-app/immich-server" den User "ghcr.io/immich-app" und fragte
  // damit Docker Hub nach einem Namen, den es dort nicht gibt.
  assert.deepEqual(parseImageRef('nextcloud:35.0.2-apache'), { user: 'library', repo: 'nextcloud', tag: '35.0.2-apache', registry: 'docker.io' });
  assert.deepEqual(parseImageRef('linuxserver/mariadb:11.8'), { user: 'linuxserver', repo: 'mariadb', tag: '11.8', registry: 'docker.io' });
  assert.deepEqual(parseImageRef('docker.io/library/redis:8-alpine'), { user: 'library', repo: 'redis', tag: '8-alpine', registry: 'docker.io' });
  assert.equal(parseImageRef(''), null);
  assert.equal(parseImageRef(null), null);
});

test('dockerTagFamily trennt Version vom Suffix und lehnt Aliase ab', () => {
  assert.deepEqual(dockerTagFamily('35.0.3-apache'), { base: '35.0.3', suffix: '-apache' });
  assert.deepEqual(dockerTagFamily('34-apache'), { base: '34', suffix: '-apache' });
  assert.deepEqual(dockerTagFamily('11.8'), { base: '11.8', suffix: '' });
  assert.equal(dockerTagFamily('stable-apache'), null);
  assert.equal(dockerTagFamily('apache'), null);
});

// --- Die Pruefung -----------------------------------------------------------

test('live-Fall: installiert 35.0.2 -> outdated auf 35.0.3-apache', async () => {
  await mitDockerHub(HUB_TAGS, async (aufrufe) => {
    const r = await checkDocker({ image: 'nextcloud:35.0.2-apache', installed: '35.0.2' });
    assert.equal(r.state, 'outdated', `state war ${r.state}: ${r.reason ?? ''}`);
    assert.equal(r.available, '35.0.3-apache');
    assert.equal(r.source, 'docker-hub');
    assert.match(aufrufe[0], /hub\.docker\.com\/v2\/repositories\/library\/nextcloud\/tags/);
  });
});

test('installiert == neuestes -> current', async () => {
  await mitDockerHub(HUB_TAGS, async () => {
    const r = await checkDocker({ image: 'nextcloud:35.0.3-apache', installed: '35.0.3' });
    assert.equal(r.state, 'current');
  });
});

test('Alias-Tag als Image (stable-apache) -> unknown mit Grund statt falscher Zahl', async () => {
  await mitDockerHub(HUB_TAGS, async () => {
    const r = await checkDocker({ image: 'nextcloud:stable-apache', installed: '35.0.2' });
    assert.equal(r.state, 'unknown');
    assert.match(r.reason, /kein Versionsstand/);
  });
});

test('keine falsche Hauptversion: 34er Image wird nicht auf 35 angeboten', async () => {
  await mitDockerHub(HUB_TAGS, async () => {
    const r = await checkDocker({ image: 'nextcloud:34.0.6-apache', installed: '34.0.6' });
    assert.equal(r.available, '34.0.6-apache');
    assert.equal(r.state, 'current');
  });
});

test('zweistellige Patch-Nummer wird numerisch sortiert, nicht alphabetisch', async () => {
  const tags = { results: ['35.0.9-apache', '35.0.10-apache', '35.0.2-apache'].map((name) => ({ name })) };
  await mitDockerHub(tags, async () => {
    const r = await checkDocker({ image: 'nextcloud:35.0.2-apache', installed: '35.0.2' });
    assert.equal(r.available, '35.0.10-apache', 'String-Sortierung wuerde 35.0.9 nehmen');
  });
});

test('anderer Suffix (fpm) wird nicht als Update fuer apache gemeldet', async () => {
  const tags = { results: ['35.0.9-fpm', '35.0.3-apache', '35.0.2-apache'].map((name) => ({ name })) };
  await mitDockerHub(tags, async () => {
    const r = await checkDocker({ image: 'nextcloud:35.0.2-apache', installed: '35.0.2' });
    assert.equal(r.available, '35.0.3-apache');
  });
});

// --- Dispatcher -------------------------------------------------------------

test('Dispatcher kennt source docker und nimmt das Image aus dem Sword', async () => {
  await mitDockerHub(HUB_TAGS, async () => {
    const r = await checkSwordVersion(
      { id: 'nextcloud', installedVersion: '35.0.2', update: { source: 'docker', image: 'nextcloud:35.0.2-apache' } },
      { rack: { source: {} } },
    );
    assert.equal(r.state, 'outdated');
    assert.equal(r.available, '35.0.3-apache');
  });
});

// --- Der Erstinstaller-Fall: source "url" + GitHub-Rack ---------------------

test('source "url" bei GitHub-Rack faellt auf GitHub zurueck, nicht auf manual', async () => {
  // Live so gefunden am 2026-11-26 (TS6-Sword vor dem Fix). Ohne diesen
  // Fallback haette ein frisch installiertes GitHub-Rack dauerhaft
  // "keine Soll-Version eingetragen" gemeldet.
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => [{ tag_name: 'v6.0.0-beta14' }],
  });
  try {
    const r = await checkSwordVersion(
      { id: 'x', installedVersion: '6.0.0-beta14', update: { source: 'url' } },
      { rack: { source: { type: 'github', url: 'https://github.com/teamspeak/teamspeak6-server' } } },
    );
    assert.equal(r.state, 'current', `state war ${r.state}: ${r.reason ?? ''}`);
    assert.equal(r.source, 'github-release');
  } finally {
    globalThis.fetch = original;
  }
});

test('source "url" ohne Rack-Quelle bleibt manual', async () => {
  const r = await checkSwordVersion(
    { id: 'y', installedVersion: '1.0.0', update: { source: 'url' } },
    { rack: {} },
  );
  assert.equal(r.state, 'unknown');
  assert.match(r.reason, /keine Soll-Version/);
});

test('der Nextcloud-Sword nennt als Quelle docker mit einem Versions-Tag', async () => {
  const sword = JSON.parse(await quelle('swords/nextcloud.sword.json'));
  assert.equal(sword.update?.source, 'docker');
  assert.match(sword.update?.image ?? '', /:\d+\.\d+\.\d+-apache$/);
});

// ---------------------------------------------------------------------------
// Immich: ghcr.io und "v"-Praefix (2026-12-16)
//
// Immich liegt nicht auf Docker Hub, sondern auf ghcr.io, und seine Tags
// heissen v3.4.2 - mit v. Beides zusammen liess die Pruefung auf "unknown"
// fallen ("Image-Tag ist kein Versionsstand (v3.4.2)"), obwohl ein Update da
// war (v3.4.3). Ein Rack, das nie "Update verfuegbar" melden kann, ist kein
// Premium-Rack.
// ---------------------------------------------------------------------------

test('dockerTagFamily erkennt Tags mit v-Praefix', () => {
  assert.deepEqual(dockerTagFamily('v3.4.2'), { base: '3.4.2', suffix: '' });
  assert.deepEqual(dockerTagFamily('v3.4.2-alpine'), { base: '3.4.2', suffix: '-alpine' });
});

test('Immich-Image auf ghcr.io wird gegen GitHub-Releases geprueft, nicht gegen Docker Hub', async () => {
  const r = await checkDocker({
    image: 'ghcr.io/immich-app/immich-server:v3.4.2',
    installed: '3.4.2',
  });
  // Darf nicht "kein Versionsstand" sein - das war der Fehler.
  assert.ok(!/kein Versionsstand/.test(r.reason ?? ''),
    'v-Praefix darf kein Ablehnungsgrund mehr sein');
  // ghcr.io kennt Docker Hub nicht: entweder github-release oder ein
  // ehrliches unknown mit anderem Grund - nie ein Hub-Abruf auf einen Namen,
  // den es dort nicht gibt.
  assert.ok(['current', 'outdated', 'unknown'].includes(r.state));
  if (r.state === 'unknown') {
    assert.match(r.reason, /ghcr|GitHub|immich/i,
      `unknown ohne brauchbaren Grund: ${r.reason}`);
  }
});

test('parseImageRef hebt ghcr.io von der Hub-Registry ab', () => {
  const ref = parseImageRef('ghcr.io/immich-app/immich-server:v3.4.2');
  assert.equal(ref.registry, 'ghcr.io');
  assert.equal(ref.user, 'immich-app');
  assert.equal(ref.repo, 'immich-server');
  assert.equal(ref.tag, 'v3.4.2');
  // Docker-Hub-Images tragen keine Registry bzw. "docker.io".
  assert.equal(parseImageRef('nextcloud:35.0.2-apache').registry, 'docker.io');
});

// ---------------------------------------------------------------------------
// Vorabversionen duerfen nicht als "Update verfuegbar" gelten (2026-12-16).
//
// Immich fuehrt v4.0.0-rc.3 als neuestes Release, waehrend v3.4.3 die stabile
// ist. Ohne Filter meldete die Pruefung die Vorabversion - und der Knopf haette
// ein Release Candidate eingespielt.
//
// TS6 ist der Gegentest: dort sind die Betas als prerelease:false markiert und
// die einzige Releaseform. Ein harter Filter wuerde TS6 auf "unknown" werfen.
// ---------------------------------------------------------------------------

test('Vorabversion wird nicht als Update gemeldet, wenn eine stabile da ist', async () => {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ([
      { tag_name: 'v4.0.0-rc.3', prerelease: true },
      { tag_name: 'v4.0.0-rc.2', prerelease: true },
      { tag_name: 'v3.4.3', prerelease: false },
    ]),
  });
  try {
    const r = await checkGithub({ repo: 'immich-app/immich', installed: '3.4.2' });
    assert.equal(r.available, 'v3.4.3', `Vorabversion gemeldet: ${r.available}`);
    assert.equal(r.state, 'outdated');
  } finally {
    delete globalThis.fetch;
  }
});

test('nur Vorabversionen vorhanden -> sie werden genommen, nicht verworfen', async () => {
  // TS6-Fall: Betas sind als prerelease:false markiert. Wenn ein Projekt aber
  // ausschliesslich prerelease:true hat, ist das trotzdem seine Version - ein
  // leeres Ergebnis waere ehrlicher Unsinn.
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ([
      { tag_name: 'v2.0.0-rc.1', prerelease: true },
    ]),
  });
  try {
    const r = await checkGithub({ repo: 'irgendwas/irgendwas', installed: '1.9.0' });
    assert.equal(r.available, 'v2.0.0-rc.1');
  } finally {
    delete globalThis.fetch;
  }
});
