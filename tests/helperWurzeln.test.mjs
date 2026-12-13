// Test: der Install-Helfer darf Ziele unter /opt/<name> und /srv/<name> anlegen.
//
// Anlass 2026-12-13, live: Felix' erster Vaultwarden-Versuch scheiterte an
// "Pfad ausserhalb der erlaubten Roots (/opt/minecraft /opt/7d2d
// /opt/teamspeak6 /opt/satisfactory)". Die Liste war fuer Spiel-Server
// geschrieben - ein Compose-Stack baut sein Ziel aber als /opt/<id>.
//
// Zwei Richtungen muessen stimmen, und die zweite ist die gefaehrliche:
//   * /opt/vaultwarden muss durchgehen  (sonst kann kein Stack installiert werden)
//   * /opt selbst darf NICHT durchgehen (sonst uebernimmt ein Aufruf das
//     ganze Verzeichnis samt fremder Programme)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HELFER = path.resolve(import.meta.dirname, '..', 'tools', 'armory-install-helper');

// In einer Wegwerf-Wurzel laufen lassen, damit nichts ECHTES entsteht.
function mitAttrappe(fn) {
  // MUSS unter /tmp oder /var/tmp liegen: der Helfer prueft seinen eigenen
  // ARMORY_SYSTEMD_DIR (Wegwerf-Muster gegen echte Drop-ins). os.tmpdir() ist
  // in dieser Umgebung der Workspace - und faellt durch die Pruefung, wodurch
  // JEDER Aufruf abbricht und der Test aus dem falschen Grund gruen wird.
  const dir = fs.mkdtempSync('/tmp/helfer-wurzel-');
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Frage den Helfer, ob er einen Pfad akzeptiert - ohne ihn anzulegen.
// `mkdir-tree` legt wirklich an, deshalb wird hier ein Pfad uebergeben, dessen
// Eltern es gibt: das Ergebnis "ok" ist der Beweis, dass die Root akzeptiert
// wurde. Fuer die Ablehnungsfaelle passiert nichts, weil der Helfer vorher
// abbricht.
// Gibt zurueck, ob der PFAD-CHECK durchgelassen hat - und zwar aus dem
// richtigen Grund.
//
// WICHTIG (Fehler vom 2026-12-13, live): der erste Wurf dieses Tests rief
// mkdir-tree mit /opt/gibt-es-nicht-xyz und pruefte nur die Ausgabe. Der
// Helfer LEGT bei Erfolg an - der Test hinterliess also echte Verzeichnisse
// in /opt, darunter eins mit dem Namen "vault", das Felix' Installation
// blockierte ("Zielordner existiert bereits"). Ein Test, der beweisen soll,
// dass etwas erlaubt ist, darf das Erlaubte nicht wirklich tun.
//
// Loesung: der Helfer bekommt einen Wegwerf-Benutzer, der garantiert nicht
// existiert. Die Pruefung des PFADES laeuft VOR dem chown - kommt "invalid
// user", war der Pfad erlaubt, und es wurde nichts angelegt. Kommt der
// Pfad-Fehler, wurde abgelehnt. In keinem Fall entsteht ein Verzeichnis.
//
// Vorher stand hier `ok = !/nicht erlaubt/`, also "alles ausser DIESER Meldung
// ist Erfolg". Damit war der Test blind fuer jede andere Ablehnung: der Helfer
// brach in Wahrheit an seiner eigenen Test-Wurzel ab
// ("ARMORY_SYSTEMD_DIR muss unter /tmp liegen"), und /opt/.. galt als
// akzeptiert. Beweis dafuer, dass ein Test aus dem falschen Grund gruen sein
// kann - jetzt wird der erwartete Grund verlangt.
//
// Der Helfer endet bei gueltigem Pfad mit "chown: invalid user" (der Testuser
// existiert nicht) - das ist der Beweis, dass der PFAD akzeptiert wurde.
function wurzelAkzeptiert(pfad, dir) {
  const r = spawnSync('bash', [HELFER, 'mkdir-tree', 'gibtsnicht-user-xyz', pfad], {
    encoding: 'utf8',
    env: { ...process.env, ARMORY_SYSTEMD_DIR: dir, ARMORY_SYSTEMCTL: path.join(dir, 'sc') },
  });
  const stderr = r.stderr || '';
  // Sicherheitsnetz: sollte der Helfer den Ordner doch angelegt haben, sofort
  // weg - aber nur, wenn er LEER ist und unser Testname drinsteckt.
  for (const p of ['/opt/gibt-es-nicht-xyz', '/srv/gibt-es-nicht-xyz']) {
    try {
      if (fs.existsSync(p) && fs.readdirSync(p).length === 0) fs.rmdirSync(p);
    } catch { /* dann bleibt es liegen und faellt beim naechsten Lauf auf */ }
  }
  // Ein Abbruch aus einem ANDEREN Grund ist weder Ja noch Nein - sondern ein
  // kaputter Test. Das muss laut sein.
  const fremdGrund = /ARMORY_SYSTEMD_DIR muss/.test(stderr);
  if (fremdGrund) throw new Error(`Test-Attrappe falsch aufgesetzt: ${stderr.trim()}`);
  return {
    ok: /invalid user/.test(stderr),
    abgelehnt: /ausserhalb der erlaubten Roots|Ungueltiger Pfad|nicht erlaubt/i.test(stderr),
    stderr,
  };
}

test('der Helfer kennt /opt/<name> als Ziel (Compose-Stacks)', () => {
  mitAttrappe((dir) => {
    const r = wurzelAkzeptiert('/opt/gibt-es-nicht-xyz', dir);
    assert.ok(r.ok, `Pfad unter /opt wurde abgelehnt: ${r.stderr.trim()}`);
  });
});

test('der Helfer kennt /srv/<name> als Ziel', () => {
  mitAttrappe((dir) => {
    const r = wurzelAkzeptiert('/srv/gibt-es-nicht-xyz', dir);
    assert.ok(r.ok, `Pfad unter /srv wurde abgelehnt: ${r.stderr.trim()}`);
  });
});

test('die alten Spiel-Roots gehen weiter', () => {
  mitAttrappe((dir) => {
    for (const p of ['/opt/minecraft/xyz', '/opt/7d2d/xyz', '/opt/teamspeak6/xyz', '/opt/satisfactory/xyz']) {
      assert.ok(wurzelAkzeptiert(p, dir).ok, `${p} wurde abgelehnt`);
    }
  });
});

test('/opt SELBST wird abgelehnt - nicht das ganze Verzeichnis uebernehmen', () => {
  mitAttrappe((dir) => {
    for (const p of ['/opt', '/srv', '/opt/', '/etc', '/root', '/opt/../etc']) {
      const r = wurzelAkzeptiert(p, dir);
      assert.ok(!r.ok, `"${p}" wurde akzeptiert - das darf nicht sein (${r.stderr.trim()})`);
      assert.ok(r.abgelehnt, `"${p}" wurde aus einem unerwarteten Grund abgelehnt: ${r.stderr.trim()}`);
    }
  });
});

test('Pfade mit ".." werden abgelehnt, auch unter /opt', () => {
  mitAttrappe((dir) => {
    for (const p of ['/opt/..', '/opt/a/../../etc', '/opt/../etc/passwd']) {
      const r = wurzelAkzeptiert(p, dir);
      assert.ok(!r.ok, `"${p}" wurde akzeptiert (${r.stderr.trim()})`);
      assert.ok(r.abgelehnt, `"${p}" wurde aus einem unerwarteten Grund abgelehnt: ${r.stderr.trim()}`);
    }
  });
});

// --- useradd: ein kurzzeitiger /etc/passwd-Lock darf nicht scheitern ---------
//
// Live 2026-12-13: Felix' Vaultwarden-Installation brach ab mit
// "useradd: cannot lock /etc/passwd; try again later". Der Lock hielt nur
// Millisekunden (paralleler useradd) - "try again later" heisst: nochmal
// versuchen, nicht aufgeben. Ein ANDERER Fehler darf NICHT wiederholt werden.

test('useradd wiederholt bei /etc/passwd-Lock, statt abzubrechen', () => {
  mitAttrappe((dir) => {
    // useradd-Attrappe: sperrt beim ersten Aufruf, klappt beim zweiten.
    const echtesUseradd = '/usr/sbin/useradd';
    const attrappe = path.join(dir, 'useradd-attrappe');
    fs.writeFileSync(attrappe, `#!/bin/bash
if [[ ! -f "${dir}/gesperrt-einmal" ]]; then
  touch "${dir}/gesperrt-einmal"
  echo "useradd: cannot lock /etc/passwd; try again later." >&2
  exit 1
fi
exit 0
`, { mode: 0o755 });

    // Den Helfer mit der Attrappe laufen lassen: PATH wird vor /usr/sbin
    // gestellt und der absolute Pfad im Skript ueberschrieben.
    const quelle = fs.readFileSync(HELFER, 'utf8');
    const kopie = path.join(dir, 'helfer-kopie');
    fs.writeFileSync(kopie, quelle.replace(/(\/usr\/sbin\/useradd)/g, attrappe), { mode: 0o755 });

    const r = spawnSync('bash', [kopie, 'useradd', 'gibtsnicht-user-xyz', '/opt/gibtsnicht-xyz'], {
      encoding: 'utf8',
      env: { ...process.env, ARMORY_SYSTEMD_DIR: dir, ARMORY_SYSTEMCTL: path.join(dir, 'sc') },
    });
    assert.equal(r.status, 0, `haette nach dem Retry erfolgreich sein muessen: ${r.stderr.trim()}`);
    assert.match(r.stdout, /useradd ok/, 'Erfolgsmeldung fehlt');
    assert.ok(fs.existsSync(path.join(dir, 'gesperrt-einmal')), 'Attrappe wurde nicht zweimal gerufen');
  });
});

test('useradd wiederholt einen ANDEREN Fehler NICHT', () => {
  mitAttrappe((dir) => {
    const attrappe = path.join(dir, 'useradd-attrappe');
    const zaehler = path.join(dir, 'zaehler');
    fs.writeFileSync(attrappe, `#!/bin/bash
echo x >> "${zaehler}"
echo "useradd: user 'gibtsnicht-user-xyz' already exists" >&2
exit 9
`, { mode: 0o755 });

    const quelle = fs.readFileSync(HELFER, 'utf8');
    const kopie = path.join(dir, 'helfer-kopie');
    fs.writeFileSync(kopie, quelle.replace(/(\/usr\/sbin\/useradd)/g, attrappe), { mode: 0o755 });

    const r = spawnSync('bash', [kopie, 'useradd', 'gibtsnicht-user-xyz', '/opt/gibtsnicht-xyz'], {
      encoding: 'utf8',
      env: { ...process.env, ARMORY_SYSTEMD_DIR: dir, ARMORY_SYSTEMCTL: path.join(dir, 'sc') },
    });
    assert.notEqual(r.status, 0, 'haette scheitern muessen');
    const aufrufe = fs.readFileSync(zaehler, 'utf8').trim().split('\n').length;
    assert.equal(aufrufe, 1, `useradd wurde ${aufrufe}x gerufen - nur Lock-Fehler duerfen wiederholt werden`);
  });
});

// --- sandbox-rw: die Unit muss am NAMEN gefunden werden ---------------------
//
// Live 2026-12-13: `sandbox-rw` rief `systemctl cat /etc/systemd/system/<unit>`
// - systemctl kennt Units aber nur am Namen. Die Antwort war immer "Unit nicht
// vorhanden", das Drop-in wurde nie geschrieben, und /opt/<name> blieb fuer die
// Armory read-only. Der Fehler war alt (b07c74e), fiel aber nie auf, weil das
// einzige Drop-in (/opt/nextcloud) von Hand gesetzt worden war.
test('sandbox-rw findet die Unit ueber den Namen, nicht ueber den Pfad', () => {
  mitAttrappe((dir) => {
    // systemctl-Attrappe: nur "cat <name>" (ohne Schraegstrich) gilt als
    // vorhanden - genau wie das echte systemctl.
    const attrappe = path.join(dir, 'systemctl-attrappe');
    fs.writeFileSync(attrappe, `#!/bin/bash
if [[ "$1" == "cat" ]]; then
  [[ "$2" == */* ]] && { echo "Unit $2 not found." >&2; exit 1; }
  exit 0
fi
exit 0
`, { mode: 0o755 });

    // sandbox-rw verlangt /opt oder /srv. Das Verzeichnis wird sofort wieder
    // entfernt - es dient nur als existierender Pfad fuer den Test, das Drop-in
    // landet in der Attrappe (dir), nicht in /etc.
    const ziel = '/opt/helfer-test-sandbox-' + process.pid;
    fs.mkdirSync(ziel, { recursive: true });
    let r;
    try {
      r = spawnSync('bash', [HELFER, 'sandbox-rw', 'game-armory.service', ziel], {
        encoding: 'utf8',
        env: { ...process.env, ARMORY_SYSTEMD_DIR: dir, ARMORY_SYSTEMCTL: attrappe },
      });
    } finally {
      try { fs.rmSync(ziel, { recursive: true, force: true }); } catch { /* egal */ }
    }
    assert.equal(r.status, 0, `sandbox-rw haette durchlaufen muessen: ${r.stderr.trim()}`);
    assert.doesNotMatch(r.stderr, /Unit nicht vorhanden/, 'Unit wurde ueber den Pfad gesucht statt am Namen');
    // Das Drop-in MUSS in der Attrappe liegen, nicht in /etc/systemd/system.
    // Live 2026-12-13 hatte der Test drei echte Drop-ins geschrieben, deren
    // Verzeichnisse er danach entfernte - systemd haette beim naechsten
    // Neustart 226/NAMESPACE geworfen und das Panel waere weg gewesen.
    // Basis wie im Helfer: fuehrender "/" weg, dann "/" -> "-":
    // /opt/helfer-test-sandbox-123 -> opt-helfer-test-sandbox-123-rw.conf
    const basis = ziel.replace(/^\//, '').replace(/\//g, '-');
    const dropin = path.join(dir, 'game-armory.service.d', basis + '-rw.conf');
    assert.ok(fs.existsSync(dropin), `Drop-in fehlt in der Attrappe: ${dropin}`);
  });
});

test('sandbox-rw schreibt NIE in die echte Unit, auch wenn ARMORY_SYSTEMD_DIR gesetzt ist', () => {
  const echt = '/etc/systemd/system/game-armory.service.d';
  const vorher = fs.existsSync(echt) ? fs.readdirSync(echt).sort().join(',') : '(fehlt)';
  mitAttrappe((dir) => {
    const attrappe = path.join(dir, 'systemctl-attrappe');
    fs.writeFileSync(attrappe, '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    const ziel = '/opt/helfer-test-sandbox-' + process.pid;
    fs.mkdirSync(ziel, { recursive: true });
    try {
      spawnSync('bash', [HELFER, 'sandbox-rw', 'game-armory.service', ziel], {
        encoding: 'utf8',
        env: { ...process.env, ARMORY_SYSTEMD_DIR: dir, ARMORY_SYSTEMCTL: attrappe },
      });
    } finally {
      try { fs.rmSync(ziel, { recursive: true, force: true }); } catch { /* egal */ }
    }
  });
  const nachher = fs.existsSync(echt) ? fs.readdirSync(echt).sort().join(',') : '(fehlt)';
  assert.equal(nachher, vorher, `Test hat die ECHTE Unit angefasst: ${nachher}`);
});
