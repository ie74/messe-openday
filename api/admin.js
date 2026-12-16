const { rilasciaToken, verificaToken, confronta, segreto, troppo, nota, azzera, aggiorna,
  leggiRuoli, generaCodice, sostituisciSetup } = require('./_lib');

const bearer = req => String(req.headers.authorization || '').replace(/^Bearer /, '');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ errore: 'Metodo non consentito' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'sconosciuto';
  const { azione } = req.body || {};
  const admin = verificaToken(bearer(req));

  if (azione === 'login') {
    if (troppo(ip)) return res.status(429).json({ errore: 'Troppi tentativi. Riprova tra qualche minuto.' });
    let pw;
    try { pw = segreto(); } catch (e) { return res.status(500).json({ errore: e.message }); }
    if (!confronta(req.body.password, pw)) {
      nota(ip);
      return res.status(401).json({ errore: 'Password errata.' });
    }
    azzera(ip);
    return res.json({ token: rilasciaToken() });
  }

  if (azione === 'segna_completato') return res.status(410).json({ errore: 'Il percorso è in sola lettura.' });

  // Da qui in poi, solo admin.
  if (!admin) return res.status(401).json({ errore: 'Token mancante o scaduto: rientra come admin.' });

  if (azione === 'setup_sostituisci') {
    const { identificativo, ruoli, fasce } = req.body;
    const testo = (v, max) => typeof v === 'string' && v.length <= max;
    const valido = (v, max) => testo(v, max) && v.trim().length > 0;
    const data = v => typeof v === 'string' && Number.isFinite(Date.parse(v));
    if (typeof identificativo !== 'string' || !/^[a-z0-9-]{8,64}$/.test(identificativo)
      || !Array.isArray(ruoli) || ruoli.length < 1 || ruoli.length > 100
      || !Array.isArray(fasce) || fasce.length < 1 || fasce.length > 30
      || Buffer.byteLength(JSON.stringify({ ruoli, fasce }), 'utf8') > 300000)
      return res.status(400).json({ errore: 'Dati setup non validi.' });
    if (ruoli.some(r => !r || !valido(r.nome, 80) || !valido(r.gruppo, 150) || r.nome.trim().toLowerCase() === 'admin'))
      return res.status(400).json({ errore: 'Ruoli non validi.' });
    const ruoliPuliti = ruoli.map(r => ({ nome: r.nome.trim(), gruppo: r.gruppo.trim() }));
    const nomi = new Set(ruoliPuliti.map(r => r.nome));
    if (new Set(ruoliPuliti.map(r => r.nome.toLowerCase())).size !== ruoli.length)
      return res.status(400).json({ errore: 'Ruoli duplicati.' });
    const visti = new Set();
    for (const f of fasce) {
      if (!f || !valido(f.id, 100) || visti.has(f.id) || !valido(f.titolo, 150)
        || !data(f.inizio) || !data(f.fine) || Date.parse(f.fine) <= Date.parse(f.inizio)
        || !testo(f.note, 2000) || !Array.isArray(f.personalizzazioni)
        || f.personalizzazioni.length !== ruoli.length
        || f.personalizzazioni.some(p => !p || !nomi.has(p.ruolo) || !valido(p.id, 100)
          || !testo(p.tappa, 500) || !testo(p.istruzioniSpostamento, 2000) || !testo(p.note, 2000)
          || typeof p.nessunaAttivita !== 'boolean')
        || new Set(f.personalizzazioni.map(p => p.ruolo)).size !== ruoli.length)
        return res.status(400).json({ errore: 'Fasi o assegnazioni incomplete o duplicate.' });
      visti.add(f.id);
    }
    const pulite = fasce.map(f => ({
      id: f.id, titolo: f.titolo, inizio: f.inizio, fine: f.fine, durataSpostamento: 0, note: f.note,
      personalizzazioni: f.personalizzazioni.map(p => ({
        id: p.id, ruolo: p.ruolo, tappa: p.tappa, istruzioniSpostamento: p.istruzioniSpostamento,
        note: p.note, nessunaAttivita: p.nessunaAttivita
      }))
    }));
    try {
      return res.json({ ok: true, ...await sostituisciSetup(identificativo, ruoliPuliti, pulite) });
    } catch (e) { return res.status(e.status || 500).json({ errore: 'Setup non aggiornato.' }); }
  }

  if (azione === 'ruoli_lista') {
    try { return res.json({ ruoli: await leggiRuoli() }); }
    catch (e) { return res.status(500).json({ errore: e.message }); }
  }

  if (azione === 'ruoli_stato') {
    const { nome, attivo } = req.body;
    if (typeof nome !== 'string' || !nome.trim() || typeof attivo !== 'boolean')
      return res.status(400).json({ errore: 'Ruolo o stato non valido.' });
    try {
      const doc = await aggiorna('ruoli', corrente => {
        const lista = corrente.items || [];
        if (!lista.some(r => r.nome === nome))
          throw Object.assign(new Error('Ruolo non trovato.'), { status: 404 });
        return { ...corrente, items: lista.map(r => r.nome === nome ? { ...r, attivo } : r) };
      });
      return res.json({ ok: true, ruoli: doc.items });
    } catch (e) { return res.status(e.status || 500).json({ errore: e.message }); }
  }

  if (azione === 'ruoli_crea') {
    const { nome: datoNome, gruppo: datoGruppo } = req.body;
    if (typeof datoNome !== 'string' || typeof datoGruppo !== 'string')
      return res.status(400).json({ errore: 'Inserisci nome e gruppo del ruolo.' });
    const nome = datoNome.trim(), gruppo = datoGruppo.trim();
    if (!nome || !gruppo)
      return res.status(400).json({ errore: 'Nome e gruppo sono obbligatori.' });
    if (nome.toLowerCase() === 'admin')
      return res.status(400).json({ errore: 'Il nome Admin è riservato all’amministratore.' });
    const ruolo = { nome, gruppo, badge: generaCodice() };
    try {
      // Aggiunge al documento corrente, anche se altri admin creano ruoli insieme.
      const doc = await aggiorna('ruoli', corrente => {
        const lista = corrente.items || [];
        if (lista.some(r => r.nome.toLowerCase() === nome.toLowerCase()))
          throw Object.assign(new Error(`Il ruolo "${nome}" esiste già.`), { status: 409 });
        return { ...corrente, items: [...lista, ruolo] };
      }, { items: [] });
      return res.json({ ok: true, ruolo, ruoli: doc.items });
    } catch (e) { return res.status(e.status || 500).json({ errore: e.message }); }
  }

  if (azione === 'ruoli_salva') {
    const nuovi = req.body.ruoli;
    if (!Array.isArray(nuovi)) return res.status(400).json({ errore: 'Dati non validi.' });
    try {
      const vecchi = await leggiRuoli();
      const viste = new Set(), risultato = [];
      const rinomine = {}, gruppi = {};
      for (const r of nuovi) {
        const nome = String(r.nome || '').trim(), gruppo = String(r.gruppo || '').trim();
        if (!nome) return res.status(400).json({ errore: 'Un ruolo ha il nome vuoto.' });
        if (viste.has(nome.toLowerCase())) return res.status(400).json({ errore: `Il ruolo "${nome}" compare due volte.` });
        viste.add(nome.toLowerCase());
        // Il badge esistente si conserva; uno nuovo viene generato. Il client non può inventarne.
        const badge = r.badge && vecchi.some(v => v.badge === r.badge) ? r.badge : generaCodice();
        if (r.vecchioNome && r.vecchioNome !== nome) rinomine[r.vecchioNome] = nome;
        if (r.vecchioGruppo && r.vecchioGruppo !== gruppo) gruppi[r.vecchioGruppo] = gruppo;
        risultato.push({ nome, gruppo, badge });
      }
      const rimossi = vecchi.map(v => v.nome).filter(n => !risultato.some(r => r.nome === n) && !rinomine[n]);
      const mappa = s => rinomine[s] ?? gruppi[s] ?? s;

      if (Object.keys(rinomine).length || Object.keys(gruppi).length) {
        await aggiorna('programma', prog => {
          const fasce = (prog.fasce || prog.items || []).map(f => ({
            ...f,
            personalizzazioni: (f.personalizzazioni || []).map(p => ({ ...p, ruolo: mappa(p.ruolo) }))
          }));
          return { ...prog, fasce };
        });
      }
      // Lo stato si modifica dalla lista badge. Conserva anche i cambi concorrenti.
      const doc = await aggiorna('ruoli', corrente => ({
        ...corrente,
        items: risultato.map(r => {
          const esistenti = corrente.items || [];
          const precedente = esistenti.find(v => v.badge === r.badge) || esistenti.find(v => v.nome === r.nome);
          return precedente
            ? { ...precedente, ...r, badge: precedente.badge || r.badge }
            : r;
        })
      }));
      res.json({ ok: true, ruoli: doc.items, rimossi, rinominati: Object.keys(rinomine).length });
    } catch (e) { res.status(500).json({ errore: e.message }); }
    return;
  }

  if (azione === 'ruoli_rigenera') {
    const { nome } = req.body || {};
    try {
      const badge = generaCodice();
      await aggiorna('ruoli', corrente => {
        const lista = corrente.items || [];
        if (!lista.some(r => r.nome === nome))
          throw Object.assign(new Error('Ruolo non trovato.'), { status: 404 });
        return { ...corrente, items: lista.map(r => r.nome === nome ? { ...r, badge } : r) };
      });
      res.json({ ok: true, badge });
    } catch (e) { res.status(e.status || 500).json({ errore: e.message }); }
    return;
  }

  if (azione === 'salva') {
    const { fasce, attivo } = req.body;
    if (!Array.isArray(fasce)) return res.status(400).json({ errore: 'Dati non validi.' });
    for (const f of fasce) {
      const dup = (f.personalizzazioni || []).map(p => p.ruolo).filter((v, k, a) => a.indexOf(v) !== k);
      if (dup.length) return res.status(400).json({ errore: `Nella fase "${f.titolo}" la squadra "${dup[0]}" compare due volte.` });
    }
    try {
      const nuovoProg = await aggiorna('programma', prog => ({
        ...prog,
        fasce,
        attivo: typeof attivo === 'boolean' ? attivo : (prog.attivo || false)
      }));
      res.json({ ok: true, fasce: fasce.length, attivo: nuovoProg.attivo });
    } catch (e) { res.status(500).json({ errore: e.message }); }
  } else if (azione === 'toggle_attivo') {
    const { attivo } = req.body;
    try {
      const prog = await aggiorna('programma', corrente => ({ ...corrente, attivo: !!attivo }));
      res.json({ ok: true, attivo: prog.attivo });
    } catch (e) { res.status(500).json({ errore: e.message }); }
  } else {
    res.status(400).json({ errore: 'Azione sconosciuta' });
  }
};
