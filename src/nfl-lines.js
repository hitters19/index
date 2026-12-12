// Saves NFL spreads and totals over time so the page can show line movement
const NICK = {ARI:"cardinals",ATL:"falcons",BAL:"ravens",BUF:"bills",CAR:"panthers",CHI:"bears",CIN:"bengals",CLE:"browns",DAL:"cowboys",DEN:"broncos",DET:"lions",GB:"packers",HOU:"texans",IND:"colts",JAX:"jaguars",KC:"chiefs",LA:"rams",LAC:"chargers",LV:"raiders",MIA:"dolphins",MIN:"vikings",NE:"patriots",NO:"saints",NYG:"giants",NYJ:"jets",PHI:"eagles",PIT:"steelers",SEA:"seahawks",SF:"49ers",TB:"buccaneers",TEN:"titans",WAS:"commanders"};

const label = t => [t?.name, t?.mascot].filter(Boolean).join(" ").toLowerCase();
const median = a => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function setup(db) {
  await db.prepare("CREATE TABLE IF NOT EXISTS nfl_lines (id TEXT, ts TEXT, spread REAL, total REAL, PRIMARY KEY (id, ts))").run();
}

export function market(game, events) {
  for (const ev of events) {
    const teams = ev.teams || ev.teams_normalized || [];
    const h = teams.find(t => t.is_home) || ev.home_team, a = teams.find(t => t.is_away) || ev.away_team;
    if (!label(h).includes(NICK[game.home]) || !label(a).includes(NICK[game.away])) continue;
    const spreads = [], totals = [];
    for (const m of ev.markets || []) {
      const id = String(m.market_id ?? m.id);
      for (const p of m.participants || []) {
        const name = String(p.name || "").toLowerCase();
        const isHome = id === "2" && (name.includes(NICK[game.home]) || name === String(h.name).toLowerCase());
        const isOver = id === "3" && name === "over";
        if (!isHome && !isOver) continue;
        for (const line of p.lines || []) {
          const value = Number.parseFloat(line.value);
          for (const book of ["19", "22", "23"]) {
            if (Number.isFinite(value) && Math.abs(Number(line.prices?.[book]?.price)) >= 100) (isHome ? spreads : totals).push(value);
          }
        }
      }
    }
    return { spread: median(spreads), total: median(totals) };
  }
  return { spread: null, total: null };
}

export async function recordNfl(env, loadOdds, now) {
  const res = await env.ASSETS.fetch("https://assets.local/nfl.json");
  if (!res.ok) return;
  const games = (await res.json()).games
    .filter(g => Date.parse(g.kickoff) > now.getTime() && Date.parse(g.kickoff) - now.getTime() < 4 * 864e5);
  await setup(env.DB);
  const insert = env.DB.prepare("INSERT OR IGNORE INTO nfl_lines (id, ts, spread, total) VALUES (?, ?, ?, ?)");
  for (const date of [...new Set(games.map(g => g.date))]) {
    const odds = await loadOdds(date);
    if (odds.ok) {
      const events = (await odds.json()).events || [];
      const batch = games.filter(g => g.date === date).map(g => ({ g, m: market(g, events) }))
        .filter(x => x.m.spread !== null || x.m.total !== null)
        .map(x => insert.bind(x.g.id, now.toISOString(), x.m.spread, x.m.total));
      if (batch.length) await env.DB.batch(batch);
    }
    await new Promise(done => setTimeout(done, 1200)); // provider allows one request a second
  }
}

export async function nflLines(env) {
  await setup(env.DB);
  const { results } = await env.DB.prepare("SELECT * FROM nfl_lines WHERE ts > ? ORDER BY ts")
    .bind(new Date(Date.now() - 10 * 864e5).toISOString()).all();
  const history = {};
  for (const s of results) (history[s.id] ||= []).push([s.ts, s.spread, s.total]);
  return Response.json({ history });
}
