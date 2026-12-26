// Game-Armory - Panel-Frontend
// Ausgelagert aus app.html (2026-10-23), damit die CSP script-src 'self'
// ohne 'unsafe-inline' auskommt. Inhalt 1:1 uebernommen.
//
// Klassisches Skript. Der QR-Generator wird erst im Klick-Handler dynamisch
// nachgeladen (import()) - Grund und Zusammenhang stehen in public/login.js:
// als Modul blieb die Login-Seite stehen.

    const RANGEN = { strangerdanger: 'Stranger Danger', friend: 'Freund', moderator: 'Moderator', admin: 'Admin', superuser: 'Superuser' };
    const RANG_LEVEL = { strangerdanger: 0, friend: 1, moderator: 2, admin: 3, superuser: 4 };
    const MAX_BUFFER = 20000;      // Zeichen-Puffer im Konsolenfenster (ältestes fliegt raus)
    const MAX_LINES = 800;         // harte Obergrenze Zeilen
    let me = null, ws = null;
    let logLines = [];
    let lastLogAt = null;
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));

    async function api(path, opts = {}) {
      const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
      let data = {};
      try { data = await r.json(); } catch {}
      return { status: r.status, data };
    }

    // Versions-Gegenprobe (2026-10-18): Die Karte zeigt gruen nur mit Beleg.
    // versionState kommt vom Server (current | outdated | unknown).
    function versionHint(sword) {
      if (sword.versionState === 'outdated' && sword.availableVersion) {
        return ` <span class="v-hint">→ v${esc(sword.availableVersion)}</span>`;
      }
      return '';
    }
    function versionTooltip(sword) {
      const parts = [`Installiert: ${sword.installedVersion ?? 'unbekannt'}`];
      if (sword.installedVersionSource) parts.push(`Quelle: ${sword.installedVersionSource}`);
      if (sword.availableVersion) parts.push(`Verfügbar: ${sword.availableVersion}`);
      if (sword.versionState === 'current') parts.push('Status: aktuell');
      else if (sword.versionState === 'outdated') parts.push('Status: Update verfügbar');
      else if (sword.versionState === 'unknown') parts.push('Status: unbekannt');
      if (sword.versionCheckReason) parts.push(sword.versionCheckReason);
      if (sword.versionCheckedAt) {
        parts.push(`Geprüft: ${new Date(sword.versionCheckedAt).toLocaleString('de-DE')}`);
      }
      return parts.join(' · ');
    }
    // --- Passwort-Richtlinie live anzeigen (2026-10-22) -------------------
    // Spiegel der Server-Regeln aus app/auth.js (validatePassword). Wird beim
    // Tippen ausgewertet, damit man sieht WAS noch fehlt statt es erst beim
    // Absenden zu erfahren. Der Server prueft weiterhin selbst - das hier ist
    // reine Anzeige, keine Sicherheitsgrenze.
    const PW_COMMON = new Set([
      '12345678', '123456789', '1234567890', '12345678910',
      'password', 'password1', 'password12', 'password123', 'passwort',
      'passwort1', 'passwort12', 'passwort123', 'qwertzuiop', 'qwertyuiop',
      'qwertz1234', 'qwerty1234', 'abcdefghij', 'abcd123456',
      'iloveyou1', 'welcome123', 'admin12345', 'administrator',
      'letmein123', 'football12', 'baseball12', 'sonnenschein',
      'schalke04', 'dortmund09', 'hallo12345', 'test123456',
    ]);

    function pwRuleState(pw, username) {
      const v = String(pw ?? '');
      const groups = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/]
        .filter((re) => re.test(v)).length;
      const name = String(username ?? '').trim().toLowerCase();
      return {
        len:    v.length >= 10,
        groups: groups >= 3,
        common: v.toLowerCase() !== '' && !PW_COMMON.has(v.toLowerCase()),
        name:   !(name.length >= 3 && v.toLowerCase().includes(name)),
      };
    }

    // Faerbt die <li data-rule="..."> in der Regel-Box und liefert zurueck,
    // ob alle Kriterien erfuellt sind.
    function renderPwRules(boxId, pw, username) {
      const box = document.getElementById(boxId);
      if (!box) return true;
      const st = pwRuleState(pw, username);
      box.querySelectorAll('li[data-rule]').forEach((li) => {
        const ok = st[li.dataset.rule];
        li.classList.toggle('ok', Boolean(ok));
        li.classList.toggle('bad', !ok);
      });
      return Object.values(st).every(Boolean);
    }

    // Haengt das Live-Feedback an ein Passwortfeld. userFn liefert den
    // Benutzernamen fuer die "nicht der Benutzername"-Regel (oder '').
    function bindPwRules(inputId, boxId, userFn) {
      const inp = document.getElementById(inputId);
      const box = document.getElementById(boxId);
      if (!inp || !box) return;

      // Die Regeln stehen eingeklappt da und klappen beim ersten Zeichen auf.
      // Bleiben offen, solange etwas im Feld steht - auch nach dem Verlassen
      // des Feldes, damit man nachlesen kann, woran es haengt.
      const sync = () => box.classList.toggle('open', inp.value.length > 0);

      const update = () => {
        sync();
        renderPwRules(boxId, inp.value, userFn());
      };
      inp.addEventListener('input', update);
      inp.addEventListener('focus', sync);
      inp.addEventListener('blur', update);
      update();
    }

    function toast(t) {
      const el = document.getElementById('toast');
      el.textContent = t; el.style.display = 'block';
      setTimeout(() => el.style.display = 'none', 2600);
    }
    // Beschriftung, waehrend eine Steuer-Aktion laeuft.
    //
    // Warum ueberhaupt: am 2026-11-07 vergingen beim Stop von Nextcloud rund
    // 3 Sekunden, in denen der Knopf nur deaktiviert war - die Seite sah aus
    // wie vorher, der Klick schien nicht angekommen zu sein. Jetzt steht am
    // Knopf, was gerade passiert.
    //
    // "Wird gestoppt" und nicht "Stoppe..." - der Vorgang laeuft schon, wenn
    // der Text erscheint.
    function steuerText(action) {
      if (action === 'stop') return 'Wird gestoppt \u2026';
      if (action === 'start') return 'Wird gestartet \u2026';
      if (action === 'restart') return 'Wird neu gestartet \u2026';
      return 'L\u00e4uft \u2026';
    }

    function can(need) {
      // Prueft die aufgeloesten Rechte (perms) statt der alten Rang-Leiter.
      // me.perms kommt aus /api/auth/me (Rechte-Matrix). Fallback auf die
      // Rang-Leiter nur, falls perms (noch) nicht geladen ist.
      if (!me) return false;
      if (Array.isArray(me.perms)) return me.perms.includes(need);
      return RANG_LEVEL[me.role] >= RANG_LEVEL[need];
    }
    function clampLabel(s) { return /^\[(\d{2}:\d{2}:\d{2})\]/.exec(s); }

    // Promise-basierter Bestaetigungs-Dialog. Liefert true/false.
    // options: { ok, cancel, title } - Texte sind anpassbar.
    function confirmModal(text, options = {}) {
      return new Promise((resolve) => {
        const modal = document.getElementById('confirmModal');
        const okBtn = document.getElementById('confirmOk');
        const cancelBtn = document.getElementById('confirmCancel');
        document.getElementById('confirmTitle').textContent = options.title ?? 'Best\u00e4tigen';
        document.getElementById('confirmText').textContent = text;
        okBtn.textContent = options.ok ?? 'OK';
        cancelBtn.textContent = options.cancel ?? 'Abbrechen';
        modal.classList.add('open');
        const done = (result) => {
          modal.classList.remove('open');
          okBtn.removeEventListener('click', onOk);
          cancelBtn.removeEventListener('click', onCancel);
          resolve(result);
        };
        const onOk = () => done(true);
        const onCancel = () => done(false);
        okBtn.addEventListener('click', onOk);
        cancelBtn.addEventListener('click', onCancel);
      });
    }

    // Swords in der Ansicht neu laden (nach Neustart/Merker-Aenderung).
    // Kleiner Aufschub, damit der Server den neuen Zustand schon liefert.
    let swordsRefreshTimer = null;
    function scheduleSwordsRefresh(delay = 1200) {
      if (swordsRefreshTimer) clearTimeout(swordsRefreshTimer);
      swordsRefreshTimer = setTimeout(() => { reloadSwords().catch(() => {}); }, delay);
    }

    // Bugfix 2026-10-31: Der Server liefert jetzt `data.state` als
    // running | starting | stopping | stopped | failed (aus systemd).
    // Frueher wurde nur "active"/"inactive" unterschieden - ein startender
    // Server sah aus wie ein gestoppter. `data.state` ist die Grundlage, die
    // rohen ActiveState-Werte bleiben als Rueckfall fuer aeltere Antworten.
    function dotClass(state) {
      switch (state) {
        case 'running': return 'dot running';
        case 'starting': return 'dot starting';
        case 'stopping': return 'dot stopping';
        case 'failed': return 'dot failed';
        case 'stopped': return 'dot stopped';
        // Rueckfall fuer rohe systemd-Werte (falls eine Stelle noch so liefert)
        case 'active': return 'dot running';
        case 'activating': return 'dot starting';
        case 'deactivating': return 'dot stopping';
        case 'inactive': return 'dot stopped';
        default: return 'dot unknown';
      }
    }

    // Beschriftung passend zum Zustand - nicht mehr nur zwei Woerter.
    function stateLabel(data) {
      switch (data.state) {
        case 'running': return 'Läuft';
        case 'starting': return 'Startet';
        case 'stopping': return 'Wird gestoppt';
        case 'failed': return 'Abgestürzt';
        case 'stopped': return 'Gestoppt';
        default: return data.running ? 'Läuft' : 'Gestoppt';
      }
    }

    async function refreshStatus(id, el) {
      const { status, data } = await api(`/api/swords/${id}/status`);
      if (status !== 200) { el.querySelector('.label').textContent = data.error ?? 'Fehler'; return; }
      el.querySelector('.dot').className = dotClass(data.state);
      el.querySelector('.label').textContent = stateLabel(data);
      const meta = el.querySelector('.meta');
      if (meta && data.since) meta.textContent = 'seit ' + fmtSince(data.since);

      // Merker "Neustart ausstehend" live nachziehen. Der Server liefert das
      // Flag in /status mit und raeumt es selbst weg, sobald der Server
      // gestoppt ist (dann greifen die neuen Werte beim naechsten Start ohnehin).
      const card = el.closest('.card');
      const shown = card.querySelector('.restart-pending');
      if (data.pendingRestart && !shown) {
        const div = document.createElement('div');
        div.className = 'warn restart-pending';
        div.title = 'Gespeicherte Einstellungen greifen erst nach einem Neustart';
        div.innerHTML = '⚠ Neustart ausstehend <button class="ghost mini" data-restart-now="1">Jetzt neustarten</button>';
        div.querySelector('[data-restart-now]').addEventListener('click', async (e) => {
          e.stopPropagation();
          e.currentTarget.disabled = true;
          const r = await api(`/api/swords/${id}/restart`, { method: 'POST' });
          if (r.status !== 200) toast('Fehler: ' + (r.data.error ?? r.status));
          setTimeout(() => refreshStatus(id, el), 800);
        });
        el.insertAdjacentElement('afterend', div);
      } else if (!data.pendingRestart && shown) {
        shown.remove();
      }
    }

    // Farbe der Spielerzahl = Auslastungs-Ampel (Felix, 2026-11-11):
    //   unter der Haelfte      -> 'p-low'  (gruen)
    //   Haelfte bis fast voll -> 'p-mid'  (gelb)  10/20 ist gelb, nicht gruen
    //   voll und mehr         -> 'p-full' (rot)   20/20 rot, 22/20 auch rot
    // Diese Ampel gilt fuer ALLE Server mit bekanntem Maximum.
    //
    // Ausnahme TeamSpeak 6 (Felix, 2026-12-09): ohne `max` gaebe es keine
    // Auslastung - und die echte Grenze steht in der Config des virtuellen
    // Servers, nicht in unserer Datenbank. Statt eine Zahl zu erfinden, ist
    // die TS6-Zahl einheitlich GRUEN: sie sagt "jemand ist da", nicht "es ist
    // leer". Bewusst KEIN gelb/rot aus geratenem Nenner.
    //
    // Unlesbare Zahlen geben null - dann wird nichts eingefaerbt ("?" ist
    // keine Auslastung).
    function playerColor(count, max, via) {
      // WICHTIG: hier NICHT einfach Number() nehmen. Number(null) ist 0 und
      // Number('') ist 0 - damit haette "unbekannt" plotzlich die Farbe fuer
      // "0 Spieler" (gruen) bekommen. Ein Test hat genau das gefangen.
      // Deshalb: nur echte Zahlen oder Strings, die nach einer Zahl aussehen.
      const zahl = (v) => {
        if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
        if (typeof v === 'string' && v.trim() !== '') {
          const n = Number(v);
          return Number.isFinite(n) ? n : NaN;
        }
        return NaN;   // null, undefined, '', Objekte, boolesche Werte
      };
      const c = zahl(count);
      if (!Number.isFinite(c)) return null;
      // TeamSpeak und alles ohne Nenner-Logik: gemessen und da -> gruen.
      if (via === 'query') return 'p-low';
      const m = zahl(max);
      if (!Number.isFinite(m) || m <= 0) return 'p-low';
      if (c >= m) return 'p-full';
      if (c < m / 2) return 'p-low';
      return 'p-mid';
    }

    // Holt die Spielerzahl eines Servers (nur Server mit RCON).
    //
    // Anzeige: NUR die Zahl ("0/20"), rechts in der Statuszeile. Keine Namen
    // und kein Text wie "niemand online" - das macht die Karte breit und
    // sagt nichts, was die Zahl nicht schon sagt (Felix, 2026-11-11).
    //
    // Wichtiger Unterschied, den die Anzeige machen MUSS:
    //   Ziffer/Ziffer -> gemessen
    //   "?"           -> Antwort unlesbar (nicht: 0)
    //   "—"           -> nicht abrufbar (Server aus)
    // Nie eine 0 zeigen, wo "weiss ich nicht" gilt - das waere eine Luege.
    // Beschriftung der Spielerzahl. EINE Stelle fuer "1", "1 User" und "3/20":
    //
    //   mit Maximum      -> "3/20"    (Minecraft, RCON "list")
    //   ohne, via query  -> "1 User"  (TeamSpeak 6 - heisst "User", nicht "Spieler")
    //   ohne, ohne query -> "2"       (7d2d, Telnet - reine Zahl)
    //
    // "User" ist im Deutschen in beiden Zahlen gleich (1 User, 2 User), also
    // keine Pluralform. Ein Test haelt das fest - ohne ihn waere "1" nach der
    // naechsten Aufraeumrunde wieder da.
    function playerLabel(data) {
      if (data.max !== null && data.max !== undefined) {
        return data.count + '/' + data.max;
      }
      const z = String(data.count);
      return data.via === 'query' ? z + ' User' : z;
    }

    async function refreshPlayers(id, el) {
      const { status, data } = await api(`/api/swords/${id}/players`);
      const cEl = el.querySelector('.pcount');
      if (!cEl) return;

      el.classList.remove('p-err', 'p-low', 'p-mid', 'p-full');

      if (status !== 200) {
        el.classList.add('p-err');
        cEl.textContent = '—';
        el.title = data?.error ?? `HTTP ${status}`;
        return;
      }

      if (data.count === null || data.count === undefined) {
        el.classList.add('p-err');
        cEl.textContent = '?';
        el.title = data.raw ? 'Server: ' + data.raw : '';
        return;
      }

      // Ohne Maximum (7d2d): nur die Zahl, kein "3/?" - der Schraegstrich
      // ins Leere sieht aus wie ein Fehler. Mit Maximum: "3/20".
      cEl.textContent = playerLabel(data);
      const farbe = playerColor(data.count, data.max, data.via);
      if (farbe) el.classList.add(farbe);
      // Tooltip: die Namen stehen nur hier, nicht auf der Karte.
      el.title = data.online && data.online.length
        ? 'Online: ' + data.online.join(', ')
        : (data.raw || '');
    }

    function fmtSince(ts) {      if (!ts) return '';
      const d = new Date(ts * 1000);
      const s = Math.floor((Date.now() - d.getTime()) / 1000);
      if (s < 60) return s + 's';
      if (s < 3600) return Math.floor(s / 60) + ' min';
      return Math.floor(s / 3600) + ' h ' + Math.floor((s % 3600) / 60) + ' min';
    }

// Namen der Arsenale fuer die Sword-Karten.
//
// Ein Sword traegt nur die ID (stabil, eindeutig). Der Name steht in der
// Arsenalliste der Armory. Ohne diesen Speicher muesste die Karte "Arsenal 6"
// zeigen - eine Zahl, die niemand einordnet.
//
// Absichtlich weich: faellt die Liste aus (Rechte, Netz), bleibt die Karte bei
// der Zahl statt gar nichts zu zeigen. Ein fehlender Name ist ein
// Schoenheitsfehler, ein fehlender Hinweis waere ein Sachfehler: dann wuesste
// niemand, dass der Sword auf einer anderen Maschine liegt.
const arsenalNamen = new Map();

async function ladeArsenalNamen() {
  try {
    const res = await fetch('/api/arsenals', { credentials: 'same-origin' });
    if (!res.ok) return;
    const data = await res.json();
    arsenalNamen.clear();
    for (const a of data.arsenals ?? []) arsenalNamen.set(Number(a.id), a.name);
  } catch {
    // Siehe oben: der Hinweis bleibt, nur der Name fehlt.
  }
}

