const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function frontend(response, initialStorage = {}) {
  const storage = new Map(Object.entries(initialStorage).map(([key, value]) => [key, JSON.stringify(value)]));
  const elements = new Map();
  const intervals = new Map();
  let nextInterval = 0;
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { innerHTML: '', textContent: '',
      dataset: {}, addEventListener() {}, scrollIntoView() {} });
    return elements.get(selector);
  };
  const sandbox = { console, URL, URLSearchParams, AbortController, structuredClone,
    location: { origin: 'https://example.test', href: 'https://example.test/', search: '' },
    navigator: { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 1 },
    document: { querySelector: element, body: { appendChild() {} } },
    localStorage: { getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    matchMedia: () => ({ matches: false }), addEventListener() {},
    setTimeout: () => 1, clearTimeout() {},
    setInterval: (callback, ms) => { const id = ++nextInterval; intervals.set(id, { callback, ms }); return id; },
    clearInterval: id => intervals.delete(id),
    fetch: async (...args) => typeof response === 'function' ? response(...args) : response };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/boot\(\);\s*$/, '');
  vm.runInContext(source, context);
  const run = code => vm.runInContext(code, context);
  run("S.role = 'C1'; S.badge = '1111-1111-1111-1111'; Fasce = [{ id: 'f1', titolo: 'Accoglienza' }]");
  return { run, storage, element, intervals };
}

