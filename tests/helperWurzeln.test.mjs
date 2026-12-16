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

// --- useradd: laeuft im Scope, nicht im Sandbox-Namespace -------------------
//
// Live 2026-12-14 (Felix' Vaultwarden, vierter Versuch): dreimal hintereinander
// "useradd: cannot lock /etc/passwd; try again later".
//
// Die Meldung fuehrt in die Irre. Es ist KEIN Wettlauf um eine Lock-Datei -
// nachgemessen:
//
//   sudo nsenter -t <panel-pid> -m -- touch /etc/.probe
//   touch: cannot touch '/etc/.probe': Read-only file system
//
// ProtectSystem=strict macht /etc im Namespace des Panels read-only. useradd
// kann /etc/passwd nicht oeffnen und meldet jeden Fehler beim Sperren als
// "cannot lock". Von aussen lief derselbe Aufruf achtmal hintereinander durch.
//
// Deshalb gab es am 2026-12-13 eine falsche Lehre (Wiederholung mit sleep 1).
// Sie konnte nie helfen: der Zustand aendert sich nicht durch Warten. Diese
// Tests ersetzen jene beiden und pruefen jetzt das, was den Fehler wirklich
// verhindert.

test('useradd laeuft ueber ausserhalb_sandbox (sonst ist /etc read-only)', () => {
  const quelle = fs.readFileSync(HELFER, 'utf8');
  const start = quelle.indexOf('  useradd)');
  assert.ok(start > 0, 'useradd-Zweig nicht gefunden');
  // Bis zum naechsten Schritt am Zeilenanfang.
  const rest = quelle.slice(start);
  const naechster = rest.slice(1).search(/\n  [a-z-]+\)/);
  const zweig = naechster === -1 ? rest : rest.slice(0, naechster + 1);

  assert.match(zweig, /ausserhalb_sandbox\s+useradd/,
    'useradd laeuft nicht im Scope - im Panel-Namespace ist /etc/passwd read-only');
  // Der rohe Aufruf darf NICHT mehr danebenstehen: er waere der kaputte Weg.
  assert.ok(!/^\s*if ausgabe=\$\(\/usr\/sbin\/useradd/m.test(zweig),
    'useradd wird noch direkt (ohne Scope) aufgerufen');
});

test('useradd glaubt dem Scope nicht, sondern prueft den Benutzer', () => {
  const quelle = fs.readFileSync(HELFER, 'utf8');
  const start = quelle.indexOf('  useradd)');
  const rest = quelle.slice(start);
  // NICHT am ersten ";;" abschneiden: der Zweig enthaelt ein inneres
  // `case "$2"`, dessen ";;" nach 259 Zeichen kommt. Bis zum naechsten
  // Schritt am Zeilenanfang schneiden.
  const naechster = rest.slice(1).search(/\n  [a-z-]+\)/);
  const zweig = naechster === -1 ? rest : rest.slice(0, naechster + 1);

  // Der Scope meldet Erfolg auch dann, wenn useradd still scheiterte.
  const nachAufruf = zweig.slice(zweig.indexOf('ausserhalb_sandbox'));
  assert.match(nachAufruf, /if id "\$id"/,
    'nach dem Scope wird nicht geprueft, ob der Benutzer wirklich existiert');
});