// "Arsenal: Main" - Name wenn bekannt, sonst die Kennung.
function arsenalLabel(id) {
  const name = arsenalNamen.get(Number(id));
  return name ? `Arsenal: ${name}` : `Arsenal #${id}`;
}

    function renderSwords(swords) {
      const swordsEl = document.getElementById('swords');
      swordsEl.innerHTML = '';
      document.getElementById('hint').textContent = `${swords.length} Sword(s) geladen.`;
      const editable = can('sword.config.read');
      const mayStart = can('sword.control.start');

      for (const sword of swords) {
        const card = document.createElement('div');
        card.className = 'card';
        card.innerHTML = `
          <h2>${sword.name} <span class="ver ${sword.versionState ? 'v-' + esc(sword.versionState) : 'v-unknown'}" title="${esc(versionTooltip(sword))}">v${esc(sword.installedVersion ?? '—')}${versionHint(sword)}</span>${sword.arsenal ? ` <span class="badge arsenal" title="Dieser Sword läuft nicht auf dieser Armory, sondern auf einem angeschlossenen Arsenal">${esc(arsenalLabel(sword.arsenal))}</span>` : ''}</h2>
          <div class="desc">${sword.description ?? ''}</div>
          <span class="badge ${sword.tier === 'premium' ? 'premium' : ''}">${sword.tier}</span>
          <div class="state"><span class="dot unknown"></span><span class="label">…</span><span class="meta"></span>${sword.playerCount ? '<span class="players"><span class="pcount"></span></span>' : ''}</div>
          <div class="actions">
            <button data-a="start" ${(!mayStart || sword.locked) ? 'disabled' : ''}>▶ Start</button>
            <button data-a="stop" ${(!editable || sword.locked) ? 'disabled' : ''}>■ Stop</button>
            <div class="menu" data-menu>
              <button data-menu-toggle="1">⚙ Aktionen ▾</button>
              <div class="menu-list">
                <button data-a="restart" ${(!editable || sword.locked) ? 'disabled' : ''}>↻ Restart</button>
                ${!!editable && !sword.locked ? '<button data-update="1">⬆ Update</button>' : ''}
                ${!sword.locked ? '<button data-config="1">⚙ Konfiguration</button>' : ''}
                ${can('sword.config.write') && !sword.locked ? '<button data-version="1">🏷 Version eintragen</button>' : ''}
                ${/* Admin-Token nachtraeglich anzeigen (2026-12-14). Nur mit eigenem
                     Recht sichtbar - der Wert ist ein Zugangsdatum (Vaultwarden
                     /admin, TeamSpeak ServerQuery). Der Knopf holt ihn ueber
                     POST, damit er nicht in URL/Log/History landet. */
                  can('sword.adminkey.read')
                    ? '<button data-adminkey="1">🔑 Admin-Token anzeigen</button>' : ''}
                ${/* EULA nachtragen: nur bei Racks mit eula === 'required' (z.B.
                     Minecraft). Der Sword-Datensatz wird vom Loader aus dem Rack
                     angereichert (swords.js), daher kein Spiel-Hardcode hier. */
                  can('sword.eula') && sword.eula === 'required'
                    ? '<button data-eula="1">✔ EULA nachtragen</button>' : ''}
                ${can('sword.delete') ? '<div class="menu-sep"></div><button class="danger" data-remove="1">🗑 Sword entfernen</button>' : ''}
              </div>
            </div>
          </div>
          ${sword.javaWarning ? `<div class="warn" title="Java-Version passt nicht">⚠ ${esc(sword.javaWarning)}</div>` : ''}
          ${sword.restartPending ? '<div class="warn restart-pending" title="Gespeicherte Einstellungen greifen erst nach einem Neustart">⚠ Neustart ausstehend <button class="ghost mini" data-restart-now="1">Jetzt neustarten</button></div>' : ''}
          ${sword.locked ? '<div class="locked">🔒 Lizenz erforderlich</div>'
            : (!editable ? '<div class="locked">Nur Ansicht (Rang zu niedrig)</div>' : '')}
        `;
        const stateEl = card.querySelector('.state');

        // Dropdown-Menue: oeffnen/schliessen, Klick ausserhalb schliesst.
        const menu = card.querySelector('[data-menu]');
        if (menu) {
          const toggle = menu.querySelector('[data-menu-toggle]');
          toggle.addEventListener('click', (e) => {
            e.stopPropagation();
            const isOpen = menu.classList.contains('open');
            document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
            if (!isOpen) menu.classList.add('open');
          });
          // Klick auf einen Menueintrag schliesst das Menue.
          menu.querySelectorAll('.menu-list button').forEach((b) => {
            b.addEventListener('click', () => menu.classList.remove('open'));
          });
        }

        const updateBtn = card.querySelector('[data-update]');
        if (updateBtn) {
          updateBtn.addEventListener('click', () => {
            let running = false;
            const dot = stateEl.querySelector('.dot');
            const label = stateEl.querySelector('.label');
            const meta = stateEl.querySelector('.meta');
            if (dot) running = dot.classList.contains('running');
            openUpdateModal(sword, {
              running,
              stateText: label ? label.textContent : '',
              since: meta ? meta.textContent : '',
            });
          });
        }
        const removeBtn = card.querySelector('[data-remove]');
        if (removeBtn) {
          removeBtn.addEventListener('click', () => openRemoveModal(sword));
        }
        const eulaBtn = card.querySelector('[data-eula]');
        if (eulaBtn) {
          eulaBtn.addEventListener('click', () => openEulaModal(sword));
        }
        const versionBtn = card.querySelector('[data-version]');
        if (versionBtn) {
          versionBtn.addEventListener('click', () => openVersionModal(sword));
        }
        const configBtn = card.querySelector('[data-config]');
        if (configBtn) {
          configBtn.addEventListener('click', () => openConfigModal(sword));
        }
        // Admin-Token nachtraeglich anzeigen (2026-12-14). POST, damit der Wert
        // nicht in URL, Browser-Historie oder Access-Log landet. Der Knopf wird
        // waehrend des Abrufs gesperrt; danach zurueck, damit man mehrfach
        // nachsehen kann (der Token bleibt in der .env gueltig).
        const adminKeyBtn = card.querySelector('[data-adminkey]');
        if (adminKeyBtn) {
          adminKeyBtn.addEventListener('click', async () => {
            adminKeyBtn.disabled = true;
            const { status, data } = await api(`/api/swords/${sword.id}/admin-key`, { method: 'POST' });
            adminKeyBtn.disabled = false;
            if (status !== 200) {
              toast(data.error ?? 'Kein Admin-Token hinterlegt');
              return;
            }
            openAdminKeyModal(sword, data.token, data.art);
          });
        }
        // "Jetzt neustarten" aus dem Merker-Hinweis auf der Karte.
        const restartNowBtn = card.querySelector('[data-restart-now]');
        if (restartNowBtn) {
          restartNowBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            restartNowBtn.disabled = true;
            const { status, data } = await api(`/api/swords/${sword.id}/restart`, { method: 'POST' });
            if (status !== 200) toast('Fehler: ' + (data.error ?? status));
            setTimeout(() => refreshStatus(sword.id, stateEl), 800);
          });
        }
            card.querySelectorAll('[data-a]').forEach((btn) => {
              btn.addEventListener('click', async () => {
                // Text sichern, sonst steht danach dauerhaft "Wird gestoppt" da.
                const urtext = btn.textContent;
                btn.disabled = true;
                btn.textContent = steuerText(btn.dataset.a);
                try {
                  const { status, data } = await api(`/api/swords/${sword.id}/${btn.dataset.a}`, { method: 'POST' });
                  if (status !== 200) {
                    // Bei einem Stack mit mehreren Diensten steht der Fehler pro
                    // Dienst in data.services - die erste Meldung reicht.
                    const grund = data?.error
                      ?? (Array.isArray(data?.services) ? data.services.find((x) => !x.ok)?.error : null)
                      ?? status;
                    toast('Fehler: ' + grund);
                  }
                } finally {
                  btn.textContent = urtext;
                  btn.disabled = false;
                  setTimeout(() => refreshStatus(sword.id, stateEl), 800);
                }
              });
            });
        swordsEl.appendChild(card);
        refreshStatus(sword.id, stateEl);
        setInterval(() => refreshStatus(sword.id, stateEl), 10000);
        // Spielerzahl (nur Server mit RCON). Eigener Takt: list ist billig,
        // aber 10 s waeren hier zu oft - 20 s reichen und schont das RCON.
        // playerCount kommt vom Server (canCountPlayers) - EINE Wahrheit fuer
        // Anzeige und Route. Vorher entschied das Frontend selbst und zeigte
        // bei TeamSpeak/Nextcloud eine Zahl, die dann als "—" ankam.
        if (sword.playerCount && can('sword.console.read')) {
          const pEl = card.querySelector('.players');
          if (pEl) {
            refreshPlayers(sword.id, pEl);
            setInterval(() => refreshPlayers(sword.id, pEl), 20000);
          }
        }
      }

      // Select NACH dem Aufbau einmal sauber neu befuellen (verhindert
      // Vervielfaeltigung bei mehrfachem renderSwords, z.B. "Swords neu laden").
      fillSwordSelect(swords);
    }

    // Befuellt die Livekonsolen-Auswahl (#swordSelect) frisch. Wird aus
    // renderSwords() aufgerufen; das Select wird vorher geleert.
    function fillSwordSelect(swords) {
      const sel = document.getElementById('swordSelect');
      const prev = sel.value;
      sel.innerHTML = '';
      for (const sword of swords) {
        const opt = document.createElement('option');
        opt.value = sword.id; opt.textContent = sword.name;
        sel.appendChild(opt);
      }
      // Vorherige Auswahl beibehalten, falls das Sword noch existiert.
      if (prev && swords.some((r) => r.id === prev)) sel.value = prev;
    }

    // --- Konsole ------------------------------------------------------------
    // APPEND-ONLY: Beim Stop schiesst der Server viele Zeilen gleichzeitig herein.
    // Ein komplettes Neu-Rendern pro Zeile laesst die Ansicht flackern und die
    // Scrollposition springen. Darum haengen wir einzelne Zeilen nur an den DOM an.
    function makeLineEl(line) {
      const showTs = document.getElementById('timestamps').checked;
      const div = document.createElement('div');
      div.className = 'logline';
      div.textContent = showTs ? ('[' + line.at + '] ' + line.raw) : line.raw;
      return div;
    }

    function appendLine(line) {
      const box = document.getElementById('console');
      if (box.dataset.placeholder === '1') { box.textContent = ''; box.dataset.placeholder = '0'; }
      box.appendChild(makeLineEl(line));
      while (box.childElementCount > MAX_LINES) box.removeChild(box.firstChild);
      let textLen = box.textContent.length;
      while (box.childElementCount > 200 && textLen > MAX_BUFFER) {
        const first = box.firstChild;
        textLen -= first.textContent.length + 1;
        box.removeChild(first);
      }
      if (document.getElementById('autoscroll').checked) box.scrollTop = box.scrollHeight;
    }

    function renderConsoleAll() {
      const box = document.getElementById('console');
      box.innerHTML = '';
      for (const l of logLines) box.appendChild(makeLineEl(l));
      if (document.getElementById('autoscroll').checked) box.scrollTop = box.scrollHeight;
      updateConsoleStatus();
    }

    function updateConsoleStatus() {
      const st = document.getElementById('consoleStatus');
      if (!ws) { st.textContent = 'nicht verbunden'; return; }
      // Echte Log-Zeit nutzen (ATM10 praefix [HH:MM:SS]), nicht die Empfangszeit.
      const last = logLines[logLines.length - 1];
      let agoTxt = '';
      const m = last && /^\[(\d{2}):(\d{2}):(\d{2})\]/.exec(last.raw);
      if (m) {
        const now = new Date();
        const t = new Date();
        t.setHours(+m[1], +m[2], +m[3], 0);
        let secs = Math.floor((now - t) / 1000);
        if (secs < 0) secs += 86400; // Tageswechsel
        agoTxt = secs < 60 ? secs + 's' : Math.floor(secs / 60) + ' min';
        st.textContent = `${logLines.length} Zeilen · letzter Log-Eintrag vor ${agoTxt}`;
        return;
      }
      st.textContent = `${logLines.length} Zeilen`;
    }

    function pushLog(raw) {
      const now = new Date();
      const at = now.toLocaleTimeString('de-DE');
      // ATM10-Logs bringen eigenen [HH:MM:SS]-Präfix; Zeitstempel-Toggle zeigt Empfangszeit
      for (const line of raw.split('\n')) {
        if (line.length === 0) continue;
        const entry = { raw: line, ts: Date.now(), at };
        logLines.push(entry);
        appendLine(entry);
      }
      if (logLines.length > MAX_LINES) logLines = logLines.slice(-MAX_LINES);
    }

    setInterval(() => { if (ws) updateConsoleStatus(); }, 5000); // "letzte vor Xs" aktualisieren

    // --- Nutzerverwaltung ---------------------------------------------------
    // Audit-Zeile in lesbaren Text. Rohe Schluessel wie "user.role" liest
    // niemand - und der Verlauf soll ohne Nachschlagen verstaendlich sein.
    const AUDIT_TEXTE = {
      'login.ok': 'angemeldet',
      'login.fail': 'Anmeldung fehlgeschlagen',
      'logout': 'abgemeldet',
      'user.create': 'Konto angelegt',
      'user.role': 'Rang geändert',
      'user.delete': 'Konto gelöscht',
      'user.password': 'Passwort geändert',
      'sword.update': 'Sword aktualisiert',
      'sword.config': 'Sword-Konfiguration geändert',
      'docker.update': 'Docker-Update gefahren',
      'rack.change': 'Rack geändert',
      'settings.change': 'Einstellungen geändert',
      'self.update': 'Selbst-Update',
    };

    function auditText(r) {
      const basis = AUDIT_TEXTE[r.action] ?? r.action ?? '?';
      const d = r.detail && typeof r.detail === 'object' ? r.detail : null;
      const teile = [];
      if (d?.username) teile.push(esc(d.username));
      if (d?.von && d?.auf) teile.push(`${esc(d.von)} → ${esc(d.auf)}`);
      if (d?.tag) teile.push(`Tag ${esc(d.tag)}`);
      if (d?.stack) teile.push(esc(d.stack));
      return teile.length ? `${basis}: ${teile.join(', ')}` : basis;
    }

    async function loadUsers() {
      const { data } = await api('/api/auth/users');
      const el = document.getElementById('usersList');
      if (!Array.isArray(data)) { el.textContent = 'Keine Daten.'; return; }
      if (!can('user.read')) {
        // Wer nur die Spur lesen darf, sieht hier keine Konten - aber er soll
        // nicht auf eine leere Seite schauen. Der Reiter bleibt offen, damit
        // das Recht nicht wie ein Fehler aussieht.
        el.innerHTML = '<p class="hinweis">Kein Zugriff auf die Kontenverwaltung. '
          + 'Du darfst die Audit-Spur lesen, aber keine Konten sehen oder ändern.</p>';
        return;
      }
      el.innerHTML = `<table class="users-tbl"><thead><tr><th>Benutzer</th><th>Rang</th><th>Zuletzt angemeldet</th><th>E-Mail</th><th></th></tr></thead><tbody>
        ${data.map((u) => `<tr class="user-row" data-uid="${u.id}">
          <td class="name-cell" data-name="${u.id}" title="Verlauf anzeigen">
            <span class="caret">▶</span> ${esc(u.username)}${u.id === me.id ? ' (du)' : ''}
          </td>
          <td>
            <select data-uid="${u.id}" class="roleSel">
              ${Object.entries(RANGEN).map(([k, v]) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${v}</option>`).join('')}
            </select>
          </td>
          <td class="last-login">${u.last_login
            ? esc(new Date(u.last_login).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }))
            : '<span class="nie">noch nie</span>'}</td>
          <td>${can('user.email')
            ? `<input class="emailInp" data-uid="${u.id}" type="email" value="${esc(u.email ?? '')}" placeholder="keine E-Mail" />`
            : esc(u.email ?? '–')}</td>
          <td class="row-actions">
            ${can('user.password') && u.id !== me.id ? `<button data-reset="${u.id}">Passwort zurücksetzen</button> ` : ''}
            ${u.id === me.id ? '' : `<button class="danger" data-del="${u.id}">Löschen</button>`}
          </td>
        </tr>`).join('')}
      </tbody></table>`;

      // Verlauf je Nutzer (2026-11-26): Klick auf den Namen klappt eine Zeile
      // direkt darunter auf. Kein eigenes Fenster, kein neuer Tab - die Frage
      // "wer hat das angelegt?" entsteht an dieser Zeile, also wird sie hier
      // beantwortet. Ein zweiter Klick schliesst wieder.
      el.querySelectorAll('td.name-cell').forEach((zelle) => {
        zelle.addEventListener('click', async () => {
          const id = zelle.dataset.name;
          const zeile = zelle.closest('tr');
          const offen = zeile.nextElementSibling;
          if (offen && offen.classList.contains('verlauf')) {
            offen.remove();
            zeile.classList.remove('geoeffnet');
            return;
          }
          zeile.classList.add('geoeffnet');

          const detail = document.createElement('tr');
          detail.className = 'verlauf';
          detail.innerHTML = '<td colspan="5"><span class="verlauf-leer">lade …</span></td>';
          zeile.after(detail);

          const antwort = await api(`/api/auth/users/${encodeURIComponent(id)}/audit?limit=30`);
          const ziel = detail.querySelector('td');
          if (antwort.status !== 200) {
            ziel.innerHTML = '<span class="verlauf-leer">Verlauf nicht abrufbar: '
              + esc(antwort.data?.error ?? ('HTTP ' + antwort.status)) + '</span>';
            return;
          }
          const zeilen = antwort.data?.rows ?? [];
          if (zeilen.length === 0) {
            ziel.innerHTML = '<span class="verlauf-leer">Kein Eintrag. Die Spur beginnt am 26.11.2026 — '
              + 'was davor geschah, hat das Panel nicht aufgezeichnet.</span>';
            return;
          }
          ziel.innerHTML = '<ul class="verlauf-liste">' + zeilen.map((r) => {
            const wann = r.at ? new Date(r.at).toLocaleString('de-DE') : '?';
            const was = auditText(r);
            const wer = r.username ? esc(r.username) : '(unbekannt)';
            const ton = r.result && r.result !== 'ok' ? ' fail' : '';
            return `<li><span class="wann">${esc(wann)}</span>`
              + `<span class="was${ton}">${was}</span>`
              + `<span class="wer">von ${wer}</span></li>`;
          }).join('') + '</ul>';
        });
      });

      el.querySelectorAll('.roleSel').forEach((sel) => {
        sel.addEventListener('change', async () => {
          const { status, data } = await api(`/api/auth/users/${sel.dataset.uid}`, {
            method: 'PATCH', body: JSON.stringify({ role: sel.value }),
          });
          if (status !== 200) toast('Fehler: ' + (data.error ?? status));
          else toast('Rang geändert.');
        });
      });
      // E-Mail je Nutzer speichern (Admin, Recht user.email).
      el.querySelectorAll('.emailInp').forEach((inp) => {
        let last = inp.value;
        const save = async () => {
          if (inp.value === last) return;
          const { status, data } = await api(`/api/auth/users/${inp.dataset.uid}/email`, {
            method: 'POST', body: JSON.stringify({ email: inp.value }),
          });
          if (status !== 200) { toast('Fehler: ' + (data.error ?? status)); inp.value = last; }
          else { last = inp.value; toast('E-Mail gespeichert.'); }
        };
        inp.addEventListener('blur', save);
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
      });
      el.querySelectorAll('[data-reset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const user = data.find((u) => String(u.id) === String(btn.dataset.reset));
          if (user) openPasswordReset(user);
        });
      });
      el.querySelectorAll('[data-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!confirm('Nutzer löschen?')) return;
          const { status, data } = await api(`/api/auth/users/${btn.dataset.del}`, { method: 'DELETE' });
          if (status !== 200) toast('Fehler: ' + (data.error ?? status));
          else { toast('Nutzer gelöscht.'); loadUsers(); }
        });
      });
    }

    // --- Einstellungen (nur Admin) ------------------------------------------
    let keyLoaded = false;   // true = ein Key ist gesetzt und die Vorschau wird angezeigt
    let keyEditing = false;  // true = Eingabefeld ist offen (ersetzen)

    // SMTP: Die API maskiert ALLE Nicht-Zahlen-Settings ueber {set, preview} -
    // auch smtp_host/smtp_user/from_*. Der Klartext ist also absichtlich nicht
    // abrufbar. Deshalb fuellen wir die Felder NICHT vor, sondern zeigen den
    // maskierten preview nur als Platzhalter-Hinweis und senden beim Speichern
    // ausschliesslich die vom Nutzer tatsaechlich geaenderten Felder.
    const SMTP_FIELDS = ['smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user',
      'smtp_pass', 'smtp_from_name', 'smtp_from_address', 'smtp_enabled'];
    // Zuletzt vom Server geladener Zustand (nur fuer den Changed-Vergleich).
    let smtpLoaded = false;        // true = erster GET war erfolgreich
    let smtpBaseline = {};         // { key: {set,preview} } aus GET /api/settings
    // Eingabefeld-ID -> Settings-Key.
    const SMTP_INPUT = {
      smtpHost: 'smtp_host', smtpPort: 'smtp_port', smtpSecure: 'smtp_secure',
      smtpUser: 'smtp_user', smtpPass: 'smtp_pass',
      smtpFromName: 'smtp_from_name', smtpFromAddress: 'smtp_from_address',
    };

    // Ist der Wert des Feldes nicht mehr der beim Laden gesetzte? Fuer leere
    // Felder gilt: leer = unveraendert (Server behaelt seinen Wert, nichts senden).
    // WICHTIG: Die API maskiert ALLE Nicht-Zahlen-Settings (auch smtp_secure),
    // der echte Wert ist also nie abrufbar. Deshalb vergleichen wir nur gegen
    // "hat der Nutzer etwas eingetippt" - nicht gegen einen bekannten Rohwert.
    function smtpChanged(id) {
      const val = String(document.getElementById(id).value ?? '').trim();
      return val === '' ? null : val;   // leer = unveraendert
    }

    function renderSmtp(data) {
      const g = (k) => data[k] ?? {};
      smtpBaseline = {};
      SMTP_FIELDS.forEach((k) => { smtpBaseline[k] = g(k); });
        const pass = g('smtp_pass');
        const el = (id) => document.getElementById(id);
        // Konfigurationswerte liefert das Backend im Klartext als {set, value};
        // nur ECHTE Secrets (smtp_pass) kommen maskiert als {set, preview}.
        const val = (k) => (g(k).value ?? '');
        el('smtpHost').value = val('smtp_host');
        el('smtpPort').value = val('smtp_port');
        el('smtpUser').value = val('smtp_user');
        el('smtpFromName').value = val('smtp_from_name');
        el('smtpFromAddress').value = val('smtp_from_address');
        el('smtpSecure').value = val('smtp_secure') === 'true' ? 'true' : 'false';
        el('smtpEnabled').checked = val('smtp_enabled') === 'true';
        // Leak-Pruefung: fehlt das Setting, ist sie AN (Default).
        const hibpEl = el('hibpEnabled');
        if (hibpEl) hibpEl.checked = String(val('hibp_enabled')).trim().toLowerCase() !== 'false';
        // Das Passwort ist ein Secret: Feld bleibt LEER, nur der Hinweis zeigt,
        // DASS eines gesetzt ist. Leer lassen = unveraendert.
        el('smtpPass').value = '';
        el('smtpPass').placeholder = pass.set
          ? `gesetzt (${pass.preview ?? '••••'}) - leer lassen = unverändert`
          : 'Passwort';
      const state = el('smtpState');
      const bits = [
        pass.set ? 'Passwort gesetzt' : 'kein Passwort',
        host.set ? 'Server hinterlegt' : 'kein Server',
        from.set ? 'Absender gesetzt' : 'kein Absender',
      ];
      state.textContent = 'Status: ' + bits.join(' | ');
      smtpLoaded = true;
    }

    // --- Diagnose -----------------------------------------------------------
    // Zeigt Ladefehler/-hinweise der Racks und Swords im Panel. Die Dateien
    // werden serverseitig frisch von der Platte geprueft (GET /api/diagnostics).
    async function loadDiagnostics() {
      const box = document.getElementById('diagResult');
      if (!box) return;
      box.textContent = 'Wird geprüft…';
      const { status, data } = await api('/api/diagnostics');
      if (status !== 200) {
        box.innerHTML = '<div class="warn">Diagnose nicht abrufbar: ' + esc(data.error ?? ('HTTP ' + status)) + '</div>';
        return;
      }
      box.innerHTML = renderDiagnostics(data);
    }

    function diagSection(title, part) {
      const errs = part?.errors ?? [];
      const warns = part?.warnings ?? [];
      let html = '<h5 style="margin:12px 0 4px;">' + esc(title) + ' <span class="meta">'
        + (part?.count ?? 0) + ' geladen</span></h5>';
      if (errs.length === 0 && warns.length === 0) {
        html += '<div class="meta">Keine Fehler, keine Hinweise.</div>';
        return html;
      }
      html += '<ul style="margin:4px 0 0;padding-left:18px;">';
      for (const e of errs) {
        html += '<li class="warn"><b>' + esc(e.file) + '</b>: ' + esc(e.message) + '</li>';
      }
      for (const w of warns) {
        html += '<li class="meta"><b>' + esc(w.file) + '</b>: ' + esc(w.message) + '</li>';
      }
      html += '</ul>';
      return html;
    }

    function renderDiagnostics(data) {
      let html = '<div class="meta">Stand: ' + esc(fmtTime(data.checkedAt)) + '</div>';
      html += diagSection('Racks (Schablonen)', data.racks);
      html += diagSection('Swords (Instanzen)', data.swords);
      return html;
    }

    function fmtTime(iso) {
      if (!iso) return '–';
      const d = new Date(iso);
      return d.toLocaleTimeString('de-DE') + ' Uhr';
    }

    // --- Rechte-Matrix --------------------------------------------------------
    // laedt die Matrix per GET /api/auth/permissions. Aenderungen werden lokal
    // gesammelt und erst per "Speichern" als PUT geschickt (changes[]).
    let permsData = null;
    let permsDirty = new Set();

    async function loadPermissions() {
      const box = document.getElementById('permsMatrix');
      if (!box) return;
      box.textContent = 'Wird geladen…';
      permsDirty.clear();
      updatePermsSaveBtn();
      const { status, data } = await api('/api/auth/permissions');
      if (status !== 200) {
        box.innerHTML = '<div class="warn">Matrix nicht abrufbar: '
          + esc(data.error ?? ('HTTP ' + status)) + '</div>';
        return;
      }
      permsData = data;
      renderPermsMatrix(data);
    }

    function permCellKey(role, perm) { return role + '|' + perm; }

    function onPermToggle(role, perm, checked) {
      if (!permsData) return;
      permsData.matrix[role][perm] = checked;
      permsDirty.add(permCellKey(role, perm));
      updatePermsSaveBtn();
    }

    function updatePermsSaveBtn() {
      const btn = document.getElementById('permsSave');
      const state = document.getElementById('permsState');
      if (!btn) return;
      btn.disabled = permsDirty.size === 0;
      if (state) state.textContent = permsDirty.size === 0
        ? '' : permsDirty.size + ' Änderung(en) vorgemerkt';
    }

    function renderPermsMatrix(data) {
      const box = document.getElementById('permsMatrix');
      const roles = data.roles ?? [];
      const groups = [];
      for (const p of data.permissions ?? []) {
        let g = groups.find((x) => x.name === p.group);
        if (!g) { g = { name: p.group, items: [] }; groups.push(g); }
        g.items.push(p);
      }
      let html = '<table class="perms"><thead><tr><th class="perm-col">Recht</th>';
      for (const r of roles) {
        const fixed = data.editable && data.editable[r] === false;
        html += '<th title="' + esc(r) + (fixed ? ' (fix: alle Rechte, nicht änderbar)' : '') + '">'
          + esc(RANGEN[r] ?? r) + (fixed ? ' 🔒' : '') + '</th>';
      }
      html += '</tr></thead><tbody>';
      for (const g of groups) {
        html += '<tr class="grouprow"><td colspan="' + (roles.length + 1) + '">' + esc(g.name || 'Sonstige') + '</td></tr>';
        for (const p of g.items) {
          html += '<tr><td class="perm-col"><span class="perm-label">' + esc(p.label)
            + '</span><span class="perm-key">' + esc(p.perm) + '</span></td>';
          for (const r of roles) {
            const fixed = data.editable && data.editable[r] === false;
            const on = !!(data.matrix[r] && data.matrix[r][p.perm]);
            html += '<td' + (fixed ? ' class="fixed-col"' : '') + '><input type="checkbox" data-perm-role="' + esc(r)
              + '" data-perm="' + esc(p.perm) + '"' + (on ? ' checked' : '')
              + (fixed ? ' disabled' : '') + ' /></td>';
          }
          html += '</tr>';
        }
      }
      html += '</tbody></table>';
      box.innerHTML = html;
      box.querySelectorAll('input[type=checkbox]').forEach((cb) => {
        if (cb.disabled) return;
        cb.addEventListener('change', () => onPermToggle(cb.dataset.permRole, cb.dataset.perm, cb.checked));
      });
    }

    async function savePermissions() {
      if (!permsData || permsDirty.size === 0) return;
      const changes = [];
      for (const key of permsDirty) {
        const [role, perm] = key.split('|');
        changes.push({ role, perm, allowed: !!permsData.matrix[role][perm] });
      }
      const { status, data } = await api('/api/auth/permissions', { method: 'PUT', body: { changes } });
      const state = document.getElementById('permsState');
      if (status !== 200) {
        if (state) state.textContent = 'Fehler: ' + (data.error ?? ('HTTP ' + status));
        return;
      }
      permsData = data.matrix ? data : permsData;
      permsDirty.clear();
      renderPermsMatrix(permsData);
      updatePermsSaveBtn();
      if (state) {
        state.textContent = data.errors && data.errors.length
          ? 'Gespeichert, aber ' + data.errors.length + ' abgelehnt (z.B. Superuser fix)'
          : 'Gespeichert.';
      }
      await refreshMe();
    }

    // /api/auth/me neu laden und UI-Sichtbarkeit neu bestimmen.
    async function refreshMe() {
      const res = await api('/api/auth/me');
      if (res.status !== 200) return;
      me = res.data.user;
      initProfile();
      loadSwords();
      // Konsolen-Eingabe haengt am Recht sword.console.write - nach dem
      // Laden der Rechte neu bestimmen (sonst bleibt sie versteckt).
      if (typeof konsoleFeldZeigen === 'function') konsoleFeldZeigen();
    }

    async function loadSettings() {
      const { status, data } = await api('/api/settings');
      if (status !== 200) {
        document.getElementById('cfKeyState').textContent = 'Fehler: ' + (data.error ?? status);
        return;
      }
      const cf = data.curseforge_api_key ?? {};
      keyLoaded = Boolean(cf.set);
      keyEditing = !keyLoaded;
      document.getElementById('cfKeyState').innerHTML = cf.set
        ? `Status: gesetzt <code class="pathhint">${esc(cf.preview ?? '••••')}</code>`
        : 'Status: noch kein Key hinterlegt. CurseForge-Suche und -Updates sind erst danach nutzbar.';
      const input = document.getElementById('cfKeyInput');
      input.value = '';
      input.placeholder = cf.set ? 'Neuen Key einfügen (ersetzt den alten)' : 'CurseForge API-Key einfügen';
      document.getElementById('cfKeyChange').style.display = keyEditing ? 'block' : 'none';
      document.getElementById('cfKeyReplace').style.display = keyLoaded ? 'inline-block' : 'none';
      document.getElementById('cfKeySave').style.display = keyEditing ? 'inline-block' : 'none';

      // Brute-Force-Schutz: Zahlen kommen im Klartext (nur Admin sieht den Tab).
      const bfg = (key) => data[key] ?? {};
      const state = document.getElementById('bfgState');
      if (state) {
        const mf = bfg('login_max_fails');
        document.getElementById('bfgMaxFails').value = mf.value ?? mf.default ?? 5;
        document.getElementById('bfgWindow').value = bfg('login_window_minutes').value ?? 10;
        document.getElementById('bfgBan').value = bfg('login_ban_minutes').value ?? 15;
        const wl = bfg('login_whitelist');
        document.getElementById('bfgWhitelist').value = wl.value ?? '';
        state.textContent = 'Aktiv: ' + document.getElementById('bfgMaxFails').value +
          ' Fehlversuche / ' + document.getElementById('bfgWindow').value +
          ' min  ->  ' + document.getElementById('bfgBan').value + ' min Sperre';
      }

      // SMTP (nur Superuser kann den Tab sehen).
      if (document.getElementById('smtpState')) renderSmtp(data);

      // Versions-Pruefung: Intervall (0 = nur manuell).
      const vcField = document.getElementById('vcMinutes');
      if (vcField) {
        const vc = data.version_check_minutes ?? {};
        vcField.value = vc.value ?? vc.default ?? 0;
      }
    }

    document.getElementById('cfKeyReplace').addEventListener('click', () => {
      keyEditing = true;
      document.getElementById('cfKeyChange').style.display = 'block';
      document.getElementById('cfKeyReplace').style.display = 'none';
      document.getElementById('cfKeySave').style.display = 'inline-block';
      document.getElementById('cfKeyInput').focus();
    });
    document.getElementById('cfKeySave').addEventListener('click', async () => {
      const value = document.getElementById('cfKeyInput').value.trim();
      if (!value) return toast('Bitte einen Key eingeben.');
      const btn = document.getElementById('cfKeySave');
      btn.disabled = true;
      const { status, data } = await api('/api/settings', {
        method: 'PUT', body: JSON.stringify({ curseforge_api_key: value }),
      });
      btn.disabled = false;
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast('Einstellungen gespeichert.');
      loadSettings();
    });

    document.getElementById('bfgSave')?.addEventListener('click', async () => {
      const num = (id, fallback) => {
        const v = Number.parseInt(document.getElementById(id).value, 10);
        return Number.isFinite(v) ? v : fallback;
      };
      const btn = document.getElementById('bfgSave');
      btn.disabled = true;
      const { status, data } = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          login_max_fails: num('bfgMaxFails', 5),
          login_window_minutes: num('bfgWindow', 10),
          login_ban_minutes: num('bfgBan', 15),
          // Leer = nur 127.0.0.1/::1. Kommagetrennt, Server trimmt.
          login_whitelist: document.getElementById('bfgWhitelist').value.trim(),
        }),
      });
      btn.disabled = false;
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast('Brute-Force-Schutz gespeichert.');
      loadSettings();
    });

    document.getElementById('vcSave')?.addEventListener('click', async () => {
      const raw = Number.parseInt(document.getElementById('vcMinutes').value, 10);
      const minutes = Number.isFinite(raw) && raw >= 0 && raw <= 1440 ? raw : 0;
      const btn = document.getElementById('vcSave');
      btn.disabled = true;
      const { status, data } = await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ version_check_minutes: minutes }),
      });
      btn.disabled = false;
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast(minutes === 0
        ? 'Gespeichert: Prüfung nur auf Knopfdruck.'
        : `Gespeichert: Prüfung alle ${minutes} Minuten.`);
      loadSettings();
    });

    // Jetzt alle Swords pruefen. Sequenziell im Server, damit die Quellen
    // nicht parallel angefunkt werden. Ergebnis landet in den Sword-Dateien.
    document.getElementById('vcCheckAll')?.addEventListener('click', async () => {
      const btn = document.getElementById('vcCheckAll');
      const out = document.getElementById('vcAllResult');
      btn.disabled = true;
      if (out) {
        out.style.display = 'block';
        out.textContent = 'Prüfe alle Server … (kann bis zu einer Minute dauern)';
      }
      try {
        const { status, data } = await api('/api/swords/version-check-all', { method: 'POST' });
        if (!out) return;
        if (status !== 200) {
          out.textContent = 'Fehler: ' + (data.error ?? status);
          return;
        }
        // esc(): die Namen und Begruendungen kommen aus Rack-/Sword-Dateien
        // und Fehlermeldungen fremder Quellen. Wie ueberall im Panel werden
        // sie escaped, nicht roh in innerHTML gesetzt.
        const rows = (data.results ?? []).map((r) => {
          const st = r.state === 'current' ? 'aktuell'
            : r.state === 'outdated' ? 'veraltet'
            : 'unbekannt';
          const detail = r.state === 'unknown' && r.reason ? ' — ' + esc(r.reason) : '';
          return esc(r.name) + ': ' + esc(st) + ' (installiert ' + esc(r.installed ?? '?')
            + (r.available ? ', verfügbar ' + esc(r.available) : '')
            + ')' + detail;
        });
        out.innerHTML = rows.map((t) => '<div>' + t + '</div>').join('');
        scheduleSwordsRefresh(200);
      } catch (err) {
        // Ohne catch blieb der Knopf bei einem Netzfehler dauerhaft gesperrt.
        if (out) out.textContent = 'Fehler: ' + esc(err.message ?? err);
      } finally {
        btn.disabled = false;
      }
    });

    // --- SMTP: Speichern (nur geaenderte Felder senden) ---------------------
      document.getElementById('smtpSave')?.addEventListener('click', async () => {
        // Alle Felder sind vorausgefuellt (Klartext aus dem Backend). Wir senden
        // schlicht die aktuellen Formularwerte - das Backend speichert sie.
        // smtp_pass ist Sonderfall: nur senden, wenn wirklich neu eingetippt.
        const body = {
          smtp_host: String(document.getElementById('smtpHost').value ?? '').trim(),
          smtp_port: String(document.getElementById('smtpPort').value ?? '').trim() || '587',
          smtp_user: String(document.getElementById('smtpUser').value ?? '').trim(),
          smtp_secure: String(document.getElementById('smtpSecure').value === 'true'),
          smtp_enabled: String(document.getElementById('smtpEnabled').checked),
          hibp_enabled: String(document.getElementById('hibpEnabled').checked),
          smtp_from_name: String(document.getElementById('smtpFromName').value ?? '').trim(),
          smtp_from_address: String(document.getElementById('smtpFromAddress').value ?? '').trim(),
        };
        // Passwort NUR senden, wenn ein NEUES eingetippt wurde (Feld ist sonst leer).
        const passVal = String(document.getElementById('smtpPass').value ?? '');
        if (passVal.trim() !== '' && !passVal.includes('\u2022')) body.smtp_pass = passVal;

      const btn = document.getElementById('smtpSave');
      btn.disabled = true;
      const { status, data } = await api('/api/settings', {
        method: 'PUT', body: JSON.stringify(body),
      });
      btn.disabled = false;
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast('SMTP-Einstellungen gespeichert.');
      loadSettings();
    });

    // --- SMTP: Testmail -----------------------------------------------------
    document.getElementById('smtpTest')?.addEventListener('click', async () => {
      const to = String(document.getElementById('smtpTestTo').value ?? '').trim();
      const out = document.getElementById('smtpTestResult');
      out.style.display = 'block';
      if (!to) { out.textContent = 'Bitte eine Empfängeradresse angeben.'; return; }
      const btn = document.getElementById('smtpTest');
      btn.disabled = true;
      out.textContent = 'Sende Testmail an ' + to + ' …';
      const { status, data } = await api('/api/settings/test-mail', {
        method: 'POST', body: JSON.stringify({ to }),
      });
      btn.disabled = false;
      if (status === 200 && data.ok) {
        out.textContent = 'Testmail gesendet an ' + (data.to ?? to) + '.';
      } else {
        out.textContent = 'Fehler: ' + (data.error ?? status);
      }
    });

    // Diagnose: erneut pruefen (frisch von der Platte).
    document.getElementById('diagReload')?.addEventListener('click', loadDiagnostics);
    // Arsenale: manuell nachladen. Der Zustand aendert sich, ohne dass die
    // Seite neu geladen wird - der Knopf ist der einfachste ehrliche Weg.
    document.getElementById('arsenalRefresh')?.addEventListener('click', loadArsenals);
    // Ein Zuhoerer auf dem Container, nicht je Knopf: die Zeilen werden beim
    // Neuladen ersetzt, einzelne Zuhoerer waeren sofort wieder weg.
    document.getElementById('arsenalList')?.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-arsenal-action]');
      if (!b || b.disabled) return;
      runArsenalAction(b.dataset.arsenalId, b.dataset.arsenalAction);
    });

    // --- Profil-Modal (Tabs: Profil / Nutzer / Einstellungen) ---------------
    // Die Tab-Inhalte tragen dieselben IDs wie frueher #usersModal/#settingsModal,
    // damit loadUsers/loadSettings und alle Handler unveraendert weiterlaufen.
    let profileResetUser = null;   // Nutzer, dessen Passwort gerade zurueckgesetzt wird

    function setProfileTab(tab) {
      document.querySelectorAll('#profileTabs button').forEach((b) => {
        if (b.style.display === 'none') return;   // versteckte Tabs nie aktivieren
        b.classList.toggle('active', b.dataset.ptab === tab);
      });
      const paneId = { profile: 'pTabProfile', users: 'pTabUsers', settings: 'pTabSettings', updates: 'pTabUpdates', reset: 'pTabReset', diagnose: 'pTabDiagnose', perms: 'pTabPerms', arsenals: 'pTabArsenals' }[tab];
      document.querySelectorAll('#profileModal .tabpane').forEach((p) => {
        p.classList.toggle('active', p.id === paneId);
      });
    }

    function openProfile(tab = 'profile') {
      document.getElementById('profileName').textContent = me ? me.username : '–';
      document.getElementById('profileRole').textContent = me ? (RANGEN[me.role] ?? me.role) : '–';
      document.getElementById('profileModal').classList.add('open');
      setProfileTab(tab);
      if (tab === 'users') loadUsers();
      // Die Update-Sektionen liegen im Tab "Updates". Ohne diesen Aufruf
      // bleiben die Statusboxen beim ersten Oeffnen auf ihrem Platzhalter
      // stehen ("Rechte werden geprueft ...") und behaupten eine Pruefung,
      // die nie startet.
      if (tab === 'settings') loadSettings();
      if (tab === 'updates') { loadSettings(); loadSelfUpdate(); }
      if (tab === 'diagnose') loadDiagnostics();
      if (tab === 'perms') loadPermissions();
      if (tab === 'arsenals') loadArsenals();
      if (tab === 'profile') loadZweiFaktor();
    }

    function closeProfile() {
      document.getElementById('profileModal').classList.remove('open');
    }

    // --- Zwei-Faktor-Anmeldung im Konto-Tab (2026-12-24) -------------------
    // Der Zustand kommt vom Server. Das Frontend merkt sich NICHTS ueber den
    // zweiten Faktor: es fragt nach jeder Aktion neu, damit ein Reset durch
    // einen Admin nicht hinter einer veralteten Anzeige verschwindet.
    let tfState = { eingerichtet: false, pflicht: false, backupCodesUebrig: 0 };

    async function loadZweiFaktor() {
      const hint = document.getElementById('tfHint');
      if (!hint) return;
      const { status, data } = await api('/api/auth/2fa');
      const box = document.getElementById('tfActions');
      if (status === 401) { hint.textContent = 'Nicht angemeldet.'; return; }
      if (status === 403) {
        // Ohne Recht auth.2fa.own (alte Session vor dem Update) kein Bereich.
        hint.textContent = 'Für dieses Konto nicht verfügbar.';
        box.style.display = 'none';
        return;
      }
      if (status !== 200) { hint.textContent = data?.error ?? 'Status nicht abrufbar.'; return; }

      tfState = data;
      box.style.display = 'block';

      const an = !!data.eingerichtet;
      document.getElementById('tfEnableBtn').style.display = an ? 'none' : 'inline-block';
      document.getElementById('tfCodesBtn').style.display = an ? 'inline-block' : 'none';
      document.getElementById('tfDisableBtn').style.display = an ? 'inline-block' : 'none';
      document.getElementById('tfDisableBtn').disabled = !!data.pflicht;
      document.getElementById('tfDisableBtn').title = data.pflicht
        ? 'Zwei-Faktor ist für alle verpflichtend - ein Admin muss die Pflicht zuerst aufheben'
        : '';
      document.getElementById('tfSetupBox').style.display = 'none';

      if (!an && data.pflicht) {
        hint.innerHTML = '<b style="color:var(--red)">Pflicht.</b> Ohne Einrichtung '
          + 'kommst du bei der nächsten Anmeldung nicht mehr hinein.';
      } else if (!an) {
        hint.textContent = 'Nicht eingerichtet. Empfohlen: ein zweiter Faktor schützt '
          + 'auch dann, wenn das Passwort bekannt wird.';
      } else {
        const rest = data.backupCodesUebrig ?? 0;
        hint.innerHTML = 'Eingerichtet. Backup-Codes übrig: <b>' + rest + '</b>'
          + (rest === 0 ? ' — <b style="color:var(--red)">keine mehr, erzeuge neue</b>' : '')
          + (rest > 0 && rest <= 2 ? ' — bald aufgebraucht' : '');
      }
    }

    // Zeichnet die otpauth-URI als QR in #tfQr (Konto-Tab).
    // Warum hier und nicht vom Server: das Secret bleibt im Browser, es geht
    // an keinen QR-Dienst und steht in keiner Bild-URL.
    async function zeichneTfQr(uri) {
      const box = document.getElementById('tfQr');
      if (!box) return;
      try {
        const { default: qrcode } = await import('/qrcode.mjs');
        const qr = qrcode(0, 'M');
        qr.addData(uri);
        qr.make();
        box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
      } catch {
        // Ohne Bild bleibt der Textschluessel darunter als Weg bestehen.
        box.innerHTML = '';
      }
    }

    document.getElementById('tfEnableBtn')?.addEventListener('click', async () => {
      const msg = document.getElementById('tfMsg');
      const { status, data } = await api('/api/auth/2fa/setup', { method: 'POST' });
      if (status !== 200) {
        msg.textContent = data?.error ?? 'Einrichtung konnte nicht gestartet werden.';
        msg.className = 'msg err';
        return;
      }
      msg.textContent = '';
      msg.className = 'msg';
      document.getElementById('tfSecret').textContent = data.secret;
      document.getElementById('tfUri').href = data.uri;
      zeichneTfQr(data.uri);
      document.getElementById('tfSetupBox').style.display = 'block';
      document.getElementById('tfSetupCode').focus();
    });

    document.getElementById('tfConfirmBtn')?.addEventListener('click', async () => {
      const msg = document.getElementById('tfMsg');
      const code = document.getElementById('tfSetupCode').value.trim();
      if (!code) { msg.textContent = 'Bitte den Code aus der App eingeben.'; msg.className = 'msg err'; return; }
      const btn = document.getElementById('tfConfirmBtn');
      btn.disabled = true;
      const { status, data } = await api('/api/auth/2fa/confirm', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      btn.disabled = false;
      if (status !== 200) {
        msg.textContent = data?.error ?? 'Code stimmt nicht.';
        msg.className = 'msg err';
        return;
      }
      document.getElementById('tfSetupBox').style.display = 'none';
      document.getElementById('tfSetupCode').value = '';
      // Die Codes gibt es nur in DIESER Antwort. Wir zeigen sie, statt still
      // weiterzulaufen - wer sie verpasst, muss sie neu erzeugen.
      zeigeCodes(data.backupCodes ?? []);
      loadZweiFaktor();
      toast('Zwei-Faktor ist eingerichtet');
    });

    document.getElementById('tfCodesBtn')?.addEventListener('click', async () => {
      const code = prompt('Zur Sicherheit: aktueller Code aus der App\n(oder ein Backup-Code)');
      if (!code) return;
      const { status, data } = await api('/api/auth/2fa/backup-codes', {
        method: 'POST',
        body: JSON.stringify({ code: code.trim() }),
      });
      if (status !== 200) {
        alert(data?.error ?? 'Codes konnten nicht erzeugt werden.');
        return;
      }
      zeigeCodes(data.backupCodes ?? []);
      loadZweiFaktor();
    });

    document.getElementById('tfDisableBtn')?.addEventListener('click', async () => {
      if (tfState.pflicht) return;   // Knopf ist gesperrt; doppelte Sicherung
      const code = prompt('Zum Abschalten: aktueller Code aus der App\n(oder ein Backup-Code)');
      if (!code) return;
      if (!confirm('Zwei-Faktor wirklich abschalten? Der Schutz entfällt sofort und\nalle Backup-Codes werden ungültig.')) return;
      const { status, data } = await api('/api/auth/2fa/disable', {
        method: 'POST',
        body: JSON.stringify({ code: code.trim() }),
      });
      if (status !== 200) {
        alert(data?.error ?? 'Abschalten fehlgeschlagen.');
        return;
      }
      document.getElementById('tfCodesBox').style.display = 'none';
      loadZweiFaktor();
    });

    function zeigeCodes(codes) {
      const box = document.getElementById('tfCodesBox');
      if (!box) return;
      document.getElementById('tfCodesList').textContent = codes.join('\n');
      box.style.display = codes.length ? 'block' : 'none';
    }

    // Tabs je nach Rang freischalten und Profil-Daten setzen (nach /auth/me).
    // Version im Header (2026-10-19): traegt jetzt den ZUSTAND.
    // Gruen = aktuell, gelb = neuer Stand da, grau = keine belastbare Aussage.
    // Dieselben Klassen wie bei den Swords - eine Farbe, eine Bedeutung.
    // Der Zustand kommt vom Hintergrund-Takt (GET /api/self-update/state),
    // nicht von einem Abgleich bei jedem Seitenaufruf.
    async function loadVersion() {
      const badge = document.getElementById('versionBadge');
      if (!badge) return;
      const { status, data } = await api('/api/version');
      if (status !== 200) { badge.textContent = 'v?'; badge.title = data.error ?? ('HTTP ' + status); return; }
      const tag = data.tag ?? '?';
      badge.textContent = tag + (data.dirty ? ' *' : '');

      const bits = [];
      if (data.commit) bits.push('Commit ' + data.commit);
      if (data.dirty) bits.push('Arbeitsstand: ungespeicherte Änderungen');
      if (data.source === 'package') bits.push('Quelle: package.json (kein Git)');

      // Zustand der Selbst-Update-Pruefung. Faellt sie aus, bleibt das Badge
      // neutral (grau) - nie gruen ohne Beleg.
      let su = null;
      try {
        const st = await api('/api/self-update/state');
        if (st.status === 200) su = st.data;
      } catch { su = null; }

      badge.classList.remove('v-current', 'v-outdated', 'v-unknown');
      if (su && su.state === 'current') {
        badge.classList.add('v-current');
        bits.push('Status: aktuell');
        badge.textContent = tag + (data.dirty ? ' *' : '') + ' \u25cf';
      } else if (su && su.state === 'outdated') {
        badge.classList.add('v-outdated');
        bits.push('Verfügbar: ' + su.available);
        bits.push('Status: Update verfügbar');
        badge.textContent = tag + (data.dirty ? ' *' : '') + ' \u2192 ' + su.available;
      } else {
        badge.classList.add('v-unknown');
        bits.push(su && su.reason ? su.reason : 'Status: unbekannt');
        badge.textContent = tag + (data.dirty ? ' *' : '') + ' \u25cb';
      }
      if (su && su.checkedAt) bits.push('Geprüft: ' + new Date(su.checkedAt).toLocaleString('de-DE'));
      badge.title = bits.join(' \u00b7 ') || tag;
    }

    // Der Badge verspricht Klickbarkeit (cursor: pointer) - also muss er auch
    // etwas tun. Er oeffnet den Updates-Tab, wo "Armory selbst" steht.
    // Nur wer Einstellungen lesen darf, kommt dort hin; sonst bleibt es beim
    // Tooltip, statt in einen leeren Tab zu fuehren.
    (function wireVersionBadge() {
      const badge = document.getElementById('versionBadge');
      if (!badge) return;
      const open = () => {
        if (typeof can === 'function' && !can('settings.read')) return;
        openProfile('updates');
        // Nach dem Oeffnen einmal nachladen, damit der Zustand frisch ist.
        setTimeout(() => { loadSelfUpdate(); }, 50);
      };
      badge.addEventListener('click', open);
      badge.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
      });
    })();

    function initProfile() {
      document.querySelectorAll('#profileTabs button[data-need]').forEach((b) => {
        // "a|b" heisst: eines von beiden genuegt. Ein Reiter kann zwei Wege
        // haben - Konten verwalten ODER die Spur lesen.
        const eines = b.dataset.need.split('|').some((n) => can(n));
        b.style.display = eines ? 'inline-block' : 'none';
      });
      document.getElementById('profileName').textContent = me ? me.username : '–';
      document.getElementById('profileRole').textContent = me ? (RANGEN[me.role] ?? me.role) : '–';
      renderSelfEmail();
    }

    // --- Darstellung: Hell/Dunkel ------------------------------------------
    // Reihenfolge der Anwendung: 1) localStorage (sofort, kein Flackern),
    // 2) Server-Wert nach dem Login (gilt geraeteuebergreifend).
    // Der Server ist die Wahrheit; localStorage nur der schnelle Start.
    const THEME_KEY = 'armory-theme';

    function applyTheme(theme) {
      const t = theme === 'light' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', t);
      document.querySelectorAll('[data-theme-choice]').forEach((b) => {
        b.classList.toggle('active', b.dataset.themeChoice === t);
      });
      return t;
    }

    function themeFromCache() {
      try { return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark'; }
      catch { return 'dark'; }
    }

    // Vor dem ersten Zeichnen setzen, damit nichts dunkel aufblitzt.
    applyTheme(themeFromCache());

    async function loadTheme() {
      const { status, data } = await api('/api/auth/prefs');
      if (status !== 200) return;              // alt: kein Endpunkt -> Cache bleibt
      const t = applyTheme(data.theme);
      try { localStorage.setItem(THEME_KEY, t); } catch { /* privat -> egal */ }
    }

    async function saveTheme(theme) {
      applyTheme(theme);
      try { localStorage.setItem(THEME_KEY, theme); } catch { /* privat -> egal */ }
      const { status } = await api('/api/auth/prefs', {
        method: 'PUT', body: JSON.stringify({ theme }),
      });
      if (status !== 200) toast('Darstellung konnte nicht gespeichert werden.');
    }

    // Klick auf einen Darstellungs-Knopf: sofort anwenden, im Hintergrund speichern.
    document.querySelectorAll('[data-theme-choice]').forEach((b) => {
      b.addEventListener('click', () => saveTheme(b.dataset.themeChoice));
    });

    // "Neues Sword"-Menue (2026-11-10): zwei Wege unter einem Knopf.
    // Gleiches Muster wie das Kontomenue - ein Klick klappt auf, ein Klick
    // daneben oder Escape schliesst wieder.
    (function initNewMenu() {
      const wrap = document.getElementById('newMenu');
      const btn = document.getElementById('newMenuBtn');
      if (!wrap || !btn) return;

      const setOpen = (open) => {
        wrap.classList.toggle('open', open);
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      };

      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        setOpen(!wrap.classList.contains('open'));
      });

      document.addEventListener('click', (ev) => {
        if (!wrap.classList.contains('open')) return;
        if (!wrap.contains(ev.target)) setOpen(false);
      });

      document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape') return;
        if (!wrap.classList.contains('open')) return;
        setOpen(false);
        btn.focus();
      });

      // Nach einem Klick auf einen Eintrag ist das Menue erledigt.
      wrap.querySelectorAll('[role="menuitem"]').forEach((item) => {
        item.addEventListener('click', () => setOpen(false));
      });
    })();

    // Wird vom Menue unten gesetzt; andere Stellen (Logout, Reload) nutzen es.
    let closeWhoMenu = () => {};

    // Kontomenue: Klick auf den Namen klappt auf, Klick daneben zu.
    (function initWhoMenu() {
      const wrap = document.getElementById('whoMenu');
      const btn = document.getElementById('who');
      const acc = document.getElementById('menuAccount');
      if (!wrap || !btn) return;

      const setOpen = (open) => {
        wrap.classList.toggle('open', open);
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      };

      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        setOpen(!wrap.classList.contains('open'));
      });

      // Klick irgendwo sonst schliesst das Menue.
      document.addEventListener('click', (ev) => {
        if (!wrap.classList.contains('open')) return;
        if (!wrap.contains(ev.target)) setOpen(false);
      });

      // Escape schliesst und gibt den Fokus zurueck.
      document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape') return;
        if (!wrap.classList.contains('open')) return;
        setOpen(false);
        btn.focus();
      });

      closeWhoMenu = () => setOpen(false);

      if (acc) acc.addEventListener('click', () => {
        setOpen(false);
        openProfile('profile');
      });
    })();
    document.getElementById('profileClose').addEventListener('click', closeProfile);
    document.getElementById('permsSave').addEventListener('click', savePermissions);

    // --- Selbst-Update der Armory (2026-10-19) ------------------------------
    // Nur der Superuser darf das: ein fehlgeschlagenes Selbst-Update legt das
    // ganze Panel lahm - inklusive der Möglichkeiten, es zu reparieren.
    // Der eigentliche Tausch läuft im privilegierten Helfer
    // (/usr/local/bin/armory-self-update), nicht im Panel-Prozess.
    let suTagsLoaded = false;

    function suBox(id, text, tone) {
      const el = document.getElementById(id);
      if (!el) return;
      el.style.display = 'block';
      el.textContent = text;
      el.classList.remove('ok', 'warn', 'bad');
      if (tone) el.classList.add(tone);
    }

    // Ergebnis des letzten Selbst-Updates anzeigen (Karte 2026-10-25).
    // Beim Update startet der Dienst neu, die HTTP-Antwort stirbt - der Browser
    // sieht 502, obwohl es geklappt hat. Das Ergebnis liegt deshalb als Datei
    // vor und wird hier nachgelesen. Kein Eintrag = noch nie gelaufen: dann
    // bleibt die Box unsichtbar, statt "unbekannt" zu behaupten.
    async function loadLastResult() {
      const el = document.getElementById('suLastResult');
      if (!el) return;
      const r = await api('/api/system/self-update/last-result');
      const d = r.status === 200 ? r.data.result : null;
      if (!d) { el.style.display = 'none'; return; }

      const when = d.at ? new Date(d.at).toLocaleString('de-DE') : 'unbekannt';
      const map = {
        'ok': ['Update auf ' + (d.tag ?? '?') + ' erfolgreich (' + when + ')', 'ok'],
        'dry-run': ['Nur Trockenlauf, nichts getauscht (' + when + ')', null],
        'rolled-back': ['Update auf ' + (d.tag ?? '?') + ' zurückgerollt — Grund: ' +
          (d.reason ?? 'unbekannt') + ' (' + when + ')', 'warn'],
        'rollback-failed': ['Update fehlgeschlagen UND Rückrollung fehlgeschlagen — ' +
          'bitte Dienst prüfen (' + when + ')', 'bad'],
        'rollback-checkout-failed': ['Update fehlgeschlagen, Rückrollung nicht möglich — ' +
          'Sicherung: ' + (d.backup ?? 'unbekannt') + ' (' + when + ')', 'bad'],
      };
      const [text, tone] = map[d.result] ?? ['Letztes Update: ' + d.result + ' (' + when + ')', null];
      let full = text;
      if (d.previous && d.previous !== d.tag) full = 'Vorher ' + d.previous + ' — ' + text;
      suBox('suLastResult', full, tone);
    }

    async function loadSelfUpdate() {
      // Rechte zuerst: ohne sie ist alles andere sinnlos.
      const r = await api('/api/system/rights');
      if (r.status !== 200) {
        suBox('suRights', 'Rechte-Prüfung nicht möglich: ' + (r.data.error ?? r.status), 'bad');
        document.getElementById('suTagsWrap').style.display = 'none';
        return;
      }
      const d = r.data;
      const label = { ok: 'läuft', partial: 'teilweise', blocked: 'gesperrt', unknown: 'unbekannt' };
      const h = d.helpers ?? {};
      const name = { install: 'Install', service: 'Dienste', selfUpdate: 'Selbst-Update' };
      const parts = Object.keys(name).map((k) => name[k] + ': ' + (h[k] ?? '?')).join(' · ');
      suBox('suRights', 'Rechte: ' + (label[d.summary] ?? d.summary) + ' — ' + parts,
        d.summary === 'ok' ? 'ok' : (d.summary === 'blocked' ? 'bad' : 'warn'));

      const canSelf = h.selfUpdate === 'ok';
      document.getElementById('suTagsWrap').style.display = canSelf ? 'block' : 'none';
      if (!canSelf) return;

      if (!suTagsLoaded) {
        const t = await api('/api/system/self-update/tags');
        if (t.status === 200) {
          const sel = document.getElementById('suTagSelect');
          sel.innerHTML = (t.data.tags ?? []).map((tag) =>
            '<option value="' + esc(tag) + '">' + esc(tag) + '</option>').join('');
          suTagsLoaded = true;
        }
      }
      const s = await api('/api/system/self-update/status');
      if (s.status === 200) {
        const cur = s.data.tag ?? '–';
        // Getrennt (2026-10-19): nur geaenderte verfolgte Dateien sperren.
        // Neue, unversionierte Dateien werden gemeldet, blockieren aber nicht -
        // sonst legt eine vergessene Datei den Betrieb dauerhaft lahm.
        const trackedNow = s.data.dirtyTracked ?? (s.data.dirty ? 1 : 0);
        const untrackedNow = s.data.dirtyUntracked ?? 0;
        let vText = 'Installiert: ' + cur;
        let vTone = 'ok';
        if (trackedNow > 0) {
          vText += ' (' + trackedNow + ' geänderte verfolgte Datei(en) — Update gesperrt)';
          vTone = 'warn';
        }
        if (untrackedNow > 0) {
          vText += (trackedNow > 0 ? ' · ' : ' · ') + untrackedNow +
            ' neue Datei(en) im Repo (unberührt)';
          if (vTone === 'ok') vTone = 'warn';
        }
        suBox('suVersion', vText, vTone);
        const btn = document.getElementById('suApply');
        btn.disabled = trackedNow > 0;
      }

      // Zustand der taeglichen Gegenprobe: dieselbe Farbe wie das Header-Badge.
      await loadLastResult();
      await loadSelfUpdateState();
    }

    // Zustand "aktuell / Update da / unbekannt" - die Quelle ist der
    // Hintergrund-Takt. Faellt die Pruefung aus, steht das hier als Grund,
    // statt dass ein Fehler als "aktuell" durchginge.
    async function loadSelfUpdateState() {
      const r = await api('/api/self-update/state');
      if (r.status !== 200) {
        return suBox('suState', 'Zustand nicht lesbar: ' + (r.data.error ?? r.status), 'warn');
      }
      const d = r.data;
      const when = d.checkedAt ? new Date(d.checkedAt).toLocaleString('de-DE') : 'nie';
      // Stammt die Aussage aus einem frueheren, erfolgreichen Lauf? Dann gilt
      // sie weiter - aber mit Datum, damit niemand sie fuer frisch haelt.
      const good = d.lastGoodAt ? new Date(d.lastGoodAt).toLocaleString('de-DE') : null;
      const staleNote = good
        ? ' · Angabe vom ' + good + ', neueste Prüfung fehlgeschlagen: ' + (d.reason ?? 'ohne Grund')
        : '';
      if (d.state === 'current') {
        suBox('suState', 'Aktuell (' + (d.installed ?? '?') + ') — zuletzt geprüft: ' + when + staleNote,
          good ? 'warn' : 'ok');
      } else if (d.state === 'outdated') {
        suBox('suState', 'Neue Version verfügbar: ' + (d.available ?? '?') +
          ' (installiert: ' + (d.installed ?? '?') + ') — zuletzt geprüft: ' + when + staleNote, 'warn');
      } else {
        suBox('suState', 'Stand unbekannt — ' + (d.reason ?? 'keine Aussage möglich') +
          ' (zuletzt geprüft: ' + when + ')', null);
      }
    }

    document.getElementById('suRecheck')?.addEventListener('click', async () => {
      suBox('suRights', 'Rechte werden neu gemessen…', null);
      const r = await api('/api/system/rights/recheck', { method: 'POST' });
      if (r.status !== 200) {
        return suBox('suRights', 'Neumessung fehlgeschlagen: ' + (r.data.error ?? r.status), 'bad');
      }
      // Neu laden, damit Anzeige und Tag-Liste den neuen Stand spiegeln.
      suTagsLoaded = false;
      loadSelfUpdate();
    });

    document.getElementById('suCheckNow')?.addEventListener('click', async () => {
      const btn = document.getElementById('suCheckNow');
      btn.disabled = true;
      suBox('suState', 'Prüfung läuft — Abgleich mit dem Repository…', null);
      try {
        const r = await api('/api/self-update/check', { method: 'POST' });
        if (r.status !== 200) {
          return suBox('suState', 'Prüfung fehlgeschlagen: ' + (r.data.error ?? r.status), 'warn');
        }
        await loadSelfUpdateState();
        loadVersion();               // Header-Badge nachziehen
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('suCheck')?.addEventListener('click', async () => {
      const tag = document.getElementById('suTagSelect').value;
      if (!tag) return;
      suBox('suResult', 'Trockenlauf läuft…', null);
      const r = await api('/api/system/self-update/dry-run', {
        method: 'POST', body: JSON.stringify({ tag }),
      });
      if (r.status !== 200) {
        return suBox('suResult', 'Trockenlauf fehlgeschlagen: ' + (r.data.error ?? r.status), 'bad');
      }
      suBox('suResult', 'Trockenlauf ok — Ziel ' + (r.data.tag ?? tag) +
        ', Sicherung angelegt. Es wurde nichts getauscht.', 'ok');
    });

    document.getElementById('suApply')?.addEventListener('click', async () => {
      const tag = document.getElementById('suTagSelect').value;
      if (!tag) return;
      if (!confirm('Armory auf ' + tag + ' aktualisieren?\n\nDas Panel startet neu und ist '
        + 'für etwa eine Minute nicht erreichbar. Bei Problemen wird automatisch '
        + 'zurückgerollt.')) return;
      suBox('suResult', 'Update läuft — das Panel startet gleich neu…', null);
      const r = await api('/api/system/self-update/apply', {
        method: 'POST', body: JSON.stringify({ tag }),
      });
      if (r.status !== 200) {
        return suBox('suResult', 'Update fehlgeschlagen: ' + (r.data.error ?? r.status), 'bad');
      }
      suBox('suResult', 'Update gestartet. Diese Seite lädt in 20 Sekunden neu…', 'ok');
      setTimeout(() => location.reload(), 20000);
    });
    document.querySelectorAll('#profileTabs button').forEach((b) => {
      b.addEventListener('click', () => {
        if (b.style.display === 'none') return;
        setProfileTab(b.dataset.ptab);
        if (b.dataset.ptab === 'users') loadUsers();
        if (b.dataset.ptab === 'settings') { loadSettings(); loadSelfUpdate(); }
        if (b.dataset.ptab === 'diagnose') loadDiagnostics();
        if (b.dataset.ptab === 'perms') loadPermissions();
        if (b.dataset.ptab === 'arsenals') loadArsenals();
      });
    });

    // Eigenes Passwort aendern -> POST /api/auth/password {currentPassword,newPassword}
    document.getElementById('selfPasswordForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const currentPassword = document.getElementById('sp_current').value;
      const newPassword = document.getElementById('sp_new').value;
      const repeat = document.getElementById('sp_new2').value;
      if (!currentPassword) return toast('Bitte das aktuelle Passwort eingeben.');
      if (newPassword.length < 8) return toast('Neues Passwort: mindestens 8 Zeichen.');
      if (newPassword !== repeat) return toast('Die neuen Passwörter stimmen nicht überein.');
      const { status, data } = await api('/api/auth/password', {
        method: 'POST', body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast('Passwort geändert.');
      document.getElementById('selfPasswordForm').reset();
    });

    // Eigene E-Mail speichern -> POST /api/auth/email {email}
    document.getElementById('selfEmailForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('se_email').value.trim();
      const { status, data } = await api('/api/auth/email', {
        method: 'POST', body: JSON.stringify({ email }),
      });
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast(email ? 'E-Mail gespeichert.' : 'E-Mail entfernt.');
      me.email = email || null;
      renderSelfEmail();
    });

    // Eigenes E-Mail-Feld aus `me` befuellen (nach /auth/me und nach Aenderung).
    function renderSelfEmail() {
      const inp = document.getElementById('se_email');
      const hint = document.getElementById('seHint');
      if (!inp) return;
      inp.value = me?.email ?? '';
      if (hint) hint.textContent = me?.email
        ? 'Hinterlegt: ' + me.email
        : 'Noch keine Adresse hinterlegt - ohne sie ist kein Passwort-Reset per E-Mail möglich.';
    }

    // Admin-Reset: aus der Nutzerliste heraus das Passwort eines anderen Nutzers setzen.
    function openPasswordReset(user) {
      if (!can('user.password')) return;
      profileResetUser = user;
      document.getElementById('rpUserInfo').textContent =
        'Neues Passwort für ' + user.username + ' festlegen.';
      document.getElementById('resetPasswordForm').reset();
      setProfileTab('reset');
      document.getElementById('rp_new').focus();
    }

    document.getElementById('rpCancel').addEventListener('click', () => {
      profileResetUser = null;
      setProfileTab('users');
    });

    document.getElementById('resetPasswordForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!profileResetUser) return;
      const newPassword = document.getElementById('rp_new').value;
      const repeat = document.getElementById('rp_new2').value;
      if (newPassword.length < 8) return toast('Neues Passwort: mindestens 8 Zeichen.');
      if (newPassword !== repeat) return toast('Die Passwörter stimmen nicht überein.');
      const { status, data } = await api(
        `/api/auth/users/${encodeURIComponent(profileResetUser.id)}/password`,
        { method: 'POST', body: JSON.stringify({ newPassword }) },
      );
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast('Passwort gesetzt.');
      profileResetUser = null;
      setProfileTab('users');
    });

    // --- Quelle wählen: CurseForge-Suche + Versionsliste ---------------------
    let cfState = { mod: null, file: null };
    let upMode = 'update';   // 'update' = Sword aktualisieren | 'install' = Neuer Server
    let upSword = null;
    let upPoll = null;
    let upStatusPath = null;
    let upStartedAtMs = null;

    let upUpload = null;   // { file, uploadId } – gewählte/hochgeladene ZIP aus dem Browser
    let racksCache = [];   // Rack-Schablonen aus /api/racks
    let selectedRack = null; // aktuell im Setup gewaehltes Rack


    function upTab(tab) {
      // Sicherheitsnetz: ohne passendes Rack nur den erlaubten Tab zulassen.
      if (selectedRack) {
        const allowed = METHOD_TO_TAB[selectedRack.installMethod] ?? null;
        if (allowed && tab !== allowed) tab = allowed;
      }
      cfState = { mod: null, file: null };
      document.getElementById('upTabCf').style.display = tab === 'cf' ? 'block' : 'none';
      document.getElementById('upTabZip').style.display = tab === 'zip' ? 'block' : 'none';
      document.getElementById('upTabUpload').style.display = tab === 'upload' ? 'block' : 'none';
      const steamTab = document.getElementById('upTabSteam');
      if (steamTab) steamTab.style.display = tab === 'steam' ? 'block' : 'none';
      const ghTab = document.getElementById('upTabGithub');
      if (ghTab) ghTab.style.display = tab === 'github' ? 'block' : 'none';
      const dkTab = document.getElementById('upTabDocker');
      if (dkTab) dkTab.style.display = tab === 'docker' ? 'block' : 'none';
      // Compose-Stack (2026-12-05, Immich). Ohne diese Zeile blieb das Panel
      // unsichtbar, waehrend der Button anklickbar war - der Tab haette
      // "nichts" gezeigt und die Installation waere nicht ausloesbar.
      const cpTab = document.getElementById('upTabCompose');
      if (cpTab) cpTab.style.display = tab === 'compose' ? 'block' : 'none';
      if (tab === 'compose') {
        const quelle = document.getElementById('upComposeSource');
        if (quelle) {
          const r = selectedRack;
          const repo = r?.source?.repo ?? null;
          const datei = r?.source?.composeAsset ?? 'docker-compose.yml';
          // Die Quelle ehrlich benennen: bei einer Vorlage liegt die Datei
          // NICHT beim Projekt, sondern neben der Armory. Wer das verwechselt,
          // sucht beim falschen GitHub-Repo nach einer Datei, die es dort nie
          // gab (Vaultwarden: alle Compose-Dateien im Tag -> 404).
          if (!repo) {
            quelle.textContent = 'vom Rack nicht angegeben';
          } else if (r.source.composeQuelle === 'vorlage') {
            quelle.textContent = `${datei} aus der Armory-Vorlage (nicht vom Projekt ${repo})`;
          } else {
            quelle.textContent = `${repo} — ${datei}`;
          }
        }
        zugangBereichAufbauen();
      }
      if (tab === 'docker') dockerTabLaden();
      document.querySelectorAll('#upTabs button').forEach((b) => {
        b.classList.toggle('active', b.dataset.tab === tab);
      });
    }

    // --- Erreichbarkeit im Compose-Dialog (2026-12-13, 1.8.0) ----------------
    //
    // Felix' Frage: die Erreichbarkeit muss bei der Erstinstallation
    // einstellbar sein, nicht im Gespraech geklaert werden.
    //
    // Das Rack entscheidet, ob gefragt wird: ohne `zugang` bleibt der Bereich
    // aus (alle Bestands-Racks). Mit `zugang` steht hier Domain und Modus -
    // und dazu die gemessene Umgebung, damit niemand eine Domain eintraegt,
    // deren Zertifikat auf diesem Host gar nicht zu holen ist.
    let zugangUmgebung = null;     // letzte Antwort von /api/system/umgebung
    let zugangLaufend = null;      // laufende Abfrage (Entprellung)

    function zugangBereichAufbauen() {
      const box = document.getElementById('upZugang');
      if (!box) return;
      const z = selectedRack?.zugang;
      if (!z) { box.style.display = 'none'; return; }
      box.style.display = 'block';

      // "Warum frage ich das ueberhaupt?" - aus den Rack-Angaben, nicht
      // erfunden. Wenn das Rack schweigt, steht auch nichts da.
      const warum = [];
      if (z.domainPflicht) warum.push('dieser Dienst braucht eine eigene Domain');
      if (z.tlsPflicht) warum.push('er verlangt HTTPS');
      if (z.proxyPflicht) warum.push('er läuft nur hinter einem Reverse-Proxy (gebunden an 127.0.0.1)');
      const warumEl = document.getElementById('upZugangWarum');
      if (warumEl) {
        warumEl.textContent = warum.length
          ? 'Warum gefragt wird: ' + warum.join(', ') + '.'
          : 'Dieser Dienst macht keine Vorgaben zur Erreichbarkeit.';
      }

      // Modi nur die, die das Rack zulaesst - eine Auswahl anzubieten, die
      // beim Absenden abgelehnt wird, ist eine Falle.
      const modusEl = document.getElementById('upZugangModus');
      if (modusEl) {
        const NAMEN = {
          public: 'öffentlich über Domain (Reverse-Proxy + Zertifikat)',
          intern: 'nur intern (Tailscale/LAN)',
          port: 'nackter Port ohne Domain',
        };
        const modi = Array.isArray(z.erlaubteModi) && z.erlaubteModi.length
          ? z.erlaubteModi : ['public'];
        modusEl.innerHTML = '';
        for (const m of modi) {
          const o = document.createElement('option');
          o.value = m;
          o.textContent = NAMEN[m] ?? m;
          if (m === (z.standardModus ?? modi[0])) o.selected = true;
          modusEl.appendChild(o);
        }
        modusEl.onchange = () => zugangDomainPruefen();
      }

      const domEl = document.getElementById('upZugangDomain');
      if (domEl) {
        domEl.oninput = () => {
          clearTimeout(zugangLaufend);
          zugangLaufend = setTimeout(zugangDomainPruefen, 400);
        };
      }
      zugangDomainPruefen();
    }

    // Domain grob vorpruefen (dieselbe Regel wie serverseitig: keine IP, keine
    // Punkte-Folgen, keine Pfade). Die Wahrheit steht am Server - das hier ist
    // nur, damit nicht jeder Tippfehler erst nach dem Absenden auffaellt.
    function zugangDomainGrob(dom) {
      const d = String(dom ?? '').trim().toLowerCase();
      if (!d) return { ok: false, leer: true };
      if (d.length > 253 || d.length < 3) return { ok: false, text: 'Die Domain hat eine unplausible Länge.' };
      if (d.includes('/') || d.includes('..') || d.includes(' ')) return { ok: false, text: 'Keine Pfade, Leerzeichen oder ".." in der Domain.' };
      if (/^[0-9.]+$/.test(d)) return { ok: false, text: 'Eine nackte IP ist keine Domain — dafür lässt sich kein Zertifikat holen.' };
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) {
        return { ok: false, text: 'Das sieht nicht wie ein Hostname aus (Beispiel: vault.example.de).' };
      }
      return { ok: true, domain: d };
    }

    // Umgebung fuer diese Domain holen. Ergebnis: was auf DIESEM Host moeglich
    // ist - insbesondere, ob das DNS beim externen Anbieter liegt. Dann muss
    // der Eintrag dort von Hand gemacht werden, und die Armory sagt das VOR
    // dem Klick statt nach dem Fehlschlag.
    async function zugangDomainPruefen() {
      const z = selectedRack?.zugang;
      if (!z) return;
      const domEl = document.getElementById('upZugangDomain');
      const hinweisEl = document.getElementById('upZugangDomainHinweis');
      const umgEl = document.getElementById('upZugangUmgebung');
      const befundEl = document.getElementById('upZugangBefund');
      const fazitEl = document.getElementById('upZugangFazit');
      const modusEl = document.getElementById('upZugangModus');
      if (!domEl || !hinweisEl) return;

      const modus = modusEl ? modusEl.value : (z.standardModus ?? 'public');
      const grob = zugangDomainGrob(domEl.value);

      // Pflichtfeld, wenn das Rack eine Domain verlangt und der Modus sie braucht.
      const domainNoetig = z.domainPflicht === true && modus !== 'port';
      if (grob.leer) {
        hinweisEl.textContent = domainNoetig
          ? 'Ohne Domain geht es bei diesem Dienst nicht weiter.'
          : 'Ohne Domain wird der Dienst nur auf dem Port erreichbar.';
        if (umgEl) umgEl.style.display = 'none';
        return;
      }
      if (!grob.ok) {
        hinweisEl.textContent = grob.text;
        if (umgEl) umgEl.style.display = 'none';
        return;
      }

      hinweisEl.textContent = 'Prüfe, was auf diesem Host für ' + grob.domain + ' möglich ist …';
      try {
        const antwort = await fetch('/api/system/umgebung?domain=' + encodeURIComponent(grob.domain), {
          headers: { Accept: 'application/json' },
        });
        if (!antwort.ok) {
          const grund = antwort.status === 403
            ? 'Keine Berechtigung für die Umgebungsprüfung (Recht settings.read).'
            : 'Umgebungsprüfung fehlgeschlagen (HTTP ' + antwort.status + ').';
          hinweisEl.textContent = grund + ' Die Installation kann trotzdem laufen, die Erreichbarkeit ist dann Handarbeit.';
          if (umgEl) umgEl.style.display = 'none';
          return;
        }
        zugangUmgebung = await antwort.json();
      } catch {
        hinweisEl.textContent = 'Umgebungsprüfung nicht erreichbar. Die Installation kann trotzdem laufen, die Erreichbarkeit ist dann Handarbeit.';
        if (umgEl) umgEl.style.display = 'none';
        return;
      }

      hinweisEl.textContent = '';
      if (!umgEl || !befundEl || !fazitEl) return;
      umgEl.style.display = 'flex';
      const u = zugangUmgebung;
      const teile = [];
      if (u.plesk?.vorhanden) teile.push('Plesk ' + (u.plesk.version ?? '(Version unbekannt)'));
      if (u.proxy?.art) teile.push('Proxy: ' + u.proxy.art);
      const dns = u.dns ?? {};
      // Der wichtigste Satz im ganzen Dialog: wem gehoert das DNS?
      if (dns.liegtBei === 'extern') {
        teile.push('DNS beim externen Anbieter (' + (dns.nameserver?.[0] ?? 'unbekannt') + ')');
      } else if (dns.liegtBei === 'plesk') {
        teile.push('DNS in Plesk');
      } else if (dns.liegtBei) {
        teile.push('DNS: ' + dns.liegtBei);
      }
      befundEl.textContent = teile.length ? teile.join(' · ') : 'Umgebung nicht bestimmbar.';
      fazitEl.textContent = u.fazit ?? '';
    }

    // --- Docker-Tab: Stand holen und anzeigen ------------------------------
    // Fragt beim Oeffnen des Tabs den Helfer (GET /api/swords/:id/docker-update).
    // Faellt die Abfrage aus, steht das da - statt einer leeren Box, die wie
    // "kein Update" aussieht.
    let upStateInfo = {};        // letzter Zustand aus openUpdateModal
    let dockerStand = null;      // Antwort des Helfers, fuer buildSource
    let dockerDienst = null;     // welcher Dienst (nc-app)
    async function dockerTabLaden(neu = true) {
      const standEl = document.getElementById('upDkStand');
      const backupEl = document.getElementById('upDkBackup');
      const warnEl = document.getElementById('upDkWarn');
      const startBtn = document.getElementById('upStart');
      if (!standEl || !upSword) return;
      if (neu) {
        dockerStand = null;
        standEl.innerHTML = '<span class="meta">Wird geprüft…</span>';
        backupEl.textContent = '';
        warnEl.style.display = 'none';
        if (startBtn) startBtn.disabled = true;
      }
      let d;
      try {
        const r = await api(`/api/swords/${upSword.id}/docker-update`);
        if (r.status !== 200) throw new Error(r.data?.error ?? ('HTTP ' + r.status));
        d = r.data.info;
      } catch (err) {
        standEl.innerHTML = '<span class="meta">Prüfung fehlgeschlagen: ' + esc(err.message) + '</span>';
        if (startBtn) startBtn.disabled = true;
        return;
      }
      dockerStand = d;
      dockerDienst = d.service;
      document.getElementById('upDkService').textContent = d.service ?? '—';
      standEl.textContent = 'Installiert: ' + (d.currentTag ?? '—') +
        (d.updateAvailable ? '  →  verfügbar: ' + (d.latestTag ?? '—') : '  (aktuell)');
      backupEl.textContent = d.backupPath
        ? 'Letztes DB-Backup: ' + d.backupAgeHours + ' h alt (' + d.backupPath.split('/').pop() + ')'
        : 'Kein DB-Backup gefunden';
      // Ohne Backup gibt es keinen Rueckweg - der Helfer lehnt dann ab, und
      // der Knopf soll das vorher zeigen, nicht erst nach dem Klick.
      if (!d.backupPath) {
        warnEl.style.display = 'block';
        warnEl.textContent = '⚠ Ohne DB-Backup lehnt der Helfer das Update ab ' +
          '(ein Image-Downgrade ist danach nicht möglich).';
      } else if (d.updateAvailable) {
        warnEl.style.display = 'block';
        warnEl.textContent = '⚠ ' + upSword.name + ' ist für ~1–2 Minuten nicht erreichbar. ' +
          'Die Datenbank wird auf das neue Schema gehoben.';
      } else {
        warnEl.style.display = 'none';
      }
      if (startBtn) {
        startBtn.disabled = !d.updateAvailable || !d.backupPath;
        startBtn.textContent = d.updateAvailable ? 'Update auf ' + d.latestTag + ' starten' : 'Bereits aktuell';
      }
      // Der Preflight wurde beim Oeffnen gerendert - da war dockerStand noch
      // null. Ohne diesen Nachlauf fehlen Image-Stand und Backup-Zeile darin.
      if (upMode === 'update' && upSword && controlKindVonSword(upSword) === 'docker') {
        renderPreflight(upSword, upStateInfo);
      }
    }

    // --- Upload-Tab: Datei wählen, prüfen, per XHR mit Fortschritt senden ---
    const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;   // 2 GB

    function isZip(file) {
      return /\.zip$/i.test(file.name || '');
    }

    // Archive-Erkennung im Browser (2026-10-18): ZIP, .tar.gz, .tgz.
    // Die verbindliche Pruefung macht der Server am INHALT (Magic Bytes) -
    // hier wird nur offensichtlicher Unsinn abgefangen, damit der Nutzer
    // nicht 2 GB hochlaedt und erst dann eine Fehlermeldung sieht.
    // Archive-Erkennung im Browser (2026-10-18): ZIP und Tarballs (.tar.gz,
    // .tgz, .tar.xz, .txz, .tar.bz2) - TS6 liefert z.B. ausschliesslich .tar.xz.
    // Die verbindliche Pruefung macht der Server am INHALT (Magic Bytes) -
    // hier wird nur offensichtlicher Unsinn abgefangen, damit der Nutzer
    // nicht 2 GB hochlaedt und erst dann eine Fehlermeldung sieht.
    function isArchive(file) {
      return /(\.zip|\.tar\.gz|\.tar\.xz|\.tar\.bz2|\.tgz|\.txz)$/i.test(file.name || '');
    }

    function archiveLabel(file) {
      const n = String(file?.name ?? '').toLowerCase();
      if (n.endsWith('.tar.gz') || n.endsWith('.tgz')) return 'Tarball (gzip)';
      if (n.endsWith('.tar.xz') || n.endsWith('.txz')) return 'Tarball (xz)';
      if (n.endsWith('.tar.bz2')) return 'Tarball (bzip2)';
      if (n.endsWith('.zip')) return 'ZIP';
      return 'Archiv';
    }

    function resetUpload(clearInput = true) {
      upUpload = null;
      if (clearInput) {
        const input = document.getElementById('upFile');
        if (input) input.value = '';
      }
      document.getElementById('upFileInfo').style.display = 'none';
      document.getElementById('upFileName').textContent = '';
      document.getElementById('upFileMeta').textContent = '';
      document.getElementById('upUploadWrap').style.display = 'none';
      document.getElementById('upUploadMsg').style.display = 'none';
      document.getElementById('upUploadMsg').textContent = '';
      document.getElementById('upUploadBar').style.width = '0%';
      const dz = document.getElementById('upDrop');
      dz.classList.remove('over', 'ok');
    }

    function setUploadFile(file) {
      resetUpload(false);
      if (!file) return;
      if (!isArchive(file)) { toast('Nur .zip, .tar.gz, .tar.xz, .tar.bz2, .tgz oder .txz erlaubt.'); return; }
      if (file.size > MAX_UPLOAD_BYTES) {
        toast('Datei ist zu groß (' + fmtBytes(file.size) + '). Maximum 2 GB.');
        return;
      }
      upUpload = { file, uploadId: null };
      document.getElementById('upDrop').classList.add('ok');
      document.getElementById('upFileInfo').style.display = 'flex';
      document.getElementById('upFileName').textContent = file.name;
      document.getElementById('upFileMeta').textContent = fmtBytes(file.size) + ' · ' + archiveLabel(file);
    }

    // XHR statt fetch – nur so gibt es echten Upload-Fortschritt.
    function uploadZip(onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/uploads', true);
        xhr.withCredentials = true;            // Session-Cookie mitschicken
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
        };
        xhr.onload = () => {
          let data = {};
          try { data = JSON.parse(xhr.responseText); } catch {}
          if (xhr.status === 201 && data.id) resolve(data);
          else reject(new Error(data.error || ('Upload fehlgeschlagen (' + xhr.status + ').')));
        };
        xhr.onerror = () => reject(new Error('Netzwerkfehler beim Upload.'));
        const fd = new FormData();
        fd.append('file', upUpload.file, upUpload.file.name);
        // Rack-Kontext mitschicken (2026-10-18): Die Inhaltspruefung ist
        // spielabhaengig - ein TS6-Archiv wird gegen tsserver geprueft, ein
        // Modpack gegen mods/. Beim Update ist das Rack des Swords bekannt.
        const rackId = upSword?.rack ?? selectedRack?.id ?? null;
        if (rackId) fd.append('rackId', rackId);
        xhr.send(fd);
      });
    }

    function releaseBadge(rt) {
      if (rt === 1) return '<span class="badge rel">release</span>';
      if (rt === 2) return '<span class="badge beta">beta</span>';
      return '<span class="badge alpha">alpha</span>';
    }
    function fmtBytes(n) {
      if (!n) return '';
      const mb = n / 1048576;
      return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb.toFixed(1) + ' MB';
    }
    function fmtDate(iso) {
      if (!iso) return '';
      return String(iso).slice(0, 10);
    }
    function fmtNum(n) {
      return n == null ? '' : Number(n).toLocaleString('de-DE');
    }

    async function searchCurseForge() {
      const q = document.getElementById('cfQuery').value.trim();
      const box = document.getElementById('cfResults');
      if (!q) { toast('Bitte einen Suchbegriff eingeben.'); return; }
      box.innerHTML = '<div class="item"><span class="meta">Suche…</span></div>';
      const { status, data } = await api(`/api/curseforge/search?q=${encodeURIComponent(q)}`);
      if (status !== 200) {
        box.innerHTML = `<div class="item"><span class="meta">Fehler: ${esc(data.error ?? status)}</span></div>`;
        return;
      }
      if (!Array.isArray(data) || data.length === 0) {
        box.innerHTML = '<div class="item"><span class="meta">Keine Treffer.</span></div>';
        return;
      }
      box.innerHTML = data.map((m) => `<div class="item" data-mid="${esc(m.id)}">
        ${m.logo ? `<img src="${esc(m.logo)}" alt="" />` : '<img alt="" />'}
        <div class="grow"><div>${esc(m.name)}</div>
          <div class="meta">${esc(m.summary ?? '')}</div></div>
        <div class="meta">↓ ${fmtNum(m.downloadCount)}</div>
      </div>`).join('');
      box.querySelectorAll('.item').forEach((it) => {
        it.addEventListener('click', () => {
          box.querySelectorAll('.item').forEach((x) => x.classList.remove('sel'));
          it.classList.add('sel');
          const mod = data.find((m) => String(m.id) === it.dataset.mid);
          loadFiles(mod);
        });
      });
    }

    async function loadFiles(mod) {
      const box = document.getElementById('cfFiles');
      cfState.mod = mod;
      cfState.file = null;
      box.innerHTML = '<div class="item"><span class="meta">Lade Versionen…</span></div>';
      const { status, data } = await api(`/api/curseforge/mod/${encodeURIComponent(mod.id)}/files`);
      if (status !== 200) {
        box.innerHTML = `<div class="item"><span class="meta">Fehler: ${esc(data.error ?? status)}</span></div>`;
        return;
      }
      const files = (Array.isArray(data) ? data : []).slice()
        .sort((a, b) => String(b.fileDate ?? '').localeCompare(String(a.fileDate ?? '')));
      if (files.length === 0) {
        box.innerHTML = '<div class="item"><span class="meta">Keine Dateien gefunden.</span></div>';
        return;
      }
      box.innerHTML = files.map((f) => `<div class="item" data-fid="${esc(f.id)}">
        <div class="grow"><div>${esc(f.displayName ?? f.fileName)}</div>
          <div class="meta">${esc(fmtDate(f.fileDate))} · ${esc(fmtBytes(f.fileLength))} · ${esc((f.gameVersions ?? []).slice(0, 3).join(', '))}</div></div>
        ${releaseBadge(f.releaseType)}
      </div>`).join('');
      box.querySelectorAll('.item').forEach((it) => {
        it.addEventListener('click', () => {
          box.querySelectorAll('.item').forEach((x) => x.classList.remove('sel'));
          it.classList.add('sel');
          cfState.file = files.find((f) => String(f.id) === it.dataset.fid);
        });
      });
    }

    function buildSource(tab) {
      // Docker (2026-11-26): kein Archiv, kein Pfad - der Helfer liest das
      // Image selbst aus der Compose-Datei. Was hier durchkommt, ist nur der
      // Ziel-Tag; der Server validiert ihn erneut und der Helfer nochmal.
      if (tab === 'docker') {
        if (!dockerStand) throw new Error('Stand noch nicht geladen - bitte kurz warten.');
        if (!dockerStand.updateAvailable) throw new Error('Das Image ist bereits aktuell.');
        if (!dockerStand.backupPath) throw new Error('Ohne DB-Backup ist kein Update möglich.');
        return { type: 'docker', dienst: dockerStand.service, tag: dockerStand.latestTag };
      }
      if (tab === 'zip') {
        const path = document.getElementById('zipPath').value.trim();
        if (!path) throw new Error('Bitte den Serverpfad zur ZIP angeben.');
        return { type: 'zip', path };
      }
      if (tab === 'upload') {
        if (!upUpload || !upUpload.uploadId) throw new Error('Bitte zuerst eine ZIP-Datei hochladen.');
        return upMode === 'update'
          ? { uploadId: upUpload.uploadId }
          : { type: 'upload', uploadId: upUpload.uploadId };
      }
      // Beim Update steht das Rack im Sword (das Panel kennt es laengst); der
      // Rack-Picker ist dort ausgeblendet und selectedRack bewusst null. Vorher
      // warf dieser Zweig dann "Bitte zuerst ein Rack auswaehlen" - eine Frage,
      // deren Antwort feststand (live 2026-10-31 an 7d2d).
      const rack = (upMode === 'update' && upSword)
        ? (racksCache.find((r) => r.id === upSword.rack) ?? selectedRack)
        : selectedRack;
      if (tab === 'compose') {
        // Compose-Stack (Immich, 2026-12-05): die Armory laedt die Compose-Datei
        // selbst aus dem Release des Racks. Deshalb geht hier NUR der Typ mit -
        // Pfad, Repo und Dateiname kommen ausschliesslich vom Server aus dem
        // Rack. Wuerde das Frontend sie mitschicken, koennte es sie auch
        // aendern; dann waere der Zielpfad nicht mehr die Entscheidung des
        // Servers, sondern die des Browsers.
        if (!rack) throw new Error('Bitte zuerst ein Rack auswählen.');
        if (rack.kind !== 'compose') throw new Error('Das gewählte Rack ist kein Compose-Stack.');
        // Erreichbarkeit (1.8.0): nur schicken, was der Betreiber WIRKLICH
        // gesagt hat. Kein Default im Frontend - ob eine Domain noetig ist,
        // entscheidet der Server aus dem Rack, nicht das Formular.
        const quelle = { type: "compose" };
        if (rack.zugang) {
          const modusEl = document.getElementById('upZugangModus');
          const domEl = document.getElementById('upZugangDomain');
          const modus = modusEl?.value || rack.zugang.standardModus || null;
          const dom = String(domEl?.value ?? '').trim().toLowerCase();
          const grob = zugangDomainGrob(dom);
          const domainNoetig = rack.zugang.domainPflicht === true && modus !== 'port';
          if (domainNoetig && !grob.ok) {
            throw new Error(grob.leer
              ? 'Dieser Dienst braucht eine Domain — bitte oben eintragen.'
              : grob.text);
          }
          if (dom && !grob.ok) throw new Error(grob.text);
          if (modus) quelle.zugangModus = modus;
          if (grob.ok) quelle.zugangDomain = grob.domain;
        }
        return quelle;
      }
      if (tab === 'github') {
        // GitHub-Rack (z.B. TeamSpeak 6): Repo und Dateiname stehen im Rack,
        // das Panel muss sie nur mitschicken. Der Server prueft sie erneut -
        // was hier steht, ist keine Zusicherung.
        if (!rack) throw new Error('Bitte zuerst ein Rack auswählen.');
        if (!rack.source?.url) throw new Error('Das gewählte Rack hat keine GitHub-URL.');
        return { type: 'github', rackId: rack.id, repo: rack.source.url, assetPattern: rack.source.assetPattern };
      }
      if (tab === 'steam') {
        if (!rack) throw new Error('Bitte zuerst ein Rack auswählen.');
        const appId = rack.source?.appId;
        if (!appId) throw new Error('Das gewählte Rack hat keine Steam-App-ID.');
        return { type: 'steam', rackId: rack.id, appId, branch: rack.source?.branch ?? 'public' };
      }
      if (!cfState.mod || !cfState.file) throw new Error('Bitte Modpack und Version auswählen.');
      const src = { type: 'curseforge', modId: cfState.mod.id, fileId: cfState.file.id };
      if (rack) src.rackId = rack.id;
      return src;
    }

    // --- Fortschrittsanzeige (Update & Installation teilen diese Logik) ------
    function stopPolling() {
      if (upPoll) { clearInterval(upPoll); upPoll = null; }
      if (upStatusPath) { const p = upStatusPath; upStatusPath = null; api(p); }
    }

    function showProgress(title) {
      document.getElementById('upForm').style.display = 'none';
      document.getElementById('upProgress').style.display = 'block';
      document.getElementById('upTitle').textContent = title;
      document.getElementById('upBar').style.width = '0%';
      document.getElementById('upBar').style.background = 'var(--accent)';
      document.getElementById('upPhase').textContent = 'Warten auf Server…';
      document.getElementById('upMessage').textContent = '';
      document.getElementById('upTimer').textContent = '';
      document.getElementById('upProgressClose').disabled = true;
    }

    let upAdminKeyShown = null;
    function renderProgress(st) {
      const phase = st.phase ?? 'unbekannt';
      // Vorrang fuer die SteamCMD-Phase (Download/Verifizierung/Installation) -
      // 'running' allein sagt dem Nutzer nichts. Prozent kommt dazu, sobald Steam
      // ihn liefert.
      const steamPhase = st.steamPhase ?? null;
      const steamPct = Number(st.steamPercent);
      let phaseText = phase;
      if (steamPhase && (phase === 'running' || phase === 'starting')) {
        phaseText = Number.isFinite(steamPct)
          ? steamPhase + ' (' + steamPct.toFixed(1).replace('.', ',') + ' %)'
          : steamPhase;
      } else if (phase === 'running' && Number.isFinite(Number(st.progress))) {
        phaseText = 'Läuft (' + Number(st.progress).toFixed(0) + ' %)';
      }
      document.getElementById('upPhase').textContent = phaseText;
      document.getElementById('upMessage').textContent = st.message ?? '';
      // art: der Installer meldet, um welche Sorte Einmalwert es geht.
      showAdminKey(st.result && st.result.adminKey, st.result && st.result.adminKeyArt);
      const bar = document.getElementById('upBar');
      const num = Number(st.progress);
      if (Number.isFinite(num)) {
        const pct = Math.max(0, Math.min(100, num));
        bar.style.width = pct + '%';
      }
      const box = document.getElementById('upStatus');
      box.classList.toggle('error', Boolean(st.error));
      const started = st.startedAt ? new Date(st.startedAt) : null;
      const ended = st.finishedAt ? new Date(st.finishedAt) : null;
      const from = started && !Number.isNaN(started.getTime()) ? started.getTime() : upStartedAtMs;
      const to = ended && !Number.isNaN(ended.getTime()) ? ended.getTime() : Date.now();
      if (from) document.getElementById('upTimer').textContent = 'läuft seit ' + fmtSince(from / 1000);
      if (st.error) {
        box.classList.remove('done');
        bar.style.background = 'var(--red)';
        if (!Number.isFinite(num)) bar.style.width = '100%';
        document.getElementById('upMessage').textContent = st.error;
      } else if (ended || phase === 'done' || phase === 'error') {
        bar.style.background = 'var(--green)';
        bar.style.width = '100%';
        box.classList.toggle('done', !st.error);
      }
    }

    // Admin-Schluessel (TeamSpeak-Erstinstall): nur einmal sichtbar, daher
    // direkt nach dem Install mit Kopier-Knopf anzeigen.
    // Die Beschriftung haengt am Dienst, nicht am Feld: derselbe Einmalwert
    // ist bei TeamSpeak ein Privilege-Key fuer den Client, bei einem
    // Compose-Stack (Vaultwarden) der Token fuer /admin. Vorher stand dort
    // immer der TeamSpeak-Text - bei einem Passwort-Tresor haette der Kunde
    // einen Schluessel in den TS-Client tippen sollen, den es dort nicht gibt.
    const ADMIN_KEY_TEXTE = {
      teamspeak: {
        label: 'Admin-Schlüssel (nur EINMAL sichtbar)',
        hint: 'Mit diesem Schlüssel im TeamSpeak-Client den Server als Admin übernehmen. Danach ist er ungültig.',
      },
      admin_token: {
        label: 'Admin-Token (nur EINMAL sichtbar)',
        hint: 'Damit unter /admin anmelden. Der Token steht in der .env; ändern lässt er sich dort. Er ist nicht wiederherstellbar - jetzt kopieren und sicher ablegen.',
      },
    };
    function showAdminKey(key, art) {
      const box = document.getElementById('upAdminKey');
      if (!box) return;
      if (!key) { box.style.display = 'none'; return; }
      if (upAdminKeyShown === key) return;
      upAdminKeyShown = key;
      const texte = ADMIN_KEY_TEXTE[art] ?? ADMIN_KEY_TEXTE.teamspeak;
      document.getElementById('upAdminKeyLabel').textContent = texte.label;
      document.getElementById('upAdminKeyHint').textContent = texte.hint;
      document.getElementById('upAdminKeyValue').textContent = key;
      box.style.display = 'block';
    }
    async function copyAdminKey() {
      const key = upAdminKeyShown;
      const btn = document.getElementById('upAdminKeyCopy');
      if (!key) return;
      try {
        await navigator.clipboard.writeText(key);
        btn.textContent = 'Kopiert \u2713';
      } catch (err) {
        const el = document.getElementById('upAdminKeyValue');
        const r = document.createRange(); r.selectNodeContents(el);
        const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
        btn.textContent = 'Markiert - Strg+C';
      }
      setTimeout(() => { btn.textContent = 'Kopieren'; }, 2500);
    }

    function startPolling(statusPath, { timeoutMs = 10 * 60 * 1000 } = {}) {
      upStatusPath = statusPath;
      upStartedAtMs = Date.now();
      let misses = 0;
      // Sofort fragen, danach im 2-Sekunden-Takt.
      const tick = async () => {
        const { status, data } = await api(statusPath);
        if (status !== 200) {
          misses += 1;
          if (misses >= 3) {
            document.getElementById('upMessage').textContent =
              'Status nicht lesbar: ' + (data.error ?? status);
          }
          return;
        }
        misses = 0;
        renderProgress(data);
        const done = Boolean(data.finishedAt) || data.phase === 'done' || data.phase === 'error';
        if (done) { stopPolling(); finishProgress(data); return; }
        if (Date.now() - upStartedAtMs > timeoutMs) {
          stopPolling();
          document.getElementById('upMessage').textContent =
            'Zeitüberschreitung — Status wird nicht mehr abgefragt.';
          document.getElementById('upProgressClose').disabled = false;
        }
      };
      upPoll = setInterval(tick, 2000);
      tick();
    }

    function finishProgress(st) {
      const box = document.getElementById('upStatus');
      document.getElementById('upPhase').textContent = st.error ? 'Fehlgeschlagen' : 'Abgeschlossen';
      box.classList.toggle('error', Boolean(st.error));
      box.classList.toggle('done', !st.error);
      const bar = document.getElementById('upBar');
      bar.style.background = st.error ? 'var(--red)' : 'var(--green)';
      if (!st.error) bar.style.width = '100%';
      document.getElementById('upProgressClose').disabled = false;
      // Der Toast sagte "Server ggf. neu starten" - das ist irrefuehrend: runUpdate
      // startet den Server selbst neu (updater.js:401, Phase 'starting') und wartet
      // auf den Done-Marker. Ob er hochkam, steht in st.result.started; das zeigt
      // renderUpdateResult() gleich darunter. Und die Karte hinter dem Dialog muss
      // den neuen Stand zeigen: upSword wird beim Oeffnen eingefroren (2026-11-07
      // live gemeldet - nach dem Update stand dort noch die alte Version).
      if (upMode === 'update' && !st.error) {
        toast(st.result && st.result.started === false
          ? 'Update abgeschlossen - Server startet nicht, siehe Ergebnis.'
          : 'Update abgeschlossen.');
        scheduleSwordsRefresh(200);
      }

      // Wizard Stufe 2: Ergebnis zeigen statt nur "fertig" melden.
      // Wo liegt das Backup? Kam der Server hoch? Das sind die zwei Fragen,
      // die nach einem Update wirklich zaehlen.
      if (upMode === 'update' && st.result) renderUpdateResult(st.result, st);
      if (upMode === 'install' && !st.error) {
        toast('Server angelegt.');
        // KEIN automatischer Reload, wenn ein Admin-Schluessel angezeigt wird -
        // der ist nur einmal sichtbar und darf nicht mit der Seite verschwinden.
        if (!upAdminKeyShown) setTimeout(() => location.reload(), 1200);
      }
    }

    // Zeigt nach dem Update, was tatsaechlich passiert ist. Grundlage ist
    // st.result aus runUpdate() (2026-10-18 ergaenzt) - vorher kam das
    // Ergebnis nie beim Panel an, die Meldung war nur "fertig".
    function renderUpdateResult(result, st) {
      const box = document.getElementById('upResult');
      const txt = document.getElementById('upResultText');
      if (!box || !txt) return;
      const rows = [];
      if (result.backup) {
        rows.push(`<div class="meta">Backup: <code class="pathhint">${esc(result.backup)}</code></div>`);
        if (Array.isArray(result.backupIncluded) && result.backupIncluded.length) {
          rows.push(`<div class="meta">Enthalten: ${esc(result.backupIncluded.join(', '))}</div>`);
        }
      } else {
        // Bugfix 2026-10-31: Vorher stand hier fest "keine der Pfade vorhanden" -
        // auch wenn das Backup an Rechten scheiterte ("tar: serversettings.xml:
        // Cannot open: Permission denied"). Das Panel behauptete damit einen
        // Grund, den es nicht kannte. Jetzt nur die belegte Aussage, plus der
        // Grund, wenn der Server ihn mitgeliefert hat.
        const why = result.backupError ? ` (${String(result.backupError).split('\n')[0]})` : '';
        rows.push(`<div class="meta">Backup: <b>keines erstellt</b>${esc(why)}</div>`);
      }
      if (result.pack) {
        const rep = Array.isArray(result.pack.replaced) ? result.pack.replaced.length : null;
        const skip = Array.isArray(result.pack.skipped) ? result.pack.skipped.length : null;
        if (rep !== null) {
          rows.push(`<div class="meta">Ersetzt: <b>${esc(String(rep))}</b> Einträge`
            + (skip !== null ? `, behalten/geschützt: <b>${esc(String(skip))}</b>` : '')
            + '</div>');
        }
      }
      if (result.started === false) {
        rows.push('<div class="meta" style="color:var(--red);">Server wurde NICHT gestartet - bitte Log prüfen.</div>');
      } else if (result.doneSeen === false) {
        rows.push('<div class="meta" style="color:var(--yellow);">Server gestartet, aber kein "Done (" innerhalb von 3 Min. - Log prüfen.</div>');
      } else if (result.started) {
        rows.push('<div class="meta" style="color:var(--green);">Server läuft ("Done (" gesehen).</div>');
      }
      if (st.error) {
        rows.push(`<div class="meta" style="color:var(--red);">Fehler: ${esc(st.error)}</div>`);
      }
      txt.innerHTML = rows.join('');
      box.style.display = 'block';
    }

    // --- Dialoge öffnen -----------------------------------------------------
    function openUpdateModal(sword, stateInfo = {}) {
      if (!can('sword.update')) return;
      stopPolling();
      upMode = 'update';
      upSword = sword;
      upStateInfo = stateInfo;   // fuer den Docker-Preflight-Nachlauf
      cfState = { mod: null, file: null };

      // Tab-Auswahl an das Rack des Swords binden (2026-10-18). Vorher wurde
      // hier nie applyRackTabs() gerufen - deshalb zeigte der Update-Dialog
      // bei TeamSpeak auch Steam und CurseForge, obwohl beides dort nicht
      // funktionieren kann. Das Sword kennt sein Rack (sword.rack).
      const swordRack = racksCache.find((r) => r.id === sword.rack) ?? null;
      selectedRack = null;            // Rack-Picker gehoert nur zum Neu-Anlegen
      applyRackTabs(swordRack, sword);
      document.getElementById('upTitle').textContent = 'Sword aktualisieren';
      document.getElementById('upStart').textContent = 'Update starten';
      document.getElementById('upRackFields').style.display = 'none';
      document.getElementById('upForm').style.display = 'block';
      document.getElementById('upProgress').style.display = 'none';
      document.getElementById('upProgressClose').disabled = true;
      document.getElementById('upPreflight').style.display = 'none';
      const resBox = document.getElementById('upResult');
      if (resBox) { resBox.style.display = 'none'; document.getElementById('upResultText').innerHTML = ''; }
      // Docker-Stand (2026-11-26) gilt pro Sword - beim Oeffnen verwerfen,
      // sonst zeigt der naechste Sword den Tag des vorigen.
      dockerStand = null;
      dockerDienst = null;
      const startBtnInit = document.getElementById('upStart');
      if (startBtnInit) { startBtnInit.disabled = false; startBtnInit.textContent = 'Update starten'; }
      document.getElementById('cfQuery').value = '';
      document.getElementById('zipPath').value = '';
      resetUpload();
      document.getElementById('cfResults').innerHTML =
        '<div class="item"><span class="meta">Noch keine Suche.</span></div>';
      document.getElementById('cfFiles').innerHTML =
        '<div class="item"><span class="meta">Erst ein Modpack auswählen.</span></div>';
      const warn = document.getElementById('upRunningWarn');
      if (stateInfo.running) {
        warn.style.display = 'block';
        warn.textContent = '⚠ Achtung: ' + sword.name +
          ' läuft gerade (' + (stateInfo.stateText || 'aktiv') +
          (stateInfo.since ? ', ' + stateInfo.since : '') +
          '). Das Update stoppt den Server, sichert ihn und startet ihn danach wieder.';
      } else {
        warn.style.display = 'none';
        warn.textContent = '';
      }
      // Kein hartes 'cf' mehr (2026-10-31): diese Zeile stand NACH
      // applyRackTabs() und ueberschrieb die dort gesetzte Tab-Wahl wieder auf
      // CurseForge. Ein 7d2d (Steam-Rack) oeffnete deshalb mit dem falschen Tab,
      // obwohl applyRackTabs ihn korrekt aktiviert hatte - live gemeldet.
      // Jetzt denselben Tab nehmen, den das Rack erlaubt.
      // GitHub-Racks: im Tab zeigen, WOHER geladen wird. Eine leere Box mit
      // "—" waere eine Frage ohne Antwort - Repo und Dateiname stehen im Rack.
      const ghRepo = document.getElementById('upGhRepo');
      const ghHint = document.getElementById('upGhHint');
      if (ghRepo) {
        if (swordRack?.installMethod === 'github' && swordRack.source?.url) {
          ghRepo.textContent = swordRack.source.url.replace(/^https?:\/\/github\.com\//, '');
          if (ghHint) ghHint.textContent = swordRack.source.assetPattern
            ? 'Datei: ' + swordRack.source.assetPattern
            : 'Die Datei wird direkt vom Projekt geladen.';
        } else {
          ghRepo.textContent = '—';
          if (ghHint) ghHint.textContent = 'Dieses Rack hat keine GitHub-Quelle.';
        }
      }
      upTab(tabsForStack(sword, swordRack)[0]);
      renderPreflight(sword, stateInfo);
      document.getElementById('updateModal').classList.add('open');
    }

    // --- Wizard Stufe 2: "Was passiert gleich?" -------------------------------
    // Zeigt VOR dem Start die Reihenfolge der Schritte, wo das Backup landet und
    // was NICHT ueberschrieben wird. Quelle: runUpdate() in app/updater.js -
    // die Schritte hier sind bewusst dieselben, keine erfundene Liste.
    function renderPreflight(sword, stateInfo = {}) {
      const box = document.getElementById('upPreflight');
      const txt = document.getElementById('upPreflightText');
      if (!box || !txt) return;

      // Docker-Stack (2026-11-26, live gemeldet): hier standen "ZIP entpacken",
      // "Neoforge pruefen" und "auf Done ( warten" - der Ablauf eines
      // Minecraft-Archivs. Bei Nextcloud ist das nicht ungenau, sondern falsch:
      // es wird kein ZIP entpackt und kein Java-Server gewartet.
      //
      // Der Preflight zeigt bei Docker, was der Helfer WIRKLICH tut. Die
      // Reihenfolge stammt aus armory-docker-update, nicht aus der Vorstellung.
      if (controlKindVonSword(sword) === 'docker') {
        dockerPreflight(sword, stateInfo);
        return;
      }

      const keep = Array.isArray(sword.update?.keep) && sword.update.keep.length
        ? sword.update.keep
        : null;
      const gen = sword.update?.keepGenerations ?? 2;
      const steps = [
        'Server stoppen und warten, bis er wirklich aus ist',
        'Backup nach <code class="pathhint">backups/</code> (nur bei gestopptem Server - sonst kein konsistenter Schnitt)',
        'ZIP entpacken und Inhalte ersetzen',
        'Neoforge-Version prüfen, ggf. <code class="pathhint">libraries/</code> neu aufbauen',
        'Server starten und auf <code>Done (</code> warten (max. 3 Min.)',
      ];
      const keepLine = keep
        ? `Behalten: <code class="pathhint">${esc(keep.join('</code>, <code class="pathhint">'))}</code>`
        : 'Es wird <b>alles</b> aus dem Pack übernommen (keine Ausnahmen konfiguriert).';
      const running = stateInfo.running
        ? `<div class="meta" style="margin-top:8px;">Server läuft gerade - er wird für das Update gestoppt und danach wieder gestartet.</div>`
        : `<div class="meta" style="margin-top:8px;">Server ist aktuell gestoppt.</div>`;
      txt.innerHTML =
        `<div style="font-weight:600;margin-bottom:6px;">Ablauf beim Start</div>`
        + `<ol style="margin:0 0 8px 18px;padding:0;font-size:13px;">`
        + steps.map((s) => `<li>${s}</li>`).join('')
        + `</ol>`
        + `<div class="meta">${keepLine}</div>`
        + `<div class="meta" style="margin-top:4px;">Backup-Generationen behalten: <b>${esc(String(gen))}</b> - ältere werden danach gelöscht.</div>`
        + (sword.installedVersion
          ? `<div class="meta" style="margin-top:4px;">Aktuell installiert: <b>v${esc(sword.installedVersion)}</b></div>`
          : '')
        + running;
      box.style.display = 'block';
    }

    // Kontrolltyp eines Swords: 'docker' fuer Compose-Stacks, sonst null.
    // Dieselbe Aussage wie controlKind im Server (app/control.js) - hier nur
    // fuer die Anzeige, damit der Preflight den richtigen Ablauf zeigt.
    function controlKindVonSword(sword) {
      return sword?.control?.type === 'docker' ? 'docker' : null;
    }

    // Preflight fuer einen Docker-Stack. Die Schritte stehen so im Helfer
    // /usr/local/bin/armory-docker-update - keine erfundene Liste.
    function dockerPreflight(sword, stateInfo = {}) {
      const txt = document.getElementById('upPreflightText');
      if (!txt) return;
      const dienste = Array.isArray(sword.control?.services) ? sword.control.services : [];
      const bleibt = dienste.filter((d) => d !== dockerDienst);
      const d = dockerStand;
      const steps = [
        'Prüfen, ob ein frisches DB-Backup existiert – sonst Abbruch, bevor etwas angefasst wird',
        'Alte <code class="pathhint">docker-compose.yml</code> sichern und das laufende Image als <code class="pathhint">alt-preupdate</code> markieren',
        'Neuen Image-Tag in die Compose-Datei schreiben',
        'Image ziehen (<code class="pathhint">docker compose pull</code>)',
        bleibt.length
          ? 'Nur <code class="pathhint">' + esc(dockerDienst ?? 'den Dienst') + '</code> neu erstellen – ' +
            esc(bleibt.join(', ')) + ' laufen weiter'
          : 'Container neu erstellen',
        'Nextcloud hebt beim Start die Datenbank auf das neue Schema',
      ];
      const stand = d
        ? `<div class="meta">Image: <code class="pathhint">${esc(d.currentTag ?? '—')}</code>`
          + (d.updateAvailable ? ` → <code class="pathhint">${esc(d.latestTag ?? '—')}</code>` : ' (aktuell)')
          + `</div>`
        : '';
      const backup = d?.backupPath
        ? `<div class="meta">Rückweg: DB-Backup von vor ${esc(String(d.backupAgeHours))} h (<code class="pathhint">${esc(d.backupPath.split('/').pop())}</code>)</div>`
        : '<div class="meta">Rückweg: <b>kein DB-Backup vorhanden</b> - der Helfer lehnt dann ab.</div>';
      const running = stateInfo.running
        ? `<div class="meta" style="margin-top:8px;">${esc(sword.name)} läuft gerade und ist während des Updates für ~1–2 Minuten nicht erreichbar.</div>`
        : `<div class="meta" style="margin-top:8px;">${esc(sword.name)} ist aktuell gestoppt.</div>`;
      txt.innerHTML =
        `<div style="font-weight:600;margin-bottom:6px;">Ablauf beim Start</div>`
        + `<ol style="margin:0 0 8px 18px;padding:0;font-size:13px;">`
        + steps.map((s) => `<li>${s}</li>`).join('')
        + `</ol>`
        + stand + backup
        + `<div class="meta" style="margin-top:4px;">Ein Zurück auf das alte Image ist nach dem Schema-Upgrade nicht möglich - der Rückweg ist das Backup.</div>`
        + running;
      document.getElementById('upPreflight').style.display = 'block';
    }

    // --- Sword entfernen + EULA nachtragen (nur Admin) ---------------------
    let removeSwordRef = null;

    // --- Version nachtragen (moderator) -------------------------------------
    let versionSwordRef = null;

    // Admin-Token nachtraeglich anzeigen. Das Modal zeigt den Wert in einem
    // readonly-Feld statt als Textknoten: so laesst er sich markieren und
    // kopieren, ohne dass ein versehentlicher Klick daneben ihn schliesst.
    // Der Wert wird nie in den Titel oder in ein Attribut geschrieben.
    function openAdminKeyModal(sword, token, art) {
      document.getElementById('adminKeyTitle').textContent =
        '🔑 Admin-Token — ' + (sword.name ?? sword.id);
      document.getElementById('adminKeyHint').textContent =
        'Damit unter /admin anmelden. Der Token steht in der .env der Instanz; '
        + 'ändern lässt er sich dort. Er ist nicht wiederherstellbar — jetzt '
        + 'kopieren und sicher ablegen.';
      const feld = document.getElementById('adminKeyValue');
      feld.value = token;
      document.getElementById('adminKeyCopy').textContent = 'Kopieren';
      document.getElementById('adminKeyModal').classList.add('open');
    }

    document.getElementById('adminKeyClose').addEventListener('click', () => {
      document.getElementById('adminKeyModal').classList.remove('open');
      // Wert beim Schliessen aus dem Feld nehmen - sonst steht er im DOM,
      // bis die Seite neu geladen wird.
      document.getElementById('adminKeyValue').value = '';
    });
    document.getElementById('adminKeyModalX').addEventListener('click', () => {
      document.getElementById('adminKeyModal').classList.remove('open');
      document.getElementById('adminKeyValue').value = '';
    });
    document.getElementById('adminKeyCopy').addEventListener('click', async () => {
      const feld = document.getElementById('adminKeyValue');
      const btn = document.getElementById('adminKeyCopy');
      if (!feld.value) return;
      try {
        await navigator.clipboard.writeText(feld.value);
        btn.textContent = 'Kopiert \u2713';
      } catch (err) {
        // Ohne Clipboard-Recht (http, alter Browser): markieren statt kopieren.
        feld.select();
        btn.textContent = 'Markiert - Strg+C';
      }
      setTimeout(() => { btn.textContent = 'Kopieren'; }, 2500);
    });

    function openVersionModal(sword) {
      if (!can('sword.config.write')) return;
      versionSwordRef = sword;
      document.getElementById('versionSwordInfo').textContent =
        'Aktuell: v' + (sword.installedVersion ?? '—') + ' (' + (sword.installedVersionSource ?? 'unbekannt') + ')';
      const inp = document.getElementById('versionInput');
      inp.value = sword.installedVersion ?? '';
      // Soll-Version vorbelegen (leer = keine eingetragen).
      const tgt = document.getElementById('targetInput');
      if (tgt) tgt.value = sword.update?.availableVersion ?? '';
      // CurseForge-Pack-Nummer vorbelegen (2026-10-19). Leer = nicht gesetzt.
      const pidEl = document.getElementById('projectIdInput');
      if (pidEl) pidEl.value = sword.update?.projectId ?? '';
      document.getElementById('versionConfirm').disabled = !inp.value.trim();
      document.getElementById('versionModal').classList.add('open');
      inp.focus();
    }

    document.getElementById('versionInput').addEventListener('input', (e) => {
      document.getElementById('versionConfirm').disabled = !e.target.value.trim();
    });

    document.getElementById('versionCancel').addEventListener('click', () => {
      document.getElementById('versionModal').classList.remove('open');
      versionSwordRef = null;
    });

    document.getElementById('versionConfirm').addEventListener('click', async () => {
      if (!versionSwordRef) return;
      const btn = document.getElementById('versionConfirm');
      const version = document.getElementById('versionInput').value.trim();
      if (!version) return;
      btn.disabled = true;
      const { status, data } = await api(`/api/swords/${encodeURIComponent(versionSwordRef.id)}/version`, {
        method: 'PUT', body: JSON.stringify({ version }),
      });
      btn.disabled = false;
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));

      // Soll-Version separat (eigene Route) - nur senden, wenn sie sich aendert.
      const targetEl = document.getElementById('targetInput');
      const target = targetEl ? targetEl.value.trim() : '';
      const before = versionSwordRef.update?.availableVersion ?? '';
      let targetNote = '';
      if (targetEl && target !== before) {
        const r2 = await api(`/api/swords/${encodeURIComponent(versionSwordRef.id)}/target-version`, {
          method: 'POST', body: JSON.stringify({ version: target }),
        });
        if (r2.status !== 200) {
          toast('Version gespeichert, Soll-Version aber NICHT: ' + (r2.data.error ?? r2.status));
          scheduleSwordsRefresh(200);
          return;
        }
        targetNote = target ? ` · Soll: ${target}` : ' · Soll-Version gelöscht';
      }

      // CurseForge-Pack-Nummer separat (eigene Route) - nur bei Änderung senden.
      const pidEl = document.getElementById('projectIdInput');
      const pid = pidEl ? pidEl.value.trim() : '';
      const pidBefore = String(versionSwordRef.update?.projectId ?? '');
      let pidNote = '';
      if (pidEl && pid !== pidBefore) {
        const r3 = await api(`/api/swords/${encodeURIComponent(versionSwordRef.id)}/project-id`, {
          method: 'POST', body: JSON.stringify({ projectId: pid }),
        });
        if (r3.status !== 200) {
          toast('Version gespeichert, Pack-Nummer aber NICHT: ' + (r3.data.error ?? r3.status));
          scheduleSwordsRefresh(200);
          return;
        }
        pidNote = pid ? ` · Pack-Nr.: ${pid}` : ' · Pack-Nummer gelöscht';
        // Nummer gesetzt: sofort gegentesten, damit man den Effekt sieht.
        if (pid) {
          const chk = await api(`/api/swords/${encodeURIComponent(versionSwordRef.id)}/version-check`, { method: 'POST' });
          const st = chk.data?.state;
          const why = chk.data?.reason;
          if (st === 'unknown' && why) pidNote += ` (Prüfung: ${why})`;
        }
      }

      toast('Version gespeichert: ' + version + targetNote + pidNote);
      document.getElementById('versionModal').classList.remove('open');
      versionSwordRef = null;
      scheduleSwordsRefresh(200);
    });

    function openRemoveModal(sword) {
      if (!can('sword.delete')) return;
      removeSwordRef = sword;
      const chk = document.getElementById('removeFiles');
      chk.checked = false; // sicherer Default: Ordner/Welt behalten (deleteFiles=false)
      document.getElementById('removeWarn').innerHTML =
        'Achtung: <strong>' + esc(sword.name) + '</strong> wird aus der Verwaltung entfernt.';
      document.getElementById('removeModal').classList.add('open');
    }

    document.getElementById('removeCancel').addEventListener('click', () => {
      document.getElementById('removeModal').classList.remove('open');
      removeSwordRef = null;
    });

    document.getElementById('removeFiles').addEventListener('change', (e) => {
      document.getElementById('removeWarn').innerHTML = e.target.checked
        ? 'Achtung: <strong>' + esc(removeSwordRef?.name ?? 'Sword') + '</strong> wird aus der Verwaltung entfernt. '
          + 'Der Server wird vorher gestoppt und der Server-Ordner inklusive Welt '
          + '<strong>unwiderruflich gelöscht</strong>.'
        : 'Achtung: <strong>' + esc(removeSwordRef?.name ?? 'Sword') + '</strong> wird aus der Verwaltung entfernt.';
    });

    document.getElementById('removeConfirm').addEventListener('click', async () => {
      if (!removeSwordRef) return;
      const sword = removeSwordRef;
      const deleteFiles = document.getElementById('removeFiles').checked;
      const btn = document.getElementById('removeConfirm');
      btn.disabled = true;
      const { status, data } = await api(`/api/swords/${encodeURIComponent(sword.id)}`, {
        method: 'DELETE', body: JSON.stringify({ deleteFiles }),
      });
      btn.disabled = false;
      if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
      toast(deleteFiles ? 'Server entfernt.' : 'Server entfernt, Ordner behalten.');
      document.getElementById('removeModal').classList.remove('open');
      removeSwordRef = null;
      await reloadSwords();
    });

    function openEulaModal(sword) {
      if (!can('sword.eula')) return;
      removeSwordRef = sword; // hier als generischer Sword-Verweis genutzt
      const chk = document.getElementById('eulaAccept');
      chk.checked = false; // bewusst nicht vorausgewaehlt
      document.getElementById('eulaConfirm').disabled = true;
      document.getElementById('eulaSwordInfo').textContent =
        'Für ' + sword.name + ' wird eula=true in der eula.txt des Server-Ordners gesetzt.';
      document.getElementById('eulaModal').classList.add('open');
    }

    document.getElementById('eulaAccept').addEventListener('change', (e) => {
      document.getElementById('eulaConfirm').disabled = !e.target.checked;
    });

    document.getElementById('eulaCancel').addEventListener('click', () => {
      document.getElementById('eulaModal').classList.remove('open');
      removeSwordRef = null;
    });

    document.getElementById('eulaConfirm').addEventListener('click', async () => {
      if (!removeSwordRef) return;
      const btn = document.getElementById('eulaConfirm');
      btn.disabled = true;
      const { status, data } = await api(`/api/swords/${encodeURIComponent(removeSwordRef.id)}/eula`, {
        method: 'POST', body: JSON.stringify({ acceptEula: true }),
      });
      if (status !== 200) { btn.disabled = false; return toast('Fehler: ' + (data.error ?? status)); }
      toast('EULA akzeptiert.');
      document.getElementById('eulaModal').classList.remove('open');
      removeSwordRef = null;
      await reloadSwords();
    });

    async function reloadSwords() {
      // Namen mitladen, BEVOR gezeichnet wird: sonst steht beim ersten Bild
      // "Arsenal #6" und erst beim naechsten Neuladen der Name.
      await ladeArsenalNamen();
      const { data: swords } = await api('/api/swords');
      allSwords = Array.isArray(swords) ? swords : [];
      if (document.getElementById('rackList')) renderSidebar();
      applyRackFilter();
    }

    function openNewSwordModal() {
      if (!can('sword.create')) return;
      stopPolling();
      upMode = 'install';
      upSword = null;
      cfState = { mod: null, file: null };
      document.getElementById('upTitle').textContent = 'Neuer Server';
      document.getElementById('upStart').textContent = 'Installation starten';
      document.getElementById('upRackFields').style.display = 'block';
      const picker = document.getElementById('rackPicker');
      if (picker) picker.style.display = 'block';
      selectedRack = null;
      applyRackTabs(null);   // alle Tabs sichtbar, bis ein Rack gewaehlt ist
      // Sidebar-Kontext: wenn ein Rack aktiv ist, nur dieses anbieten und vorwaehlen.
      const preset = activeRack();
      loadRackPicker(preset ? preset.id : null).then(() => {
        if (preset) selectRack(preset.id);
      });
      document.getElementById('upRunningWarn').style.display = 'none';
      document.getElementById('upForm').style.display = 'block';
      document.getElementById('upProgress').style.display = 'none';
      document.getElementById('upProgressClose').disabled = true;
      document.getElementById('nrId').value = '';
      document.getElementById('nrName').value = '';
      document.getElementById('nrPort').value = '';
      const rootResetEl = document.getElementById('nrRoot');
      if (rootResetEl) rootResetEl.value = '';
      const eulaBox = document.getElementById('nrEula');
      if (eulaBox) eulaBox.checked = false; // bewusst nicht vorausgewaehlt
      document.getElementById('cfQuery').value = '';
      document.getElementById('zipPath').value = '';
      resetUpload();
      document.getElementById('cfResults').innerHTML =
        '<div class="item"><span class="meta">Noch keine Suche.</span></div>';
      document.getElementById('cfFiles').innerHTML =
        '<div class="item"><span class="meta">Erst ein Modpack auswählen.</span></div>';
      upTab('cf');
      document.getElementById('updateModal').classList.add('open');
    }

    function closeUpdateModal() {
      stopPolling();
      document.getElementById('updateModal').classList.remove('open');
    }

    async function startAction() {
      const tab = document.querySelector('#upTabs button.active')?.dataset.tab ?? 'cf';

      // Upload-Tab: erst die Datei senden, dann mit der neuen uploadId weitermachen.
      if (tab === 'upload' && (!upUpload || !upUpload.uploadId)) {
        if (!upUpload || !upUpload.file) { toast('Bitte zuerst eine ZIP-Datei auswählen.'); return; }
        const btn0 = document.getElementById('upStart');
        const wrap = document.getElementById('upUploadWrap');
        const msg = document.getElementById('upUploadMsg');
        const bar = document.getElementById('upUploadBar');
        btn0.disabled = true;
        wrap.style.display = 'block';
        msg.style.display = 'block';
        msg.textContent = 'Upload läuft… 0%';
        bar.style.width = '0%';
        try {
          const res = await uploadZip((pct) => {
            bar.style.width = pct + '%';
            msg.textContent = 'Upload läuft… ' + pct + '%';
          });
          upUpload.uploadId = res.id;
          bar.style.width = '100%';
          msg.textContent = 'Upload abgeschlossen.';
        } catch (err) {
          toast(err.message);
          bar.style.width = '0%';
          msg.style.display = 'none';
          btn0.disabled = false;
          return;
        }
        btn0.disabled = false;
      }

      let source;
      try { source = buildSource(tab); }
      catch (err) { toast(err.message); return; }

      // Docker-Update laeuft ueber einen eigenen Endpunkt: der Helfer antwortet
      // erst, wenn der Container wieder laeuft (kein 202/Polling). Deshalb hier
      // ein eigener Zweig - sonst wuerde er auf einen Fortschrittspfad warten,
      // den es nicht gibt.
      if (upMode === 'update' && source.type === 'docker') {
        const btn = document.getElementById('upStart');
        btn.disabled = true;
        btn.textContent = 'Update läuft…';
        const standEl = document.getElementById('upDkStand');
        if (standEl) standEl.innerHTML = '<span class="meta">Image wird gezogen und Container neu erstellt… (1–2 Minuten)</span>';
        try {
          const { status, data } = await api(`/api/swords/${upSword.id}/docker-update`, {
            method: 'POST', body: JSON.stringify({ dienst: source.dienst, tag: source.tag }),
          });
          if (status !== 200) throw new Error(data?.error ?? ('HTTP ' + status));
          toast(upSword.name + ' auf ' + source.tag + ' aktualisiert.');
          // Modal schliessen und Liste neu laden - die Versionsanzeige kommt
          // vom Server, nicht aus dem lokalen Zustand.
          document.getElementById('updateModal')?.classList.remove('open');
          await reloadSwords();
          return;   // wichtig: NICHT in den 202/Zweig darunter fallen
        } catch (err) {
          btn.disabled = false;
          if (standEl) standEl.textContent = '';
          toast('Update fehlgeschlagen: ' + err.message);
          await dockerTabLaden(false);
          return;
        }
      }

      const btn = document.getElementById('upStart');
      btn.disabled = true;
      try {
        if (upMode === 'update') {
          const { status, data } = await api(`/api/swords/${upSword.id}/update`, {
            method: 'POST', body: JSON.stringify(source),
          });
          if (status !== 202) return toast('Fehler: ' + (data.error ?? status));
          showProgress('Update läuft: ' + upSword.name);
          startPolling(`/api/swords/${upSword.id}/update-status`);
        } else {
          const id = document.getElementById('nrId').value.trim();
          const name = document.getElementById('nrName').value.trim();
          const port = Number(document.getElementById('nrPort').value);
          if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(id)) return toast('Ungültige id (Slug).');
          if (!name) return toast('Bitte einen Anzeigenamen angeben.');
          if (!Number.isInteger(port) || port < 1024 || port > 65535) return toast('Port muss 1024-65535 sein.');
          const eulaEl = document.getElementById('nrEula');
          const acceptEula = eulaEl ? eulaEl.checked === true : false;
          const rootEl2 = document.getElementById('nrRoot');
          const root = rootEl2 ? rootEl2.value.trim() : '';
          if (!selectedRack) return toast('Bitte zuerst ein Rack auswählen.');
          const { status, data } = await api('/api/installs', {
            method: 'POST', body: JSON.stringify({ id, name, port, root, source, acceptEula, rackId: selectedRack.id }),
          });
          if (status !== 202) return toast('Fehler: ' + (data.error ?? status));
          showProgress('Installation läuft: ' + name);
          startPolling(`/api/installs/${encodeURIComponent(id)}/status`);
        }
      } finally {
        btn.disabled = false;
      }
    }

    document.querySelectorAll('#upTabs button').forEach((b) => {
      b.addEventListener('click', () => upTab(b.dataset.tab));
    });
    document.getElementById('cfSearchBtn').addEventListener('click', searchCurseForge);
    document.getElementById('cfQuery').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); searchCurseForge(); }
    });
    document.getElementById('upCancel').addEventListener('click', closeUpdateModal);
    document.getElementById('upProgressClose').addEventListener('click', closeUpdateModal);
    document.getElementById('upAdminKeyCopy').addEventListener('click', copyAdminKey);
    document.getElementById('upStart').addEventListener('click', startAction);

    // Upload-Tab: Datei-Eingabe + Drag&Drop
    {
      const dz = document.getElementById('upDrop');
      const input = document.getElementById('upFile');
      dz.addEventListener('click', () => input.click());
      input.addEventListener('change', () => setUploadFile(input.files && input.files[0]));
      dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
      dz.addEventListener('dragleave', () => dz.classList.remove('over'));
      dz.addEventListener('drop', (e) => {
        e.preventDefault();
        dz.classList.remove('over');
        const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) setUploadFile(f);
      });
      document.getElementById('upFileClear').addEventListener('click', (e) => {
        e.stopPropagation();
        resetUpload();
      });
    }
    window.addEventListener('beforeunload', stopPolling);

    // Sidebar-State - MUSS vor dem Init-Block stehen (sonst TDZ-Fehler,
    // weil der Init-Block allSwords/activeRackId schon beim Laden liest).
    let allSwords = [];        // alle geladenen Swords
    let activeRackId = null;   // null = 'Alle Server'
    let sidebarSelection = null; // null = alle Racks; sonst Array von Rack-IDs
    let rackEditMode = 'create';   // 'create' | 'edit' - Rack-Editor (Zustand)
    let rackEditOriginalId = null; // id des Racks, das gerade bearbeitet wird

    // Gruppierung der Sidebar. MUSS vor dem Init-Block stehen (renderSidebar
    // liest sie beim ersten Laden -> sonst TDZ-ReferenceError).
    // Gruppierung nach Spiel (Minecraft, 7 Days to Die, ...).
    const GAME_LABELS = {
      minecraft: 'Minecraft',
      '7d2d': '7 Days to Die',
      // teamspeak6/teamspeak3/satisfactory fehlten hier - die Gruppen hiessen
      // deshalb "teamspeak6"/"satisfactory" statt lesbar. Aufgefallen
      // 2026-11-07 beim Nachrechnen der Sidebar-Gruppierung.
      teamspeak6: 'TeamSpeak',
      teamspeak3: 'TeamSpeak 3',
      teamspeak: 'TeamSpeak',
      satisfactory: 'Satisfactory',
    };
    const GAME_ORDER = ['minecraft', '7d2d', 'teamspeak6', 'teamspeak3'];

    (async () => {
      const meRes = await api('/api/auth/me');
      if (meRes.status !== 200) { location.href = '/login'; return; }
      me = meRes.data.user;
      document.getElementById('who').innerHTML =
        `${me.username}<span class="rolechip">${RANGEN[me.role]}</span>`;
      if (can('sword.create')) {
        // Seit 2026-11-10 fuehrt EIN Knopf zu beiden Wegen (Neu bauen /
        // Bestehenden uebernehmen). Sichtbar wird der Wrapper, nicht der
        // Knopf darin.
        document.getElementById('newMenu').style.display = 'block';
      }
      if (can('rack.reload')) {
        document.getElementById('reloadSwordsBtn').style.display = 'inline-block';
      }
      // Logs (2026-10-31): NUR fuer superuser sichtbar.
      // Bewusst eine Rollenpruefung und kein Recht: die Eintraege enthalten
      // Pfade, Nutzernamen, IPs und Stapel - wer die Rechtematrix bearbeiten
      // darf, soll sich das nicht selbst freischalten koennen.
      // Der Server prueft zusaetzlich (requireRole), das hier ist nur die
      // Anzeige.
      if (me.role === 'superuser') {
        const errBtn = document.getElementById('menuErrors');
        if (errBtn) errBtn.style.display = 'inline-block';
      }
      // Profil-Modal mit den aktuellen Daten befuellen; Admin-Tabs freischalten.
      initProfile();
      loadTheme();     // Darstellung aus dem Konto nachziehen (Server ist die Wahrheit)
      loadVersion();

      // Swords zuerst laden - loadSidebar() leitet daraus die Startauswahl ab
      // (Racks mit Servern) und braucht allSwords deshalb schon gefuellt.
      const { data: swords } = await api('/api/swords');
      allSwords = Array.isArray(swords) ? swords : [];
      await loadSidebar();
      applyRackFilter();
      renderSidebar();
    })();

    document.getElementById('logoutBtn').addEventListener('click', async () => {
      closeWhoMenu();
      await api('/api/auth/logout', { method: 'POST' });
      location.href = '/login';
    });

    // --- Fehlerprotokoll (2026-10-31) -----------------------------------------
    // Menuepunkt im Kontomenue, Modal mit Liste. Zeile anklickbar -> Detail
    // mit Stapel. Der Stapel steht bewusst NUR im Detail: in der Liste waere
    // er unlesbar und wuerde bei jedem Oeffnen die halbe Seite fuellen.
    let errorRows = [];

    function fmtErrorTime(ms) {
      if (!ms) return '–';
      const d = new Date(ms);
      return d.toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'medium' });
    }

    async function loadErrors() {
      const box = document.getElementById('errorsList');
      if (!box) return;
      box.innerHTML = '<div class="item"><span class="meta">Wird geladen…</span></div>';
      try {
        const { status, data } = await api('/api/system/errors?limit=100');
        if (status !== 200) {
          box.innerHTML = `<div class="item"><span class="meta">Fehler ${status}: ${esc(data.error ?? '')}</span></div>`;
          return;
        }
        errorRows = Array.isArray(data.errors) ? data.errors : [];
        const totalEl = document.getElementById('errorsCount');
        if (totalEl) {
          totalEl.textContent = errorRows.length === data.total
            ? `${data.total} Eintrag/Einträge`
            : `${errorRows.length} von ${data.total} Einträgen`;
        }
        if (errorRows.length === 0) {
          box.innerHTML = '<div class="item"><span class="meta">Keine Fehler protokolliert.</span></div>';
          return;
        }
        box.innerHTML = errorRows.map((e) => `<div class="item" data-eid="${esc(e.id)}">
          <div class="grow">
            <div>${esc(String(e.method ?? '') + ' ' + String(e.path ?? ''))}</div>
            <div class="meta">${esc(fmtErrorTime(e.at))} · ${esc(String(e.message ?? '').slice(0, 120))}</div>
          </div>
          <div class="meta">${esc(String(e.status ?? ''))}</div>
        </div>`).join('');
        box.querySelectorAll('.item').forEach((it) => {
          it.addEventListener('click', () => openErrorDetail(it.dataset.eid));
        });
      } catch (err) {
        box.innerHTML = `<div class="item"><span class="meta">Netzwerkfehler: ${esc(err.message)}</span></div>`;
      }
    }

    async function openErrorDetail(id) {
      const box = document.getElementById('errorsDetailBody');
      const wrap = document.getElementById('errorsDetail');
      const title = document.getElementById('errorsDetailTitle');
      if (!box || !wrap) return;
      wrap.style.display = '';
      document.getElementById('errorsList').style.display = 'none';
      document.getElementById('errorsDetailTitle').textContent = `Eintrag ${id}`;
      box.textContent = 'Wird geladen…';
      try {
        const { status, data } = await api(`/api/system/errors/${encodeURIComponent(id)}`);
        if (status !== 200) { box.textContent = data.error ?? `Fehler ${status}`; return; }
        // textContent, nicht innerHTML: der Stapel ist Fremdtext.
        const lines = [
          `Zeit:     ${fmtErrorTime(data.at)}`,
          `Kennung:  ${data.id}`,
          `Anfrage:  ${data.method ?? '?'} ${data.path ?? '?'}`,
          `Status:   ${data.status ?? '?'}`,
          `Nutzer:   ${data.username ?? '(nicht angemeldet)'}${data.user_id != null ? ' (#' + data.user_id + ')' : ''}`,
          `IP:       ${data.ip ?? '?'}`,
          '',
          'Meldung:',
          String(data.message ?? ''),
          '',
          'Stapel:',
          String(data.stack ?? '(kein Stapel gespeichert)'),
        ];
        box.textContent = lines.join('\n');
        if (title) title.textContent = `Eintrag ${id}`;
      } catch (err) {
        box.textContent = `Netzwerkfehler: ${err.message}`;
      }
    }

    // --- Panel-Log im selben Fenster (2026-10-31) -----------------------------
    // Liest /api/system/panellog. Kein Auto-Refresh: ein Log, das sich unter
    // dem Lesen aendert, laesst niemanden mitlesen. "Neu laden" ist Absicht.
    let logFile = 'out';

    async function loadPanelLog() {
      const body = document.getElementById('logBody');
      const info = document.getElementById('logInfo');
      if (!body) return;
      body.textContent = 'Wird geladen…';
      try {
        const { status, data } = await api(`/api/system/panellog?file=${logFile}&lines=400`);
        if (status !== 200) { body.textContent = data.error ?? `Fehler ${status}`; return; }
        const lines = Array.isArray(data.lines) ? data.lines : [];
        // textContent, nicht innerHTML: Log-Zeilen sind Fremdtext.
        body.textContent = lines.length ? lines.join('\n') : '(Log ist leer)';
        if (info) {
          info.textContent = `${data.returned} Zeilen aus ${data.path}`
            + (data.truncated ? ' (gekürzt)' : '');
        }
        // Nach unten springen wie in der Live-Konsole - neueste Zeile zuletzt.
        body.scrollTop = body.scrollHeight;
      } catch (err) {
        body.textContent = `Netzwerkfehler: ${err.message}`;
      }
    }

    function setLogTab(tab) {
      document.querySelectorAll('#logTabs button').forEach((b) => {
        b.classList.toggle('active', b.dataset.ltab === tab);
      });
      document.getElementById('lTabErrors').classList.toggle('active', tab === 'errors');
      document.getElementById('lTabLog').classList.toggle('active', tab === 'log');
      if (tab === 'log') loadPanelLog();
      if (tab === 'errors') loadErrors();
    }

    function showErrorList() {
      const wrap = document.getElementById('errorsDetail');
      const list = document.getElementById('errorsList');
      if (wrap) wrap.style.display = 'none';
      if (list) list.style.display = '';
    }

    (function initErrorsModal() {
      const modal = document.getElementById('errorsModal');
      const menuBtn = document.getElementById('menuErrors');
      if (!modal) return;
      const open = () => {
        closeWhoMenu();
        showErrorList();
        modal.classList.add('open');
        setLogTab('errors');
      };
      if (menuBtn) menuBtn.addEventListener('click', open);
      document.getElementById('errorsClose')?.addEventListener('click', () => modal.classList.remove('open'));
      document.getElementById('errorsReload')?.addEventListener('click', () => { showErrorList(); loadErrors(); });
      document.getElementById('errorsBack')?.addEventListener('click', showErrorList);
      // Reiter
      document.querySelectorAll('#logTabs button').forEach((b) => {
        b.addEventListener('click', () => setLogTab(b.dataset.ltab));
      });
      // Log-Datei umschalten + neu laden
      document.getElementById('logFileOut')?.addEventListener('click', () => { logFile = 'out'; loadPanelLog(); });
      document.getElementById('logFileErr')?.addEventListener('click', () => { logFile = 'err'; loadPanelLog(); });
      document.getElementById('logReload')?.addEventListener('click', loadPanelLog);
      // Klick auf den dunklen Rand schliesst (wie bei den anderen Modals).
      modal.addEventListener('click', (ev) => { if (ev.target === modal) modal.classList.remove('open'); });
    })();

    // --- Rack-Auswahl (Setup) --------------------------------------------------
    // Laedt die Rack-Schablonen und laesst den Nutzer EINES waehlen. Die Wahl
    // bestimmt die verfuegbare Install-Quelle (CurseForge/ZIP/Upload/Steam) und
    // den vorbelegten Ziel-Pfad.
    // restrictTo: optional nur dieses Rack anzeigen (Sidebar-Kontext).
    async function loadRackPicker(restrictTo = null) {
      const box = document.getElementById('rackResults');
      if (!box) return;
      box.innerHTML = '<div class="item"><span class="meta">Racks werden geladen…</span></div>';
      try {
        const { status, data } = await api('/api/racks');
        if (status !== 200) throw new Error('HTTP ' + status);
        racksCache = Array.isArray(data) ? data : [];
      } catch (err) {
        box.innerHTML = '<div class="item"><span class="meta">Racks konnten nicht geladen werden: ' + esc(err.message) + '</span></div>';
        return;
      }
      const list = restrictTo ? racksCache.filter((r) => r.id === restrictTo) : racksCache;
      if (list.length === 0) {
        box.innerHTML = '<div class="item"><span class="meta">Keine Racks vorhanden.</span></div>';
        return;
      }
      box.innerHTML = list.map((r) => `
        <div class="item rack-item" data-id="${esc(r.id)}" style="cursor:pointer;">
          <div class="grow">
            <div>${esc(r.name)} ${rackKindBadge(r)}
              ${r.locked ? '<span class="badge premium">gesperrt</span>' : ''}
              ${r.singleton && countRackInstances(r.id) > 0 ? '<span class="badge">bereits installiert</span>' : ''}</div>
            <div class="meta">${esc(rackMetaLine(r))}</div>
          </div>
        </div>`).join('');
      box.querySelectorAll('.rack-item').forEach((el) => {
        el.addEventListener('click', () => selectRack(el.dataset.id));
      });
    }

    // Install-Methode eines Racks -> zugehoeriger Tab.
    // EINE Quelle: ein Rack kann nur seinen eigenen Weg installieren.
    const METHOD_TO_TAB = {
      curseforge: 'cf', steamcmd: 'steam', zip: 'zip', upload: 'upload', github: 'github',
      // docker (2026-11-26): ein Stack mit gepinntem Image. Die Quelle ist das
      // Image selbst, kein hochgeladenes Archiv - deshalb ein eigener Tab.
      docker: 'docker',
      // compose (2026-12-05, Immich): eigener Tab. NICHT 'docker' - der
      // Docker-Tab ist das Image-Update eines laufenden Stacks, der
      // Compose-Tab legt einen neuen an. Ohne diesen Eintrag haette der
      // Install-Dialog fuer Immich gar keinen passenden Tab gefunden
      // (METHOD_TO_TAB[undefined] -> Rueckfall auf die volle Leiste).
      compose: 'compose',
    };

    // Tab-Leiste an das gewaehlte Rack anpassen: nur der erlaubte Tab ist
    // sichtbar/aktiv. Ohne Rack-Wahl sind alle sichtbar (noch keine Bindung).
    // Tab-Leiste an das Rack anpassen (2026-10-18 neu gedacht).
    // Vorher: nur der zum installMethod passende Tab war sichtbar. Beim
    // Update-Dialog wurde die Funktion aber nie mit einem Rack aufgerufen -
    // dadurch sah man bei TeamSpeak auch Steam und CurseForge, obwohl beides
    // dort nicht funktionieren kann.
    // Jetzt: der passende Tab zuerst, ZIP/Archiv IMMER zusätzlich (Vorgabe:
    // "zip würde ich für jede option möglich machen"). Passt der Rack-Typ
    // selbst aufs Archiv (installMethod url/zip/upload), bleibt nur ein Tab.
    const ARCHIVE_TAB = 'upload';
    // Welche Tabs ein Stack im Update-Dialog anbietet.
    //
    // Die Frage "welcher Tab" haengt am STACK, nicht am Rack (2026-11-26, live
    // gemeldet: "da steht aber kein Dockertab"). Das Rack eines Dienstes ist
    // ein Dienst-Rack: es hat kein `installMethod` (das Feld ist Spiel-Racks
    // vorbehalten, racks.js verbietet es bei kind 'service'). Damit war
    // `METHOD_TO_TAB[undefined]` immer null und der Docker-Tab erschien nie -
    // obwohl Sword, Route und Helfer laengst da waren.
    //
    // Quelle ist jetzt zuerst sword.control.type: die eine Aussage, die auch
    // der Server fuer die Ausfuehrung benutzt (controlKind in app/control.js).
    function tabsForStack(sword, rack) {
      const kind = sword?.control?.type === 'docker' ? 'docker' : null;
      if (kind === 'docker') return [ARCHIVE_TAB, 'docker'];
      if (!rack) return ['cf', 'zip', 'upload', 'steam'];
      const primary = METHOD_TO_TAB[rack.installMethod] ?? null;
      // Compose-Stack: nur SEIN Tab. Zip/Archiv ist hier sinnlos - es gibt
      // nichts hochzuladen, die Compose kommt aus dem Release.
      if (primary === 'compose') return ['compose'];
      if (!primary) return ['cf', 'zip', 'upload', 'steam'];
      if (primary === ARCHIVE_TAB) return [ARCHIVE_TAB];
      return [primary, ARCHIVE_TAB];
    }

    // Rueckwaerts-Vertraeglichkeit: die Neu-Anlage kennt noch kein Sword.
    function tabsForRack(rack) {
      return tabsForStack(null, rack);
    }

    function applyRackTabs(rack, sword = null) {
      const allowed = tabsForStack(sword, rack);
      const tabsEl = document.getElementById('upTabs');
      document.querySelectorAll('#upTabs button').forEach((b) => {
        const ok = allowed.includes(b.dataset.tab);
        b.style.display = ok ? '' : 'none';
        b.disabled = !ok;
        // Reihenfolge: der passende Tab steht vorn.
        b.style.order = String(allowed.indexOf(b.dataset.tab));
      });
      // Eine Leiste mit einem einzigen Knopf ist Ballast - dann ganz ausblenden.
      if (tabsEl) tabsEl.style.display = allowed.length <= 1 ? 'none' : '';
      // Sichtbar machen reicht nicht: der aktive Tab blieb der erste aus der
      // HTML-Reihenfolge. Ein 7d2d (Steam-Rack) oeffnete deshalb mit
      // CurseForge vorausgewaehlt - live gemeldet am 2026-10-31.
      // Hier wird zusaetzlich der passende Tab AKTIV geschaltet.
      upTab(allowed[0]);
    }

    // Badge fuer ein Rack: Spiel-Racks zeigen ihr Spiel, Dienst-Racks "Dienst".
    //
    // Warum eine Funktion: die Zeile stand vorher ZWEIMAL fest im Code
    // (Shop und Rack-Verwaltung). Ein Dienst-Rack hat kein `game`, also
    // zeigten beide Stellen "undefined" (live belegt 2026-11-07). Zwei
    // getrennte Stellen waeren beim naechsten Feld wieder auseinandergelaufen.
    function rackKindBadge(r) {
      // 'compose' (2026-12-05): ein Stack, den die Armory installiert - also
      // mehr als ein reiner "Dienst", aber kein Spiel. Ohne diesen Zweig
      // zeigte die Karte "Spiel", weil `game` fehlt.
      const text = r.kind === 'service' ? 'Dienst'
        : r.kind === 'compose' ? 'Dienst (Stack)'
        : (r.game ?? 'Spiel');
      return '<span class="badge">' + esc(text) + '</span>';
    }

    // Metazeile. Leere Teile fallen weg - sonst entstehen Ketten wie
    // "· undefined ·" oder "· · ". Ein Dienst-Rack hat keine Installations-
    // wurzel und keine Methode; dort ist der Port die sinnvolle Angabe.
    function rackMetaLine(r) {
      const teile = [r.description ?? ''];
      if (r.kind === 'service') {
        const p = r.ports && typeof r.ports === 'object' ? Object.values(r.ports)[0] : null;
        if (p) teile.push('Port ' + p);
      } else if (r.kind === 'compose') {
        // Ein Compose-Rack HAT eine Methode und eine Wurzel - anders als ein
        // reiner Dienst. Beides gehoert in die Zeile, plus der Port.
        if (r.installMethod) teile.push(r.installMethod);
        if (r.defaultRoot) teile.push(r.defaultRoot);
        const p = r.ports && typeof r.ports === 'object' ? Object.values(r.ports)[0] : null;
        if (p) teile.push('Port ' + p);
      } else {
        if (r.installMethod) teile.push(r.installMethod);
        if (r.defaultRoot) teile.push(r.defaultRoot);
      }
      return teile.filter(Boolean).join(' · ');
    }

    // Wie viele Swords laufen von diesem Rack? Fuer Einmal-Racks (singleton)
    // entscheidet das ueber die Sperre. allSwords ist beim Klick bereits geladen.
    function countRackInstances(rackId) {
      return allSwords.filter((sw) => sw.rack === rackId).length;
    }

    function selectRack(id) {
      const rack = racksCache.find((r) => r.id === id);
      if (!rack) return;
      if (rack.locked) { toast('Dieses Rack ist gesperrt (Premium).'); return; }
      // Einmal-Racks (singleton): nur EINE Instanz. Der Server lehnt einen
      // zweiten Install ohnehin ab (409) - hier wird es vorab verstaendlich.
      if (rack.singleton && countRackInstances(rack.id) > 0) {
        toast('Dieses Rack ist ein Einmal-Rack und bereits installiert. '
          + 'Weitere Server werden intern angelegt (z. B. virtueller Server).');
        return;
      }
      selectedRack = rack;
      document.querySelectorAll('.rack-item').forEach((el) => {
        el.style.borderColor = el.dataset.id === id ? 'var(--accent)' : '';
      });
      applyRackTabs(rack);
      upTab(tabsForStack(null, rack)[0]);
      const rootEl = document.getElementById('nrRoot');
      if (rootEl) rootEl.value = rack.defaultRoot ?? '';
      const portEl = document.getElementById('nrPort');
      // Compose-Stack (2026-12-05): der Port steht bei einem Dienst-/Compose-
      // Rack unter `web`, nicht unter `game`. Ohne den zweiten Blick blieb das
      // Feld leer und die Installation scheiterte an "Port muss 1024-65535
      // sein" - obwohl das Rack den Port kennt.
      if (portEl && !portEl.value && rack.ports) {
        const p = rack.ports.game ?? rack.ports.web;
        if (p) portEl.value = p;
      }
      const eulaWrap = document.getElementById('nrEulaWrap');
      if (eulaWrap) eulaWrap.style.display = rack.game === 'minecraft' ? 'flex' : 'none';
    }

        // --- Config-Editor ---------------------------------------------------------
    let configSword = null;

    async function openConfigModal(sword) {
      configSword = sword;
      const modal = document.getElementById('configModal');
      const body = document.getElementById('configBody');
      document.getElementById('configTitle').textContent = 'Konfiguration: ' + sword.name;
      body.innerHTML = '<div class="meta">Lade Konfiguration…</div>';
      modal.classList.add('open');
      try {
        const { status, data } = await api('/api/swords/' + encodeURIComponent(sword.id) + '/config');
        if (status !== 200) throw new Error(data.error ?? ('HTTP ' + status));
        renderConfigFields(data);
      } catch (err) {
        body.innerHTML = '<div class="warn">Konfiguration konnte nicht geladen werden: ' + esc(err.message) + '</div>';
      }
    }

    function renderConfigFields(data) {
      const body = document.getElementById('configBody');
      const groups = {};
      for (const f of data.fields) { (groups[f.group] ??= []).push(f); }
      let html = '<div class="meta">Pfad: <code class="pathhint">' + esc(data.path) + '</code></div>';
      for (const [group, fields] of Object.entries(groups)) {
        html += '<h4>' + esc(group) + '</h4><div class="cfg-grid">';
        for (const f of fields) {
          const val = f.value ?? '';
          let input;
          if (f.type === 'bool') {
            input = '<label class="cfg-bool"><input type="checkbox" data-cfg="' + esc(f.key) + '"' + (val === 'true' ? ' checked' : '') + ' /> aktiv</label>';
          } else if (f.type === 'select') {
            input = '<select data-cfg="' + esc(f.key) + '">' + f.options.map((o) =>
              '<option value="' + esc(o.value) + '"' + (String(val) === String(o.value) ? ' selected' : '') + '>' + esc(o.label) + '</option>').join('') + '</select>';
          } else if (f.type === 'number') {
            input = '<input type="number" data-cfg="' + esc(f.key) + '" value="' + esc(val) + '"'
              + (f.min !== undefined ? ' min="' + f.min + '"' : '') + (f.max !== undefined ? ' max="' + f.max + '"' : '') + ' />';
          } else if (f.type === 'password') {
            input = '<input type="password" data-cfg="' + esc(f.key) + '" value="' + esc(val) + '" autocomplete="new-password" />';
          } else {
            input = '<input type="text" data-cfg="' + esc(f.key) + '" value="' + esc(val) + '" />';
          }
          html += '<div class="cfg-row"><label>' + esc(f.label) + ' <span class="meta">' + esc(f.key) + '</span></label>' + input + '</div>';
        }
        html += '</div>';
      }
      body.innerHTML = html;
    }

    async function saveConfig() {
      if (!configSword) return;
      const sword = configSword;
      const values = {};
      document.querySelectorAll('#configBody [data-cfg]').forEach((el) => {
        const key = el.dataset.cfg;
        values[key] = el.type === 'checkbox' ? (el.checked ? 'true' : 'false') : el.value;
      });
      const btn = document.getElementById('configSave');
      btn.disabled = true;
      try {
        const { status, data } = await api('/api/swords/' + encodeURIComponent(sword.id) + '/config', {
          method: 'PUT', body: JSON.stringify(values),
        });
        if (status !== 200) throw new Error(data.error ?? ('HTTP ' + status));
        closeConfigModal();

        // Laeuft der Server, greifen die Werte erst nach einem Neustart
        // (kein Spiel liest seine Config im Betrieb neu). Deshalb fragen -
        // ehrlich als Neustart, nicht als "Reload".
        if (data.restartRequired) {
          const now = await confirmModal(
            'Einstellungen gespeichert.\n\nDie Werte greifen erst beim n\u00e4chsten Start. ' +
            'Der Server l\u00e4uft gerade - die Spieler werden bei einem Neustart getrennt.\n\n' +
            'Jetzt neu starten?',
            { ok: 'Jetzt neustarten', cancel: 'Sp\u00e4ter' },
          );
          if (now) {
            const r = await api(`/api/swords/${sword.id}/restart`, { method: 'POST' });
            if (r.status !== 200) toast('Fehler: ' + (r.data.error ?? r.status));
            else toast('Neustart ausgel\u00f6st.');
          } else {
            // "Spaeter": Merker setzen, damit der offene Neustart nicht
            // vergessen wird. Verschwindet bei start/stop/restart von selbst.
            const r = await api(`/api/swords/${sword.id}/pending-restart`, { method: 'POST' });
            if (r.status !== 200) toast('Fehler: ' + (r.data.error ?? r.status));
            else toast('Gespeichert. Neustart vorgemerkt - Hinweis auf der Karte.');
          }
          scheduleSwordsRefresh();
        } else {
          toast('Gespeichert (' + (data.reallyChanged ?? data.changed) + ' Felder ge\u00e4ndert). Backup: ' + (data.backupPath ? 'ja' : 'nein'));
        }
      } catch (err) {
        toast('Fehler: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    }

    function closeConfigModal() {
      document.getElementById('configModal').classList.remove('open');
      configSword = null;
    }

    const _cfgCancel = document.getElementById('configCancel');
    if (_cfgCancel) _cfgCancel.addEventListener('click', closeConfigModal);
    const _cfgSave = document.getElementById('configSave');
    if (_cfgSave) _cfgSave.addEventListener('click', saveConfig);

// --- Sidebar: Racks als Filter --------------------------------------------
// (State-Deklarationen stehen weiter oben, vor dem Init-Block.)

async function loadSidebar() {
  const box = document.getElementById('rackList');
  if (!box) return;
  try {
    const { status, data } = await api('/api/racks');
    if (status !== 200) throw new Error('HTTP ' + status);
    racksCache = Array.isArray(data) ? data : [];
    // Gespeicherte Sidebar-Auswahl mitladen.
    const sel = await api('/api/sidebar-racks');
    if (sel.status === 200) {
      if (sel.data.initialized) {
        sidebarSelection = sel.data.selected;   // null = bewusst "alle"
      } else {
        // Erststart: nur Racks mit Servern zeigen, damit leere Racks im Shop
        // anklickbar sind. Hat keiner Server, alle zeigen (leere Sidebar waere sinnlos).
        const used = racksCache.map((r) => r.id)
          .filter((id) => allSwords.some((sw) => sw.rack === id));
        if (used.length > 0 && used.length < racksCache.length) {
          await saveSidebarSelection(used);
        } else {
          sidebarSelection = null;
        }
      }
    }
  } catch (err) {
    box.innerHTML = '<div class="item"><span class="meta">Racks nicht ladbar: ' + esc(err.message) + '</span></div>';
    return;
  }
  renderSidebar();
}

// Racks nach ART und dann nach SPIEL gruppieren.
//
// Seit 2026-11-07 gibt es zwei Arten: Spiel-Racks (installieren ein Spiel) und
// Dienst-Racks (verwalten einen laufenden Dienst, z.B. Nextcloud). Dienst-Racks
// haben kein `game` - sie landeten vorher unter "andere". Jetzt bekommen sie
// eine eigene Gruppe "Home Lab", und zwar VOR den Spielen: was laeuft, sieht
// man zuerst.
const SERVICE_LABEL = 'Home Lab';

function groupRacks(list) {
  const byKey = {};
  const dienste = [];
  for (const r of list) {
    // 'compose' (2026-12-05, Immich) gehoert zu den Diensten, nicht zu den
    // Spielen: ein Compose-Rack hat kein `game`-Feld. Ohne diesen Zweig fiel
    // es in die Spiel-Gruppe und erschien dort unter dem rohen Schluessel
    // "andere" - also genau der Fehler, den die GAME_LABELS-Zeile daneben
    // schon einmal beschreibt.
    if (r.kind === 'service' || r.kind === 'compose') { dienste.push(r); continue; }
    const key = r.game ?? 'andere';
    (byKey[key] ??= []).push(r);
  }
  // Bekannte Spiele zuerst in fester Reihenfolge, Unbekanntes danach.
  const unknown = Object.keys(byKey).filter((k) => !GAME_ORDER.includes(k)).sort();
  const order = [...GAME_ORDER, ...unknown].filter((k) => byKey[k]?.length);
  const gruppen = order.map((k) => ({
    key: k, label: GAME_LABELS[k] ?? k, racks: byKey[k],
  }));
  if (dienste.length) {
    gruppen.unshift({ key: 'homelab', label: SERVICE_LABEL, racks: dienste });
  }
  return gruppen;
}

// Racks, die aktuell in der Sidebar sichtbar sein sollen.
// sidebarSelection === null  -> alle Racks
function visibleRacks() {
  if (sidebarSelection === null) return racksCache;
  const set = new Set(sidebarSelection);
  return racksCache.filter((r) => set.has(r.id));
}

function renderSidebar() {
  const box = document.getElementById('rackList');
  if (!box) return;
  const total = allSwords.length;
  const countFor = (rack) => allSwords.filter((s) => s.rack === rack.id).length;
  const shown = visibleRacks();

  let html = '<button class="rack-btn' + (activeRackId === null ? ' active' : '') + '" data-id="">'
    + '<span class="rack-name">Alle Server</span><span class="count">' + total + '</span></button>';
  html += '<div class="rack-sep"></div>';

  if (shown.length === 0) {
    html += '<div class="meta" style="padding:6px 4px;">Keine Racks ausgewählt.</div>';
  }

  // Nach Rack-Typ gruppieren (CurseForge, SteamCMD, ...).
  for (const group of groupRacks(shown)) {
    html += '<div class="rack-group">' + esc(group.label) + '</div>';
    for (const r of group.racks) {
      const icon = r.kind === 'service' ? '🧩'
        : r.kind === 'compose' ? '📦'
        : r.icon === 'minecraft' ? '🟩' : (r.game === '7d2d' ? '🧟' : '🎮');
      // Filter-Button und Entfernen-Button sind GETRENNT - ein X im Button
      // waere nur auf 20px treffbar und wuerde sonst den Filter ausloesen.
      html += '<div class="rack-row">'
        + '<button class="rack-btn' + (activeRackId === r.id ? ' active' : '') + '"'
        + ' data-id="' + esc(r.id) + '"'
        + ' title="' + esc(r.name + ' · ' + r.game + ' · ' + r.installMethod) + '">'
        + '<span>' + icon + '</span>'
        + '<span class="rack-name">' + esc(r.name) + '</span>'
        + '<span class="count">' + countFor(r) + '</span>'
        + '</button>'
        + (can('rack.sidebar.write')
            ? '<button class="rack-remove" data-remove-rack="' + esc(r.id) + '"'
              + ' title="Aus der Sidebar entfernen" aria-label="Rack entfernen">✕</button>'
            : '')
        + '</div>';
    }
  }

  // Rack-Verwaltung (anlegen/bearbeiten/loeschen) - eigenes Recht.
  if (can('rack.create')) {
    html += '<button class="rack-add" id="rackManageBtn">⚙ Racks verwalten</button>';
  }
  box.innerHTML = html;

  // Alle Klicks (Filter, Entfernen, Shop) laufen ueber den delegierten
  // document-Handler - hier wird nichts mehr einzeln gebunden.
}

// Blendet ein Rack in der Sidebar ein oder aus (persistiert die Auswahl).
// Getrennt von removeRackFromSidebar: hier ohne Seiteneffekte auf den Filter,
// weil der Aufrufer die Verwaltungsliste offen hat.
async function toggleRackSidebar(id) {
  const shown = visibleRacks().map((r) => r.id);
  const isShown = shown.includes(id);
  const next = isShown ? shown.filter((x) => x !== id) : [...shown, id];
  await saveSidebarSelection(next);
  if (!isShown && activeRackId === null) { /* nichts */ }
  if (isShown && activeRackId === id) activeRackId = null;
  renderRackManage();
  applyRackFilter();
}

// Entfernt ein Rack aus der Sidebar (persistiert die Auswahl).
async function removeRackFromSidebar(id) {
  const shown = visibleRacks().map((r) => r.id).filter((x) => x !== id);
  await saveSidebarSelection(shown);
  if (activeRackId === id) activeRackId = null;
  renderSidebar();
  applyRackFilter();
}

async function saveSidebarSelection(ids) {
  const { status, data } = await api('/api/sidebar-racks', {
    method: 'PUT', body: JSON.stringify({ selected: ids }),
  });
  if (status !== 200) return toast('Fehler: ' + (data.error ?? status));
  sidebarSelection = data.selected;
  renderSidebar();
}


// Filtert die gezeigten Swords auf das aktive Rack.
function applyRackFilter() {
  const shown = activeRackId === null ? allSwords : allSwords.filter((s) => s.rack === activeRackId);
  renderSwords(shown);
}

function activeRack() {
  return activeRackId ? racksCache.find((r) => r.id === activeRackId) ?? null : null;
}

// --- Rack-Verwaltung: anlegen / bearbeiten / loeschen -----------------------
// WICHTIG: Das ist NICHT der Sword-Install ("Neuer Server"). Hier wird die
// SCHABLONE (Rack) geschrieben, aus der spaeter Server entstehen. Die id ist
// der Dateiname und unveraendert; beim Bearbeiten deshalb gesperrt.
function openRackManage() {
  if (!can('rack.create') && !can('rack.delete')) return;
  stopPolling();
  document.getElementById('rackManageModal').classList.add('open');
  renderRackManage();
}

function closeRackManage() {
  document.getElementById('rackManageModal').classList.remove('open');
}

function renderRackManage() {
  const box = document.getElementById('rackManageList');
  if (!box) return;
  if (racksCache.length === 0) {
    box.innerHTML = '<div class="meta">Keine Racks vorhanden.</div>';
    return;
  }
  // Nach id sortiert anzeigen, damit die Liste stabil bleibt.
  const list = [...racksCache].sort((a, b) => a.id.localeCompare(b.id));
  const shownIds = new Set(visibleRacks().map((r) => r.id));
  // Sichtbarkeit in der Sidebar getrennt vom Anlegen: eigenes Recht.
  const canSidebar = can('rack.sidebar.write');
  const hiddenCount = list.filter((r) => !shownIds.has(r.id)).length;

  let html = '';
  if (canSidebar) {
    html += '<p class="hint" style="margin:0 0 10px;">'
      + 'Das Auge schaltet die Sidebar-Ansicht. Ausgeblendete Racks verschwinden '
      + 'nur aus der Ansicht \u2013 Rechte und Installationen bleiben unber\u00fchrt.'
      + (hiddenCount > 0 ? ' <b>' + hiddenCount + ' ausgeblendet.</b>' : '')
      + '</p>';
  }

  html += list.map((r) => {
    const used = allSwords.filter((s) => s.rack === r.id).length;
    const canDel = can('rack.delete');
    const canEdit = can('rack.create');
    const isShown = shownIds.has(r.id);
    const delTitle = used > 0
      ? 'Wird von ' + used + ' Server(n) benutzt - erst diese entfernen'
      : 'Rack löschen';
    return '<div class="rack-manage-row">'
      + '<div class="rm-name"><b>' + esc(r.name) + '</b>'
      + '<span class="si-meta">' + esc(r.id) + ' \u00b7 '
      + esc(r.kind === 'service' ? 'Dienst' : r.kind === 'compose' ? 'Dienst (Stack)' : r.game) + ' \u00b7 '
      + esc(r.kind === 'service' ? 'Port ' + (r.ports?.web ?? '-') : r.installMethod)
      + ' \u00b7 ' + used + ' Server</span></div>'
      + (canSidebar
        ? '<button data-toggle-rack="' + esc(r.id) + '"'
          + ' title="' + (isShown ? 'Aus der Sidebar ausblenden' : 'In der Sidebar anzeigen') + '">'
          + (isShown ? '\ud83d\udc41 sichtbar' : 'ausgeblendet') + '</button>'
        : '')
      + (canEdit ? '<button data-edit-rack="' + esc(r.id) + '">Bearbeiten</button>' : '')
      + (canDel ? '<button class="danger" data-del-rack="' + esc(r.id) + '"'
        + (used > 0 ? ' disabled' : '') + ' title="' + esc(delTitle) + '">Löschen</button>' : '')
      + '</div>';
  }).join('');

  box.innerHTML = html;
}

// Oeffnet den Editor. rack = null -> neues Rack, sonst bearbeiten.
function openRackEditor(rack) {
  rackEditMode = rack ? 'edit' : 'create';
  rackEditOriginalId = rack ? rack.id : null;
  const g = (id) => document.getElementById(id);
  g('reTitle').textContent = rack ? ('Rack bearbeiten: ' + rack.name) : 'Neues Rack';
  g('reId').value = rack ? rack.id : '';
  g('reId').disabled = !!rack;               // id = Dateiname, unveraendert
  g('reName').value = rack?.name ?? '';
  g('reDescription').value = rack?.description ?? '';
  g('reIcon').value = rack?.icon ?? '';
  g('reGame').value = rack?.game ?? 'minecraft';
  g('reLoader').value = rack?.loader ?? 'vanilla';
  g('reInstallMethod').value = rack?.installMethod ?? 'curseforge';
  g('reTier').value = rack?.tier ?? 'free';
  g('reDefaultRoot').value = rack?.defaultRoot ?? '/opt/';
  g('reLicenseRequired').checked = rack?.licenseRequired === true;
  g('reSingleton').checked = rack?.singleton === true;
  g('reSourceType').value = rack?.source?.type ?? 'curseforge';
  g('reProjectId').value = rack?.source?.projectId ?? '';
  g('reAppId').value = rack?.source?.appId ?? '';
  g('reBranch').value = rack?.source?.branch ?? '';
  g('reSourceUrl').value = rack?.source?.url ?? '';
  g('reConfigFile').value = rack?.configFile ?? '';
  g('reStartScript').value = rack?.startScript ?? '';
  g('reLogFile').value = rack?.logFile ?? '';
  g('reJavaRequired').value = (rack?.javaRequired ?? '') === null ? '' : (rack?.javaRequired ?? '');
  g('reEula').value = rack?.eula ?? 'none';
  g('rePorts').value = rack?.ports && Object.keys(rack.ports).length
    ? JSON.stringify(rack.ports) : '';
  const err = g('reError');
  err.style.display = 'none';
  err.textContent = '';
  document.getElementById('rackEditModal').classList.add('open');
}

function closeRackEditor() {
  document.getElementById('rackEditModal').classList.remove('open');
}

// Baut aus dem Formular den Rack-Entwurf. Leere optionale Felder werden NICHT
// mitgeschickt (der Server normalisiert Defaults). ports wird als JSON geparst.
function buildRackDraft() {
  const g = (id) => document.getElementById(id);
  const val = (id) => g(id).value.trim();
  const draft = {
    id: rackEditMode === 'edit' ? rackEditOriginalId : val('reId'),
    name: val('reName'),
    description: val('reDescription'),
    icon: val('reIcon'),
    game: g('reGame').value,
    loader: g('reLoader').value,
    tier: g('reTier').value,
    licenseRequired: g('reLicenseRequired').checked,
    installMethod: g('reInstallMethod').value,
    defaultRoot: val('reDefaultRoot'),
    source: { type: g('reSourceType').value },
    javaRequired: val('reJavaRequired') === '' ? null : Number(val('reJavaRequired')),
  };
  // source.projectId: Zahl -> Zahl, sonst String/null.
  const pid = val('reProjectId');
  if (pid === '') draft.source.projectId = null;
  else draft.source.projectId = /^\d+$/.test(pid) ? Number(pid) : pid;
  const appId = val('reAppId');
  if (appId !== '') draft.source.appId = Number(appId);
  const branch = val('reBranch');
  if (branch !== '') draft.source.branch = branch;
  const url = val('reSourceUrl');
  if (url !== '') draft.source.url = url;

  // Optionale Felder nur senden, wenn gefuellt (sonst null = weglassen).
  const opt = (id, key) => { const v = val(id); if (v !== '') draft[key] = v; };
  opt('reConfigFile', 'configFile');
  opt('reStartScript', 'startScript');
  opt('reLogFile', 'logFile');
  if (g('reSingleton').checked) draft.singleton = true;
  if (val('reEula') !== 'none') draft.eula = val('reEula');

  const portsRaw = val('rePorts');
  if (portsRaw !== '') {
    let parsed;
    try { parsed = JSON.parse(portsRaw); }
    catch (e) { throw new Error('ports ist kein gültiges JSON: ' + e.message); }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('ports muss ein JSON-Objekt sein, z.B. {"game":25565}');
    }
    draft.ports = parsed;
  }
  return draft;
}

async function saveRackEditor() {
  const err = document.getElementById('reError');
  const show = (msg) => { err.textContent = msg; err.style.display = 'block'; };
  err.style.display = 'none';
  let draft;
  try { draft = buildRackDraft(); }
  catch (e) { return show(e.message); }

  const btn = document.getElementById('reSave');
  btn.disabled = true;
  try {
    const isEdit = rackEditMode === 'edit';
    const res = await api('/api/racks' + (isEdit ? '/' + encodeURIComponent(draft.id) : ''), {
      method: isEdit ? 'PUT' : 'POST',
      body: JSON.stringify(draft),
    });
    if (res.status !== 200 && res.status !== 201) {
      return show((res.data && res.data.error) || ('Fehler HTTP ' + res.status));
    }
    if (Array.isArray(res.data.warnings) && res.data.warnings.length) {
      toast('Gespeichert. Hinweis: ' + res.data.warnings.join('; '));
    } else {
      toast(isEdit ? 'Rack gespeichert.' : 'Rack angelegt.');
    }
    // Caches neu holen (Rack-Liste in der Sidebar mitziehen).
    await refreshRacks();
    closeRackEditor();
    renderRackManage();
  } finally {
    btn.disabled = false;
  }
}

async function deleteRackFromPanel(id) {
  const ok = await confirmModal(
    'Rack "' + id + '" wirklich löschen? Bestehende Server bleiben, verlieren '
    + 'aber ihre Schablone. Die Rack-Datei wird von der Platte entfernt.',
    { title: 'Rack löschen', ok: 'Löschen' },
  );
  if (!ok) return;
  const { status, data } = await api('/api/racks/' + encodeURIComponent(id), { method: 'DELETE' });
  if (status !== 200) return toast('Fehler: ' + ((data && data.error) || status));
  toast('Rack gelöscht.');
  await refreshRacks();
  renderRackManage();
}

// Rack-Liste frisch vom Server holen und Sidebar/Filter nachziehen.
async function refreshRacks() {
  const { status, data } = await api('/api/racks');
  if (status === 200 && Array.isArray(data)) racksCache = data;
  renderSidebar();
  applyRackFilter();
}

const _newRackBtn = document.getElementById('newRackBtn');
    if (_newRackBtn) _newRackBtn.addEventListener('click', openNewSwordModal);


document.addEventListener('click', (ev) => {
  // Textknoten-Klicks (z.B. genau auf dem Buchstaben) auf das Element heben.
  let t = ev.target;
  if (t && t.nodeType === 3) t = t.parentElement;
  if (!t || typeof t.closest !== 'function') return;

  const hit = (sel) => !!t.closest(sel);

  // Reihenfolge: spezifischste Ziele zuerst, dann allgemeine.


  const rem = t.closest('.rack-remove');
  if (rem && rem.dataset.removeRack) {
    removeRackFromSidebar(rem.dataset.removeRack).catch(() => {});
    return;
  }

  // --- Rack-Verwaltung ---
  if (hit('#rackManageBtn')) { openRackManage(); return; }
  if (hit('#rackManageClose')) { closeRackManage(); return; }
  if (hit('#rackManageNew')) { openRackEditor(null); return; }
  const manageOverlay = document.getElementById('rackManageModal');
  if (manageOverlay && t === manageOverlay) { closeRackManage(); return; }

  const toggleRackBtn = t.closest('[data-toggle-rack]');
  if (toggleRackBtn && toggleRackBtn.dataset.toggleRack) {
    toggleRackSidebar(toggleRackBtn.dataset.toggleRack).catch(() => {});
    return;
  }

  const editRackBtn = t.closest('[data-edit-rack]');
  if (editRackBtn && editRackBtn.dataset.editRack) {
    const rack = racksCache.find((r) => r.id === editRackBtn.dataset.editRack);
    if (rack) openRackEditor(rack);
    return;
  }
  const delRackBtn = t.closest('[data-del-rack]');
  if (delRackBtn && delRackBtn.dataset.delRack && !delRackBtn.disabled) {
    deleteRackFromPanel(delRackBtn.dataset.delRack).catch(() => {});
    return;
  }

  if (hit('#reCancel')) { closeRackEditor(); return; }
  if (hit('#reSave')) { saveRackEditor().catch(() => {}); return; }
  const editOverlay = document.getElementById('rackEditModal');
  if (editOverlay && t === editOverlay) { closeRackEditor(); return; }

  const rackBtn = t.closest('.rack-btn');
  if (rackBtn && document.getElementById('rackList')?.contains(rackBtn)) {
    activeRackId = rackBtn.dataset.id || null;
    renderSidebar();
    applyRackFilter();
    return;
  }
});

// Escape schliesst Shop und Rack-Modals.
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') { closeRackManage(); closeRackEditor(); }
});

    document.getElementById('reloadSwordsBtn').addEventListener('click', async () => {
      closeWhoMenu();
      const { status, data } = await api('/api/swords/reload', { method: 'POST' });
      if (status !== 200 || !data.ok) {
        return toast('Fehler: ' + (data.error ?? status));
      }
      const { data: swords } = await api('/api/swords');
      allSwords = Array.isArray(swords) ? swords : [];
      applyRackFilter();
      let msg = 'Swords neu geladen: ' + data.reloaded;
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        msg += ' (' + data.errors.length + ' Fehler)';
      }
      toast(msg);
    });

    document.getElementById('newUserForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = document.getElementById('nu_name').value.trim();
      const password = document.getElementById('nu_pass').value;
      const email = document.getElementById('nu_email').value.trim();
      const role = document.getElementById('nu_role').value;
      const { status, data } = await api('/api/auth/users', {
        method: 'POST', body: JSON.stringify({ username, password, role, email }),
      });
      if (status !== 201) return toast('Fehler: ' + (data.error ?? status));
      toast('Nutzer angelegt.');
      document.getElementById('newUserForm').reset();
      loadUsers();
    });

    function connect() {
      const sword = document.getElementById('swordSelect').value;
      if (!sword) return;
      if (ws) { ws.close(); ws = null; }
      const box = document.getElementById('console');
      box.dataset.placeholder = '1';
      box.textContent = '[armory] verbinde …';
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws/logs?sword=${sword}`);
      document.getElementById('connectBtn').classList.add('active');
      document.getElementById('disconnectBtn').disabled = false;
      ws.onmessage = (e) => pushLog(e.data);
      ws.onclose = () => {
        document.getElementById('connectBtn').classList.remove('active');
        document.getElementById('disconnectBtn').disabled = true;
        ws = null;
        pushLog('[armory] Verbindung geschlossen.');
        updateConsoleStatus();
      };
    }

    document.getElementById('connectBtn').addEventListener('click', connect);
    document.getElementById('disconnectBtn').addEventListener('click', () => {
      if (ws) { ws.close(); }
      // Menue schliessen: Trennen ist eine Aktion, keine Einstellung.
      const wrap = document.getElementById('consoleMenu');
      const btn = document.getElementById('consoleMenuBtn');
      if (wrap) wrap.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
    document.getElementById('clearBtn').addEventListener('click', () => {
      logLines = [];
      const box = document.getElementById('console');
      box.textContent = '';
      box.dataset.placeholder = '1';
      // Menue schliessen: Leeren ist eine Aktion, keine Einstellung.
      const wrap = document.getElementById('consoleMenu');
      const btn = document.getElementById('consoleMenuBtn');
      if (wrap) wrap.classList.remove('open');
      if (btn) btn.setAttribute('aria-expanded', 'false');
    });
    // ── Konsolen-Eingabe (seit 2026-11-11) ────────────────────────────────
    //
    // Sendet EINEN Befehl an den Server (POST /api/swords/:id/console).
    // Die Sicherheitspruefung (Zeichen, Sperrliste, Laenge) liegt im Helfer
    // armory-rcon-ctl - das Frontend prueft NICHTS davon selbst, es wuerde
    // nur eine zweite, abweichende Wahrheit schaffen.
    //
    // Sichtbarkeit: das Feld erscheint nur mit dem Recht sword.console.write.
    // Das Backend prueft unabhaengig davon - Ausblenden ist Aufraeumen, keine
    // Absicherung.
    let consoleHistorie = [];
    let consoleHistoriePos = -1;

    function konsoleFeldZeigen() {
      const wrap = document.getElementById('consoleInputWrap');
      const hint = document.getElementById('consoleInputHint');
      // can() prueft die aufgeloesten Rechte aus /api/auth/me - dieselbe
      // Quelle, aus der auch das Backend prueft (sword.console.write).
      const darf = can('sword.console.write');
      if (wrap) wrap.hidden = !darf;
      if (hint) hint.hidden = !darf;
    }

    async function konsoleSenden() {
      const feld = document.getElementById('consoleInput');
      const knopf = document.getElementById('consoleSend');
      const select = document.getElementById('swordSelect');
      if (!feld || !knopf || !select) return;

      const befehl = feld.value.trim();
      if (!befehl) return;

      const swordId = select.value;
      if (!swordId) {
        toast('Kein Server ausgewaehlt.');
        return;
      }

      // Historie merken (nur erfolgreich Gesendetes).
      knopf.disabled = true;
      const alt = knopf.textContent;
      knopf.textContent = '…';

      const { status, data } = await api(`/api/swords/${encodeURIComponent(swordId)}/console`, {
        method: 'POST',
        body: JSON.stringify({ befehl }),
      });

      knopf.disabled = false;
      knopf.textContent = alt;

      // Befehl + Antwort in die Konsole schreiben (eigene Zeile, damit man
      // sieht, was man getan hat - der Server-Log zeigt es nur einseitig).
      pushLog(`> ${befehl}`);
      if (status === 200) {
        const antwort = (data && data.antwort) ? data.antwort : '(keine Ausgabe)';
        pushLog(antwort);
        // Historie: Doppelte direkt hintereinander nicht zweimal ablegen.
        if (consoleHistorie[consoleHistorie.length - 1] !== befehl) {
          consoleHistorie.push(befehl);
          if (consoleHistorie.length > 50) consoleHistorie = consoleHistorie.slice(-50);
        }
        consoleHistoriePos = -1;
        feld.value = '';
      } else {
        pushLog(`[armory] ${(data && data.error) ? data.error : 'Fehler ' + status}`);
        // Bei Fehlern den Text stehen lassen, damit man ihn korrigieren kann.
        feld.focus();
      }
    }

    const consoleInputEl = document.getElementById('consoleInput');
    const consoleSendEl = document.getElementById('consoleSend');

    if (consoleSendEl) {
      consoleSendEl.addEventListener('click', konsoleSenden);
    }

    if (consoleInputEl) {
      consoleInputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          konsoleSenden();
          return;
        }
        // Pfeil hoch/runter: durch die Historie blaettern.
        if (e.key === 'ArrowUp') {
          if (!consoleHistorie.length) return;
          e.preventDefault();
          if (consoleHistoriePos === -1) consoleHistoriePos = consoleHistorie.length - 1;
          else if (consoleHistoriePos > 0) consoleHistoriePos -= 1;
          consoleInputEl.value = consoleHistorie[consoleHistoriePos] ?? '';
          return;
        }
        if (e.key === 'ArrowDown') {
          if (consoleHistoriePos === -1) return;
          e.preventDefault();
          if (consoleHistoriePos < consoleHistorie.length - 1) {
            consoleHistoriePos += 1;
            consoleInputEl.value = consoleHistorie[consoleHistoriePos] ?? '';
          } else {
            consoleHistoriePos = -1;
            consoleInputEl.value = '';
          }
        }
      });
    }

    konsoleFeldZeigen();

    document.getElementById('timestamps').addEventListener('change', renderConsoleAll);

    // Auto-Scroll aus, wenn man hochscrollt
    document.getElementById('console').addEventListener('scroll', (e) => {
      const box = e.target;
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
      if (!atBottom) document.getElementById('autoscroll').checked = false;
    });

    // Konsolen-Praeferenzen: Knopf klappt das Menue auf/zu. Die Schalter selbst
