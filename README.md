# Market Graph

Grafico a candele Canvas 2D con storico H/D/W di Market Data, anagrafica di Market Ticker e stati configurati in Market Config. Il backend serve la pagina e API di sola lettura. Il frontend usa JavaScript nativo.

La rotella sul grafico scala il tempo attorno al puntatore. La rotella sull’asse destro scala i prezzi, con doppio clic per ripristinare la scala automatica. Trascina il grafico per scorrere lo storico. Le candele precedenti vengono accodate al lato sinistro mantenendo la posizione della vista.

## Sviluppo locale

Lo stack di sviluppo Market espone Graph su `http://127.0.0.1:18140`. Per ricostruire solo Graph, dalla directory `zsolver` esegui `./scripts/win/start-market.ps1 -Build market-graph` su Windows o `./scripts/mac/start-market.sh --build market-graph` su macOS. Un nuovo stack crea database di sviluppo con schema e configurazione, quindi per vedere le candele occorre caricare l’anagrafica e lo storico nel database locale.

Se avvii solo il processo Python fuori da Docker, imposta `TICKER_SERVICE_URL=http://127.0.0.1:18012`, `CONFIG_SERVICE_URL=http://127.0.0.1:18011` e `MARKET_DATA_SERVICE_URL=http://127.0.0.1:18013` per usare lo stack locale. I valori predefiniti sono gli alias della rete privata in produzione. Dalla directory dell’app:

```sh
python -m pip install -r backend/requirements.txt
python -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 18140 --reload
```

Apri `http://127.0.0.1:18140`. La modalità locale è pensata per l’ascolto su loopback.

Verifica zoom, trascinamento e continuità della vista con `node --test tests/chart.test.mjs`.

Per confrontare le prestazioni, esegui `node tests/chart_performance.mjs` con
Playwright Core e Chromium disponibili. Puoi indicare il modulo e il browser
tramite `MARKET_PLAYWRIGHT_MODULE` e `MARKET_CHROMIUM_EXECUTABLE`. Per misurare
una versione precedente, passa come argomento la sua cartella `frontend`.
Il benchmark usa 50.000 candele sintetiche e conta i ridisegni e i punti dei
profili, sia in movimento sia a fine corsa. Riporta anche il tempo di rendering
e gli intervalli tra frame. Confronta le misure sullo stesso dispositivo.
`MARKET_GRAPH_CPU_RATE` imposta un rallentamento CPU opzionale in Chromium.


## Produzione

In modalità Cloudflare le richieste di modifica dal browser devono provenire da
`https://market-graph.zsolver.it`. Il backend risponde con HTTP 403 se riceve
un'origine diversa, più intestazioni `Origin` o `Sec-Fetch-Site: cross-site`.
I client autenticati senza intestazioni del browser restano compatibili.

L’host previsto è `market-graph.zsolver.it`, con backend su `127.0.0.1:18140`. Registra DNS e applicazione Cloudflare Access, quindi imposta hostname del team e audience in un file `.env` dal modello `production/production.env.example`.

Dalla directory della release su server, avvia `docker compose -f compose.prod.yaml up --build -d --wait`. Il solo NGINX comune inoltra HTTPS al backend, che serve direttamente pagina e API e verifica il token Cloudflare Access. Installa il virtual host con `sudo /usr/local/sbin/zsolver-nginx install-sites market-graph.zsolver.it=/var/www/market-graph/production/nginx/market-graph.zsolver.it.conf`, adattando il percorso alla directory della release.

Verifica via HTTPS la pagina, la lista ticker e una serie H/D/W dopo l’accesso. Conferma che l’API rifiuti richieste senza sessione e che il Compose avvii solo il backend. Per tornare a una release precedente, conserva l’immagine con il tag `RELEASE_ID` e riavviala con il Compose della stessa release usando `--no-build`.

