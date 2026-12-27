/** Persist display-only preferences; storage failures never block the chart. */
export function setupPreferences(chart) {
  const root = document.documentElement;
  const button = document.getElementById('theme-toggle');
  const names = document.getElementById('show-ticker-names');
  const trafficLights = document.getElementById('show-traffic-lights');
  const summary = document.getElementById('toggle-summary');
  const panel = document.getElementById('levels-panel');
  const watchlistToggle = document.getElementById('watchlist-toggle');
  const watchlistPanel = document.getElementById('watchlist-panel');
  const store = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  try { names.checked = localStorage.getItem('market-graph.show-names') !== 'false'; } catch {}
  if (trafficLights) {
    try { trafficLights.checked = localStorage.getItem('market-graph.show-traffic-lights') !== 'false'; } catch {}
  }
  const applyTheme = () => {
    const label = root.dataset.theme === 'dark' ? 'Attiva tema giorno' : 'Attiva tema notte';
    button.setAttribute('aria-label', label);
    button.title = label;
    chart.setTheme();
  };
  button.addEventListener('click', () => {
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    store('market-graph.theme', root.dataset.theme);
    applyTheme();
  });
  const applyNames = () => { root.dataset.showTickerNames = String(names.checked); };
  names.addEventListener('change', () => {
    applyNames();
    store('market-graph.show-names', String(names.checked));
  });
  const applyTrafficLights = () => {
    if (trafficLights) root.dataset.showTrafficLights = String(trafficLights.checked);
  };
  trafficLights?.addEventListener('change', () => {
    applyTrafficLights();
    store('market-graph.show-traffic-lights', String(trafficLights.checked));
  });
  try { panel.hidden = localStorage.getItem('market-graph.show-summary') === 'false'; } catch {}
  const applySummary = () => {
    const label = panel.hidden ? 'Mostra prezzi e valori' : 'Nascondi prezzi e valori';
    summary.setAttribute('aria-label', label);
    summary.setAttribute('aria-expanded', String(!panel.hidden));
    summary.title = label;
  };
  summary.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    store('market-graph.show-summary', String(!panel.hidden));
    applySummary();
  });
  if (watchlistToggle && watchlistPanel) {
    const applyWatchlist = () => {
      const label = watchlistPanel.hidden ? 'Mostra elenco ticker' : 'Nascondi elenco ticker';
      watchlistToggle.setAttribute('aria-label', label);
      watchlistToggle.setAttribute('aria-expanded', String(!watchlistPanel.hidden));
      watchlistToggle.title = label;
    };
    watchlistToggle.addEventListener('click', () => {
      watchlistPanel.hidden = !watchlistPanel.hidden;
      applyWatchlist();
    });
    applyWatchlist();
  }
  applySummary();
  applyNames();
  applyTrafficLights();
  applyTheme();
}
