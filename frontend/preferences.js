/** Persist display-only preferences; storage failures never block the chart. */
export function setupPreferences(chart) {
  const root = document.documentElement;
  const button = document.getElementById('theme-toggle');
  const names = document.getElementById('show-ticker-names');
  const store = (key, value) => { try { localStorage.setItem(key, value); } catch {} };
  try { names.checked = localStorage.getItem('market-graph.show-names') !== 'false'; } catch {}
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
  applyNames();
  applyTheme();
}
