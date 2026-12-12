// Four-factor adjustment from cbb.json. NOTE: bets.js has the same calculation.
import { teamKey } from "./record.js";

export function adjust(data, home, away, neutral) {
  const find = name => Object.entries(data.teams).find(([k]) => teamKey(k) === teamKey(name))?.[1];
  const h = find(home), a = find(away);
  if (!h || !a) return null;
  const site = neutral ? 0 : 1;
  const exp = (off, def, j, s) => off.off[j] + def.def[j] + data.const[j] + data.home[j] * s;
  const i = m => data.metrics.indexOf(m);
  const pace = (exp(h, a, i("poss"), 0) + exp(a, h, i("poss"), 0)) / 2;
  const he = exp(h, a, i("eff"), 0), ae = exp(a, h, i("eff"), 0);
  const f = { site, pace, eff_d: (he - ae) * pace / 100, eff_s: (he + ae) * pace / 100 };
  for (const m of ["efg", "to", "orb", "ftr", "r3"]) {
    const x = exp(h, a, i(m), site), y = exp(a, h, i(m), -site);
    f[m + "_d"] = x - y; f[m + "_s"] = x + y;
  }
  const sum = part => Math.max(-4, Math.min(4, part.const + Object.entries(part.weights).reduce((n, [k, w]) => n + w * f[k], 0)));
  return { margin: sum(data.margin), total: sum(data.total) };
}