// bleiben unveraendert verdrahtet (change-Events weiter unten).
{
  const wrap = document.getElementById('consoleMenu');
  const btn = document.getElementById('consoleMenuBtn');
  if (wrap && btn) {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const open = !wrap.classList.contains('open');
      wrap.classList.toggle('open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    // Klick auf einen Schalter soll das Menue NICHT schliessen - man will
    // meist beides umstellen. Nur ein Klick daneben schliesst.
    wrap.querySelectorAll('input').forEach((inp) => {
      inp.addEventListener('click', (ev) => ev.stopPropagation());
    });
  }
}

// Dropdown-Menues schliessen: Klick irgendwo ausserhalb oder Escape.
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu')) {
        document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        document.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
        closeProfile();
        closeUpdateModal();
        document.getElementById('removeModal').classList.remove('open');
        document.getElementById('eulaModal').classList.remove('open');
      }
    });
    // Passwort-Regeln live verdrahten (2026-10-22)
    bindPwRules('nu_pass', 'nu_pass_rules', () => document.getElementById('nu_name')?.value ?? '');
    bindPwRules('rp_new', 'rp_pass_rules', () => profileResetUser?.username ?? '');
    bindPwRules('sp_new', 'sp_pass_rules', () => me?.username ?? '');

// --- Arsenale: Anzeige im Konto-Tab --------------------------------------
// Eine Armory kann auf mehreren Maschinen laufen (docs/arsenale-konzept.md).
// Die Anzeige ist der einzige Ort, an dem der Kunde sieht, ob die Maschinen
// noch da sind - deshalb wird der Zustand exakt benannt und nicht geraten.

