# Market Graph

Grafico a candele Canvas 2D con storico H/D/W di Market Data, anagrafica di Market Ticker e stati configurati in Market Config. Il backend serve la pagina e due API di sola lettura. Il frontend usa JavaScript nativo.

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

## Produzione

L’host previsto è `market-graph.zsolver.it`, con backend su `127.0.0.1:18140`. Registra DNS e applicazione Cloudflare Access, quindi imposta hostname del team e audience in un file `.env` dal modello `production/production.env.example`.

Dalla directory della release su server, avvia `docker compose -f compose.prod.yaml up --build -d --wait`. Il solo NGINX comune inoltra HTTPS al backend, che serve direttamente pagina e API e verifica il token Cloudflare Access. Installa il virtual host con `sudo /usr/local/sbin/zsolver-nginx install-sites market-graph.zsolver.it=/var/www/market-graph/production/nginx/market-graph.zsolver.it.conf`, adattando il percorso alla directory della release.

Verifica via HTTPS la pagina, la lista ticker e una serie H/D/W dopo l’accesso. Conferma che l’API rifiuti richieste senza sessione e che il Compose avvii solo il backend. Per tornare a una release precedente, conserva l’immagine con il tag `RELEASE_ID` e riavviala con il Compose della stessa release usando `--no-build`.