La watchlist identifica ogni quotazione con ticker e borsa. Le variazioni del
grafico si richiedono a `POST /api/ticker-prices` con `listings` contenente le
coppie `ticker` e `exchange`. Le API di configurazione del grafico richiedono
entrambi i parametri anche in lettura, così i disegni di due omonimi restano distinti.

## Filtri della watchlist

**Broker** compare sotto **Stato** quando lo stato selezionato ha **In portafoglio**
attivo in Market Config. Il valore iniziale è attivo per **Acquistato** e
**Da vendere**. Scegliendo uno stato con la spunta disattivata si azzera anche
il filtro broker.
Quando lo stato ha **Allarmi** abilitato in Market Config, il filtro **Allarmi**
offre **Tutti**, **Con allarmi** e **Con allarmi attivi**. Lo stato dell’ultima
nota deve essere abilitato agli allarmi. **Con allarmi** include i ticker con
un livello POC, POCC o POCH, una soglia Breakout o Pullback oppure una candela
piena giornaliera o settimanale. **Con allarmi attivi** richiede almeno un
semaforo verde e nessun semaforo rosso.

La watchlist usa i dati di `GET /api/tickers` e applica il filtro nel browser.
Per gli allarmi attivi recupera i prezzi mancanti con `POST /api/ticker-prices`
in gruppi di massimo 250 quotazioni. Ricalcola il filtro ogni minuto a pagina
visibile. Se i prezzi non sono disponibili, mantiene l’elenco precedente e
permette di riprovare.

## Livelli Long Position e prezzo live

Il grafico H/D/W sovrappone il piano della posizione attiva con ticker esatto:
acquisto blu, stop rosso, TP1–TP3 verdi e livelli raggiunti grigi. I flag raggiunti
restano quelli manuali di Long Position. La linea viola è il prezzo corrente;
fonte e istante distinguono live, ultima quotazione e chiusura giornaliera.
Nessuna lettura scrive posizioni, scarica prezzi dal provider o modifica le candele.

La tabella riporta prezzo, quantità specifica del livello e controvalore lordo
prezzo × quantità, non il profitto. La riga corrente usa la quantità di ingresso,
non le azioni residue effettivamente detenute. Prezzi assenti non generano linee;
quantità assenti lasciano vuoto il controvalore. Una valuta del piano diversa da
quella del grafico impedisce la sovrapposizione del piano.

Quando Long Position fornisce la data dell’ultimo acquisto, la verticale usa
colore, spessore e tratteggio del livello Acquisto. È ancorata alla candela della
data in D, alla settimana in W e alla prima candela della data in H.

Per USD si mostrano USD ed EUR (`valore USD / EURUSD=X`), con fonte e data/ora
del cambio disponibile. È una conversione corrente indicativa anche per l'acquisto,
non il suo costo storico. Una chiusura riporta solo la data e dichiara l'ora assente.
Senza cambio non si inventano valori EUR; altre valute mantengono il valore originale.

**Livelli e prezzo live** nasconde/mostra le linee lasciando la tabella leggibile.
**Inquadra livelli** amplia la scala verticale corrente per contenerle tutte senza
cambiare zoom temporale e scorrimento; doppio clic sull'asse prezzi torna automatico.
**Aggiorna livelli e live** rilegge subito il piano e i prezzi. Le letture avvengono
anche al cambio ticker, ogni minuto a pagina visibile e al ritorno sulla pagina.
Errori del piano o prezzi sono indipendenti e non impediscono lo storico.

Pullback e Breakout usano i prezzi dell’ultima nota del ticker quando il suo stato
ha **Allarmi** attivo in Market Config. Ogni segmento parte dalla prima candela
con data uguale o successiva a quella della nota e termina sull’ultima candela
del grafico, anche dopo che il livello è stato raggiunto. I due stili sono
configurabili separatamente e iniziano rossi e punteggiati. Il salvataggio o
l’eliminazione di una nota dal diario incorporato aggiorna subito questi livelli.

### Contratto e dipendenze

