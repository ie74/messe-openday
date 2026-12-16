const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Simula documenti e conflitti Firestore senza account, rete o credenziali reali.
function fixture() {
  const docs = new Map([
    ['ruoli', { items: [
      { nome: 'C1', gruppo: 'Corridoio', badge: '1111-1111-1111-1111' },
      { nome: 'C2', gruppo: 'Corridoio', badge: '2222-2222-2222-2222' }
    ] }],
    ['programma', { attivo: true, fasce: [{ id: 'f1' }, { id: 'f2' }], completamenti: {} }]
  ]);
  let version = 0, retries = 0;
  const snapshot = id => ({ exists: docs.has(id), data: () => structuredClone(docs.get(id)) });
  const db = {
    collection: () => ({ doc: id => ({ id,
      get: async () => snapshot(id),
      set: async data => { docs.set(id, structuredClone(data)); version++; }
    }) }),
    async runTransaction(update) {
      for (;;) {
        const seen = version;
        const writes = [];
        const result = await update({
          get: async ref => snapshot(ref.id),
          set: (ref, data) => { writes.push([ref.id, structuredClone(data)]); }
        });
        if (version !== seen) { retries++; continue; }
        for (const write of writes) docs.set(...write);
        version++;
        return result;
      }
    }
  };
  function load(file, requireModule) {
    const sandbox = { module: { exports: {} }, require: requireModule, Buffer,
      process: { env: { ADMIN_PASSWORD: 'only-for-tests', FIREBASE_KEY: '{}' } }, structuredClone };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), sandbox, { filename: file });
    return sandbox.module.exports;
  }
  const lib = load('api/_lib.js', name => name === 'firebase-admin'
    ? { credential: { cert: () => ({}) }, initializeApp: () => ({ firestore: () => db }) }
    : require(name));
  const fasi = load('api/_fasi.js', require);
  const dipendenza = name => name === './_lib' ? lib : name === './_fasi' ? fasi : require(name);
  const admin = load('api/admin.js', dipendenza);
  const programma = load('api/programma.js', dipendenza);
  const badge = load('api/badge.js', name => name === './_lib' ? lib : require(name));
  async function call(handler, body = {}, headers = {}, method = 'POST', query = {}) {
    const response = { code: 200, status(code) { this.code = code; return this; },
      json(data) { this.data = JSON.parse(JSON.stringify(data)); return this; } };
    await handler({ method, headers, body, query }, response);
    return response;
  }
  return { lib, admin, programma, badge, call, docs, retries: () => retries,
    auth: { authorization: 'Bearer ' + lib.rilasciaToken() } };
}

test('login admin, password errata e token alterato/scaduto', async () => {
  const f = fixture();
  assert.equal((await f.call(f.admin, { azione: 'login', password: 'wrong' })).code, 401);
  const success = await f.call(f.admin, { azione: 'login', password: 'only-for-tests' });
  assert.equal(f.lib.verificaToken(success.data.token), true);
  assert.equal(f.lib.verificaToken(success.data.token + 'x'), false);
  assert.equal(f.lib.verificaToken(success.data.token + '.extra'), false);
  assert.equal(f.lib.verificaToken(f.lib.rilasciaToken(-1)), false);
});

test('badge identifica il ruolo; query e corpo non possono impersonarne un altro', async () => {
  const f = fixture();
  assert.equal((await f.call(f.badge, { codice: '1111-1111-1111-1111' })).data.ruolo, 'C1');
  const result = await f.call(f.admin,
    { azione: 'segna_completato', ruolo: 'C2', fasciaId: 'f1', completato: true },
    { 'x-badge': '1111-1111-1111-1111' });
  assert.equal(result.code, 410);
  const view = await f.call(f.programma, {}, { 'x-badge': '1111-1111-1111-1111' }, 'GET', { ruolo: 'C2' });
  assert.equal(view.data.ruolo, 'C1');
});

