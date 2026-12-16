const { createHmac, timingSafeEqual } = require('crypto');

/* Token admin: "payload.signatura". Nel payload c'è solo la scadenza — essere
   admin si deduce dal token, non da un campo che il telefono può cambiare. */
const segreto = () => {
  const p = process.env.ADMIN_PASSWORD;
  if (!p) throw new Error('ADMIN_PASSWORD non impostata: controlla .env.local (in locale) o le variabili su Vercel.');
  if (p === '[SENSITIVE]')
    throw new Error('ADMIN_PASSWORD è ancora "[SENSITIVE]": metti il valore vero in .env.local');
  return p;
};
const firma = p => createHmac('sha256', segreto()).update(p).digest('base64url');

const rilasciaToken = (ttl = 12 * 3600e3) => {
  const p = Buffer.from(JSON.stringify({ exp: Date.now() + ttl })).toString('base64url');
  return p + '.' + firma(p);
};

function verificaToken(t) {
  if (!t || typeof t !== 'string' || !t.includes('.')) return false;
  try {
    const parti = t.split('.');
    if (parti.length !== 2) return false;
    const [p, s] = parti;
    const atteso = Buffer.from(firma(p)), dato = Buffer.from(s);
    if (atteso.length !== dato.length || !timingSafeEqual(atteso, dato)) return false;
    return Date.now() < JSON.parse(Buffer.from(p, 'base64url')).exp;
  } catch { return false; }
}

const confronta = (a, b) => {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && timingSafeEqual(x, y);
};

/* Freno ai tentativi a forza bruta. In memoria per istanza: sul serverless non
   è un muro, serve ad alzare il costo di un attacco automatico. */
const FRENO = new Map(), FINESTRA = 15 * 60e3, MAX = 5;
const recenti = ip => (FRENO.get(ip) || []).filter(t => Date.now() - t < FINESTRA);
const troppo = ip => recenti(ip).length >= MAX;
const nota = ip => FRENO.set(ip, [...recenti(ip), Date.now()]);
const azzera = ip => FRENO.delete(ip);

/* Firestore. Non usiamo l'SDK web nel browser: tutto passa da qui con l'Admin
   SDK, che scavalca le regole, e così le regole restano "nega tutto". */
let app = null;
function fs() {
  if (app) return app.firestore();
  const grezza = process.env.FIREBASE_KEY;
  if (!grezza) throw new Error('Manca la variabile FIREBASE_KEY.');
  if (grezza === '[SENSITIVE]')
    throw new Error('FIREBASE_KEY è ancora "[SENSITIVE]": metti il valore vero in .vercel/.env.development.local');
  let chiavi;
  try { chiavi = JSON.parse(grezza); }
  catch { throw new Error('FIREBASE_KEY non è JSON valido: deve stare tutto su una riga sola.'); }
  let admin;
  try { admin = require('firebase-admin'); }
  catch { throw new Error('firebase-admin non è installato. Nella cartella del progetto lancia: npm install'); }
  app = admin.initializeApp({ credential: admin.credential.cert(chiavi) });
  return app.firestore();
}

const leggi = async (id, vuoto = null) => {
  const d = await fs().collection('config').doc(id).get();
  return d.exists ? d.data() : vuoto;
};
const scrivi = (id, data) => fs().collection('config').doc(id)
  .set({ ...data, aggiornato: new Date().toISOString() });

// Un aggiornamento atomico conserva le modifiche delle altre squadre e admin.
const aggiorna = async (id, modifica, vuoto = {}) => {
  const db = fs(), ref = db.collection('config').doc(id);
  return db.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    const leggiNellaTransazione = async (altroId, fallback) => {
      const altro = await tx.get(db.collection('config').doc(altroId));
      return altro.exists ? altro.data() : fallback;
    };
    const dati = await modifica(snapshot.exists ? snapshot.data() : structuredClone(vuoto), leggiNellaTransazione);
    const risultato = { ...dati, aggiornato: new Date().toISOString() };
    tx.set(ref, risultato);
    return risultato;
  });
};

// Il nuovo programma e i ruoli vanno pubblicati insieme. Una copia dei
// due documenti precedenti resta accessibile solo al backend.
async function sostituisciSetup(identificativo, ruoli, fasce) {
  const db = fs(), coll = db.collection('config');
  const r = coll.doc('ruoli'), p = coll.doc('programma');
  return db.runTransaction(async tx => {
    const [sr, sp] = await Promise.all([tx.get(r), tx.get(p)]);
    const correntiRuoli = sr.exists ? sr.data() : { items: [] };
    const correnteProgramma = sp.exists ? sp.data() : { fasce: [], attivo: false };
    if (correnteProgramma.setupId === identificativo)
      return { ripetuto: true, ruoli: correntiRuoli.items.length, fasce: correnteProgramma.fasce.length };
    const aggiornato = new Date().toISOString();
    const [ar, ap] = await Promise.all([
      tx.get(coll.doc('archivio-' + identificativo + '-ruoli')),
      tx.get(coll.doc('archivio-' + identificativo + '-programma'))
    ]);
    if (ar.exists || ap.exists)
      throw Object.assign(new Error('Configurazione già importata in precedenza.'), { status: 409 });
    const prima = new Map((correntiRuoli.items || []).map(x => [x.nome, x.badge]));
    const items = ruoli.map(x => ({ ...x, attivo: true, badge: prima.get(x.nome) || generaCodice() }));
    tx.set(coll.doc('archivio-' + identificativo + '-ruoli'), { dati: correntiRuoli, archiviato: aggiornato });
    tx.set(coll.doc('archivio-' + identificativo + '-programma'), { dati: correnteProgramma, archiviato: aggiornato });
    tx.set(r, { items, aggiornato });
    tx.set(p, { fasce, aggiornato, attivo: true, setupId: identificativo });
    return { ripetuto: false, ruoli: items.length, fasce: fasce.length };
  });
}

/* Ruoli e badge. Ogni ruolo ha un codice (badge) che il telefono presenta: il
   server risolve il ruolo da lì, e il telefono non può dichiararne uno proprio. */
const normalizzaCodice = c => String(c || '').toLowerCase().replace(/[^0-9a-f]/g, '');
const generaCodice = () => require('crypto').randomBytes(8).toString('hex').match(/.{4}/g).join('-');
const leggiRuoli = async (lettore = leggi) => (await lettore('ruoli', { items: [] })).items || [];
const trovaRuolo = async (codice, lettore = leggi) => {
    const c = normalizzaCodice(codice);
    if (c.length < 16) return null;
    return (await leggiRuoli(lettore)).find(r => r.attivo !== false && normalizzaCodice(r.badge) === c) || null;
};

module.exports = { rilasciaToken, verificaToken, confronta, segreto, troppo, nota, azzera, leggi, scrivi, aggiorna, sostituisciSetup,
    normalizzaCodice, generaCodice, leggiRuoli, trovaRuolo };
