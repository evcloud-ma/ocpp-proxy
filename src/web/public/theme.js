// Runs in <head> before first paint so the stored or system theme applies without a flash.
(function () {
// The installed app has no use for the public homepage.
var installed = navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
if (installed && (location.pathname === '/' || location.pathname === '/index.html')) { location.replace('/app'); return; }
var t = null;
try { t = localStorage.getItem('theme'); } catch (e) {}
if (t !== 'dark' && t !== 'light') {
t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
document.documentElement.setAttribute('data-theme', t);
document.querySelectorAll('meta[name=theme-color]').forEach(function (m) { m.content = t === 'dark' ? '#071a15' : '#f3f5f1'; });
})();
