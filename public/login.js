// Game-Armory - Login-Seite
// Ausgelagert aus login.html (2026-10-23), damit die CSP
// script-src 'self' ohne 'unsafe-inline' auskommt. Inhalt 1:1 uebernommen.
//
// Klassisches Skript (kein type="module"). Der QR-Generator wird erst im
// Klick-Handler dynamisch nachgeladen (import()). Grund (2026-12-26): als
// Modul blieb die Login-Seite stehen - der zweite 2FA-Schritt erschien, aber
// der Code kam nie beim Server an. Ein Modul erklaert das nicht zwingend,
// ein statischer Import schon gar nicht; das Risiko ist den QR nicht wert.
// import() ist in klassischen Skripten erlaubt und wirft erst beim Klick.
//
// Der QR-Code wird HIER im Browser aus der otpauth-URI gebaut, nicht vom
// Server als Bild geliefert. Das 2FA-Secret geht an keinen QR-Dienst.

    const msgEl = document.getElementById('msg');
    const noteEl = document.getElementById('note');
    const subtitleEl = document.getElementById('subtitle');
    const submitBtn = document.getElementById('submitBtn');
    let setupMode = false;

    function setMsg(text, cls = '') { msgEl.textContent = text; msgEl.className = 'msg ' + cls; }

    // Zeichnet die otpauth-URI als SVG in #setupQr.
    //
    // correction 'M' statt 'H': auf 200 px ist M eindeutig scanbar und erzeugt
    // weniger Module - H macht den Code dichter und damit fuer Handy-Kameras
    // in Bewegung schlechter lesbar. Stufe 0 = Automatik, keine feste
    // Modulzahl.
    async function zeichneQr(uri) {
      const box = document.getElementById('setupQr');
      if (!box) return;
      try {
        const { default: qrcode } = await import('/qrcode.mjs');
        const qr = qrcode(0, 'M');
        qr.addData(uri);
        qr.make();
        box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
      } catch {
        // Kein QR (fehlende Bibliothek oder ungueltige URI): der
        // Textschluessel darunter bleibt als Weg bestehen - lieber ohne Bild
        // als mit falschem Bild.
        box.innerHTML = '';
      }
    }

    async function api(path, opts) {
      const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
      let data = {};
      try { data = await r.json(); } catch {}
      return { status: r.status, data };
    }

    (async () => {
      // Schon eingeloggt?
      const me = await api('/api/auth/me');
      if (me.status === 200) { location.href = '/app'; return; }

      // Setup nötig?
      const st = await api('/api/auth/setup-status');
      if (st.data?.needsSetup) {
        setupMode = true;
        subtitleEl.textContent = 'Erster Start — Admin-Konto anlegen';
        submitBtn.textContent = 'Admin anlegen';
        noteEl.textContent = 'Es existiert noch kein Benutzer. Lege jetzt den ersten Admin an.';
        setMsg('Passwort: mindestens 8 Zeichen.', '');
      } else {
        noteEl.textContent = 'Zugang nur für eingeladene Nutzer.';
      }
    })();

    // "Passwort vergessen?" nur zeigen, wenn SMTP eingerichtet ist UND kein Setup.
    (async () => {
      const ms = await api('/api/auth/mail-status');
      if (!setupMode && ms.data?.ready) {
        document.getElementById('forgotWrap').classList.remove('hidden');
      }
    })();

    document.getElementById('forgotLink').addEventListener('click', async (e) => {
      e.preventDefault();
      const username = document.getElementById('username').value.trim();
      if (!username) return setMsg('Bitte zuerst deinen Benutzernamen eingeben.', 'err');
      // Endpunkt erwartet eine E-Mail. Nutzer melden sich mit Benutzername an,
      // daher fragen wir die Adresse hier direkt ab.
      const email = prompt('E-Mail-Adresse für den Reset-Link:');
      if (!email) return;
      submitBtn.disabled = true;
      setMsg('…');
      const { status, data } = await api('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim() }),
      });
      submitBtn.disabled = false;
      if (status === 200) {
        setMsg(data?.message ?? 'Wenn die Adresse existiert, wurde eine E-Mail verschickt.', 'ok');
      } else {
        setMsg(data?.error ?? 'Fehler beim Anfordern des Resets.', 'err');
      }
    });

    document.getElementById('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = document.getElementById('username').value.trim();
      const password = document.getElementById('password').value;
      if (!username || !password) return setMsg('Bitte alle Felder ausfüllen.', 'err');

      submitBtn.disabled = true;
      setMsg('…');
      const endpoint = setupMode ? '/api/auth/setup' : '/api/auth/login';
      const { status, data } = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      submitBtn.disabled = false;

      // REIHENFOLGE IST ENTSCHEIDEND (Fehler 2026-12-26):
      // Der Server antwortet auf einen 2FA-Login mit HTTP 200 und
      // { ok:false, needTotp:true, challenge }. Die Zweige fuer den zweiten
      // Schritt standen HINTER dem Erfolgscheck -> jeder 2FA-Login landete in
      // "Weiterleitung nach /app", dort fehlte das Cookie, und der Server
      // schickte zurueck auf /login. Das war die Loginschleife. Deshalb:
      // erst die Sonderfaelle, dann der Erfolg. `ok:true` allein heisst
      // "fertig angemeldet" - genau das pruefen wir.
      if (data?.needTotp) {
        // Zweiter Schritt: das Passwort allein gibt keine Session. Der
        // challenge-Token liegt nur im Speicher dieser Seite, nicht im Cookie.
        // mailNotfall/mailAn kommen nur vom Server, wenn der Weg wirklich geht.
        zeigeTotpSchritt(data.challenge, data.mailNotfall ? { an: data.mailAn } : null);
      } else if (data?.needTotpSetup) {
        starteEinrichtung(data.challenge);
      } else if ((status === 200 || status === 201) && data?.ok) {
        setMsg('Eingeloggt! Weiterleitung…', 'ok');
        location.href = '/app';
      } else {
        setMsg(data?.error ?? 'Fehler beim Login.', 'err');
      }
    });

