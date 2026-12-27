export interface Reading { ts: Date | null; wh: number | null; power: number | null; soc: number | null; offered: number | null; currents: Phases; powers: Phases; volts: Phases }
/** Values for L1, L2 and L3. A value that belongs to no phase counts as L1. */
export type Phases = (number | null)[] | null;

const PHASES = ['L1', 'L2', 'L3', 'L1-N', 'L2-N', 'L3-N'];

/** Reads the energy register, power and state of charge from an OCPP 1.6 meterValue array. */
export function readMeterValues(meterValue: unknown): Reading[] {
  if (!Array.isArray(meterValue)) return [];
  return meterValue.filter((mv) => mv && Array.isArray(mv.sampledValue)).map((mv) => {
    const pick = (measurand: string, scale: (unit: string | undefined) => number) => {
      let total: number | null = null, phases: number | null = null;
      for (const s of mv.sampledValue) {
        if (!s || (s.measurand ?? 'Energy.Active.Import.Register') !== measurand || s.format === 'SignedData') continue;
        const v = Number.parseFloat(String(s.value));
        if (!Number.isFinite(v)) continue;
        if (!s.phase) total = v * scale(s.unit);
        else if (PHASES.includes(s.phase)) phases = (phases ?? 0) + v * scale(s.unit);
      }
      return total ?? phases;
    };
    const phases = (measurand: string, alone = true): Phases => {
      const read = (phase: string) => {
        const s = mv.sampledValue.find((x: any) => x?.measurand === measurand && x.format !== 'SignedData' && String(x.phase ?? '').replace(/-N$/, '') === phase), v = Number.parseFloat(String(s?.value));
        return Number.isFinite(v) ? v * (s.unit === 'kW' ? 1000 : 1) : null;
      };
      const all = ['L1', 'L2', 'L3'].map(read);
      if (all.some((v) => v != null)) return all;
      const one = alone ? read('') : null;
      return one == null ? null : [one, null, null];
    };
    // Offered current is a limit per phase, so phases are not added up.
    const offered = mv.sampledValue.filter((x: any) => x?.measurand === 'Current.Offered').map((x: any) => Number.parseFloat(String(x.value))).filter(Number.isFinite);
    return {
      ts: parseTime(mv.timestamp),
      wh: pick('Energy.Active.Import.Register', (u) => (u === 'kWh' ? 1000 : 1)),
      power: pick('Power.Active.Import', (u) => (u === 'kW' ? 1000 : 1)),
      soc: pick('SoC', () => 1),
      offered: offered.length ? Math.max(...offered) : null,
      currents: phases('Current.Import'), powers: phases('Power.Active.Import', false), volts: phases('Voltage'),
    };
  });
}

/** Returns null for a missing or implausible timestamp: chargers often start with a wrong clock. */
export function parseTime(value: unknown, now = Date.now()): Date | null {
  if (typeof value !== 'string' || value.length > 40) return null; // a longer text is no date, and slow to test
  const t = Date.parse(/^[^T]*T.*(Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value + 'Z');
  if (Number.isNaN(t) || t < Date.UTC(2020, 0) || t > now + 600_000) return null;
  return new Date(t);
}