`GET /api/levels?ticker=...` restituisce `position` (o null), `position_status`
(`ok`/`unavailable`), `quote`, `fx` e `prices_status` (`ok`/`unavailable`). Il campo
`position.latest_purchase_date` contiene la data ISO fornita da Market Position
oppure `null`. Oltre a `position`, `/api/levels` espone `active_orders` (tutti gli
ordini attivi IB Gateway `BUY` e `SELL` con prezzo) e `executed_sells` (vendite
eseguite dopo `latest_purchase_date` da Flex e intraday IB Gateway). Le quote
contengono `current_price`, `price_source`, `price_as_of`, `data_status` e, quando
disponibile, `exchangeTimezoneName` per le bande orarie, mantenendo la provenienza
del servizio prezzi. `position_status=ok` con `position=null` significa assenza di
posizione attiva, non errore. Il matching su Market Position usa la chiave `symbol + exchange`.

Lo stesso endpoint include `note_alert_levels` e `note_alerts_status`. I livelli
sono letti da `GET /notes/alerts` attraverso `NOTES_SERVICE_URL`
(default `http://notes-router:8005`). `note_alert_levels=null` con stato `ok`
indica assenza di livelli attivi. Con stato `unavailable`, posizione e prezzi
restano disponibili secondo lo stato dei rispettivi servizi.

Per le posizioni IBKR e i prezzi, il backend legge le API private
`GET /internal/positions/symbols`, `GET /internal/positions/detail` e
`POST /live-prices/resolved-summary`. Configurare `MARKET_POSITION_SERVICE_URL`
(default `http://market-position:8025`), `MARKET_POSITION_READ_TOKEN` e
`LIVE_PRICING_SERVICE_URL` (default `http://live-pricing-service:8008`). Fuori Docker impostare URL raggiungibili dei servizi privati (non esposti
sull’host dal Compose locale predefinito).
Non viene aggiunto alcun database o dipendenza frontend.

Verifiche: `node --test tests/*.test.mjs` e, con FastAPI/httpx installati,
`python -m unittest discover -s tests -p 'test_*.py'`.

## Candele provvisorie e Bid/Ask IBKR

In D Graph usa apertura, massimo, minimo di seduta e ultimo prezzo IBKR della
stessa seduta, con i dati orari come ripiego per i campi mancanti. In W unisce
le D pubblicate della settimana alla D provvisoria. La candela è contrassegnata
come provvisoria finché Graph legge la barra definitiva di Market Data.

In H, mentre visualizzi un ticker configurato su IBKR, Graph rilegge le ore
provvisorie ogni minuto a pagina visibile. Market Data aggrega barre IBKR da
cinque minuti della seduta regolare, con la prima ora ancorata all'apertura e
l'ultima troncata alla chiusura. Graph mostra **Provvisoria (IBKR 5 min)** e
sostituisce ogni barra quando lo storico contiene lo stesso orario. La prima
barra può comparire all'aggiornamento successivo all'apertura del grafico.

**Bid/Ask**, dopo **POC Custom**, mostra le due linee in H, D e W. Le etichette
riportano prezzo e quantità quando disponibile. Sopra il grafico compaiono
spread in valuta, percentuale calcolata sul punto medio e ora della quotazione.
In **Configurazione** puoi cambiare colore, spessore e tratteggio per ogni linea.
Il pulsante si abilita con una coppia IBKR valida. La coppia scade alla chiusura
della seduta o dopo dieci minuti dall'aggiornamento della quotazione.

`GET /api/levels` inoltra l'oggetto facoltativo `quote.ibkr` della quotazione
risolta. Graph legge questo oggetto anche per costruire le candele D e W senza
richiedere altre quotazioni al provider. La prima pagina H di `GET /api/candles`
include `hourly_ibkr` e `provisional_hours`, una lista di data/ora UTC e fonte
per le ore provvisorie presenti nella risposta. Le pagine precedenti e le letture
con `include_provisional=false` usate da POC Custom leggono solo lo storico.

