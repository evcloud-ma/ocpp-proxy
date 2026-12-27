export function toggleTheme() {
  const root = document.documentElement, next = root.dataset.theme === 'dark' ? 'light' : 'dark';
  root.dataset.theme = next;
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name=theme-color]')) m.content = next === 'dark' ? '#071a15' : '#f3f5f1';
  try { localStorage.setItem('theme', next); } catch { /* private mode */ }
}