test('solo un admin può sospendere e ripristinare un ruolo con lo stesso badge e le stesse attività', async () => {
  const f = fixture();
  const codice = f.docs.get('ruoli').items[0].badge;
  const headers = { 'x-badge': codice };
  const modifica = { azione: 'ruoli_stato', nome: 'C1', attivo: false };
  const programma = f.docs.get('programma');
  programma.fasce[0].personalizzazioni = [{ ruolo: 'C1', tappa: 'Atrio' }];
  const prima = structuredClone(f.docs.get('programma'));

  assert.equal((await f.call(f.admin, modifica, headers)).code, 401);
  assert.equal((await f.call(f.admin, { ...modifica, attivo: 'false' }, f.auth)).code, 400);
  assert.equal((await f.call(f.admin, { ...modifica, nome: 'Assente' }, f.auth)).code, 404);
  assert.equal((await f.call(f.admin, modifica, f.auth)).code, 200);
  const lista = await f.call(f.admin, { azione: 'ruoli_lista' }, f.auth);
  assert.deepEqual(lista.data.ruoli[0], { nome: 'C1', gruppo: 'Corridoio', badge: codice, attivo: false });
  assert.equal((await f.call(f.badge, { codice })).code, 401);
  assert.equal((await f.call(f.programma, {}, headers, 'GET')).code, 401);
  assert.equal((await f.call(f.badge, { codice: lista.data.ruoli[1].badge })).code, 200);

  assert.equal((await f.call(f.admin, { ...modifica, attivo: true }, f.auth)).code, 200);
  assert.equal((await f.call(f.badge, { codice })).data.ruolo, 'C1');
  const ripristinato = await f.call(f.programma, {}, headers, 'GET');
  assert.equal(ripristinato.data.fasce[0].mia.tappa, 'Atrio');
  assert.equal('completamenti' in ripristinato.data, false);
  assert.deepEqual(f.docs.get('programma'), prima);
});

test('il salvataggio avanzato con una lista precedente conserva lo stato del ruolo', async () => {
  const f = fixture();
  const ruoli = structuredClone(f.docs.get('ruoli').items);
  const [salvataggio, disabilitazione] = await Promise.all([
    f.call(f.admin, { azione: 'ruoli_salva', ruoli }, f.auth),
    f.call(f.admin, { azione: 'ruoli_stato', nome: 'C1', attivo: false }, f.auth)
  ]);
  assert.equal(salvataggio.code, 200);
  assert.equal(disabilitazione.code, 200);
  assert.equal(f.docs.get('ruoli').items[0].attivo, false);
  assert.equal((await f.call(f.badge, { codice: ruoli[0].badge })).code, 401);
});

test('salvare e rigenerare ruoli mantiene gli altri badge e non usa iscrizioni', async () => {
  const f = fixture(), before = structuredClone(f.docs.get('programma'));
  const roles = f.docs.get('ruoli').items;
  const saved = await f.call(f.admin, { azione: 'ruoli_salva', ruoli: roles }, f.auth);
  assert.equal(saved.code, 200);
  assert.equal(saved.data.ruoli[0].badge, roles[0].badge);
  assert.deepEqual(f.docs.get('programma'), before);
  await f.call(f.admin, { azione: 'ruoli_rigenera', nome: 'C1' }, f.auth);
  assert.equal((await f.call(f.badge, { codice: roles[0].badge })).code, 401);
  assert.equal(f.docs.get('ruoli').items[1].badge, roles[1].badge);
  assert.equal(f.docs.has('iscrizioni'), false);
});

test('test notifiche rimosso; azioni admin e metodi restano protetti', async () => {
  const f = fixture();
  assert.equal((await f.call(f.admin, { azione: 'test_push' }, f.auth)).code, 400);
  assert.equal((await f.call(f.admin, { azione: 'ruoli_lista' })).code, 401);
  assert.equal((await f.call(f.admin, {}, {}, 'GET')).code, 405);
});

test('creare un ruolo conserva badge e programma e abilita subito accesso e istruzioni di gruppo', async () => {
  const f = fixture(), roles = structuredClone(f.docs.get('ruoli').items);
  f.docs.set('programma', { attivo: true, completamenti: { C1: ['f1'] }, fasce: [
    { id: 'f1', personalizzazioni: [{ ruolo: 'Corridoio', tappa: 'Atrio' }] },
    { id: 'f2', personalizzazioni: [
      { ruolo: 'Corridoio', tappa: 'Atrio' }, { ruolo: 'C3', tappa: 'Laboratorio' }
    ] }
  ] });
  const before = structuredClone(f.docs.get('programma'));
  const result = await f.call(f.admin,
    { azione: 'ruoli_crea', nome: '  C3  ', gruppo: '  Corridoio  ', badge: 'inventato' }, f.auth);
  assert.equal(result.code, 200);
  assert.deepEqual(result.data.ruoli.slice(0, 2), roles);
  const role = result.data.ruolo;
  assert.equal(role.nome, 'C3');
  assert.equal(role.gruppo, 'Corridoio');
  assert.match(role.badge, /^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$/);
  assert.deepEqual(f.docs.get('programma'), before);
  const login = await f.call(f.badge, { codice: role.badge });
  assert.equal(login.data.ruolo, 'C3');
  assert.equal(login.data.gruppo, 'Corridoio');
  const view = await f.call(f.programma, {}, { 'x-badge': role.badge }, 'GET');
  assert.equal(view.data.fasce[0].mia.tappa, 'Atrio');
  assert.equal(view.data.fasce[1].mia.tappa, 'Laboratorio');
});

