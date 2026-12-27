import { esc, rich } from './markup';
import { type Any, eur, kwh, REVIEW, route, span, tagName, when, zone } from './lib';

function groups(rows: Any[]) {
  const map = new Map<string, Any>();
  for (const s of rows) {
    const key = `${tagName(s)}\u0000${s.charger_name}`;
    const g = map.get(key) ?? { tag: tagName(s), charger: s.charger_name, n: 0, wh: 0, cost: null as number | null };
    g.n++; g.wh += s.energy_wh ?? 0; if (s.cost_total != null) g.cost = (g.cost ?? 0) + s.cost_total;
    map.set(key, g);
  }
  return [...map.values()].sort((a, b) => a.tag.localeCompare(b.tag) || a.charger.localeCompare(b.charger));
}

export function downloadCsv(rows: Any[], name: string) {
  // A leading = + - or @ would run as a formula in a spreadsheet.
  const cell = (v: unknown) => { let s = v == null ? '' : String(v); if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
  const stamp = (d: string | null) => (d ? new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' }).format(new Date(d)) : '');
  const part = (s: Any, t: string) => { const l = (s.cost?.lines ?? []).filter((x: Any) => x.type === t); return l.length ? l.reduce((a: number, x: Any) => a + x.amount, 0).toFixed(2) : ''; };
  const head = ['Session', 'Start', 'End', 'Time zone', 'Duration (min)', 'Charger', 'Charger ID', 'Connector', 'Tag', 'Handled by', 'Energy (kWh)', 'Meter start (Wh)', 'Meter end (Wh)', 'Session fee', 'Energy price', 'Charging time price', 'Idle price', 'Total excl. VAT', 'VAT', 'Total incl. VAT', 'Currency', 'Stop reason', 'To review', 'Minimum or maximum price'];
  const lines = rows.map((s) => [s.id, stamp(s.started_at), stamp(s.stopped_at), zone, s.stopped_at ? Math.round((Date.parse(s.stopped_at) - Date.parse(s.started_at)) / 60000) : '', s.charger_name, s.charger_identity, s.connector_id, tagName(s), route(s.route),
    ((s.energy_wh ?? 0) / 1000).toFixed(3), s.meter_start, s.meter_stop, part(s, 'FLAT'), part(s, 'ENERGY'), part(s, 'TIME'), part(s, 'PARKING_TIME'), s.cost ? s.cost.excl_vat.toFixed(2) : '', s.cost ? s.cost.vat.toFixed(2) : '', s.cost ? s.cost.incl_vat.toFixed(2) : '', s.cost ? s.cost.currency : '', s.stop_reason, s.review.map((r: string) => REVIEW[r] ?? r).join(' '), part(s, 'MINIMUM') || part(s, 'MAXIMUM')]);
  const url = URL.createObjectURL(new Blob(['\ufeff' + [head, ...lines].map((l) => l.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a'); a.href = url; a.download = `${name}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function reportHtml(rows: Any[], o: { period: string; filters: string[]; username: string; header: string; notes: string; name: string }) {
  const priced = rows.some((s) => s.cost_total != null), wh = rows.reduce((a, s) => a + (s.energy_wh ?? 0), 0), cost = rows.reduce((a, s) => a + (s.cost_total ?? 0), 0);
  const money = (v: number | null, tag = 'td') => (priced ? `<${tag} class="n">${v == null ? '–' : esc(eur(v))}</${tag}>` : '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(o.name)}</title><style>
@font-face{font-family:"IBM Plex Sans";font-weight:300 700;src:url("/fonts/ibm-plex-sans.woff2") format("woff2")}
@page{size:A4;margin:14mm 12mm 16mm;@bottom-right{content:counter(page) " / " counter(pages);font:9px "IBM Plex Sans",sans-serif;color:#52615c}}
*{box-sizing:border-box}body{margin:0;color:#0d1f1a;font:10.5px/1.45 "IBM Plex Sans",Arial,sans-serif;-webkit-print-color-adjust:exact;print-color-adjust:exact}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:32px;border-bottom:3px solid #03d683;padding-bottom:10px}h1{font-size:22px;margin:0;letter-spacing:-.02em}h2{font-size:13px;margin:22px 0 6px;break-after:avoid}
p{margin:0}.m{color:#52615c}.sum{display:flex;gap:36px;margin-top:14px}.sum b{display:block;font-size:19px;line-height:1.3}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:5px 8px 5px 0;border-bottom:1px solid #d9ddd5;vertical-align:top}thead{display:table-header-group}
thead th{font-weight:500;color:#52615c;border-bottom-color:#0d1f1a}tr{break-inside:avoid}.n{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}tr.t td{font-weight:700;border-top:1px solid #0d1f1a;border-bottom:0}small{display:block;color:#52615c;font-size:9px}
.rich{overflow-wrap:anywhere;white-space:pre-wrap}.rich h3{font-size:13px;margin:0;break-after:avoid}.rich ul{margin:0;padding-left:16px}.rich a{color:inherit}.who{flex:0 1 auto;max-width:55%}.notes{margin-top:22px}
</style></head><body><header><div><h1>Charging sessions</h1><p class="m">${esc(o.period)}</p><p class="m">Created ${esc(when(new Date().toISOString()))}</p></div><div class="rich who">${o.header.trim() ? rich(o.header) : esc(o.username)}</div></header>
${o.filters.length ? `<p class="m" style="margin-top:8px">${o.filters.map(esc).join(' · ')}</p>` : ''}
<div class="sum"><div><b>${rows.length}</b>sessions</div><div><b>${esc(kwh(wh))} kWh</b>energy</div>${priced ? `<div><b>${esc(eur(cost))}</b>total incl. VAT</div>` : ''}</div>
<h2>By tag and charger</h2><table><thead><tr><th>Tag</th><th>Charger</th><th class="n">Sessions</th><th class="n">kWh</th>${priced ? '<th class="n">Amount</th>' : ''}</tr></thead><tbody>
${groups(rows).map((g) => `<tr><td>${esc(g.tag)}</td><td>${esc(g.charger)}</td><td class="n">${g.n}</td><td class="n">${esc(kwh(g.wh))}</td>${money(g.cost)}</tr>`).join('')}
<tr class="t"><td colspan="2">Total</td><td class="n">${rows.length}</td><td class="n">${esc(kwh(wh))}</td>${money(priced ? cost : null)}</tr></tbody></table>
${o.notes.trim() ? `<div class="rich notes">${rich(o.notes)}</div>` : ''}
<h2>Sessions</h2><table><thead><tr><th>Start</th><th>Duration</th><th>Charger</th><th>Tag</th><th>Handled by</th><th class="n">kWh</th>${priced ? '<th class="n">Amount</th>' : ''}</tr></thead><tbody>
${rows.map((s) => `<tr><td>${esc(when(s.started_at))}</td><td>${esc(s.active ? 'Running' : span(s.started_at, s.stopped_at))}</td><td>${esc(s.charger_name)}<small>Connector ${esc(s.connector_id)}</small></td><td>${esc(tagName(s))}</td><td>${route(s.route)}${s.review.length ? '<small>To review</small>' : ''}</td><td class="n">${esc(kwh(s.energy_wh))}</td>${money(s.cost_total)}</tr>`).join('')}
</tbody></table><p class="m" style="margin-top:12px">Times are in ${esc(zone)}.${priced ? ' Amounts are in euros, including VAT.' : ''}</p></body></html>`;
}
export function printReport(html: string) {
  document.getElementById('report')?.remove();
  const f = document.createElement('iframe');
  f.id = 'report'; f.title = 'Report'; f.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
  f.onload = async () => { const w = f.contentWindow!; await w.document.fonts.ready; const t = document.title; document.title = w.document.title; w.focus(); w.print(); document.title = t; };
  f.srcdoc = html;
  document.body.append(f);
}
