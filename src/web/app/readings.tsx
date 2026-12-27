import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { clamp, type Dot, extent, nearest, thin, ticks, timeTicks, type View, zoom } from './graph';
import { type Any, kwh, Loading, when, zone } from './lib';
import { type Phases, type Sample, useReadings } from './store';

const HEIGHT = 190, TOP = 10, BOTTOM = 26;
const clock = (t: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, ...o }).format(t);
const offsetAt = (t: number) => { const p: Any = {}; for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(t)) p[x.type] = x.value; return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(t / 60_000) * 60_000; };
const timeLabel = (t: number) => { const s = clock(t, { hour: '2-digit', minute: '2-digit' }); return s === '00:00' ? clock(t, { day: 'numeric', month: 'short' }) : s; };

interface Shared { full: View; view: View; zoomed: boolean; move: (fn: (v: View, full: View) => View | null) => void; at: number | null; point: (t: number | null) => void }
interface Line { name: string; dots: Dot[]; look: string }
interface Series { id: string; name: string; note: string; lines: Line[]; unit: string; decimals: number; zero?: boolean; range?: [number, number] }

function Graph({ name, note, lines, unit, decimals, zero, range, full, view, zoomed, move, at, point }: Series & Shared) {
  const box = useRef<HTMLDivElement>(null), fingers = useRef(new Map<number, { x: number; y: number }>()), id = useId();
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => { const el = box.current!, o = new ResizeObserver(() => setWidth(el.clientWidth)); setWidth(el.clientWidth); o.observe(el); return () => o.disconnect(); }, []);

  const dots = lines[0]!.dots, drawn = useMemo(() => lines.map((l) => thin(l.dots, view, Math.max(100, Math.ceil(width / 2)))), [lines, view[0], view[1], width]);
  const spans = drawn.map((d) => extent(d, view)).filter((x) => x !== null), seen = spans.length ? [Math.min(...spans.map((x) => x[0])), Math.max(...spans.map((x) => x[1]))] as const : [0, 1] as const, ys = ticks(...(range ?? [zero ? 0 : seen[0], seen[1]] as [number, number]));
  const lo = ys[0]!, hi = ys.at(-1)!, places = Math.max(0, ...ys.map((v) => (String(v).split('.')[1] ?? '').length));
  const labels = ys.map((v) => v.toLocaleString('en-GB', { minimumFractionDigits: places, maximumFractionDigits: places }));
  const left = Math.max(...labels.map((l) => l.length)) * 7.5 + 10, right = 12, plot = Math.max(1, width - left - right), floor = HEIGHT - BOTTOM;
  const x = (t: number) => left + ((t - view[0]) / (view[1] - view[0])) * plot, y = (v: number) => floor - ((v - lo) / (hi - lo)) * (floor - TOP);
  // An offer holds until the next one, so it is drawn in steps.
  const paths = drawn.map((list, n) => list.map((d, i) => `${i ? 'L' : 'M'}${x(d.t).toFixed(1)} ${i && lines[n]!.look === 'offer' ? `${y(list[i - 1]!.v).toFixed(1)}L${x(d.t).toFixed(1)} ` : ''}${y(d.v).toFixed(1)}`).join(''));
  const near = at === null ? null : nearest(dots, at), hit = near === null ? null : dots[near]!, shown = hit && hit.t >= view[0] && hit.t <= view[1] ? hit : null;
  const read = shown ? lines.map((l) => ({ ...l, dot: l.dots[nearest(l.dots, shown.t)]! })).filter((l) => l.dot && Math.abs(l.dot.t - shown.t) <= 60_000) : [];
  const text = (v: number) => `${v.toLocaleString('en-GB', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })} ${unit}`;

  const local = (e: MouseEvent) => e.clientX - box.current!.getBoundingClientRect().left;
  const timeAt = (px: number, v: View = view) => v[0] + (Math.min(Math.max(px - left, 0), plot) / plot) * (v[1] - v[0]);
  const drag = (e: PointerEvent) => {
    const px = local(e), all = fingers.current, was = all.get(e.pointerId);
    if (was) {
      const other = [...all].find(([k]) => k !== e.pointerId)?.[1], now = { x: px, y: e.clientY };
      if (other) {
        const d = (p: typeof now) => Math.max(20, Math.hypot(p.x - other.x, p.y - other.y));
        move((v, f) => { const mid = (was.x + other.x) / 2, shift = (((was.x - px) / 2) / plot) * (v[1] - v[0]), next = zoom(v, f, d(was) / d(now), timeAt(mid, v)); return next && clamp([next[0] + shift, next[1] + shift], f); });
      } else move((v, f) => { const shift = ((was.x - px) / plot) * (v[1] - v[0]); return clamp([v[0] + shift, v[1] + shift], f); });
      all.set(e.pointerId, now);
      if (other) return point(null);
    }
    point(timeAt(px));
  };
  const lift = (e: PointerEvent) => { fingers.current.delete(e.pointerId); };
  const wheel = (e: WheelEvent) => {
    const scale = e.deltaMode ? 16 : 1, dx = e.deltaX * scale, dy = e.deltaY * scale, sideways = Math.abs(dx) > Math.abs(dy);
    if (!zoomed && (sideways || dy > 0)) return; // nothing to zoom out of: let the page scroll
    e.preventDefault();
    if (sideways) return move((v, f) => { const shift = (dx / plot) * (v[1] - v[0]); return clamp([v[0] + shift, v[1] + shift], f); });
    const px = local(e), factor = Math.exp(Math.min(Math.max(dy * (e.ctrlKey ? 0.01 : 0.002), -0.5), 0.5));
    move((v, f) => zoom(v, f, factor, timeAt(px, v)));
  };
  const key = (e: KeyboardEvent) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (step) {
      const first = dots.findIndex((d) => d.t >= view[0]), next = near === null ? Math.max(0, step > 0 ? first : dots.findLastIndex((d) => d.t <= view[1])) : Math.min(Math.max(near + step, 0), dots.length - 1), t = dots[next]!.t;
      point(t); move((v, f) => { const shift = t < v[0] ? t - v[0] : t > v[1] ? t - v[1] : 0; return clamp([v[0] + shift, v[1] + shift], f); });
    } else if (e.key === '+' || e.key === '=' || e.key === '-') move((v, f) => zoom(v, f, e.key === '-' ? 2 : 0.5, at !== null && at >= v[0] && at <= v[1] ? at : (v[0] + v[1]) / 2));
    else if (e.key === '0') move(() => null);
    else if (e.key === 'Escape') point(null);
    else return;
    e.preventDefault();
  };
  const shapes: JSX.Element | null = width > 0 ? <>
    <defs><clipPath id={id}><rect x={left} y={0} width={plot} height={floor + 1} /></clipPath></defs>
    {ys.map((v, i) => <g key={v}><line class="grid-line" x1={left} x2={left + plot} y1={y(v)} y2={y(v)} /><text x={left - 8} y={y(v)} dy=".32em" text-anchor="end">{labels[i]}</text></g>)}
    {timeTicks(view, Math.max(2, Math.floor(plot / 70)), offsetAt(view[0])).map((t) => { const px = x(t); return <text key={t} x={Math.min(Math.max(px, left + 16), left + plot - 8)} y={HEIGHT - 6} text-anchor="middle">{timeLabel(t)}</text>; })}
    <g clip-path={`url(#${id})`}>
      {lo === 0 && lines.length === 1 && drawn[0]!.length > 1 && <path class="area" d={`${paths[0]}L${x(drawn[0]!.at(-1)!.t).toFixed(1)} ${floor}L${x(drawn[0]![0]!.t).toFixed(1)} ${floor}Z`} />}
      {paths.map((d, i) => <path key={lines[i]!.name} class={`line ${lines[i]!.look}`} d={d} />)}
      {dots.length === 1 && lines.map((l) => <circle class={`dot ${l.look}`} cx={x(l.dots[0]!.t)} cy={y(l.dots[0]!.v)} r="4" />)}
    </g>
    {shown && <><line class="cross" x1={x(shown.t)} x2={x(shown.t)} y1={TOP} y2={floor} />{read.map((l) => <circle class={`dot ${l.look}`} cx={x(l.dot.t)} cy={y(l.dot.v)} r="5" />)}</>}
  </> : null;
  return (
    <figure class="graph">
      <figcaption><strong>{name}</strong><span class="muted">{note}</span>{lines.length > 1 && <span class="legend">{lines.map((l) => <span key={l.name}><i class={l.look} />{l.name}</span>)}</span>}</figcaption>
      <div ref={box} class="plot">
        <svg width={width} height={HEIGHT} class={zoomed ? 'zoomed' : ''} tabIndex={0} role="img" aria-label={`Graph of ${name.toLowerCase()}, ${note}. Use the arrow keys to read values, plus and minus to zoom, 0 to see everything.`}
          onPointerDown={(e) => { if (e.button) return; fingers.current.set(e.pointerId, { x: local(e), y: e.clientY }); e.currentTarget.setPointerCapture(e.pointerId); point(timeAt(local(e))); }}
          onPointerMove={drag} onPointerUp={lift} onPointerCancel={lift} onPointerLeave={(e) => { if (e.pointerType === 'mouse') point(null); }}
          onWheel={wheel} onDblClick={() => move(() => null)} onKeyDown={key} onBlur={() => point(null)}>{shapes}</svg>
        {shown && <div class="tip" role="status" style={x(shown.t) > width / 2 ? { right: `${width - x(shown.t) + 10}px` } : { left: `${x(shown.t) + 10}px` }}>{read.map((l) => <strong>{lines.length > 1 && <i class={l.look} />}{text(l.dot.v)}{lines.length > 1 && <em>{l.name}</em>}</strong>)}<span>{clock(shown.t, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span></div>}
      </div>
    </figure>
  );
}

const Switch = ({ label, options, value, onPick }: { label: string; options: [string, string][]; value: string; onPick: (v: any) => void }) => <div class="seg" role="group" aria-label={label}>{options.map(([v, text]) => <button key={v} type="button" class="btn btn-secondary btn-sm" aria-pressed={v === value} onClick={() => onPick(v)}>{text}</button>)}</div>;

const amount = (v: number, d: number) => v.toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
const PHASE = ['L1', 'L2', 'L3'];
/** The voltage per phase: as reported, or else worked out from power and current when enough current flows. */
const voltage = (x: Sample, reported: boolean) => (reported ? x[9] : x[8]?.map((w, i) => { const a = x[7]?.[i]; return w != null && a != null && a >= 1 ? w / a : null; }) ?? null);

/** Everything these readings can show. */
function seriesOf(s: Any, rows: Sample[], relative: boolean): Series[] {
  const start = Date.parse(s.started_at), stop = !s.active && s.stopped_at ? Date.parse(s.stopped_at) : null, base = relative ? s.meter_start : 0, list: Series[] = [];
  const of = (value: (x: Sample) => number | null | undefined): Dot[] => { const out: Dot[] = []; for (const x of rows) { const v = value(x); if (v != null) out.push({ t: x[1], v }); } return out; };
  const perPhase = (value: (x: Sample) => Phases): Line[] => {
    const all = PHASE.map((name, i) => ({ name, look: `p${i + 1}`, dots: of((x) => value(x)?.[i]) })).filter((l) => l.dots.length), used = all.filter((l) => l.dots.some((d) => d.v > 0.05));
    return used.length ? used : all.slice(0, 1); // a phase that never carried anything is not worth a line
  };
  const meter = of((x) => (x[2] == null || x[10] ? null : (x[2] - base) / 1000)).filter((d) => d.t >= start), power = of((x) => (x[3] == null ? null : x[3] / 1000)), soc = of((x) => x[4]);
  meter.unshift({ t: start, v: (s.meter_start - base) / 1000 });
  if (stop && s.meter_stop != null && stop >= meter.at(-1)!.t) meter.push({ t: stop, v: (s.meter_stop - base) / 1000 });
  if (meter.length > 1) list.push({ id: 'energy', name: relative ? 'Energy this session' : 'Meter reading', note: `${kwh((s.meter_stop ?? s.last_wh ?? s.meter_start) - base)} kWh`, lines: [{ name: 'Energy', look: '', dots: meter }], unit: 'kWh', decimals: 2 });
  const highest = (d: Dot[]) => d.reduce((m, x) => Math.max(m, x.v), 0);
  if (power.length) list.push({ id: 'power', name: 'Power', note: `highest ${amount(highest(power), 1)} kW`, lines: [{ name: 'Power', look: '', dots: power }], unit: 'kW', decimals: 2, zero: true });
  const amps = perPhase((x) => x[7]), offer = of((x) => x[6]);
  if (amps.length || offer.length) list.push({ id: 'current', name: 'Current', note: amps.length ? `highest ${amount(Math.max(...amps.map((l) => highest(l.dots))), 1)} A` : 'offered by the charger', lines: [...amps, ...(offer.length ? [{ name: 'Offered', look: 'offer', dots: offer }] : [])], unit: 'A', decimals: 1, zero: true });
  const reported = rows.some((x) => x[9]), volts = perPhase((x) => voltage(x, reported));
  if (volts.length) list.push({ id: 'voltage', name: 'Voltage', note: reported ? 'reported by the charger' : 'worked out from power and current', lines: volts, unit: 'V', decimals: 0 });
  if (soc.length) list.push({ id: 'battery', name: 'Battery', note: `${s.soc ?? soc.at(-1)!.v}%`, lines: [{ name: 'Battery', look: '', dots: soc }], unit: '%', decimals: 0, range: [0, 100] });
  return list;
}

function Graphs({ s, rows, series }: { s: Any; rows: Sample[]; series: Series[] }) {
  const [view, setView] = useState<View | null>(null), latest = useRef<View | null>(null), [at, point] = useState<number | null>(null), root = useRef<HTMLDivElement>(null);
  // On a touch screen a value stays until the next tap elsewhere.
  useEffect(() => { const f = (e: Event) => { if (!root.current?.contains(e.target as Node)) point(null); }; addEventListener('pointerdown', f); return () => removeEventListener('pointerdown', f); }, []);
  const start = Date.parse(s.started_at), stop = !s.active && s.stopped_at ? Date.parse(s.stopped_at) : null;
  const full = useMemo((): View => { const a = Math.min(start, rows[0]?.[1] ?? start), b = Math.max(start, rows.at(-1)?.[1] ?? start, stop ?? 0); return b > a ? [a, b] : [a - 30_000, a + 30_000]; }, [start, stop, rows]);
  const move: Shared['move'] = (fn) => { latest.current = fn(latest.current ?? full, full); setView(latest.current); };
  const now = view ?? full, step = (f: number) => move((v, all) => zoom(v, all, f, (v[0] + v[1]) / 2));
  return (
    <div ref={root}>
      {!series.length ? <p class="muted graphs-none">Nothing is selected.</p> : <>
        <div class="graphs">{series.map((x) => <Graph key={x.id} {...x} full={full} view={now} zoomed={view !== null} move={move} at={at} point={point} />)}</div>
        <div class="row"><button type="button" class="btn btn-secondary btn-sm" onClick={() => step(0.5)}>Zoom in</button><button type="button" class="btn btn-secondary btn-sm" disabled={!view} onClick={() => step(2)}>Zoom out</button><button type="button" class="btn btn-secondary btn-sm" disabled={!view} onClick={() => move(() => null)}>Show all</button>
          <span class="hint">Scroll or pinch to zoom, drag to move.</span></div></>}
    </div>
  );
}

/** Every reading in a list. Only the rows on screen exist, so its length does not matter. */
export function List({ s, rows: all, relative, show, pick }: { s: Any; rows: Sample[]; relative: boolean; show: (id: string) => boolean; pick?: { out: Set<number>; toggle: (n: number) => void } }) {
  const reported = useMemo(() => all.some((x) => x[9]), [all]), phases = (v: Phases, d: number) => (v ? v.filter((a) => a != null).map((a) => amount(a!, d)).join(' / ') : '');
  const columns = ([
    ['energy', relative ? 'Energy' : 'Meter', (x) => (x[2] != null ? `${relative ? x[2] - s.meter_start : x[2]} Wh` : '')],
    ['power', 'Power', (x) => (x[3] != null ? `${kwh(x[3], 1)} kW` : '')],
    ['current', 'Current L1 / L2 / L3', (x) => (x[7] ? `${phases(x[7], 1)} A` : '')], ['current', 'Offered', (x) => (x[6] != null ? `${amount(x[6], 1)} A` : '')],
    ['voltage', reported ? 'Voltage' : 'Voltage (worked out)', (x) => { const t = phases(voltage(x, reported), 0); return t && `${t} V`; }],
    ['battery', 'Battery', (x) => (x[4] != null ? `${x[4]}%` : '')],
  ] as [string, string, (x: Sample) => string][]).filter(([id]) => show(id));
  const box = useRef<HTMLDivElement>(null), [row, setRow] = useState(41), [seen, setSeen] = useState<[number, number]>([0, 12]);
  const count = all.length, from = Math.max(0, Math.min(seen[0], count - 1) - 10), to = Math.min(count, seen[1] + 10);
  const look = () => { const el = box.current; if (!el) return; const a = Math.floor(el.scrollTop / row), b = Math.ceil((el.scrollTop + el.clientHeight) / row); setSeen((o) => (o[0] === a && o[1] === b ? o : [a, b])); };
  useLayoutEffect(() => { const h = box.current?.querySelector('tbody tr.reading')?.getBoundingClientRect().height; if (h && Math.abs(h - row) > 0.5) setRow(h); });
  useLayoutEffect(look, [row, count]);
  const space = (n: number) => n > 0 && <tr aria-hidden="true" class="space"><td colSpan={columns.length + 3} style={{ height: `${n * row}px` }} /></tr>;
  return (
    <div ref={box} class="table-wrap readings" tabIndex={0} role="region" aria-label="All readings" onScroll={look}><table aria-rowcount={count + 1}><thead><tr>{pick && <th>Counts</th>}<th>Time</th>{columns.map(([, name]) => <th key={name} class="end">{name}</th>)}<th class="end">Status</th></tr></thead><tbody>
      {space(from)}
      {all.slice(from, to).map((x, i) => <tr key={x[0]} class="reading" aria-rowindex={from + i + 2}>{pick && <td><input type="checkbox" checked={!pick.out.has(x[0])} onChange={() => pick.toggle(x[0])} aria-label={`Use the reading of ${when(new Date(x[1]).toISOString(), true)}`} /></td>}<td>{when(new Date(x[1]).toISOString(), true)}</td>{columns.map(([, name, cell]) => <td key={name} class="end num">{cell(x)}</td>)}<td class="end">{x[5] ?? ''}{x[10] ? <span class="chip warn">{x[10] === 1 ? 'Looks wrong' : 'Left out'}</span> : null}</td></tr>)}
      {space(count - to)}
    </tbody></table></div>
  );
}

// Which graphs to show is a matter of taste, so this browser remembers it.
const CHOICE = 'readings-hidden';
const hiddenAtFirst = (): string[] => { try { const v = JSON.parse(localStorage.getItem(CHOICE) ?? 'null'); return Array.isArray(v) ? v : ['voltage']; } catch { return ['voltage']; } };
const SHORT: Record<string, string> = { energy: 'Energy', power: 'Power', current: 'Current', voltage: 'Voltage', battery: 'Battery' };

/** The readings of a session: graphs first, the plain list one click away. */
export function Readings({ s, title }: { s: Any; title: ComponentChildren }) {
  const [as, setAs] = useState('graph'), [from, setFrom] = useState('session'), relative = from === 'session', store = useReadings(s), [hidden, setHidden] = useState(hiddenAtFirst);
  const series = useMemo(() => seriesOf(s, store.rows, relative), [store.rows, relative, s.id, s.active, s.started_at, s.stopped_at, s.meter_start, s.meter_stop, s.last_wh, s.soc]);
  const show = (id: string) => !hidden.includes(id) && series.some((x) => x.id === id), shown = useMemo(() => series.filter((x) => !hidden.includes(x.id)), [series, hidden]);
  const toggle = (id: string) => { const next = hidden.includes(id) ? hidden.filter((x) => x !== id) : [...hidden, id]; setHidden(next); try { localStorage.setItem(CHOICE, JSON.stringify(next)); } catch { /* private window */ } };
  if (!s.sample_count && !store.rows.length) return null;
  return (
    <div>
      <div class="head readings-head"><div class="row">{title}<Switch label="Show readings as" value={as} onPick={setAs} options={[['graph', 'Graph'], ['table', 'Table']]} /></div>
        <Switch label="Meter values" value={from} onPick={setFrom} options={[['session', 'This session'], ['meter', 'Meter total']]} /></div>
      {series.length > 1 && <div class="seg picks" role="group" aria-label="What to show">{series.map((x) => <button key={x.id} type="button" class="btn btn-secondary btn-sm" aria-pressed={show(x.id)} onClick={() => toggle(x.id)}>{SHORT[x.id]}</button>)}</div>}
      {!store.loaded ? <div class="graphs-wait"><Loading error={store.error} /></div> : as === 'graph' ? <Graphs s={s} rows={store.rows} series={shown} /> : <List s={s} rows={store.rows} relative={relative} show={show} />}
      <p class="note">{relative ? 'Energy counts from zero at the start of this session.' : 'Energy is the number on the charger’s own meter.'} Times are in {zone}.</p>
    </div>
  );
}
