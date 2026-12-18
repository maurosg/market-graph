"""Exercise Graph overlays against synthetic reads; never contact Market services."""
from datetime import datetime, timedelta, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import threading
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
server = ThreadingHTTPServer(('127.0.0.1', 0), partial(SimpleHTTPRequestHandler, directory=str(ROOT / 'frontend')))
threading.Thread(target=server.serve_forever, daemon=True).start()
with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page(viewport={'width': 1360, 'height': 950}, color_scheme='light')
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.add_init_script("""(() => {
        const fillRect = CanvasRenderingContext2D.prototype.fillRect;
        CanvasRenderingContext2D.prototype.fillRect = function (x, y, width, height) {
            if (this.canvas.id === 'plot' && x === 0 && y === 0 && width > 300 && height > 300
                && ['#ffffff', '#192636'].includes(this.fillStyle)) window.timeBandColors = [];
            if (this.canvas.id === 'plot' && ['#f5f8fc', '#202e3f'].includes(this.fillStyle))
                (window.timeBandColors ||= []).push(this.fillStyle);
            return fillRect.call(this, x, y, width, height);
        };
        const fillText = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
            if (text.startsWith('Massimo di chiusura')) window.pochTooltip = text;
            if (/^(Bid|Ask) /.test(text)) (window.bookLabels ||= {})[text.split(' ')[0]] = text;
            if (text === 'Nota di prova') window.notePosition = args.slice(0, 2);
            return fillText.call(this, text, ...args);
        };
    })()""")
    fail = False
    book_enabled = True
    hourly_phase = None
    no_position = False
    watchlist_mode = 'open'
    alert_calls = []
    active_alerts = ['C']
    alert_unavailable = False
    last_candle = 31
    candle_requests = []
    custom_poc = {
        'id': 'e3729bba-da7a-4bdb-b7a3-4fcee7f70946', 'type': 'custom_poc',
        'timeframe': 'D', 'start': '2026-10-10', 'end': '2026-10-20',
        'color': '#7c3aed', 'visible': True, 'fixed': True, 'progressive': False,
    }
    other_poc = None
    poc_saves = []
    drawing_saves = []
    saved_drawings = {}
    deleted_ids = []
    poc_calculations = []
    chart_options = {}
    def api(route):
        path = route.request.url
        if '/api/tickers' in path:
            payload = {'statuses': ['Acquistato', 'Da vendere', 'Attenzione', 'In osservazione'],
                       'portfolio_statuses': ['Acquistato', 'Da vendere', 'In osservazione'],
                       'alert_statuses': ['Attenzione'], 'tickers': [
                {'ticker': 'A', 'exchange': 'NYSE', 'name': 'USD demo', 'currency': 'USD', 'status': 'Acquistato', 'brokers': ['IBKR'], 'broker_markets': [{'broker': 'IBKR', 'market': 'USA'}]},
                {'ticker': 'B', 'exchange': 'MIL', 'name': 'EUR demo', 'currency': 'EUR', 'status': 'Acquistato', 'brokers': ['Directa'], 'broker_markets': [{'broker': 'Directa', 'market': 'EU'}]},
                {'ticker': 'C', 'exchange': 'NYSE', 'currency': 'USD', 'status': 'Attenzione'},
                {'ticker': 'D', 'exchange': 'NYSE', 'currency': 'USD', 'status': 'Attenzione'},
                {'ticker': 'E', 'exchange': 'NYSE', 'currency': 'USD', 'status': 'Attenzione'},
                {'ticker': 'F', 'exchange': 'NYSE', 'currency': 'USD', 'status': 'Da vendere', 'brokers': ['IBKR'], 'broker_markets': [{'broker': 'IBKR', 'market': 'USA'}]},
                {'ticker': 'G', 'exchange': 'NYSE', 'currency': 'USD', 'status': 'In osservazione', 'brokers': ['Directa'], 'broker_markets': [{'broker': 'Directa', 'market': 'EU'}]},
                {'ticker': 'H', 'exchange': 'NYSE', 'currency': 'USD', 'status': 'In osservazione', 'brokers': ['IBKR'], 'broker_markets': [{'broker': 'IBKR', 'market': 'USA'}]}]}
        elif '/api/ticker-alerts' in path:
            alert_calls.append(route.request.post_data_json)
            if alert_unavailable:
                route.fulfill(status=503, body='unavailable')
                return
            symbols = active_alerts if alert_calls[-1]['mode'] == 'active' else ['C', 'D']
            payload = {'tickers': [], 'listings': [{'ticker': ticker, 'exchange': 'NYSE'} for ticker in symbols]}
        elif '/api/ticker-prices' in path:
            if watchlist_mode == 'error':
                route.fulfill(status=503, body='unavailable'); return
            payload = {'rows': [{'ticker': 'A', 'exchange': 'NYSE', 'change_pct': 2.55 if watchlist_mode == 'open' else None}, {'ticker': 'B', 'exchange': 'MIL', 'change_pct': None}]}
        elif '/api/candles' in path and 'timeframe=H' in path and 'ticker=A&' in path and hourly_phase and 'include_provisional=false' not in path:
            payload = {'before': None, 'hourly_ibkr': True, 'candles': [
                ['2026-10-30 13:30:00', 100, 103, 99, 102],
                ['2026-10-30 14:30:00', 102, 106, 101, 104 if hourly_phase == 'provisional' else 105],
            ], 'provisional_hours': [
                {'datetime': '2026-10-30 14:30:00', 'source': 'IBKR 5 min'},
            ] if hourly_phase == 'provisional' else []}
        elif '/api/candles' in path:
            candle_requests.append(path)
            days = [f'2026-10-{d:02}' for d in range(1, 32) if d != 22]
            if last_candle == 32:
                days.append('2026-11-01')
            payload = {'candles': [[day, 98+d/10, 103+d/10, 97+d/10, 100+d/10]
                                   for d, day in enumerate(days, 1)], 'before': None}
        elif '/api/chart-config?' in path:
            if route.request.method == 'PATCH':
                patch = route.request.post_data_json
                if 'custom_poc' in patch:
                    poc_saves.append(patch['custom_poc'])
                    custom_poc.update(poc_saves[-1])
                elif 'drawing' in patch:
                    drawing = patch['drawing']
                    drawing_saves.append(drawing)
                    saved_drawings[drawing['id']] = drawing
                elif 'remove_drawing' in patch:
                    deleted_ids.append(patch['remove_drawing'])
                else:
                    chart_options.update(patch)
            drawings = [custom_poc, other_poc] if other_poc else [custom_poc]
            remaining = [item for item in [*drawings, *saved_drawings.values()] if item['id'] not in deleted_ids]
            payload = {'options': chart_options, 'drawings': remaining if 'ticker=A' in path else []}
        elif '/api/volume-profile?' in path:
            payload = {'poch_price': 102, 'poch_peak_date': '2026-10-10', 'volume_high_profile': [[102, 10]]}
        elif '/api/custom-poc?' in path:
            request = route.request.post_data_json
            poc_calculations.append((request['start'], request['end']))
            payload = {'start': request['start'], 'end': request['end'], 'fixed_price': 102, 'points': []}
        elif fail:
            route.fulfill(status=503, body='unavailable'); return
        else:
            eur = 'ticker=B' in path
            payload = {'position_status': 'ok', 'prices_status': 'ok', 'position': None if no_position else {
                'currency': 'EUR' if eur else 'USD', 'entry_price': '100', 'entry_quantity': 10,
                'latest_purchase_date': '2026-10-14',
                'stop_price': '90', 'stop_quantity': 10, 'stop_reached': True,
                'profit_1_price': '110', 'profit_1_quantity': 3, 'profit_1_reached': True,
                'profit_2_price': '120', 'profit_2_quantity': 4,
                'profit_3_price': '130', 'profit_3_quantity': 3},
                'quote': {'current_price': 105, 'price_source': 'live', 'price_as_of': '2026-11-30T10:00:00Z'},
                'fx': {'current_price': 1.25, 'price_source': 'last_known_quote', 'price_as_of': '2026-11-30T10:00:00Z'}}
            if book_enabled and 'ticker=A' in path:
                payload['quote']['ibkr'] = {'book': {
                    'bid': 104.90, 'ask': 105.10, 'bid_size': 20, 'ask_size': 30,
                    'expires_at': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                }}
        route.fulfill(json=payload)
    page.clock.install()
    page.route('**/api/**', api)
    page.goto(f'http://127.0.0.1:{server.server_port}')
    expect(page.locator('#levels-summary tbody tr')).to_have_count(7)
    bid_ask = page.get_by_role('button', name='Bid/Ask', exact=True)
    expect(bid_ask).to_be_enabled()
    bid_ask.click()
    expect(bid_ask).to_have_attribute('aria-pressed', 'true')
    expect(page.locator('#bid-ask-status')).to_contain_text('Spread IBKR 0,2 USD')
    page.wait_for_function("() => window.bookLabels?.Bid?.includes('× 20') && window.bookLabels?.Ask?.includes('× 30')")
    page.locator('#config-toggle').click()
    expect(page.get_by_label('Colore Bid IBKR')).to_be_visible()
    expect(page.get_by_label('Colore Ask IBKR')).to_be_visible()
    bands = page.get_by_role('switch', name='Bande temporali')
    expect(bands).to_be_checked()
    page.wait_for_function("() => window.timeBandColors?.includes('#f5f8fc')")
    bands.uncheck()
    page.wait_for_function("() => window.timeBandColors?.length === 0")
    page.locator('#config-close').click()
    page.wait_for_function("() => window.timeBandColors?.includes('#f5f8fc')")
    page.locator('#config-toggle').click()
    expect(bands).to_be_checked()
    bands.uncheck()
    page.get_by_role('button', name='Salva e chiudi').click()
    expect(bands).to_be_hidden()
    page.reload()
    expect(page.locator('#levels-summary tbody tr')).to_have_count(7)
    page.wait_for_function("() => window.timeBandColors?.length === 0")
    page.locator('#config-toggle').click()
    expect(bands).not_to_be_checked()
    page.get_by_role('button', name='Ripristina predefiniti').click()
    expect(bands).to_be_checked()
    page.get_by_role('button', name='Salva e chiudi').click()
    page.wait_for_function("() => window.timeBandColors?.includes('#f5f8fc')")
    page.get_by_role('button', name='Attiva tema notte', exact=True).click()
    page.wait_for_function("() => window.timeBandColors?.includes('#202e3f')")
    page.get_by_role('button', name='Attiva tema giorno', exact=True).click()
    book_enabled = False
    page.locator('#refresh-levels').click()
    expect(bid_ask).to_be_disabled()
    expect(page.locator('#bid-ask-status')).to_be_empty()
    status_filter = page.locator('#status-filter')
    broker_filter = page.locator('#broker-filter')
    alert_filter = page.locator('#alert-filter')
    expect(alert_filter).to_be_hidden()
    assert broker_filter.bounding_box()['y'] > status_filter.bounding_box()['y']
    broker_filter.select_option(label='IBKR · USA')
    expect(page.locator('#ticker-list button')).to_have_count(1)
    status_filter.select_option('Da vendere')
    expect(broker_filter).to_be_enabled()
    expect(broker_filter).to_be_visible()
    assert broker_filter.bounding_box()['y'] > status_filter.bounding_box()['y']
    expect(page.locator('#ticker-list [data-ticker=F]')).to_be_visible()
    status_filter.select_option('In osservazione')
    expect(broker_filter).to_be_visible()
    broker_filter.select_option(label='Directa · EU')
    expect(page.locator('#ticker-list [data-ticker=G]')).to_be_visible()
    expect(page.locator('#ticker-list button')).to_have_count(1)
    status_filter.select_option('Attenzione')
    expect(broker_filter).to_be_hidden()
    expect(broker_filter).to_have_value('__all__')
    expect(page.locator('#ticker-list button')).to_have_count(3)
    expect(alert_filter).to_be_visible()
    alert_filter.select_option('configured')
    expect(page.locator('#ticker-list button')).to_have_count(2)
    alert_filter.select_option('active')
    expect(page.locator('#ticker-list button')).to_have_count(1)
    expect(page.locator('#ticker-list [data-ticker=C]')).to_be_visible()
    assert alert_calls[-1] == {'status': 'Attenzione', 'tickers': [], 'listings': [{'ticker': ticker, 'exchange': 'NYSE'} for ticker in 'CDE'], 'mode': 'active'}
    active_alerts.append('D')
    page.clock.fast_forward(60_000)
    expect(page.locator('#ticker-list button')).to_have_count(2)
    alert_unavailable = True
    alert_filter.select_option('configured')
    expect(page.locator('#ticker-status')).to_contain_text('Allarmi non disponibili')
    expect(alert_filter).to_have_value('active')
    expect(page.locator('#ticker-list button')).to_have_count(2)
    alert_unavailable = False
    page.locator('#retry-ticker').click()
    expect(alert_filter).to_have_value('configured')
    expect(page.locator('#ticker-status')).to_be_empty()
    status_filter.select_option('__all__')
    expect(alert_filter).to_be_hidden()
    expect(broker_filter).to_be_hidden()
    status_filter.select_option('Acquistato')
    expect(broker_filter).to_be_enabled()
    expect(broker_filter).to_be_visible()
    expect(page.locator('#ticker-list button')).to_have_count(2)
    journal_requests = []
    journal_blocked = True
    def journal(route):
        journal_requests.append(route.request.url)
        if journal_blocked:
            route.fulfill(status=401, body='Access session required')
            return
        route.fulfill(content_type='text/html', body="""<p id="ticker"></p><button id="open-image">Apri immagine</button><script>
            const host = new URL(document.referrer).origin;
            const symbol = document.getElementById('ticker');
            function select(ticker) {
                symbol.textContent = ticker;
                parent.postMessage({type:'market-journal:ready', ticker}, host);
            }
            window.addEventListener('message', event => {
                if (event.origin !== host || event.source !== parent) return;
                if (event.data.type === 'market-journal:select') select(event.data.ticker);
                if (event.data.type === 'market-journal:image-closed') document.getElementById('open-image').focus();
            });
            window.openImage = (src, ticker = symbol.textContent) => parent.postMessage({
                type: 'market-journal:open-image', ticker, image: 'Nota.png', src
            }, host);
            document.getElementById('open-image').onclick = () => window.openImage(
                location.origin + '/api/journal/123/image'
            );
            window.reportEditor = (open, busy) => parent.postMessage({
                type: 'market-journal:editor', ticker: symbol.textContent, open, busy
            }, host);
            select(new URLSearchParams(location.search).get('ticker'));
            parent.postMessage({type:'market-journal:selection-ready'}, host);
        </script>""")
    page.route('http://127.0.0.1:8093/embed?**', journal)
    page.route('http://127.0.0.1:8093/api/journal/123/image', lambda route: route.fulfill(
        content_type='image/png', body=bytes.fromhex(
            '89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c02'
            '0000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082'
        )
    ))
    journal_button = page.get_by_role('button', name='Diario titoli', exact=True)
    journal_panel = page.locator('#journal-panel')
    journal_frame = journal_panel.frame_locator('iframe')
    journal_button.click()
    expect(journal_panel.get_by_role('heading')).to_have_text('Diario titoli · A')
    page.clock.fast_forward(4600)
    expect(journal_panel.get_by_role('link', name='Accedi a Diario titoli')).to_have_attribute('href', 'http://127.0.0.1:8093/?ticker=A')
    journal_blocked = False
    journal_panel.get_by_role('button', name='Riprova').click()
    expect(journal_frame.locator('#ticker')).to_have_text('A')
    expect(journal_panel.get_by_role('status')).to_be_hidden()
    page.locator('#ticker-list button[data-ticker=B]').click()
    expect(journal_frame.locator('#ticker')).to_have_text('B')
    expect(journal_panel.get_by_role('heading')).to_have_text('Diario titoli · B')
    assert len(journal_requests) == 2, journal_requests
    assert 'imagePreview=parent' in journal_requests[-1]
    viewer = page.get_by_role('dialog', name='Nota.png')
    image_button = journal_frame.get_by_role('button', name='Apri immagine')
    image_button.evaluate("""() => {
        openImage('https://example.test/api/journal/123/image');
        openImage(location.origin + '/api/journal/123/image', 'OTHER');
    }""")
    # Process a following valid frame message before checking the two rejected previews.
    journal_frame.locator('#ticker').evaluate('() => window.reportEditor(true, true)')
    page.locator('#ticker-list button[data-ticker=A]').click()
    expect(journal_panel.get_by_role('status')).to_contain_text('Attendi')
    expect(viewer).to_be_hidden()
    journal_frame.locator('#ticker').evaluate('() => window.reportEditor(false, false)')
    image_button.click()
    expect(viewer.get_by_role('img', name='Nota.png')).to_be_visible()
    assert viewer.bounding_box()['width'] > journal_panel.bounding_box()['width']
    assert viewer.bounding_box()['width'] == 800
    assert viewer.bounding_box()['height'] == 600
    resize = viewer.get_by_role('button', name='Ridimensiona immagine con le frecce')
    box = resize.bounding_box()
    x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 40, y + 30, steps=4)
    assert page.evaluate("localStorage.getItem('market-graph.journal-image-size')") is None
    page.mouse.up()
    assert viewer.bounding_box()['width'] == 880
    assert viewer.bounding_box()['height'] == 660
    resize.press('ArrowDown')
    page.keyboard.press('Escape')
    expect(viewer).to_be_hidden()
    expect(image_button).to_be_focused()
    page.set_viewport_size({'width': 390, 'height': 550})
    image_button.click()
    assert viewer.bounding_box()['width'] == 366
    assert viewer.bounding_box()['height'] == 526
    viewer.get_by_role('button', name='Chiudi immagine').click()
    page.set_viewport_size({'width': 1360, 'height': 950})
    image_button.click()
    assert viewer.bounding_box()['width'] == 880
    assert viewer.bounding_box()['height'] == 680
    page.keyboard.press('Escape')
    journal_frame.locator('#ticker').evaluate('() => window.reportEditor(true, true)')
    page.locator('#ticker-list button[data-ticker=A]').click()
    expect(journal_panel.get_by_role('status')).to_contain_text('Attendi')
    expect(journal_frame.locator('#ticker')).to_have_text('B')
    journal_frame.locator('#ticker').evaluate('() => window.reportEditor(true, false)')
    expect(journal_panel.get_by_role('status')).to_be_hidden()
    page.once('dialog', lambda dialog: dialog.dismiss())
    page.locator('#ticker-list button[data-ticker=A]').click()
    expect(journal_frame.locator('#ticker')).to_have_text('B')
    page.once('dialog', lambda dialog: dialog.accept())
    page.locator('#ticker-list button[data-ticker=A]').click()
    expect(journal_frame.locator('#ticker')).to_have_text('A')

    ticker_requests = []
    ticker_blocked = True

    def ticker_info(route):
        ticker_requests.append(route.request.url)
        if ticker_blocked:
            route.fulfill(status=401, body='Access session required')
            return
        route.fulfill(content_type='text/html', body="""<p id="ticker"></p><script>
            const host = new URL(document.referrer).origin;
            const symbol = document.getElementById('ticker');
            symbol.textContent = new URLSearchParams(location.search).get('ticker');
            window.addEventListener('message', event => {
                if (event.origin !== host || event.source !== parent) return;
                if (event.data.type === 'market-ticker:select') symbol.textContent = event.data.ticker;
            });
            window.historyUpdated = ticker => parent.postMessage({type:'market-ticker:history-updated', ticker}, host);
            parent.postMessage({type:'market-ticker:selection-ready'}, host);
        </script>""")

    page.route('http://127.0.0.1:8094/embed?**', ticker_info)
    ticker_button = page.get_by_role('button', name='Informazioni titolo', exact=True)
    ticker_panel = page.locator('#ticker-info-panel')
    ticker_frame = ticker_panel.frame_locator('iframe')
    ticker_grip = ticker_panel.get_by_role('separator')
    expect(ticker_panel).to_be_hidden()
    assert ticker_requests == []
    ticker_button.click()
    expect(ticker_panel.get_by_role('heading')).to_have_text('Informazioni titolo · A')
    expect(ticker_panel.get_by_role('link', name='Accedi a Market Ticker')).to_have_attribute(
        'href', 'http://127.0.0.1:8094/?ticker=A'
    )
    ticker_blocked = False
    ticker_panel.get_by_role('button', name='Riprova').click()
    expect(ticker_frame.locator('#ticker')).to_have_text('A')
    expect(ticker_panel.get_by_role('status')).to_be_hidden()
    assert all('mode=info' in url for url in ticker_requests)
    expect(journal_panel).to_be_visible()
    page.locator('#ticker-list button[data-ticker=B]').click()
    expect(ticker_frame.locator('#ticker')).to_have_text('B')
    expect(journal_frame.locator('#ticker')).to_have_text('B')
    assert len(ticker_requests) == 2, ticker_requests
    page.locator('#ticker-list button[data-ticker=A]').click()
    expect(ticker_frame.locator('#ticker')).to_have_text('A')

    # Prime all intervals and the profile, then refresh while the panel is closed.
    for interval in ('H', 'W', 'D'):
        page.locator(f'[data-timeframe={interval}]').click()
        expect(page.locator('#chart-message')).to_be_hidden()
    page.locator('#toggle-poc-all').click()
    expect(page.locator('#toggle-poc-all')).to_have_attribute('aria-pressed', 'true')
    page.wait_for_function("() => document.querySelector('#toggle-poc-all').disabled === false")
    ticker_frame.locator('#ticker').evaluate("() => window.historyUpdated('B')")
    with page.expect_response('**/api/candles?ticker=A&timeframe=D&*'), \
         page.expect_response('**/api/volume-profile?ticker=A*'):
        ticker_button.click()
        expect(ticker_panel).to_be_hidden()
        page.evaluate("window.postMessage({type:'market-ticker:history-updated',ticker:'A'}, '*')")
        ticker_frame.locator('#ticker').evaluate("() => window.historyUpdated('A')")
    expect(page.locator('#chart-message')).to_be_hidden()
    for interval in ('H', 'W'):
        with page.expect_response(f'**/api/candles?ticker=A&timeframe={interval}&*'):
            page.locator(f'[data-timeframe={interval}]').click()
        expect(page.locator('#chart-message')).to_be_hidden()
    candles_before = len(candle_requests)
    page.locator('[data-timeframe=D]').click()
    expect(page.locator('#chart-message')).to_be_hidden()
    assert len(candle_requests) == candles_before
    page.locator('#toggle-poc-all').click()
    expect(page.locator('#toggle-poc-all')).to_have_attribute('aria-pressed', 'false')
    ticker_button.click()
    assert len(ticker_requests) == 2, ticker_requests

    initial_ticker_width = ticker_panel.evaluate('(panel) => panel.offsetWidth')
    box = ticker_grip.bounding_box()
    x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 60, y, steps=3)
    page.mouse.up()
    ticker_grip.press('ArrowLeft')
    saved_ticker_width = initial_ticker_width + 80
    expect(ticker_grip).to_have_attribute('aria-valuenow', str(saved_ticker_width))
    assert page.evaluate("localStorage.getItem('market-graph.ticker-info-width')") == str(saved_ticker_width)
    assert page.evaluate("localStorage.getItem('market-graph.journal-width')") is None
    ticker_grip.press('Escape')
    expect(ticker_panel).to_be_hidden()
    expect(ticker_button).to_be_focused()

    grip = page.get_by_role('separator', name='Larghezza Diario titoli')
    initial_width = journal_panel.evaluate('(panel) => panel.offsetWidth')
    box = grip.bounding_box()
    x, y = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 100, y, steps=5)
    assert journal_panel.evaluate('(panel) => panel.offsetWidth') == initial_width + 100
    assert page.evaluate("localStorage.getItem('market-graph.journal-width')") is None
    page.mouse.up()
    expect(grip).to_have_attribute('aria-valuenow', str(initial_width + 100))
    grip.press('ArrowRight')
    saved_width = initial_width + 80
    expect(grip).to_have_attribute('aria-valuenow', str(saved_width))
    assert page.evaluate("localStorage.getItem('market-graph.journal-width')") == str(saved_width)
    page.set_viewport_size({'width': 800, 'height': 850})
    expect(grip).to_have_attribute('aria-valuenow', '400')
    assert journal_panel.bounding_box()['width'] == 400
    page.set_viewport_size({'width': 390, 'height': 850})
    assert journal_panel.bounding_box()['width'] == 380
    expect(grip).to_be_hidden()
    journal_panel.get_by_role('button', name='Chiudi Diario titoli').click()
    expect(journal_panel).to_be_hidden()
    expect(journal_button).to_be_focused()
    page.set_viewport_size({'width': 1360, 'height': 950})
    journal_button.click()
    expect(grip).to_have_attribute('aria-valuenow', str(saved_width))
    page.reload()
    journal_button.click()
    expect(grip).to_have_attribute('aria-valuenow', str(saved_width))
    ticker_button.click()
    expect(ticker_grip).to_have_attribute('aria-valuenow', str(saved_ticker_width))
    page.set_viewport_size({'width': 390, 'height': 850})
    assert ticker_panel.bounding_box()['width'] == 380
    expect(ticker_grip).to_be_hidden()
    page.set_viewport_size({'width': 1360, 'height': 950})
    expect(ticker_grip).to_have_attribute('aria-valuenow', str(saved_ticker_width))
    ticker_panel.get_by_role('button', name='Chiudi Informazioni titolo').click()
    image_button.click()
    expect(viewer.get_by_role('img', name='Nota.png')).to_be_visible()
    assert viewer.bounding_box()['width'] == 880
    assert viewer.bounding_box()['height'] == 680
    page.keyboard.press('Escape')
    journal_panel.get_by_role('button', name='Chiudi Diario titoli').click()
    expect(page.locator('#manage-custom-pocs')).to_be_enabled()
    page.get_by_role('button', name='Gestisci oggetti').click()
    page.keyboard.press('Escape')
    chart = page.locator('#chart').bounding_box()
    # Latest daily candle (Oct 31) is 28px left of the 88px price axis and daily bars are 7px apart.
    latest_x = chart['x'] + chart['width'] - 88 - 28
    x = latest_x - (31 - 10 - 1) * 7
    y = chart['y'] + chart['height'] - 29 - 6
    gears = page.get_by_role('button', name='Configura POC custom')

    def poc_line_y(x, color):
        return chart['y'] + page.wait_for_function("""({x, color}) => {
            const canvas = document.querySelector('#plot');
            const pixels = canvas.getContext('2d').getImageData(x - 5, 0, 11, canvas.height).data;
            for (let i = 0; i < pixels.length; i += 4) {
                if (color.every((channel, index) => pixels[i + index] === channel))
                    return Math.floor(i / 44);
            }
            return false;
        }""", arg={'x': round(x - chart['x']), 'color': color}).json_value()

    profile_x = latest_x - (31 - 13 - 1) * 7
    purple = [124, 58, 237]
    purchase_x = round(latest_x - chart['x'] - (31 - 14 - 1) * 7)
    page.wait_for_function("""x => {
        const canvas = document.querySelector('#plot');
        const pixels = canvas.getContext('2d').getImageData(x - 1, 0, 3, 55).data;
        return pixels.some((channel, i) => i % 4 === 0 && channel === 33
            && pixels[i + 1] === 102 && pixels[i + 2] === 177);
    }""", arg=purchase_x)
    line_y = poc_line_y(profile_x, purple)
    expect(gears).to_have_count(0)
    page.mouse.click(profile_x, line_y)
    expect(gears).to_have_count(1)
    page.mouse.click(chart['x'] + 30, line_y)
    expect(gears).to_have_count(0)
    page.mouse.move(x, y)
    assert page.locator('#chart').evaluate('(chart) => chart.style.cursor') != 'ew-resize'
    assert poc_line_y(profile_x, purple) == line_y
    page.mouse.click(profile_x, line_y)
    expect(gears).to_have_count(1)
    page.mouse.move(x, y)
    assert page.locator('#chart').evaluate('(chart) => chart.style.cursor') == 'ew-resize'
    page.mouse.down()
    page.mouse.move(x - 14, y + 15)
    assert not poc_saves
    page.mouse.up()
    page.wait_for_function("document.querySelector('#custom-poc-status').textContent === ''")
    assert [(poc['start'], poc['end']) for poc in poc_saves] == [('2026-10-08', '2026-10-20')]
    assert poc_saves[0]['color'] == '#7c3aed'
    assert ('2026-10-08', '2026-10-20') in poc_calculations
    poch_button = page.locator('#toggle-poc-high')
    with page.expect_response('**/api/volume-profile?*'):
        poch_button.click()
    page.mouse.move(x, y - 100)
    page.wait_for_function("window.pochTooltip === 'Massimo di chiusura · 10 ott 2026'")
    poch_button.click()
    expect(poch_button).to_have_attribute('aria-pressed', 'false')
    page.evaluate('delete window.pochTooltip')
    page.mouse.move(x, y - 101)
    page.clock.run_for(100)
    assert page.evaluate('window.pochTooltip') is None
    page.get_by_role('button', name='Gestisci oggetti').click()
    dialog = page.locator('#custom-poc-dialog')
    dialog.get_by_role('button', name='Modifica').click()
    dialog.get_by_label('Inizio', exact=True).fill('2026-10-09')
    dialog.get_by_label('Fine', exact=True).fill('2026-10-22')
    dialog.get_by_role('button', name='Salva', exact=True).click()
    expect(dialog).not_to_be_visible()
    assert (poc_saves[-1]['start'], poc_saves[-1]['end']) == ('2026-10-09', '2026-10-22')
    # The manually entered Oct 22 has no candle. The end handle sits on Oct 21.
    page.mouse.move(latest_x - (31 - 21 - 1) * 7, y)
    assert page.locator('#chart').evaluate('(chart) => chart.style.cursor') == 'ew-resize'
    expect(gears).to_have_count(1)
    gears.press('Enter')
    expect(dialog.get_by_label('Inizio', exact=True)).to_have_value('2026-10-09')
    expect(dialog.get_by_label('Fine', exact=True)).to_have_value('2026-10-22')
    dialog.get_by_role('button', name='Annulla').click()
    expect(dialog).not_to_be_visible()
    page.get_by_role('button', name='Gestisci oggetti').click()
    dialog.get_by_role('button', name='Modifica').click()
    toggle_end = dialog.locator('#custom-poc-form').get_by_label('Estendi all’ultima candela')
    toggle_end.check()
    end = dialog.get_by_label('Fine', exact=True)
    expect(end).to_be_disabled()
    expect(end).to_have_value('2026-10-31')
    dialog.get_by_role('button', name='Salva', exact=True).click()
    expect(dialog).not_to_be_visible()
    assert poc_saves[-1]['extend_to_latest']
    gears.click()
    expect(toggle_end).to_be_checked()
    last_candle = 32
    page.clock.fast_forward(60_000)
    expect(end).to_have_value('2026-11-01')
    toggle_end.uncheck()
    expect(end).to_be_enabled()
    expect(end).to_have_value('2026-11-01')
    dialog.get_by_role('button', name='Salva', exact=True).click()
    expect(dialog).not_to_be_visible()
    assert poc_saves[-1]['end'] == '2026-11-01'
    assert not poc_saves[-1]['extend_to_latest']
    assert ('2026-10-09', '2026-11-01') in poc_calculations
    page.get_by_role('button', name='Testo', exact=True).click()
    chart = page.locator('#chart').bounding_box()
    page.mouse.click(chart['x'] + chart['width'] - 250, chart['y'] + chart['height'] / 2)
    entry = page.locator('#chart-text-entry')
    entry.get_by_role('textbox').fill('Nota di prova')
    entry.get_by_role('button', name='Salva').click()
    note_settings = page.get_by_role('button', name='Configura testo')
    expect(note_settings).to_be_visible()
    page.wait_for_function('window.notePosition')
    note_x, note_y = page.evaluate('window.notePosition')
    chart = page.locator('#chart').bounding_box()
    page.mouse.click(chart['x'] + 30, chart['y'] + 60)
    expect(note_settings).to_have_count(0)
    page.mouse.move(chart['x'] + note_x + 23, chart['y'] + note_y)
    page.mouse.down()
    page.mouse.move(chart['x'] + note_x + 51, chart['y'] + note_y + 24)
    with page.expect_response(lambda response: response.request.method == 'PATCH' and '/api/chart-config?' in response.url):
        page.mouse.up()
    assert len(drawing_saves) == 2
    original, moved = [drawing['points'][0] for drawing in drawing_saves]
    assert moved['time'] > original['time']
    assert moved['price'] < original['price']
    assert moved['price'] == round(moved['price'], 2)
    note_settings.click()
    expect(dialog.locator('input[name=price_0]')).to_have_value(f"{moved['price']:.2f}")
    note_text = dialog.locator('input[name=text]')
    note_text.press('Home')
    note_text.press('Delete')
    expect(note_text).to_have_value('ota di prova')
    delete = dialog.get_by_role('button', name='Cancella', exact=True)
    page.once('dialog', lambda confirmation: confirmation.dismiss())
    delete.click()
    expect(dialog).to_be_visible()
    assert not deleted_ids
    dialog.get_by_role('button', name='Annulla').click()
    expect(dialog).not_to_be_visible()
    expect(page.locator('[data-ticker=\"A\"] .ticker-change')).to_have_text('+2,6%')
    expect(page.locator('[data-ticker=\"B\"] .ticker-change')).to_be_empty()
    page.locator('#show-ticker-names').uncheck()
    expect(page.locator('[data-ticker=\"A\"] > span')).not_to_be_visible()
    page.locator('#show-ticker-names').check()
    page.get_by_role('button', name='Attiva tema notte', exact=True).click()
    expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    page.screenshot(path='/tmp/graph-levels-dark.png')
    other_poc = {**custom_poc, 'id': '5c58700d-3928-4913-91ff-d45a297452ce',
                 'start': '2026-10-15', 'color': '#228844'}
    page.reload()
    expect(gears).to_have_count(0)
    page.wait_for_function('window.notePosition')
    assert page.evaluate('window.notePosition')[0] > note_x
    page.mouse.click(profile_x, poc_line_y(profile_x, purple))
    expect(gears).to_have_count(1)
    other_x = latest_x - (32 - 17 - 1) * 7
    page.mouse.click(other_x, poc_line_y(other_x, [34, 136, 68]))
    expect(gears).to_have_count(1)
    gears.click()
    expect(dialog.get_by_label('Inizio', exact=True)).to_have_value('2026-10-15')
    expect(dialog.locator('#custom-poc-form').get_by_label('Colore', exact=True)).to_have_value('#228844')
    dialog.get_by_role('button', name='Annulla').click()
    page.keyboard.press('Escape')
    expect(gears).to_have_count(0)
    page.mouse.click(other_x, poc_line_y(other_x, [34, 136, 68]))
    gears.click()
    page.once('dialog', lambda confirmation: confirmation.accept())
    delete.click()
    expect(dialog).not_to_be_visible()
    expect(gears).to_have_count(0)
    assert deleted_ids == [other_poc['id']]

    chart = page.locator('#chart').bounding_box()
    note_x, note_y = page.evaluate('window.notePosition')
    page.mouse.click(chart['x'] + note_x + 23, chart['y'] + note_y)
    expect(note_settings).to_be_visible()
    confirmations = []

    def dismiss_delete(confirmation):
        confirmations.append(confirmation.message)
        confirmation.dismiss()

    page.once('dialog', dismiss_delete)
    page.keyboard.press('Delete')
    assert confirmations == ['Eliminare questo oggetto dal grafico?']
    assert deleted_ids == [other_poc['id']]
    expect(note_settings).to_be_visible()

    page.once('dialog', lambda confirmation: confirmation.accept())
    page.keyboard.press('Delete')
    expect(note_settings).to_have_count(0)
    page.get_by_role('button', name='Gestisci oggetti').click()
    expect(dialog.locator('.custom-poc-row').filter(has_text='Nota di prova')).to_have_count(0)
    expect(dialog.locator('.custom-poc-row')).to_have_count(1)
    assert deleted_ids == [other_poc['id'], drawing_saves[-1]['id']]
    dialog.get_by_role('button', name='Chiudi gestione oggetti').click()
    expect(page.locator('html')).to_have_attribute('data-theme', 'dark')
    page.get_by_role('button', name='Attiva tema giorno', exact=True).click()
    watchlist_mode = 'closed'
    page.clock.fast_forward(60_000)
    expect(page.locator('[data-ticker="A"] .ticker-change')).to_be_empty()
    watchlist_mode = 'error'
    page.clock.fast_forward(60_000)
    expect(page.locator('#retry-ticker-prices')).to_be_visible()
    expect(page.locator('[data-ticker="A"] .ticker-change')).to_be_empty()
    watchlist_mode = 'open'
    page.locator('#retry-ticker-prices').click()
    expect(page.locator('[data-ticker="A"] .ticker-change')).to_have_text('+2,6%')
    expect(page.locator('#fx-status')).to_contain_text('11:00:00 Europe/Rome')
    expect(page.locator('#levels-summary tbody tr').nth(0)).to_contain_text('Live')
    expect(page.locator('#levels-summary tbody tr').nth(0)).to_contain_text('840,00')
    expect(page.locator('#levels-summary tbody tr').nth(1)).to_contain_text('Live residua')
    expect(page.locator('#levels-summary tbody tr').nth(1)).to_contain_text('588,00')
    expect(page.locator('#levels-summary tbody tr').nth(2)).to_contain_text('800,00')
    page.get_by_role('button', name='Inquadra livelli', exact=True).click()
    page.screenshot(path='/tmp/graph-levels-desktop.png')
    page.get_by_role('button', name='Livelli e prezzo live', exact=True).click()
    expect(page.locator('#fit-levels')).to_be_disabled()
    expect(page.locator('#levels-summary tbody tr')).to_have_count(7)
    page.locator('#toggle-levels').click()
    chart_height = page.locator('#chart').bounding_box()['height']
    page.get_by_role('button', name='Nascondi prezzi e valori', exact=True).click()
    expect(page.locator('#levels-panel')).not_to_be_visible()
    expect(page.locator('#toggle-summary')).to_have_attribute('aria-expanded', 'false')
    expect(page.locator('#toggle-levels')).to_have_attribute('aria-pressed', 'true')
    assert page.locator('#chart').bounding_box()['height'] > chart_height
    page.reload()
    expect(page.locator('#levels-panel')).not_to_be_visible()
    page.get_by_role('button', name='Mostra prezzi e valori', exact=True).click()
    expect(page.locator('#levels-panel')).to_be_visible()
    hourly_phase = 'provisional'
    with page.expect_response(lambda response: '/api/candles?' in response.url and 'timeframe=H' in response.url):
        page.get_by_role('button', name='Orario', exact=True).click()
    expect(page.locator('#chart-status')).to_be_empty()
    chart = page.locator('#chart').bounding_box()
    page.mouse.move(chart['x'] + chart['width'] - 88 - 28, chart['y'] + 100)
    expect(page.locator('#candle-details')).to_contain_text('Provvisoria (IBKR 5 min)')
    hourly_phase = 'official'
    page.clock.fast_forward(60_000)
    expect(page.locator('#candle-details')).to_contain_text('C 105')
    expect(page.locator('#candle-details')).not_to_contain_text('Provvisoria')
    expect(page.locator('#levels-summary tbody tr')).to_have_count(7)
    page.locator('[data-ticker="B"]').click()
    expect(page.locator('#levels-summary thead')).not_to_contain_text('USD')
    expect(page.locator('#fx-status')).to_be_empty()
    no_position = True
    page.locator('#refresh-levels').click()
    expect(page.locator('#levels-status')).to_contain_text('Nessuna posizione attiva')
    expect(page.locator('#levels-summary tbody tr')).to_have_count(1)
    fail = True
    page.locator('#refresh-levels').click()
    expect(page.locator('#levels-status')).to_contain_text('non disponibili')
    expect(page.locator('#levels-summary tbody tr')).to_have_count(0)
    fail = no_position = False
    page.locator('#refresh-levels').click()
    expect(page.locator('#levels-summary tbody tr')).to_have_count(7)
    page.set_viewport_size({'width': 390, 'height': 844})
    page.locator('#fit-levels').click()
    page.screenshot(path='/tmp/graph-levels-mobile.png')
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    page.locator('#levels-summary').scroll_into_view_if_needed()
    page.get_by_role('button', name='Attiva tema notte', exact=True).click()
    page.screenshot(path='/tmp/graph-levels-mobile-dark.png')
    page.get_by_role('button', name='Nascondi prezzi e valori', exact=True).click()
    expect(page.locator('#levels-panel')).not_to_be_visible()
    page.get_by_role('button', name='Mostra prezzi e valori', exact=True).click()
    expect(page.locator('#levels-panel')).to_be_visible()
    assert not errors, errors
    browser.close()
server.shutdown()
print('Browser workflows passed: drawing, text drag and confirmed deletion, theme and name preferences, closed-market percentages, minute polling and retry, overlays, USD/EUR, controls, timeframe/ticker changes, provisional hourly replacement, empty/error/recovery, Journal and ticker panel resize and persistence, mobile.')