## Aspetto, icone e variazioni della watchlist

Il tasto con luna/sole in alto cambia tra giorno e notte, incluso il Canvas; il
nome accessibile indica il tema da attivare. La preferenza è persistita nel browser
(`market-graph.theme`); al primo accesso segue il tema del dispositivo. **Mostra
nome ticker**, in alto nell’elenco, abilita/disabilita il nome esteso mantenendo
simbolo e variazione; la scelta è locale e persistita (`market-graph.show-names`).

In **Configurazione**, **Bande temporali** alterna due tonalità leggere dello
sfondo in entrambi i temi. In **H** il colore cambia a ogni seduta visualizzata,
secondo la data nel fuso dell'exchange indicato da Live Pricing. Se manca il fuso
dell'exchange, usa Europe/Rome come l'asse orario. In **D** le settimane iniziano
il lunedì. In **W** la banda segue il mese della data della candela settimanale.
Zoom e scorrimento mantengono le divisioni sui dati. Le bande sono attive
inizialmente e **Salva e chiudi** memorizza la scelta nel browser
(`market-graph.show-time-bands`).

La watchlist mostra `(prezzo live / chiusura precedente seduta - 1) × 100`, con un
decimale e segno. Usa esclusivamente `price_source=live`, `market_state=open` e
`previous_close` verificati da Live Pricing e dai suoi calendari. Mercati chiusi o
incerti, prezzi di ripiego e riferimenti mancanti lasciano il campo vuoto; uno zero
valido mostra `0,0%`. Il confronto non usa semplicemente il giorno di calendario
precedente. Il caricamento avviene per il filtro corrente, in blocchi sequenziali
di massimo 250 ticker; ogni minuto visibile e al ritorno sulla pagina viene riletto.
Al cambio filtro le richieste obsolete sono annullate; gli errori sono espliciti
con **Riprova** e non conservano le percentuali del precedente aggiornamento.

`POST /api/ticker-prices` riceve `{"tickers": ["..."]}` (massimo 250 identificativi,
120 caratteri ciascuno), normalizza e deduplica. Restituisce `rows` con `ticker` e
`change_pct` (numero o null). È una lettura del medesimo endpoint interno risolto;
un guasto upstream restituisce 502. Non viene introdotta una seconda interpretazione
del calendario nel frontend.

Le icone a candele sono native SVG con varianti PNG 32/180/192/512px. Il manifest
`/manifest.webmanifest` specifica apertura standalone, nome e icone Android maskable;
`apple-touch-icon` fornisce l’icona per Aggiungi alla schermata Home su iOS. Non si
aggiungono cache offline o un service worker: dati e autenticazione restano online.

Verifica visuale isolata con Playwright installato: `python tests/browser_check.py`.
Le dipendenze HTTP sono sintetiche e nessun database Market viene contattato.

Il pulsante con l’icona di un pannello, accanto a H/D/W, mostra o nasconde l’intera
sezione **prezzi e valori** sotto il grafico, inclusi comandi, cambio e guida. È
inizialmente visibile e la scelta è salvata nel browser (`market-graph.show-summary`).
Le linee sul grafico restano visibili e i dati continuano ad aggiornarsi; nascondere
il riepilogo libera spazio verticale per le candele. Tooltip e nome accessibile
indicano **Mostra prezzi e valori** o **Nascondi prezzi e valori**.

## Disegnare e modificare gli oggetti

