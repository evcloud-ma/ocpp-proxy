/// <reference types="vite/client" />
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { toggleTheme } from '../theme';
import { Account } from './account';
import { Forgot, Login, Register, Reset } from './auth';
import { Charger, Chargers } from './chargers';
import { type Any, api, ApiError, Button, Empty, go, Link, Loading, setZone, Toaster, usePath } from './lib';
import { forget } from './store';
import { Grids } from './grids';
import { Logs } from './logs';
import { Session, Sessions } from './sessions';
import { Tags } from './tags';
import { Tariffs } from './tariffs';

const NAV: [string, string][] = [['/app', 'Chargers'], ['/app/tags', 'Tags'], ['/app/sessions', 'Sessions'], ['/app/tariffs', 'Tariffs'], ['/app/grids', 'Grids'], ['/app/logs', 'OCPP log'], ['/app/account', 'Account']];
const Logo = () => <svg viewBox="0 0 100 100" width="28" height="28" aria-hidden="true"><circle cx="50" cy="50" r="50" fill="#03d683" /><path d="M42 19h16M44.5 20v15.2A22.5 22.5 0 1 0 67.5 71M55.5 20v15.2A22.5 22.5 0 0 1 67.5 43" fill="none" stroke="#fff" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round" /><path d="M12 57h15M66 57h22" stroke="#fff" stroke-width="6" stroke-linecap="round" /><circle cx="12.5" cy="57" r="6.5" fill="#fff" /><circle cx="87.5" cy="57" r="6.5" fill="#fff" /><path d="M52.5 41.5 39 60.5h7.8L43.5 74 56.5 55h-7.8z" fill="#fff" /></svg>;

function App() {
  const full = usePath(), [path = '/app', search = ''] = full.split('?'), clean = path.replace(/\/+$/, '') || '/app';
  const [me, setMe] = useState<Any | null | undefined>(undefined), [error, setError] = useState(''), [open, setOpen] = useState(false);
  const load = async () => { try { const u = await api('GET', '/me'); setZone(u.timezone); setMe(u); setError(''); } catch (e) { if ((e as ApiError).status === 401) setMe(null); else setError((e as Error).message); } };
  useEffect(() => { void load(); }, []);
  // Without a connection: keep trying until it is back.
  useEffect(() => { if (!error) return; const t = setInterval(load, 4000); return () => clearInterval(t); }, [error]);
  useEffect(() => { setOpen(false); }, [full]);
  const open_page = ['/app/login', '/app/register', '/app/forgot', '/app/reset'].includes(clean);
  useEffect(() => { if (me === null && !open_page) go('/app/login', true); if (me && (clean === '/app/login' || clean === '/app/register')) go('/app', true); }, [me, clean]);
  const nav = NAV.find(([h]) => h !== '/app' && clean.startsWith(h)) ?? NAV[0]!;
  useEffect(() => { document.title = `${me ? nav[1] : 'Sign in'} | OCPP Proxy`; }, [nav, me]);

  let page;
  const m = clean.match(/^\/app\/(chargers|sessions)\/(\d+)$/);
  if (clean === '/app/forgot') page = <Forgot />;
  else if (clean === '/app/reset') page = <Reset />;
  else if (error) page = <Empty title="No connection"><p>{error}</p><Button kind="primary" onClick={load}>Try again</Button></Empty>;
  else if (me === undefined) page = <Loading />;
  else if (me === null) page = clean === '/app/register' ? <Register done={load} /> : <Login done={load} />;
  else if (clean === '/app') page = <Chargers me={me} />;
  else if (m?.[1] === 'chargers') page = <Charger key={m[2]} id={Number(m[2])} me={me} />;
  else if (m) page = <Session key={m[2]} id={Number(m[2])} />;
  else if (clean === '/app/tags') page = <Tags />;
  else if (clean === '/app/sessions') page = <Sessions search={search} me={me} />;
  else if (clean === '/app/tariffs') page = <Tariffs />;
  else if (clean === '/app/grids') page = <Grids me={me} />;
  else if (clean === '/app/logs') page = <Logs search={search} />;
  else if (clean === '/app/account') page = <Account me={me} changed={load} />;
  else page = <Empty title="This page does not exist"><Link class="btn btn-primary btn-sm" href="/app">Back to chargers</Link></Empty>;

  return (
    <>
      <a class="skip" href="#main">Skip to content</a>
      <header class={`site-header${open ? ' open' : ''}`}><div class="wrap bar">
        <a class="brand" href={me ? '/app' : '/'}><Logo /><span>OCPP Proxy</span></a>
        <nav class="nav" id="nav" aria-label="Main">{me && NAV.map(([href, label]) => <Link href={href} aria-current={nav[0] === href ? 'page' : undefined}>{label}</Link>)}</nav>
        <div class="tools">
          <button class="icon-btn theme-toggle" type="button" aria-label="Switch between light and dark" onClick={toggleTheme}><svg class="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 13.5A8.5 8.5 0 1 1 10.5 3.5a6.5 6.5 0 0 0 10 10z" /></svg><svg class="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" /></svg></button>
          {me && <Button kind="plain" onClick={async () => { await api('POST', '/auth/logout'); forget(); setMe(null); go('/app/login'); }}>Sign out</Button>}
          {me && <button class="icon-btn menu-btn" type="button" aria-label="Menu" aria-expanded={open} aria-controls="nav" onClick={() => setOpen(!open)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg></button>}
        </div></div></header>
      <main id="main"><div class="wrap">{page}</div></main>
      <footer class="site-footer"><div class="wrap muted">An experiment by <a class="link" href="https://evcloud.ma">evcloud.ma</a></div></footer>
      <Toaster />
    </>
  );
}
render(<App />, document.getElementById('app')!);
if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => { /* the app works without it */ });
