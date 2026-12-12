// Records projections, lines and final scores in D1 so accuracy can be measured.
// NOTE: project() and teamKey() mirror index.html. Change both when the model changes.
import { adjust } from "./four.js";

const MODEL = "v1";
const HCA = 2.5;

const ALIASES = {
  "uconn":"connecticut","ole miss":"mississippi","umass":"massachusetts","app st":"appalachian st",
  "miami":"miami fl","uic":"illinois chicago","ualbany":"albany","sam houston":"sam houston st",
  "mcneese":"mcneese st","nicholls":"nicholls st","grambling":"grambling st","ul monroe":"louisiana monroe",
  "se louisiana":"southeastern louisiana","ut martin":"tennessee martin","long island university":"liu",
  "american university":"american","pitt":"pittsburgh"
};

export function teamKey(s) {
  const k = String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[.'’]/g, "").replace(/[^a-z0-9]+/g, " ").trim()
    .replace(/ state\b/g, " st").replace(/^saint /, "st ");
  return ALIASES[k] || k;
}

// YYYY-MM-DD in US Eastern time
export const easternDate = (d = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d);

export function project(a, h, avg, neutral) {
  const poss = a.tempo + h.tempo - avg.tempo;
  const hca = neutral ? 0 : HCA;
  const hp = (h.adjoe + a.adjde - avg.oe) * poss / 100 + hca / 2;
  const ap = (a.adjoe + h.adjde - avg.oe) * poss / 100 - hca / 2;
  return { margin: hp - ap, total: hp + ap };
}

function leagueAvg(teams) {
  if (teams.length < 300) return { oe: 107, tempo: 68 };
  const mean = f => teams.reduce((n, t) => n + t[f], 0) / teams.length;
  return { oe: mean("adjoe"), tempo: mean("tempo") };
}

const median = a => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const nameOf = t => typeof t === "string" ? t : t?.name || t?.team_name || "";
const matches = (name, loc, full) => !!name && (teamKey(name) === teamKey(loc) || teamKey(name) === teamKey(full));

// Median main line across the three books for one game
export function marketFor(game, events) {
  for (const ev of events) {
    const teams = ev.teams || ev.teams_normalized || [];
    const home = nameOf(teams.find?.(t => t.is_home)) || nameOf(ev.home_team);
    const away = nameOf(teams.find?.(t => t.is_away)) || nameOf(ev.away_team);
    if (!matches(home, game.home, game.homeFull) || !matches(away, game.away, game.awayFull)) continue;

    const spreads = [], totals = [];
    for (const market of ev.markets || []) {
      const id = String(market.market_id ?? market.id);
      for (const p of market.participants || []) {
        const isHome = teamKey(p.name) === teamKey(home) || teamKey(p.name).startsWith(teamKey(home) + " ");
        const isOver = /^over$/i.test(p.name || "");
        if (!(id === "2" && isHome) && !(id === "3" && isOver)) continue;
        for (const line of p.lines || []) {
          const value = Number.parseFloat(line.value);
          if (!Number.isFinite(value)) continue;
          for (const book of ["19", "22", "23"]) {
            const price = Number(line.prices?.[book]?.price);
            if (Math.abs(price) >= 100) (id === "2" ? spreads : totals).push(value);
          }
        }
      }
    }
    return { spread: median(spreads), total: median(totals) };
  }
  return { spread: null, total: null };
}

async function scoreboard(date) {
  const res = await fetch("https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball/scoreboard" +
    `?dates=${date.replaceAll("-", "")}&groups=50&limit=500`);
  if (!res.ok) throw Error("ESPN returned HTTP " + res.status);
  return ((await res.json()).events || []).map(e => {
    const c = e.competitions?.[0];
    const h = c?.competitors?.find(x => x.homeAway === "home");
    const a = c?.competitors?.find(x => x.homeAway === "away");
    return {
      id: e.id, date, tip: e.date, neutral: !!c?.neutralSite, final: !!e.status?.type?.completed,
      venue: [c?.venue?.address?.city, c?.venue?.address?.state].filter(Boolean).join(", ") || null,
      home: h?.team?.location, away: a?.team?.location,
      homeFull: h?.team?.displayName, awayFull: a?.team?.displayName,
      homeScore: Number(h?.score), awayScore: Number(a?.score)
    };
  }).filter(g => g.home && g.away);
}

export async function setup(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY, date TEXT, tip TEXT, home TEXT, away TEXT, neutral INTEGER, model TEXT,
    proj_margin REAL, proj_total REAL,
    open_spread REAL, open_total REAL, open_margin REAL, open_proj_total REAL,
    close_spread REAL, close_total REAL,
    home_score INTEGER, away_score INTEGER, updated_at TEXT)`).run();
  for (const col of ["venue TEXT", "home_conf TEXT", "away_conf TEXT", "home_rest INTEGER", "away_rest INTEGER", "adj_margin REAL", "adj_total REAL"]) {
    try { await db.prepare("ALTER TABLE games ADD COLUMN " + col).run(); }
    catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
  }
  await db.prepare("CREATE TABLE IF NOT EXISTS played (team TEXT, date TEXT, PRIMARY KEY (team, date))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS line_history (id TEXT, ts TEXT, spread REAL, total REAL, PRIMARY KEY (id, ts))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS ratings (date TEXT PRIMARY KEY, teams TEXT)").run();
}

async function saveFinals(db, games) {
  const q = db.prepare("UPDATE games SET home_score = ?, away_score = ? WHERE id = ?");
  const batch = games.filter(g => g.final).map(g => q.bind(g.homeScore, g.awayScore, g.id));
  if (batch.length) await db.batch(batch);

  // Every finished game, rated or not, so rest days are not overstated
  const p = db.prepare("INSERT OR IGNORE INTO played (team, date) VALUES (?, ?)");
  const seen = games.filter(g => g.final).flatMap(g => [p.bind(teamKey(g.home), g.date), p.bind(teamKey(g.away), g.date)]);
  if (seen.length) await db.batch(seen);
}

// loadRatings and loadOdds return the same Responses as /api/ratings and /api/odds
export async function record(env, { loadRatings, loadOdds }, now = new Date(), withOdds = true) {
  await setup(env.DB);
  const today = easternDate(now);

  if (!withOdds) { // morning run: finish yesterday's games
    await saveFinals(env.DB, await scoreboard(easternDate(new Date(now - 864e5))));
    return;
  }

  const games = await scoreboard(today);
  await saveFinals(env.DB, games);

  // Only games that have not started are written, so nothing uses hindsight
  const upcoming = games.filter(g => new Date(g.tip) > now);
  if (!upcoming.length) return;

  const res = await loadRatings();
  if (!res.ok) throw Error("Ratings unavailable: HTTP " + res.status);
  const { teams } = await res.json();
  const byKey = new Map(teams.map(t => [teamKey(t.team), t]));
  const avg = leagueAvg(teams);

  await env.DB.prepare("INSERT OR IGNORE INTO ratings (date, teams) VALUES (?, ?)")
    .bind(today, JSON.stringify(teams)).run();

  const oddsRes = await loadOdds(today);
  if (!oddsRes.ok) console.error("Odds unavailable: HTTP " + oddsRes.status);
  const events = oddsRes.ok ? (await oddsRes.json()).events || [] : [];

  // open_* keeps the first line seen (and the projection at that moment); close_* keeps the latest
  const q = env.DB.prepare(`INSERT INTO games (id, date, tip, home, away, neutral, model, proj_margin, proj_total,
      open_spread, open_total, open_margin, open_proj_total, close_spread, close_total, updated_at)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?10,?11,?14)
    ON CONFLICT(id) DO UPDATE SET
      date = ?2, tip = ?3, model = ?7, proj_margin = ?8, proj_total = ?9, updated_at = ?14,
      open_margin = CASE WHEN open_spread IS NULL AND ?10 IS NOT NULL THEN ?8 ELSE open_margin END,
      open_proj_total = CASE WHEN open_total IS NULL AND ?11 IS NOT NULL THEN ?9 ELSE open_proj_total END,
      open_spread = COALESCE(open_spread, ?10), open_total = COALESCE(open_total, ?11),
      close_spread = COALESCE(?10, close_spread), close_total = COALESCE(?11, close_total)`);

  // Days since each team's last recorded game (null until history builds up)
  const { results: last } = await env.DB.prepare("SELECT team, MAX(date) AS date FROM played WHERE date < ? GROUP BY team")
    .bind(today).all();
  const lastPlayed = new Map(last.map(x => [x.team, x.date]));
  const rest = name => {
    const d = lastPlayed.get(teamKey(name));
    const days = d ? Math.round((Date.parse(today) - Date.parse(d)) / 864e5) : null;
    return days !== null && days <= 14 ? days : null;
  };
  const extra = env.DB.prepare("UPDATE games SET venue = ?, home_conf = ?, away_conf = ?, home_rest = ?, away_rest = ? WHERE id = ?");

  let four = null;
  try {
    const res4 = await env.ASSETS.fetch("https://assets.local/cbb.json");
    if (res4.ok) four = await res4.json();
  } catch (e) { console.error("Four factors unavailable: " + e.message); }

  const batch = [];
  for (const g of upcoming) {
    const h = byKey.get(teamKey(g.home)), a = byKey.get(teamKey(g.away));
    if (!h || !a) continue;
    const p = project(a, h, avg, g.neutral), m = marketFor(g, events);
    batch.push(q.bind(g.id, g.date, g.tip, g.home, g.away, g.neutral ? 1 : 0, MODEL, p.margin, p.total,
      m.spread, m.total,
      m.spread === null ? null : p.margin, m.total === null ? null : p.total,
      now.toISOString()));
    if (m.spread !== null || m.total !== null) batch.push(env.DB
      .prepare("INSERT OR IGNORE INTO line_history (id, ts, spread, total) VALUES (?, ?, ?, ?)")
      .bind(g.id, now.toISOString(), m.spread, m.total));
    batch.push(extra.bind(g.venue, h.conf ?? null, a.conf ?? null, rest(g.home), rest(g.away), g.id));
    const d = four && adjust(four, g.home, g.away, g.neutral);
    if (d) batch.push(env.DB.prepare("UPDATE games SET adj_margin = ?, adj_total = ? WHERE id = ?")
      .bind(p.margin + d.margin, p.total + d.total, g.id));
  }
  if (batch.length) await env.DB.batch(batch);
}

export function summarize(rows) {
  const done = rows.filter(r => r.home_score !== null);
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const margin = r => r.home_score - r.away_score;
  const points = r => r.home_score + r.away_score;

  // Compare model and market on the same games
  const spread = done.filter(r => r.close_spread !== null);
  const total = done.filter(r => r.close_total !== null);
  const ats = { wins: 0, losses: 0, pushes: 0 }, ou = { wins: 0, losses: 0, pushes: 0 };
  const grade = (rec, x) => rec[x > 0 ? "wins" : x < 0 ? "losses" : "pushes"]++;
  const clv = [];

  for (const r of done) {
    if (r.open_spread !== null) {
      const side = Math.sign(r.open_margin + r.open_spread);
      if (side) {
        grade(ats, side * (margin(r) + r.open_spread));
        clv.push(side * (r.open_spread - r.close_spread));
      }
    }
    if (r.open_total !== null) {
      const side = Math.sign(r.open_proj_total - r.open_total);
      if (side) grade(ou, side * (points(r) - r.open_total));
    }
  }

  return {
    games: done.length,
    spreadGames: spread.length,
    modelSpreadError: mean(spread.map(r => Math.abs(r.proj_margin - margin(r)))),
    marketSpreadError: mean(spread.map(r => Math.abs(-r.close_spread - margin(r)))),
    totalGames: total.length,
    modelTotalError: mean(total.map(r => Math.abs(r.proj_total - points(r)))),
    marketTotalError: mean(total.map(r => Math.abs(r.close_total - points(r)))),
    againstSpread: ats, overUnder: ou, averageClv: mean(clv),
    fourFactors: (() => {   // same games for both versions
      const x = done.filter(r => r.adj_margin != null);
      return {
        games: x.length,
        currentSpread: mean(x.map(r => Math.abs(r.proj_margin - margin(r)))), adjustedSpread: mean(x.map(r => Math.abs(r.adj_margin - margin(r)))),
        currentTotal: mean(x.map(r => Math.abs(r.proj_total - points(r)))), adjustedTotal: mean(x.map(r => Math.abs(r.adj_total - points(r))))
      };
    })()
  };
}

// How much to trust the model over the market: least-squares fit once there is enough data
export function weights(rows) {
  const fit = (list, model, market, actual) => {
    if (list.length < 200) return 0.3; // assumption until then
    let top = 0, bottom = 0;
    for (const r of list) {
      const d = model(r) - market(r);
      top += d * (actual(r) - market(r)); bottom += d * d;
    }
    return bottom ? Math.min(1, Math.max(0, top / bottom)) : 0.3;
  };
  const done = rows.filter(r => r.home_score !== null);
  const s = done.filter(r => r.open_spread !== null), t = done.filter(r => r.open_total !== null);
  return {
    spread: fit(s, r => r.open_margin, r => -r.open_spread, r => r.home_score - r.away_score),
    total: fit(t, r => r.open_proj_total, r => r.open_total, r => r.home_score + r.away_score),
    spreadGames: s.length, totalGames: t.length
  };
}

export function breakdown(rows) {
  const groups = new Map();
  const add = (name, result, clv) => {
    const g = groups.get(name) || { name, picks: 0, wins: 0, losses: 0, pushes: 0, sum: 0, n: 0 };
    g.picks++;
    g[result > 0 ? "wins" : result < 0 ? "losses" : "pushes"]++;
    if (clv !== null) { g.sum += clv; g.n++; }
    groups.set(name, g);
  };
  const size = e => e < 1 ? "0-1" : e < 3 ? "1-3" : e < 6 ? "3-6" : "6+";

  for (const r of rows.filter(r => r.home_score !== null)) {
    const conf = !r.home_conf || !r.away_conf ? null
      : r.home_conf === r.away_conf ? r.home_conf + " games" : "Non-conference";
    const grade = (market, edge, sideName, outcome, move) => {
      const side = Math.sign(edge);
      if (!side) return;
      const result = side * outcome, clv = move === null ? null : side * move;
      for (const name of [`${market}: all`, `${market}: edge ${size(Math.abs(edge))} pts`,
        `${market}: ${sideName(side)}`, conf && `${market}: ${conf}`]) if (name) add(name, result, clv);
    };
    if (r.open_spread !== null) grade("Spread", r.open_margin + r.open_spread, s => s > 0 ? "home picks" : "away picks",
      r.home_score - r.away_score + r.open_spread, r.close_spread === null ? null : r.open_spread - r.close_spread);
    if (r.open_total !== null) grade("Total", r.open_proj_total - r.open_total, s => s > 0 ? "overs" : "unders",
      r.home_score + r.away_score - r.open_total, r.close_total === null ? null : r.close_total - r.open_total);
  }
  return [...groups.values()].map(({ sum, n, ...g }) => ({ ...g, clv: n ? sum / n : null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Once a line has moved half a point, how often did it keep going the same way?
export function trends(history) {
  const count = { continued: 0, reversed: 0, stayed: 0 };
  for (const points of Object.values(history)) {
    for (const k of [1, 2]) { // 1 = spread, 2 = total
      const v = points.map(p => p[k]).filter(x => x !== null);
      const i = v.findIndex(x => Math.abs(x - v[0]) >= 0.5);
      if (i < 1 || i === v.length - 1) continue;
      const after = (v[v.length - 1] - v[i]) * Math.sign(v[i] - v[0]);
      count[after > 0 ? "continued" : after < 0 ? "reversed" : "stayed"]++;
    }
  }
  return count;
}

export async function results(env) {
  await setup(env.DB);
  const { results: rows } = await env.DB.prepare("SELECT * FROM games ORDER BY tip DESC").all();
  // Last 14 days of line snapshots, grouped by game as [time, spread, total]
  const { results: snaps } = await env.DB.prepare("SELECT * FROM line_history WHERE ts > ? ORDER BY ts")
    .bind(new Date(Date.now() - 14 * 864e5).toISOString()).all();
  const history = {}, finished = {};
  const started = new Map(rows.map(r => [r.id, Date.parse(r.tip) <= Date.now()]));
  for (const s of snaps) {
    const group = started.get(s.id) ? finished : history;
    (group[s.id] ||= []).push([s.ts, s.spread, s.total]);
  }
  return Response.json({
    history,
    trends: trends(finished),
    summary: summarize(rows),
    recorded: rows.length,
    lastRecorded: rows.reduce((m, r) => r.updated_at > m ? r.updated_at : m, "") || null,
    weights: weights(rows),
    breakdown: breakdown(rows),
    games: rows.slice(0, 400)
  });
}