test('iPhone nel browser mostra la guida prima del badge o di una sessione salvata', async () => {
  const f = frontend();
  await f.run('boot()');
  const html = f.element('#screen').innerHTML;
  assert.match(html, /Installa<br>l'app Open Day/);
  assert.match(html, /Safari/);
  assert.match(html, /Condividi/);
  assert.match(html, /Aggiungi alla schermata Home/);
  assert.match(html, /Apri come app web/);
  assert.doesNotMatch(html, /id="codf"/);
});

test('avvio dalla Home senza credenziali arriva al benvenuto senza ripetere la guida', async () => {
  const f = frontend();
  f.run('env.standalone = true; S.role = null; S.badge = null');
  await f.run('boot()');
  assert.match(f.element('#screen').innerHTML, /Benvenuto/);
  assert.doesNotMatch(f.element('#screen').innerHTML, /notifiche/i);
  assert.doesNotMatch(f.element('#screen').innerHTML, /install-steps/);
});

test('desktop apre direttamente il benvenuto e Android riceve i passaggi adatti', async () => {
  const desktop = frontend();
  desktop.run('env.mobile = false; S.role = null; S.badge = null');
  await desktop.run('boot()');
  assert.match(desktop.element('#screen').innerHTML, /Benvenuto/);
  const android = frontend();
  android.run('env.ios = false');
  await android.run('boot()');
  assert.match(android.element('#screen').innerHTML, /Installa app/);
  assert.doesNotMatch(android.element('#screen').innerHTML, /Safari/);
});

test('gli header usano il badge o il token admin e gli URL badge codificano il codice', () => {
  const f = frontend();
  assert.equal(f.run('authHeaders()["X-Badge"]'), '1111-1111-1111-1111');
  f.run("S.role = 'Admin'; S.token = 'test-token'");
  assert.equal(f.run('authHeaders().Authorization'), 'Bearer test-token');
  assert.equal(f.run('authHeaders()["X-Badge"]'), undefined);
  assert.equal(new URL(f.run("urlBadge('a&b')")).searchParams.get('b'), 'a&b');
});

test('PDF badge include tutti i ruoli, i codici e una seconda pagina dopo otto riquadri', () => {
  const f = frontend();
  f.run(`window.qrPayloads = [];
    window.qrcode = () => ({
      addData(value) { window.qrPayloads.push(value); }, make() {},
      getModuleCount() { return 21; }, isDark() { return false; }
    });
    window.jspdf = { jsPDF: class {
      constructor() {
        this.pages = 1; this.rects = []; this.texts = [];
        this.internal = { pageSize: { getWidth: () => 210, getHeight: () => 297 } };
        window.lastPdf = this;
      }
      addPage() { this.pages++; }
      setFont() {} setFontSize() {} setTextColor() {} setDrawColor() {}
      setLineWidth() {} setLineDashPattern() {} setFillColor() {}
      rect(...args) { this.rects.push(args); }
      text(value) { this.texts.push(value); }
      splitTextToSize(value) { return [value]; }
      getTextWidth(value) { return value.length; }
    } };`);
  f.run(`creaPdfBadge(Array.from({ length: 9 }, (_, i) => ({
    nome: 'Ruolo ' + (i + 1), badge: 'codice-' + (i + 1)
  })))`);
  assert.equal(f.run('window.lastPdf.pages'), 2);
  assert.equal(f.run('window.lastPdf.rects.length'), 9);
  assert.equal(f.run('window.qrPayloads.length'), 9);
  assert.equal(new URL(f.run('window.qrPayloads[8]')).searchParams.get('b'), 'codice-9');
  assert.ok(f.run("window.lastPdf.texts.flat().includes('Ruolo 9')"));
  assert.ok(f.run("window.lastPdf.texts.includes('codice-9')"));
  assert.throws(() => f.run("creaPdfBadge([{ nome: 'Senza codice' }])"), /codice badge/);
});

test('un server indisponibile senza cache non produce un programma di esempio', async () => {
  const f = frontend({ ok: false, status: 503 });
  const result = await f.run('carica()');
  assert.equal(result.senzaCache, true);
  assert.equal(f.run('Fasce.length'), 0);
});

test('una nuova fase raccoglie insieme le istruzioni di più ruoli e rifiuta duplicati', () => {
  const f = frontend();
  assert.match(f.run('nuovaAssegnazione()'), /name="istruzioniSpostamento"/);
  assert.match(f.run('nuovaAssegnazione()'), /name="nessunaAttivita"/);
  const righe = `[{ ruolo: 'Aula', tappa: 'Atrio', istruzioniSpostamento: 'Scala nord', note: '' },
    { ruolo: 'C1', tappa: 'Laboratorio 2', istruzioniSpostamento: 'Prendi la scala sud', note: 'Porta i badge' }]`;
  const form = dati => `({ querySelectorAll: () => ${dati}.map(valori => ({
    querySelector: selettore => ({ value: valori[selettore.slice(7, -2)] ?? '' })
  })) })`;
  const personalizzazioni = JSON.parse(JSON.stringify(f.run(`leggiNuoveAssegnazioni(${form(righe)})`)));
  assert.equal(personalizzazioni.length, 2);
  assert.deepEqual(personalizzazioni.map(({ ruolo, tappa, istruzioniSpostamento, note }) =>
    ({ ruolo, tappa, istruzioniSpostamento, note })), [
    { ruolo: 'Aula', tappa: 'Atrio', istruzioniSpostamento: 'Scala nord', note: '' },
    { ruolo: 'C1', tappa: 'Laboratorio 2', istruzioniSpostamento: 'Prendi la scala sud', note: 'Porta i badge' }
  ]);
  assert.ok(personalizzazioni.every(p => p.id.startsWith('p')));
  assert.throws(() => f.run(`leggiNuoveAssegnazioni(${form("[{ ruolo: 'C1' }, { ruolo: 'C1' }]")})`),
    /ha già una riga/);
});

test('l’assegnazione inattiva viene salvata senza luogo né istruzioni', () => {
  const f = frontend();
  const dati = f.run(`leggiNuoveAssegnazioni({ querySelectorAll: () => [{
    querySelector: selettore => selettore === '[name="nessunaAttivita"]'
      ? { checked: true } : { value: ({ ruolo: 'C1', tappa: 'Atrio',
        istruzioniSpostamento: 'Vai al primo piano', note: 'Nota' })[selettore.slice(7, -2)] }
  }] })`);
  assert.equal(dati[0].nessunaAttivita, true);
  assert.equal(dati[0].tappa, '');
  assert.equal(dati[0].istruzioniSpostamento, '');
  assert.equal(dati[0].note, '');
});

test('staff non mostra fasi salvate quando la rete cade e le ripristina alla riconnessione', async () => {
  let rete = true;
  const f = frontend(async () => {
    if (!rete) throw new Error('offline');
    return { ok: true, json: async () => ({ attivo: true, completamenti: {},
      fasce: [{ id: 'f1', titolo: 'Accoglienza', inizio: '2026-10-10T10:00:00Z' }] }) };
  });
  await f.run('showTimeline()');
  const timer = [...f.intervals.values()].find(i => i.ms === 120000);
  assert.match(f.element('#tl').innerHTML, /Accoglienza/);
  rete = false;
  await timer.callback();
  assert.match(f.element('#banner').innerHTML, /Programma non disponibile/);
  assert.match(f.element('#banner').innerHTML, /banner warn/);
  assert.equal(f.element('#tl').hidden, true);
  assert.equal(f.element('#tl').innerHTML, '');
  assert.equal(f.element('#staffProgramHeading').hidden, true);
  rete = true;
  await timer.callback();
  assert.equal(f.element('#tl').hidden, false);
  assert.match(f.element('#tl').innerHTML, /Accoglienza/);
  assert.equal(f.element('#staffProgramHeading').hidden, false);
});

test('staff non mostra un programma malformato restituito dal server', async () => {
  const f = frontend({ ok: true, json: async () => ({ attivo: true, fasce: 'errore', completamenti: {} }) });
  await f.run('showTimeline()');
  assert.match(f.element('#banner').innerHTML, /banner warn/);
  assert.equal(f.element('#tl').hidden, true);
  assert.equal(f.element('#tl').innerHTML, '');
});

test('dashboard non considera in ritardo una fase inattiva per il ruolo', async () => {
  const f = frontend(async url => url.includes('/programma')
    ? { ok: true, json: async () => ({ attivo: true, completamenti: {}, fasce: [{
      id: 'f1', titolo: 'Accoglienza', fine: '2020-01-01T10:00:00Z',
      personalizzazioni: [{ ruolo: 'C1', nessunaAttivita: true }]
    }] }) }
    : { ok: true, json: async () => ({ ruoli: [{ nome: 'C1', gruppo: 'Corridoio' }] }) });
  f.run("S.role = 'Admin'; S.token = 'test-token'; S.tabAdmin = 'dashboard'");
  await f.run('showAdmin()');
  assert.match(f.element('#tabContent').innerHTML, /Nessuna attività/);
  assert.doesNotMatch(f.element('#tabContent').innerHTML, /Da verificare/);
});


test('il percorso è consultabile prima dell’evento e non ha comandi o allarmi', async () => {
  const f = frontend({ ok: true, json: async () => ({ attivo: false, fasce: [
    { id: 'f1', titolo: 'Primo laboratorio', inizio: '2020-01-01T10:00:00Z', fine: '2020-01-01T10:15:00Z',
      mia: { tappa: 'Fisica 1', istruzioniSpostamento: 'Scala laterale Sud', note: 'Aspetta in corridoio' } },
    { id: 'f2', titolo: 'Visita libera', inizio: '2020-01-01T10:15:00Z', mia: { nessunaAttivita: true } }
  ] }) });
  await f.run('showTimeline()');
  assert.equal(f.element('#tl').hidden, false);
  assert.match(f.element('#tl').innerHTML, /Scala laterale Sud/);
  assert.match(f.element('#tl').innerHTML, /Aspetta in corridoio/);
  assert.match(f.element('#tl').innerHTML, /Nessuna attività/);
  assert.doesNotMatch(f.element('#tl').innerHTML, /button|ritardo|completat/i);
  assert.doesNotMatch(f.element('#screen').innerHTML, /id="clock"/);
});

test('la regia mostra percorsi, senza conferme o allarmi', async () => {
  const f = frontend(async url => url.includes('/programma')
    ? { ok: true, json: async () => ({ attivo: true, fasce: [{ id:'f1', titolo:'Laboratori', inizio:'2020-01-01T10:00:00Z',
      personalizzazioni:[{ruolo:'C1', tappa:'Fisica 1', istruzioniSpostamento:'Scala Sud'}] }] }) }
    : { ok: true, json: async () => ({ ruoli: [{ nome:'C1', gruppo:'Corridoio' }] }) });
  f.run("S.role = 'Admin'; S.token = 'test-token'");
  await f.run('showAdmin()');
  const html = f.element('#tabContent').innerHTML;
  assert.match(html, /Percorso: Scala Sud/);
  assert.doesNotMatch(html, /conferma|ritardo|completat/i);
});

test('il refresh conserva la bozza admin', async () => {
  let n=0;
  const f = frontend(async url => url.includes('/programma')
    ? { ok:true, json:async()=>({attivo:false,fasce:[{id:'f1',titolo:'Remoto '+n++,inizio:'2020-01-01T10:00:00Z'}]}) }
    : { ok:true, json:async()=>({ruoli:[{nome:'C1',gruppo:'Corridoio'}]}) });
  f.run("S.role='Admin'; S.token='token'");
  await f.run('showAdmin()');
  f.run("Fasce[0].titolo='Bozza locale'; sporco=true");
  await [...f.intervals.values()].find(x=>x.ms===30000).callback();
  assert.equal(f.run('Fasce[0].titolo'),'Bozza locale');
});