I pulsanti accanto a POC e POCH inseriscono un segmento, una linea orizzontale,
un rettangolo o un testo. Le date si agganciano alle candele. I prezzi dei disegni si inseriscono e si
salvano con due decimali, indipendentemente dal tick del ticker.
Gli oggetti vengono salvati sul ticker usando l’ultimo stile salvato nel browser
per lo stesso tipo. **Gestisci oggetti** raccoglie i disegni e i POC Custom.
Clicca un oggetto sul grafico o selezionalo dall’elenco per mostrare i punti
quadrati da trascinare. Una linea generica mostra i suoi estremi, una linea
orizzontale mostra un punto e un rettangolo mostra i quattro angoli. Per spostare
un testo, trascina la scritta anche quando non è ancora selezionata. Rilascia
per salvare la posizione o premi Esc durante il trascinamento per annullarlo.
L’ingranaggio in alto apre le proprietà, dove puoi anche modificare le coordinate.
Per eliminare un disegno o un POC Custom, selezionalo sul grafico e premi
**Canc**, oppure usa **Cancella** accanto a **Salva** nelle proprietà. Entrambe
le azioni eliminano subito l’oggetto senza chiedere conferma.
Per estendere un rettangolo man mano che arrivano nuove candele, attiva
**Estendi all’ultima candela** nelle proprietà del rettangolo.

### Modificare l’intervallo di un POC Custom

Seleziona il POC. Nel timeframe in cui è stato creato, trascina la maniglia sinistra in
basso per cambiare l’inizio oppure quella destra per cambiare la fine. La linea
verticale e la data sull’asse X indicano la candela selezionata. Rilascia per
salvare e ricalcolare il POC oppure premi Esc per annullare il trascinamento.
Durante il trascinamento l’area tra le due date è evidenziata come in creazione.
Puoi anche modificare Inizio e Fine nelle opzioni del singolo POC. In H gli
orari dei campi sono in UTC, in W ogni data corrisponde al venerdì della sua
settimana.
Se una data salvata non ha una candela, la maniglia si appoggia alla prima o
all’ultima candela compresa nell’intervallo. La data salvata cambia quando
trascini la maniglia a una candela diversa.

Clicca la linea o il profilo di volume di un POC Custom per selezionarlo.
L’ingranaggio in alto a destra apre le proprietà, anche con la fine automatica.
Clicca in un punto libero del grafico o premi Esc per nascondere le maniglie
e l’ingranaggio. Il POC resta visibile.

**Estendi all’ultima candela** segue l’ultima candela disponibile nel timeframe
originale del POC. Il grafico mostra un lucchetto sulla fine automatica.
A pagina visibile la data si aggiorna ogni minuto e al ritorno sulla pagina.
Disattivando l’opzione, il campo Fine riparte dall’ultima data usata ed è
nuovamente modificabile. I POC già salvati mantengono la fine fissa per
impostazione predefinita.

## Riferimento del POCH

Con **POCH** attivo, la linea verticale ha lo stesso stile della linea del
livello POCH. Indica la prima seduta con la chiusura massima storica e mostra
la data al passaggio del mouse. In W è ancorata alla relativa settimana, in H
alla prima candela della data. Il backend inoltra la data `poch_peak_date`
restituita da Market Data insieme al profilo.

## Livello POCC nativo

Il pulsante **POCC** accanto a **POC** e **POCH** gestisce il livello `POCC`
anagrafico letto da Ticker Service (`custom_poc_date`), senza form parametri
dedicata e con uno stile globale unico configurabile in **Configurazione**
(`POCC (custom)`).

- Se `custom_poc_date` è già impostata, il pulsante mostra o nasconde il livello
  sul grafico senza rimuovere la data.
- Se `custom_poc_date` è vuota, attivare **POCC** entra in modalità
  posizionamento: cliccando una candela imposta la data di inizio (`Esc` per
  annullare).
- La data di inizio è modificabile graficamente trascinando la linea verticale o
  la sua maniglia in basso (normalizzata a `YYYY-MM-DD`: lunedì in W, primo del
  mese in M, data UTC in D/H/4H).
- Ogni modifica aggiorna `custom_poc_date` via `PUT /api/pocc`, ricalcola subito
  il profilo sul grafico e sincronizza il livello `POCC` su Ticker Service.
- Per eliminare il POCC e cancellare `custom_poc_date`, seleziona la linea o la
  maniglia sul grafico e premi **Canc**/`Backspace` oppure il pulsante **✕** in
  alto sulla linea.

