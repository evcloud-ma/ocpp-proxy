import { toggleTheme } from './theme';
document.getElementById('theme-toggle')?.addEventListener('click', toggleTheme);
const header = document.querySelector('.site-header'), menu = document.getElementById('menu-btn');
const set = (open: boolean) => { header?.classList.toggle('open', open); menu?.setAttribute('aria-expanded', String(open)); };
menu?.addEventListener('click', () => set(!header?.classList.contains('open')));
document.getElementById('nav')?.addEventListener('click', () => set(false));
export {};
