# Messe Open Day

App per consultare le fasi dell’Open Day del Liceo Messedaglia.
Lo staff entra con badge e vede orari previsti, destinazioni e indicazioni.
Il percorso è informativo: non richiede spunte e non segnala ritardi.

## Struttura
- `app.js`, `index.html`, `style.css`: interfaccia e PWA.
- `api/badge.js`: accesso dello staff con badge.
- `api/programma.js`: lettura del programma e delle assegnazioni.
- `api/admin.js`: gestione di fasi e badge con accesso admin.
- `api/_lib.js`: credenziali lato server e transazioni Firestore.
- `data/openday-2026-10-22`: esempi storici, non dati pubblicati.

Lo staff vede solo le assegnazioni del proprio ruolo, ricaricate periodicamente.
Gli orari sono quelli previsti e la vista non dipende dallo stato dell’evento.

## Gestione
Dal pannello admin si possono modificare fasi, importare/esportare il programma
in JSON o CSV, gestire i ruoli e generare il PDF dei badge. I badge sospesi
non possono accedere. Il cambio completo di configurazione salva una copia
privata dei documenti precedenti e aggiorna programma e ruoli insieme.

## Sviluppo
Le funzioni Vercel usano `ADMIN_PASSWORD` e `FIREBASE_KEY` lato server.
Non committare segreti o codici di accesso. I test usano dati fittizi:
`npm test`.