test('useradd wiederholt KEINEN Lock-Fehler mehr mit Warten', () => {
  const quelle = fs.readFileSync(HELFER, 'utf8');
  const start = quelle.indexOf('  useradd)');
  const rest = quelle.slice(start);
  const naechster = rest.slice(1).search(/\n  [a-z-]+\)/);
  const zweig = naechster === -1 ? rest : rest.slice(0, naechster + 1);

  // Die alte Lehre: drei Versuche mit sleep 1. Sie half nicht, weil der
  // Zustand (read-only /etc) sich durch Warten nicht aendert.
  //
  // Kommentare vorher entfernen: der Zweig ERKLAERT die alte Lehre, und ein
  // Test, der auf Erklaerungstext anschlaegt, wuerde das Falsche fangen.
  const code = zweig.split('\n').filter((z) => !/^\s*#/.test(z)).join('\n');
  assert.ok(!/sleep\s+1/.test(code), 'useradd wartet noch auf einen Lock, der keiner ist');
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

// --- sandbox-rw: das Drop-in entsteht im Scope, nicht im Namespace ----------
//
// Live 2026-12-14 (Felix' Vaultwarden, fuenfter Versuch):
//   Zielordner /opt/vault konnte nicht angelegt werden:
//   /usr/local/bin/armory-install-helper: line 906:
//   /etc/systemd/system/game-armory.service.d/opt-vault-rw.conf:
//   Read-only file system
//
// Derselbe Grund wie bei useradd: ProtectSystem=strict macht /etc im
// Namespace des Panels read-only. `mkdir -p` auf ein vorhandenes Verzeichnis
// gelingt dort noch, das Schreiben der Datei nicht.
//
// Eine Ebene hoeher als der useradd-Fall (dort /etc/passwd, hier /etc/systemd).
// Der Fehler wandert weiter, solange "nach /etc schreiben" nicht im Scope
// passiert - deshalb prueft dieser Test ALLE schreibenden Aufrufe im Zweig.

test('sandbox-rw schreibt das Drop-in ueber ausserhalb_sandbox', () => {
  const quelle = fs.readFileSync(HELFER, 'utf8');
  const start = quelle.indexOf('  sandbox-rw)');
  assert.ok(start > 0, 'sandbox-rw-Zweig nicht gefunden');
  const rest = quelle.slice(start);
  const naechster = rest.slice(1).search(/\n  [a-z-]+\)/);
  const zweig = naechster === -1 ? rest : rest.slice(0, naechster + 1);

  // Der rohe Schreibvorgang darf nicht mehr vorkommen.
  const code = zweig.split('\n').filter((z) => !/^\s*#/.test(z)).join('\n');
  assert.ok(!/>\s*"\$dropin"\s*$/m.test(code),
    'sandbox-rw schreibt noch direkt nach $dropin - im Panel-Namespace ist /etc read-only');
  // Und er muss durch den Scope.
  assert.match(code, /ausserhalb_sandbox\s+sandbox-write/,
    'sandbox-rw schreibt das Drop-in nicht im Scope');
});

test('sandbox-rw legt auch das Drop-in-Verzeichnis im Scope an', () => {
  const quelle = fs.readFileSync(HELFER, 'utf8');
  const start = quelle.indexOf('  sandbox-rw)');
  const rest = quelle.slice(start);
  const naechster = rest.slice(1).search(/\n  [a-z-]+\)/);
  const zweig = naechster === -1 ? rest : rest.slice(0, naechster + 1);
  const code = zweig.split('\n').filter((z) => !/^\s*#/.test(z)).join('\n');

  assert.match(code, /ausserhalb_sandbox\s+sandbox-mkdir/,
    'mkdir fuer das Drop-in-Verzeichnis laeuft nicht im Scope');
});

test('sandbox-rw entfernt das Drop-in im Scope', () => {
  const quelle = fs.readFileSync(HELFER, 'utf8');
  const start = quelle.indexOf('  sandbox-rw)');
  const rest = quelle.slice(start);
  const naechster = rest.slice(1).search(/\n  [a-z-]+\)/);
  const zweig = naechster === -1 ? rest : rest.slice(0, naechster + 1);
  const code = zweig.split('\n').filter((z) => !/^\s*#/.test(z)).join('\n');

  // Wortgrenze: "sandbox-rmdir" (das Verzeichnis-Aufraeumen) enthaelt
  // "sandbox-rm" als Teilstring und wuerde den Test sonst gruen faerben,
  // auch wenn der Datei-rm laengst ohne Scope laeuft.
  assert.match(code, /ausserhalb_sandbox\s+sandbox-rm\s/,
    'rm fuer das Drop-in laeuft nicht im Scope');
});

// ---------------------------------------------------------------------------
// Erreichbarkeit bei der Erstinstallation (2026-12-14)
//
// Der Helfer schreibt die Datei, die Plesk je Domain EINBINDET. Live kam
// "Pfad nicht erlaubt" - waehrend der Tresor auf 127.0.0.1:8222 lief und die
// Domain weiter die Standardseite zeigte.
//
// Die Freigabe ist bewusst eng: genau diese EINE Datei im conf-Verzeichnis.
// Und die Gegenrichtung zaehlt genauso - die generierte nginx.conf darf von
// hier aus NIEMALS geschrieben werden.
//
// Geprueft ueber mkdir-tree, wie die bestehenden Faelle: die Pfadpruefung
// laeuft VOR dem chown, "invalid user" beweist also, dass der Pfad durchging,
// ohne dass etwas angelegt wird. write-file selbst wird hier nicht gerufen -
// es wuerde wirklich schreiben.
// ---------------------------------------------------------------------------

test('der Helfer kennt die eingebundene Vhost-Datei (Plesk)', () => {
  mitAttrappe((dir) => {
    const r = wurzelAkzeptiert('/var/www/vhosts/system/gibt-es-nicht-xyz/conf/vhost_nginx.conf', dir);
    // mkdir-tree legt Verzeichnisse an; fuer eine Datei ist der Pfad zwar
    // erlaubt, aber mkdir scheitert. Entscheidend ist: NICHT "nicht erlaubt".
    assert.ok(!r.abgelehnt, `Pfad wurde abgelehnt: ${r.stderr.trim()}`);
  });
});

test('der Helfer sperrt die generierte nginx.conf daneben', () => {
  mitAttrappe((dir) => {
    const r = wurzelAkzeptiert('/var/www/vhosts/system/gibt-es-nicht-xyz/conf/nginx.conf', dir);
    assert.ok(r.abgelehnt, 'die generierte Datei ist von hier aus schreibbar - das darf nicht sein');
  });
});

test('der Helfer sperrt Nachbarn im conf-Verzeichnis', () => {
  mitAttrappe((dir) => {
    for (const p of [
      '/var/www/vhosts/system/gibt-es-nicht-xyz/conf',
      '/var/www/vhosts/system/gibt-es-nicht-xyz/conf/httpd.conf',
      '/var/www/vhosts/system/gibt-es-nicht-xyz/vhost_nginx.conf',
      '/var/www/vhosts/system/gibt-es-nicht-xyz/conf/tief/vhost_nginx.conf',
      '/var/www/vhosts/system/conf/vhost_nginx.conf',
      '/var/www/vhosts/system/gibt-es-nicht-xyz/conf/../conf/vhost_nginx.conf',
    ]) {
      const r = wurzelAkzeptiert(p, dir);
      assert.ok(r.abgelehnt, `Pfad haette gesperrt sein muessen: ${p}`);
    }
  });
});