// Wortlaut je Zustand. "unknown" und "offline" sind ABSICHTLICH verschieden:
// unbekannt heisst "hat sich nie gemeldet", offline heisst "hat sich gemeldet
// und ist jetzt weg". Gleicher Text waere eine Behauptung, die niemand
// gemessen hat.
function arsenalStateLabel(state) {
  const map = {
    online: 'Online',
    offline: 'Offline',
    unknown: 'Noch nie gemeldet',
    revoked: 'Gesperrt',
  };
  // Fail-closed: ein unbekannter Wert darf NIE als gesund gelesen werden -
  // sonst zeigt ein neuer Server-Zustand im Panel gruen an.
  return map[state] ?? 'Unbekannt';
}

// CSS-Klasse fuer Punkt/Farbe. Bewusst getrennt von Label, damit die
// Gestaltung geaendert werden kann, ohne den Wortlaut zu beruehren.
function arsenalStateClass(state) {
  if (state === 'online') return 'a-online';
  if (state === 'offline') return 'a-offline';
  if (state === 'revoked') return 'a-revoked';
  return 'a-unknown';
}

// "vor 12 s" / "vor 5 min" / "vor 3 h" - grob, aber ehrlich. Kein Datum im
// Panel: der Kunde will wissen "ist es da", nicht die Uhrzeit der Meldung.
function arsenalAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `vor ${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `vor ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `vor ${h} h`;
  return `vor ${Math.floor(h / 24)} d`;
}