## Diario titoli

Il pulsante **Diario titoli** fra Configurazione e Giorno/Notte apre a destra le
note, le soglie e gli allegati del ticker selezionato. Il pannello segue i cambi
nella watchlist. Prima di chiudere una nota in modifica o cambiare ticker con
l’editor aperto viene chiesta conferma. Durante un salvataggio attendi l’esito.
Su desktop trascina la maniglia sul bordo sinistro per cambiare la larghezza,
oppure usa le frecce quando la maniglia ha il focus. La larghezza viene salvata
nel browser e riproposta alla riapertura e al ricaricamento. Su schermi piccoli il
pannello occupa la larghezza disponibile e conserva la preferenza desktop.

Clicca un’immagine del diario per aprirla in una finestra sopra il grafico.
Trascina l’angolo in basso a destra o usa le frecce sulla maniglia per cambiare
larghezza e altezza. Il browser riutilizza le dimensioni per le immagini
successive anche dopo aver ricaricato Graph. Su uno schermo più piccolo la
finestra si adatta allo spazio disponibile. Chiudi con Esc o con la X.

Graph richiede le anteprime con `imagePreview=parent` su `/embed`. Accetta il
messaggio `market-journal:open-image` dal frame Journal del ticker corrente.
Gli allegati salvati sono letti dall’origine Journal.

Graph incorpora `/embed` di Market Journal. In locale il Journal è sulla porta
8093 dello stack Market. Per la produzione, vedi la
[configurazione di Cloudflare Access in Market Journal](https://github.com/maurosg/market-journal/blob/main/README.md#shared-cloudflare-access-with-dashboard-and-graph).

## Informazioni titolo

Il pulsante **Informazioni titolo** accanto a **Diario titoli** apre la scheda
del ticker selezionato. Mostra gli stessi campi di **Ticker master** nella
Dashboard in sola lettura e segue la selezione nella watchlist. I due pannelli
possono restare aperti insieme. Su desktop trascina il bordo sinistro o usa le
frecce sulla maniglia per cambiare la larghezza della scheda. Graph la salva nel
browser (`market-graph.ticker-info-width`) e la ripropone anche al ricaricamento.
Su schermi piccoli il pannello usa la larghezza disponibile.

Graph incorpora `/embed?ticker=…&mode=info` dell’app Market Ticker, sulla porta
locale 8094. In produzione, Market Ticker deve consentire l’origine Graph per
`/embed`. Se la sessione non è attiva, usa **Accedi a Market Ticker** e **Riprova**.

Accanto a **Ricarica ticker**, **Aggiorna dati storici** rigenera lo storico
Yahoo H, D e W del ticker selezionato. D e W partono dalla data di inizio storico
del titolo. H usa la finestra recente disponibile dalla fonte. Market Jobs
esegue l’importazione e il ricalcolo POC e POCH in coda, con avanzamento nel
pannello. Al completamento Graph invalida la cache delle candele H/D/W e dei
profili del ticker e ricarica il grafico se il ticker è ancora selezionato.
Puoi cambiare ticker o chiudere il pannello durante l’elaborazione. Il frame
rimane attivo nella stessa pagina per seguire il job.

## Semplicità e reattività

Misura zoom, trascinamento e movimento del cursore su serie lunghe. Raggruppa i
ridisegni con requestAnimationFrame e verifica che una risposta tardiva non
ripristini il titolo precedente.

All’apertura misura il tempo fino alla prima ricerca utilizzabile e conta le
pagine richieste a Ticker. Ripeti con un’anagrafica più grande. Durante lo
zoom registra la durata dei fotogrammi e controlla se il grafico ricarica dati
già disponibili.

Consulta le [regole di sviluppo](AGENTS.md) e gli
[obiettivi indicativi](https://github.com/maurosg/market-docs/blob/main/README.md#performance-targets).
