// Records projections, lines and final scores in D1 so accuracy can be measured.
// NOTE: project() and teamKey() mirror index.html. Change both when the model changes.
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
        const isHome = teamKey(p.name) === teamKey(home);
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
  await db.prepare("CREATE TABLE IF NOT EXISTS ratings (date TEXT PRIMARY KEY, teams TEXT)").run();
}

async function saveFinals(db, games) {
  const q = db.prepare("UPDATE games SET home_score = ?, away_score = ? WHERE id = ?");
  const batch = games.filter(g => g.final).map(g => q.bind(g.homeScore, g.awayScore, g.id));
  if (batch.length) await db.batch(batch);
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

  const batch = [];
  for (const g of upcoming) {
    const h = byKey.get(teamKey(g.home)), a = byKey.get(teamKey(g.away));
    if (!h || !a) continue;
    const p = project(a, h, avg, g.neutral), m = marketFor(g, events);
    batch.push(q.bind(g.id, g.date, g.tip, g.home, g.away, g.neutral ? 1 : 0, MODEL, p.margin, p.total,
      m.spread, m.total,
      m.spread === null ? null : p.margin, m.total === null ? null : p.total,
      now.toISOString()));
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
    againstSpread: ats, overUnder: ou, averageClv: mean(clv)
  };
}

export async function results(env) {
  await setup(env.DB);
  const { results: rows } = await env.DB.prepare("SELECT * FROM games ORDER BY tip DESC").all();
  return Response.json({
    summary: summarize(rows),
    recorded: rows.length,
    lastRecorded: rows.reduce((m, r) => r.updated_at > m ? r.updated_at : m, "") || null,
    games: rows.slice(0, 200)
  });
}