// Metazeile eines Arsenals. Fehlende Teile fallen weg (filter(Boolean)),
// damit keine "· ·"-Ketten entstehen - dieselbe Lehre wie bei rackMetaLine.
function arsenalMetaLine(a) {
  if (!a) return '';
  const teile = [arsenalStateLabel(a.state)];
  if (a.lastVersion) teile.push(`v${a.lastVersion}`);
  if (Number.isFinite(a.lastSeenAt)) teile.push(arsenalAge(Date.now() - a.lastSeenAt));
  return teile.filter(Boolean).join(' · ');
}

function renderArsenals(list) {
  const box = document.getElementById('arsenalList');
  if (!box) return;
  if (!Array.isArray(list) || list.length === 0) {
    box.innerHTML = '<p class="hint">Noch kein Arsenal gekoppelt.</p>';
    return;
  }
  // Start/Stop gehoert NICHT hierher: ein Sword laeuft auf dem Arsenal, das
  // bewegt man ueber die Racks. Das Arsenal soll sich selbst aktuell halten -
  // darum genau eine Aktion je Zeile: Fernupdate.
  box.innerHTML = list.map((a) => {
    const online = a.state === 'online';
    return `
    <div class="arsenal-row">
      <span class="a-dot ${arsenalStateClass(a.state)}" title="${esc(arsenalStateLabel(a.state))}"></span>
      <span class="a-name">${esc(a.name)}</span>
      <span class="a-meta">${esc(arsenalMetaLine(a))}</span>
      <span class="a-acts">
        <button class="ghost a-act" data-arsenal-id="${a.id}"
                data-arsenal-action="restart" title="Agent auf diesem Arsenal neu starten"
                ${online ? '' : 'disabled'}>Neustart</button>
        <button class="ghost a-act" data-arsenal-id="${a.id}"
                data-arsenal-action="update" title="Arsenal auf die neueste Version bringen"
                ${online ? '' : 'disabled'}>Fernupdate</button>
                <button class="ghost a-act" data-arsenal-id="${a.id}"
                        data-arsenal-action="install" title="Gezogenes Pack auf diesem Arsenal entpacken"
                        ${online ? '' : 'disabled'}>Installieren</button>
        <button class="ghost a-act" data-arsenal-id="${a.id}"
                data-arsenal-action="einsetzen" title="Entpacktes Pack ins Spielverzeichnis einsetzen (sichert vorher)"
                ${online ? '' : 'disabled'}>Einsetzen</button>
      </span>
    </div>`;
  }).join('');
}

