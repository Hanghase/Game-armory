// Test: das Rack-Feld `zugang` (1.8.0, Erreichbarkeit bei der Erstinstallation).
//
// Anlass: Felix' Frage, ob man die Erreichbarkeit beim Anlegen in der Armory
// einstellen kann. Vaultwarden braucht HTTPS und dafuer eine Domain - das
// muss das RACK sagen, nicht der Kunde im Gespraech.
//
// Der Validator ist hier die relevante Stelle: ein Rack mit widerspruechlicher
// Erreichbarkeit soll gar nicht erst gespeichert werden. Deshalb je Regel ein
// Negativfall - und ein Positivfall, damit nicht alles abgelehnt wird.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRackDraft } from '../app/racks.js';

function rack(zugang) {
  const r = {
    id: 'testrack',
    name: 'Testrack',
    description: 'x',
    icon: 'service',
    tier: 'premium',
    licenseRequired: false,
    kind: 'compose',
    installMethod: 'compose',
    defaultRoot: '/opt',
    source: { type: 'compose', repo: 'owner/repo', composeQuelle: 'vorlage' },
  };
  if (zugang !== undefined) r.zugang = zugang;
  return r;
}

const lehnt = (zugang, muster) => assert.throws(
  () => validateRackDraft(rack(zugang), 'testrack.rack.json'),
  (err) => muster.test(err.message),
  `erwartet: ${muster} - wurde aber akzeptiert`,
);

test('zugang ist optional - ein Rack ohne Erreichbarkeits-Angabe bleibt gueltig', () => {
  assert.doesNotThrow(() => validateRackDraft(rack(undefined), 'r.json'));
});

test('vollstaendiges zugang wird akzeptiert', () => {
  assert.doesNotThrow(() => validateRackDraft(rack({
    domainPflicht: true,
    tlsPflicht: true,
    proxyPflicht: true,
    signups: 'aus',
    erlaubteModi: ['public', 'intern'],
    standardModus: 'public',
    envVariable: 'DOMAIN',
  }), 'r.json'));
});

test('domainPflicht ist Pflicht und muss boolean sein', () => {
  lehnt({}, /domainPflicht muss boolean/);
  lehnt({ domainPflicht: 'ja' }, /domainPflicht muss boolean/);
});

test('unbekanntes Feld in zugang wird abgelehnt (Tippfehler statt still ignorieren)', () => {
  lehnt({ domainPflicht: true, tlsPflicht: true, signup: 'aus' }, /zugang\.signup ist unbekannt/);
});

test('domainPflicht true + tlsPflicht false ist widerspruechlich', () => {
  lehnt({ domainPflicht: true, tlsPflicht: false }, /ergibt keinen Sinn/);
});

test('tlsPflicht ohne domainPflicht wird abgelehnt (ohne Domain kein Zertifikat)', () => {
  lehnt({ domainPflicht: false, tlsPflicht: true }, /tlsPflicht verlangt domainPflicht/);
});

test('standardModus muss in erlaubteModi stehen', () => {
  lehnt({ domainPflicht: true, tlsPflicht: true, erlaubteModi: ['public'], standardModus: 'intern' },
    /steht nicht in erlaubteModi/);
});

test('erlaubteModi darf nicht leer sein und nur bekannte Modi nennen', () => {
  lehnt({ domainPflicht: true, tlsPflicht: true, erlaubteModi: [] }, /nicht-leere Liste/);
  lehnt({ domainPflicht: true, tlsPflicht: true, erlaubteModi: ['oeffentlich'] }, /enthält Unbekanntes/);
});

test('signups kennt nur offen, nur-einladung und aus', () => {
  lehnt({ domainPflicht: true, tlsPflicht: true, signups: 'jeder' }, /signups ungültig/);
});

test('envVariable muss ein Variablenname sein', () => {
  lehnt({ domainPflicht: true, tlsPflicht: true, envVariable: 'do-main' }, /envVariable muss ein Variablenname/);
  lehnt({ domainPflicht: true, tlsPflicht: true, envVariable: '1DOMAIN' }, /envVariable muss ein Variablenname/);
});

test('composeQuelle kennt nur release und vorlage - kein stiller Rueckfall', () => {
  const r = rack({ domainPflicht: true, tlsPflicht: true });
  r.source.composeQuelle = 'vorlge';
  assert.throws(() => validateRackDraft(r, 'r.json'), /composeQuelle muss 'release' oder 'vorlage'/);
});