test('la creazione richiede admin, nome e gruppo validi e un nome unico', async () => {
  const f = fixture(), before = structuredClone(f.docs.get('ruoli'));
  assert.equal((await f.call(f.admin, { azione: 'ruoli_crea', nome: 'C3', gruppo: 'Aula' })).code, 401);
  for (const fields of [
    {}, { nome: 'C3' }, { nome: ' ', gruppo: 'Aula' }, { nome: 'C3', gruppo: ' ' },
    { nome: {}, gruppo: 'Aula' }, { nome: 'C3', gruppo: [] }, { nome: 'aDmIn', gruppo: 'Aula' }
  ]) assert.equal((await f.call(f.admin, { azione: 'ruoli_crea', ...fields }, f.auth)).code, 400);
  const duplicate = await f.call(f.admin, { azione: 'ruoli_crea', nome: ' c1 ', gruppo: 'Altro' }, f.auth);
  assert.equal(duplicate.code, 409);
  assert.match(duplicate.data.errore, /esiste già/);
  assert.deepEqual(f.docs.get('ruoli'), before);
});

test('si può creare il primo ruolo anche con un gruppo nuovo', async () => {
  const f = fixture();
  f.docs.delete('ruoli');
  const result = await f.call(f.admin, { azione: 'ruoli_crea', nome: 'Guida 1', gruppo: 'Guide' }, f.auth);
  assert.equal(result.code, 200);
  assert.equal(result.data.ruoli.length, 1);
  assert.equal(f.docs.get('ruoli').items[0].gruppo, 'Guide');
});

test('creazioni simultanee e rigenerazione badge conservano tutti i ruoli', async () => {
  const f = fixture();
  const responses = await Promise.all([
    f.call(f.admin, { azione: 'ruoli_crea', nome: 'C3', gruppo: 'Corridoio' }, f.auth),
    f.call(f.admin, { azione: 'ruoli_crea', nome: 'Aula 1', gruppo: 'Aula' }, f.auth),
    f.call(f.admin, { azione: 'ruoli_rigenera', nome: 'C1' }, f.auth)
  ]);
  assert.equal(responses.every(r => r.code === 200), true);
  assert.deepEqual(f.docs.get('ruoli').items.map(r => r.nome).sort(), ['Aula 1', 'C1', 'C2', 'C3']);
  assert.equal(f.docs.get('ruoli').items[1].badge, '2222-2222-2222-2222');
  assert.equal((await f.call(f.badge, { codice: '1111-1111-1111-1111' })).code, 401);
  assert.ok(f.retries() > 0);
});

test('due admin non possono creare simultaneamente lo stesso nome', async () => {
  const f = fixture();
  const responses = await Promise.all(['C3', 'c3'].map(nome => f.call(f.admin,
    { azione: 'ruoli_crea', nome, gruppo: 'Corridoio' }, f.auth)));
  assert.deepEqual(responses.map(r => r.code).sort(), [200, 409]);
  assert.equal(f.docs.get('ruoli').items.length, 3);
});

test('import atomico: solo admin, salva il backup, conserva badge compatibili e non ripete', async () => {
  const f = fixture();
  const ruolo = { nome:'C1', gruppo:'Guide' };
  const fase = { id:'lab', titolo:'Laboratori', inizio:'2026-12-18T18:50:00+01:00',
    fine:'2026-12-18T19:05:00+01:00', note:'', personalizzazioni:[{
      id:'lab-C1', ruolo:'C1', tappa:'AutoCAD', istruzioniSpostamento:'Centrale Sud', note:'',
      nessunaAttivita:false
    }] };
  const setup = { azione:'setup_sostituisci', identificativo:'open-day-test-v1', ruoli:[ruolo], fasce:[fase] };
  assert.equal((await f.call(f.admin, setup, {'x-badge':'1111-1111-1111-1111'})).code,401);
  assert.equal((await f.call(f.admin, {...setup, ruoli:[ruolo,ruolo]},f.auth)).code,400);
  assert.equal(f.docs.get('ruoli').items.length,2);
  const x = await f.call(f.admin,setup,f.auth);
  assert.equal(x.code,200);
  assert.deepEqual(x.data,{ok:true,ripetuto:false,ruoli:1,fasce:1});
  assert.equal(f.docs.get('archivio-open-day-test-v1-ruoli').dati.items.length,2);
  assert.equal(f.docs.get('archivio-open-day-test-v1-programma').dati.fasce[0].id,'f1');
  assert.equal(f.docs.get('ruoli').items[0].badge,'1111-1111-1111-1111');
  assert.equal((await f.call(f.admin,setup,f.auth)).data.ripetuto,true);
  const nuovo = await f.call(f.programma,{}, {'x-badge':'1111-1111-1111-1111'},'GET');
  assert.equal(nuovo.data.fasce[0].mia.istruzioniSpostamento,'Centrale Sud');
  assert.equal('completamenti' in nuovo.data,false);
});