// Fernupdate anstossen. Die Armory schickt einen Befehl, das Arsenal sichert
// sich, wechselt, prueft sich nach dem Neustart SELBST und rollt sich selbst
// zurueck, wenn etwas schiefgeht. Die Antwort hier ist darum "angestoßen",
// nicht "fertig" - der Rechner ist danach kurz weg.
async function runArsenalAction(id, aktion) {
  const ziel = document.getElementById('arsenalState');
  if (aktion !== 'update' && aktion !== 'restart' && aktion !== 'install' && aktion !== 'einsetzen') return;

  // --- Installieren ------------------------------------------------------
  // Das Pack muss schon auf dem Arsenal liegen (vorher "Ziehen" gedrueckt).
  // Ohne pullId gibt es nichts zu entpacken - das hier zu sagen ist besser,
  // als einen 400 zurueckzubekommen, der wie ein Serverfehler aussieht.
  if (aktion === 'install') {
    const pullId = (document.getElementById('arsenalPullId')?.value ?? '').trim();
    const swordId = (document.getElementById('arsenalSwordId')?.value ?? '').trim();
    if (!pullId) {
      if (ziel) ziel.textContent = 'Keine gezogene Datei - erst ziehen, dann installieren.';
      return;
    }
    if (!swordId) {
      if (ziel) ziel.textContent = 'Sword-Name fehlt (z. B. atm11).';
      return;
    }
    if (ziel) ziel.textContent = 'Entpacken angestoßen\u2026';
    try {
      const res = await fetch(`/api/arsenals/${id}/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'install', pullId, swordId }),
      });
      const data = await res.json().catch(() => ({}));
      if (ziel) ziel.textContent = res.ok
        ? `Entpacke ${swordId} auf dem Arsenal\u2026`
        : (res.status === 409 ? 'Arsenal ist nicht verbunden.' : (data.error ?? 'Fehlgeschlagen'));
      setTimeout(loadArsenals, 6000);
    } catch {
      if (ziel) ziel.textContent = 'Befehl nicht abgesetzt.';
    }
    return;
  }

  // --- Einsetzen ---------------------------------------------------------

  // Aus dem entpackten Pack wird der Sword im Spielverzeichnis.

  //

  // Die Quelle ist der Pfad, den das Entpacken gemeldet hat. Die Teile sind

  // das, was im Pack liegt. Beides wird HIER nicht geraten: die Armory prueft

  // den Auftrag, das Arsenal sichert VOR dem Kopieren.

  //

  // Was hier NICHT passiert: eine Rueckfrage "wirklich ueberschreiben?". Die

  // Sicherung ist der Rueckweg, und eine Rueckfrage, die immer mit Ja

  // beantwortet wird, erzieht dazu, sie wegzuklicken.

  if (aktion === 'einsetzen') {

    const swordId = (document.getElementById('arsenalSwordId')?.value ?? '').trim();

    const quelle = (document.getElementById('arsenalQuelle')?.value ?? '').trim();

    const teileRoh = (document.getElementById('arsenalTeile')?.value ?? '').trim();

    if (!swordId) {

      if (ziel) ziel.textContent = 'Sword-Name fehlt (z. B. atm11).';

      return;

    }

    if (!quelle) {

      if (ziel) ziel.textContent = 'Quellordner fehlt (der Pfad aus dem Entpacken).';

      return;

    }

    const teile = teileRoh.split(',').map((t) => t.trim()).filter(Boolean);

    if (teile.length === 0) {

      if (ziel) ziel.textContent = 'Keine Teile angegeben (z. B. mods,config).';

      return;

    }

    if (ziel) ziel.textContent = `Sichere und setze ${teile.length} Teile ein…`;

    try {

      const res = await fetch(`/api/arsenals/${id}/command`, {

        method: 'POST',

        credentials: 'same-origin',

        headers: { 'content-type': 'application/json' },

        body: JSON.stringify({ action: 'einsetzen', swordId, quelle, teile }),

      });

      const data = await res.json().catch(() => ({}));

      if (ziel) {

        if (res.ok) ziel.textContent = `Setze ${data.teile?.length ?? teile.length} Teile ein – die Sicherung läuft vorher.`;

        else if (res.status === 409 && data.grund === 'falsches-arsenal') ziel.textContent = 'Dieser Sword liegt auf einem anderen Arsenal.';

        else if (res.status === 409) ziel.textContent = 'Arsenal ist nicht verbunden.';

        else ziel.textContent = data.error ?? 'Fehlgeschlagen';

      }

      setTimeout(loadArsenals, 8000);

    } catch {

      if (ziel) ziel.textContent = 'Befehl nicht abgesetzt.';

    }

    return;

  }



  if (ziel) ziel.textContent = aktion === 'restart' ? 'Neustart angestoßen\u2026' : 'Fernupdate angestoßen\u2026';
  // Neustart: kein Dienstname, die Zeile bleibt wie sie ist. Nach ein paar
  // Sekunden neu laden, damit der Punkt den neuen Zustand zeigt.
  if (aktion === 'restart') {
    try {
      const res = await fetch(`/api/arsenals/${id}/command`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'restart' }),
      });
      const data = await res.json().catch(() => ({}));
      if (ziel) ziel.textContent = res.ok
        ? (data.output ?? 'Neustart läuft.')
        : (res.status === 409 ? 'Arsenal ist nicht verbunden.' : (data.error ?? 'Fehlgeschlagen'));
      setTimeout(loadArsenals, 6000);
    } catch {
      if (ziel) ziel.textContent = 'Befehl nicht abgesetzt.';
    }
    return;
  }
  try {
    const res = await fetch(`/api/arsenals/${id}/command`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'update' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const text = res.status === 409
        ? 'Arsenal ist nicht verbunden.'
        : (data.error ?? `Fehlgeschlagen (HTTP ${res.status})`);
      if (ziel) ziel.textContent = text;
      return;
    }
    const u = data.update ?? {};
    if (ziel) {
      ziel.textContent = u.gestartet
        ? `Update ${u.von} \u2192 ${u.auf} läuft. Das Arsenal prüft sich selbst und rollt bei Fehler zurück.`
        : (u.grund === 'schon-aktuell' ? 'Arsenal ist schon aktuell.' : `Kein Update: ${u.grund ?? 'unbekannt'}`);
    }
    loadArsenals();
  } catch (err) {
    if (ziel) ziel.textContent = 'Befehl nicht abgesetzt.';
  }
}

async function loadArsenals() {
  const box = document.getElementById('arsenalList');
  if (box) box.innerHTML = '<p class="hint">Wird geladen\u2026</p>';
  try {
    const res = await fetch('/api/arsenals', { credentials: 'same-origin' });
    if (!res.ok) {
      if (box) box.innerHTML = `<p class="hint">Liste nicht abrufbar (HTTP ${res.status}).</p>`;
      return;
    }
    const data = await res.json();
    renderArsenals(data.arsenals);
  } catch (err) {
    if (box) box.innerHTML = '<p class="hint">Liste nicht abrufbar.</p>';
  }
}

/* ===== Uebernehmen (Karte 28, 2026-11-10) =====
   Steht hier statt in einer eigenen Datei, weil app.js kein Modul ist
   und ein Umbau auf ES-Module das ganze Frontend betrifft. */

// Uebernehmen (Karte 28, 2026-11-10): einen laufenden Dienst eintragen.
//
// Diese Datei wird von app.js NICHT importiert - ES-Module waeren ein Umbau
// des ganzen Frontends. Stattdessen haengt sie als eigener Block in app.js.
// Sie steht hier getrennt, damit der Code lesbar bleibt und die Tests ihn
// pruefen koennen (tests/adoptPanel.test.mjs liest beide Dateien).

// --- Zustand ---

let adoptKandidat = null;   // der gewaehlte Fund
let adoptPruefungOk = false;

// --- Kandidaten holen ---

async function ladeAdoptKandidaten() {
  const box = document.getElementById('adoptKandidaten');
  if (!box) return;
  box.innerHTML = '<div class="item"><span class="meta">Wird gesucht…</span></div>';

  const res = await api('/api/adopt/kandidaten');
  if (res.status !== 200) {
    box.innerHTML = '<div class="item"><span class="meta">'
      + esc((res.data && res.data.error) || ('Fehler HTTP ' + res.status)) + '</span></div>';
    return;
  }

  const liste = (res.data && res.data.kandidaten) || [];
  if (liste.length === 0) {
    box.innerHTML = '<div class="item"><span class="meta">Nichts gefunden, '
      + 'das sich übernehmen lässt.</span></div>';
    return;
  }

  // Jeder Fund bekommt einen Knopf. Kein onclick - CSP verbietet Inline-Skript,
  // deshalb nach dem Rendern per addEventListener verdrahten.
  box.innerHTML = liste.map((k, i) => {
    const lage = k.sicher
      ? '<span class="badge ok">erkannt</span>'
      : (k.rackId
        ? '<span class="badge warn">unsicher</span>'
        : '<span class="badge">Dienstart unbekannt</span>');
    const dienste = Array.isArray(k.dienste) && k.dienste.length
      ? `<div class="meta">${esc(k.dienste.join(', '))}</div>` : '';
    const grund = k.grund ? `<div class="meta">${esc(k.grund)}</div>` : '';
    return `<div class="item">
      <div class="grow">
        <div><b>${esc(k.label || k.id)}</b> <span class="meta">(${esc(k.quelle)})</span> ${lage}</div>
        <div class="meta">${esc(k.id)}</div>
        ${dienste}${grund}
      </div>
      <button class="ghost" data-adopt-index="${i}">Auswählen</button>
    </div>`;
  }).join('');

  box.querySelectorAll('[data-adopt-index]').forEach((b) => {
    b.addEventListener('click', () => waehleAdoptKandidat(liste[Number(b.dataset.adoptIndex)]));
  });
}

// --- Kandidat waehlen: Felder vorbelegen ---

function waehleAdoptKandidat(k) {
  adoptKandidat = k;
  adoptPruefungOk = false;

  document.getElementById('adoptForm').style.display = 'block';
  document.getElementById('adoptId').value = k.id || '';
  document.getElementById('adoptRack').value = k.rackId || '';
  document.getElementById('adoptPort').value = '';
  document.getElementById('adoptVerz').value = '';

  // Nichts ist geprueft, also darf man nichts uebernehmen.
  document.getElementById('adoptUebernehmen').disabled = true;
  document.getElementById('adoptPruefung').innerHTML =
    'Noch nicht geprüft. Port und Arbeitsverzeichnis ausfüllen, dann Prüfen.';
  document.getElementById('adoptPruefung').className = 'status-box';
}

// --- Pruefen ---

function adoptEingabe() {
  const dienste = adoptKandidat && Array.isArray(adoptKandidat.dienste)
    ? adoptKandidat.dienste.filter(Boolean) : [];

  // 2026-12-05: `logs` wurde hier NIE mitgeschickt. Folge: pruefeLogquelle
  // fand `kandidat.logs === undefined` und meldete "keine Log-Quelle bekannt" -
  // bei JEDEM Kandidaten. Damit blieb "Uebernehmen" dauerhaft deaktiviert,
  // ohne dass ein Mensch den Grund sehen konnte.
  //
  // Ein Docker-Stack loggt ueber den ersten Dienst; das ist der, der als
  // Server-Container zuerst im Stack steht (immich-server, nc-app, ...).
  // Ohne Dienst keine Log-Quelle - dann bleibt die Pruefung rot, mit Grund.
  const logs = dienste.length > 0
    ? { type: 'docker', service: dienste[0] }
    : undefined;

  return {
    kandidat: adoptKandidat,
    id: document.getElementById('adoptId').value.trim(),
    rackId: document.getElementById('adoptRack').value.trim(),
    name: document.getElementById('adoptId').value.trim(),
    port: Number(document.getElementById('adoptPort').value),
    arbeitsVerzeichnis: document.getElementById('adoptVerz').value.trim(),
    logs,
  };
}

async function pruefeAdopt() {
  if (!adoptKandidat) return;
  const box = document.getElementById('adoptPruefung');
  box.className = 'status-box';
  box.innerHTML = 'Wird geprüft…';

  const res = await api('/api/adopt/vorschau', {
    method: 'POST', body: JSON.stringify(adoptEingabe()),
  });

  if (res.status !== 200) {
    adoptPruefungOk = false;
    document.getElementById('adoptUebernehmen').disabled = true;
    box.className = 'status-box bad';
    box.innerHTML = esc((res.data && res.data.error) || ('Fehler HTTP ' + res.status));
    return;
  }

  const d = res.data;
  const reihe = (name, p) => {
    // Ein "unbekannt" ist NICHT bestanden. Deshalb drei Zeichen, nicht zwei.
    const zeichen = p.ok ? '✅' : (p.unbekannt ? '❔' : '❌');
    const text = p.ok
      ? (Array.isArray(p.wert) ? p.wert.join(', ') : String(p.wert ?? 'ok'))
      : (p.grund || 'fehlgeschlagen');
    return `<div class="pruefzeile">${zeichen} <b>${esc(name)}</b>: ${esc(text)}</div>`;
  };

  const namen = {
    steuerart: 'Steuerart', arbeitsverzeichnis: 'Arbeitsverzeichnis',
    struktur: 'Struktur', port: 'Port', logquelle: 'Log-Quelle',
  };

  box.innerHTML = (d.reihenfolge || Object.keys(d.pruefungen))
    .map((n) => reihe(namen[n] || n, d.pruefungen[n]))
    .join('');

  adoptPruefungOk = d.ok === true;
  box.className = 'status-box ' + (adoptPruefungOk ? 'ok' : 'bad');
  document.getElementById('adoptUebernehmen').disabled = !adoptPruefungOk;
}

// --- Uebernehmen ---

async function adoptUebernehmen() {
  if (!adoptKandidat || !adoptPruefungOk) return;

  const btn = document.getElementById('adoptUebernehmen');
  btn.disabled = true;
  btn.textContent = 'Wird eingetragen…';

  const res = await api('/api/adopt', {
    method: 'POST', body: JSON.stringify(adoptEingabe()),
  });

  btn.textContent = 'Übernehmen';

  if (res.status !== 201 && res.status !== 200) {
    const d = res.data || {};
    // Die Pruefungen koennen zwischen Vorschau und Klick anders aussehen
    // (Port zu, Datei weg). Dann zeigen, was jetzt gilt.
    if (d.pruefungen) {
      const box = document.getElementById('adoptPruefung');
      box.className = 'status-box bad';
      box.innerHTML = esc(d.error || 'Übernehmen fehlgeschlagen');
    } else {
      alert((d.error) || ('Fehler HTTP ' + res.status));
    }
    btn.disabled = false;
    return;
  }

  const d = res.data || {};
  let text = `„${d.sword?.name || d.sword?.id}“ wurde eingetragen.`;
  if (d.herkunft && d.herkunft.hinweis) {
    text += `\n\nHinweis: die Herkunftsdatei wurde nicht geschrieben — `
      + `${d.herkunft.hinweis}`;
  }
  alert(text);

  document.getElementById('adoptModal').classList.remove('open');
  await reloadSwords();
}

// --- Verdrahtung (kein onclick: CSP script-src 'self') ---

const _adoptBtn = document.getElementById('adoptBtn');
if (_adoptBtn) {
  _adoptBtn.addEventListener('click', () => {
    adoptKandidat = null;
    adoptPruefungOk = false;
    document.getElementById('adoptForm').style.display = 'none';
    document.getElementById('adoptUebernehmen').disabled = true;
    document.getElementById('adoptModal').classList.add('open');
    ladeAdoptKandidaten();
  });
}

const _adoptPruefen = document.getElementById('adoptPruefen');
if (_adoptPruefen) _adoptPruefen.addEventListener('click', pruefeAdopt);

const _adoptUebernehmen = document.getElementById('adoptUebernehmen');
if (_adoptUebernehmen) _adoptUebernehmen.addEventListener('click', adoptUebernehmen);

const _adoptAbbrechen = document.getElementById('adoptAbbrechen');
if (_adoptAbbrechen) {
  _adoptAbbrechen.addEventListener('click', () => {
    document.getElementById('adoptModal').classList.remove('open');
  });
}

// Aendert jemand die Felder, ist die alte Pruefung nichts mehr wert.
for (const id of ['adoptId', 'adoptRack', 'adoptPort', 'adoptVerz']) {
  const el = document.getElementById(id);
  if (!el) continue;
  el.addEventListener('input', () => {
    adoptPruefungOk = false;
    document.getElementById('adoptUebernehmen').disabled = true;
  });
}

// ===== Schliessen: Kreuz, Escape, Klick daneben =====
//
// Alle Fenster im Panel (2026-11-10). Drei Wege, weil drei Erwartungen:
// das Kreuz oben rechts, die Escape-Taste, und der Klick auf den dunklen Rand.
//
// Kein onclick im HTML - die CSP erlaubt nur 'self'. Deshalb hier verdrahtet,
// und zwar fuer JEDES .modal, damit ein neues Fenster automatisch mitkommt.
document.querySelectorAll('.modal').forEach((modal) => {
  const box = modal.querySelector('.box');

  // Klick auf den Rand: nur wenn das Ziel wirklich der Rand ist. Ein Klick
  // im Fenster sprudelt sonst hierher und wuerde es schliessen.
  modal.addEventListener('mousedown', (e) => {
    if (e.target === modal) modal.classList.remove('open');
  });

  // Das Kreuz. Es traegt die id des Fensters plus X (adoptModal -> adoptModalX).
  const x = modal.querySelector('.modal-x');
  if (x) x.addEventListener('click', () => modal.classList.remove('open'));

  // Was nach dem Schliessen passieren muss, haengt am Fenster: das eine
  // raeumt Felder auf, das andere bricht einen laufenden Vorgang ab.
  // Deshalb nur eine Meldung fuer die Aufrufer, kein Sonderfall hier.
  if (box) {
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); modal.classList.remove('open'); }
    });
  }
});

// Escape auf Dokumentebene: greift auch, wenn der Fokus auf einem Feld
// ausserhalb des Fensters steht (z.B. nach einem Dialog des Browsers).
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const offen = document.querySelector('.modal.open');
  if (offen) { e.preventDefault(); offen.classList.remove('open'); }
});