// --- Zweiter Faktor (2026-12-24) ---------------------------------------------

let challengeToken = null;

    function zeigeTotpSchritt(challenge, mailWeg) {
      challengeToken = challenge;
      document.getElementById('form').classList.add('hidden');
      document.getElementById('forgotWrap')?.classList.add('hidden');
      document.getElementById('totpForm').classList.remove('hidden');
      // Mail-Weg nur anbieten, wenn der Server ihn ausdruecklich anbietet
      // (mailNotfall + maskierte Adresse). Sonst bleibt der Block versteckt -
      // ein sichtbarer Knopf, der 409 liefert, frustriert nur.
      if (mailWeg && mailWeg.an) {
        document.getElementById('mailNotfallWrap').classList.remove('hidden');
        document.getElementById('mailNotfallHinweis').textContent =
          `Du hast kein Geraet zur Hand? Wir schicken einen Code an ${mailWeg.an}. ` +
          'Nach der Anmeldung richtest du die Zwei-Faktor-Anmeldung neu ein.';
      }
      document.getElementById('totpCode').focus();
      setMsg('Passwort stimmt. Jetzt der Code aus der App.', 'ok');
    }

    document.getElementById('totpForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = document.getElementById('totpCode').value.trim();
      const m = document.getElementById('totpMsg');
      if (!code) { m.textContent = 'Bitte den Code eingeben.'; m.className = 'msg err'; return; }
      const btn = document.getElementById('totpBtn');
      btn.disabled = true;
      m.textContent = '…'; m.className = 'msg';
      // Hier gehen AUCH Backup-Codes: derselbe Endpunkt, das Backend
      // unterscheidet 6 Ziffern und XXXXX-XXXX selbst.
      const { status, data } = await api('/api/auth/login/totp', {
        method: 'POST',
        body: JSON.stringify({ challenge: challengeToken, code }),
      });
      btn.disabled = false;
      if (status === 200) {
        m.textContent = 'Angemeldet! Weiterleitung…'; m.className = 'msg ok';
        location.href = '/app';
        return;
      }
      // Der challenge-Token ist nach einem Fehlversuch verbraucht (Einmal-
      // Verwendung). Wer weiter probiert, muss neu anmelden - das sagen wir,
      // statt ihn gegen eine Wand laufen zu lassen.
      m.textContent = data?.error ?? 'Code falsch.';
      m.className = 'msg err';
      if (/abgelaufen|verbraucht/i.test(data?.error ?? '')) {
        setTimeout(() => location.reload(), 1800);
      }
    });

    document.getElementById('mailNotfallBtn').addEventListener('click', async () => {
      const m = document.getElementById('mailNotfallMsg');
      const btn = document.getElementById('mailNotfallBtn');
      btn.disabled = true;
      m.textContent = 'Wird verschickt…'; m.className = 'msg';
      const { status, data } = await api('/api/auth/login/totp/notfall', {
        method: 'POST',
        body: JSON.stringify({ challenge: challengeToken }),
      });
      if (status === 200) {
        m.textContent = `Code unterwegs an ${data.an}. Er gilt ${data.expiresMinutes} Minuten - ` +
          'gib ihn oben im Feld ein.';
        m.className = 'msg ok';
        // Der Server gibt einen NEUEN challenge zurueck: der alte ist mit dem
        // Versand verbraucht. Ohne diesen Tausch liefe der Code beim Einloesen
        // gegen "Anmeldung abgelaufen".
        if (data.challenge) challengeToken = data.challenge;
        btn.disabled = true;
        btn.textContent = 'Code verschickt';
        return;
      }
      btn.disabled = false;
      m.textContent = data?.error ?? 'Code konnte nicht verschickt werden.';
      m.className = 'msg err';
    });

    async function starteEinrichtung(challenge) {
      challengeToken = challenge;
      document.getElementById('form').classList.add('hidden');
      document.getElementById('forgotWrap')?.classList.add('hidden');
      const box = document.getElementById('setupBox');
      box.classList.remove('hidden');
      const m = document.getElementById('setupMsg');
      m.textContent = '…'; m.className = 'msg';
      const { status, data } = await api('/api/auth/login/totp/vorbereiten', {
        method: 'POST',
        body: JSON.stringify({ challenge }),
      });
      if (status !== 200) {
        m.textContent = data?.error ?? 'Einrichtung konnte nicht gestartet werden.';
        m.className = 'msg err';
        return;
      }
      m.textContent = '';
      document.getElementById('setupSecret').textContent = data.secret;
      const uri = document.getElementById('setupUri');
      // otpauth:// ist ein App-Link, keine Web-Adresse. Die Zuweisung ueber
      // href ist unbedenklich: das Schema loest die App aus, keinen Aufruf
      // unserer Seite.
      uri.href = data.uri;
      zeichneQr(data.uri);
      document.getElementById('setupCode').focus();
    }

    document.getElementById('setupBtn').addEventListener('click', async () => {
      const code = document.getElementById('setupCode').value.trim();
      const m = document.getElementById('setupMsg');
      if (!code) { m.textContent = 'Bitte den Code aus der App eingeben.'; m.className = 'msg err'; return; }
      const btn = document.getElementById('setupBtn');
      btn.disabled = true;
      m.textContent = '…'; m.className = 'msg';
      const { status, data } = await api('/api/auth/login/totp/setup', {
        method: 'POST',
        body: JSON.stringify({ challenge: challengeToken, code }),
      });
      btn.disabled = false;
      if (status !== 200) {
        m.textContent = data?.error ?? 'Code stimmt nicht - Uhrzeit auf dem Gerät prüfen?';
        m.className = 'msg err';
        btn.disabled = false;
        return;
      }
      // Die Backup-Codes stehen NUR in dieser Antwort. Wir zeigen sie an und
      // leiten NICHT sofort weiter - wer sie verpasst, hat sie verpasst.
      m.textContent = 'Eingerichtet. Du bist angemeldet.';
      m.className = 'msg ok';
      const codes = data.backupCodes ?? [];
      if (codes.length) {
        document.getElementById('setupCodesList').textContent = codes.join('\n');
        document.getElementById('setupCodes').classList.remove('hidden');
        document.getElementById('setupBtn').classList.add('hidden');
        document.getElementById('setupCode').disabled = true;
        const weiter = document.createElement('button');
        weiter.type = 'button';
        weiter.className = 'primary';
        weiter.textContent = 'Ich habe die Codes gesichert - weiter';
        weiter.style.marginTop = '10px';
        weiter.addEventListener('click', () => { location.href = '/app'; });
        document.getElementById('setupCodes').appendChild(weiter);
      } else {
        location.href = '/app';
      }
    });

// --- Darstellung hell/dunkel --------------------------------------------------
// Login und Reset kennen kein Konto, deshalb liegt die Wahl nur im Browser.
// Nach dem Login ueberschreibt der gespeicherte Wert aus users.prefs diese Wahl.
(() => {
  const KEY = 'armory-theme';
  const btn = document.getElementById('themeSwitch');
  if (!btn) return;

  const read = () => {
    try { return localStorage.getItem(KEY) === 'light' ? 'light' : 'dark'; }
    catch { return 'dark'; }
  };

  const paint = (theme) => {
    const light = theme === 'light';
    if (light) document.documentElement.setAttribute('data-theme', 'light');
    else document.documentElement.removeAttribute('data-theme');
    btn.setAttribute('aria-checked', light ? 'true' : 'false');
  };

  paint(read());

  btn.addEventListener('click', () => {
    const next = read() === 'light' ? 'dark' : 'light';
    try { localStorage.setItem(KEY, next); } catch { /* privat -> egal */ }
    paint(next);
  });
})();
