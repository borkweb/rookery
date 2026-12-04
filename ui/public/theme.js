// Apply a saved theme before the first paint, so a saved choice does not flash the other theme. The theme is the only thing
// the web UI keeps in localStorage; the access token stays in memory.
try {
  const t = localStorage.getItem('waystone.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch { /* storage is off */ }
