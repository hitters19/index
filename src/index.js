import { record, results } from "./record.js";
import { recordNfl, nflLines } from "./nfl-lines.js";

const RATINGS_URL = "https://barttorvik.com/2027_team_results.csv";

function norm(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseCSV(text) {
  const rows = [];
  let row = [], value = "", quoted = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];

    if (c === '"' && quoted && n === '"') {
      value += '"'; i++;
    } else if (c === '"') quoted = !quoted;
    else if (c === "," && !quoted) {
      row.push(value); value = "";
    } else if ((c === "\n" || c === "\r") && !quoted) {
      if (c === "\r" && n === "\n") i++;
      row.push(value);
      if (row.some(x => x.trim())) rows.push(row);
      row = []; value = "";
    } else value += c;
  }

  row.push(value);
  if (row.some(x => x.trim())) rows.push(row);
  return rows;
}

function num(v) {
  const n = Number.parseFloat(String(v ?? "").replace("%", ""));
  return Number.isFinite(n) ? n : null;
}

function find(row, heads, aliases) {
  for (const a of aliases) {
    const i = heads.findIndex(h => norm(h) === norm(a));
    if (i >= 0 && row[i] !== undefined && row[i] !== "") return row[i];
  }
  return null;
}

function normalize(csv) {
  const rows = parseCSV(csv);
  if (rows.length < 2) throw Error("Source CSV contains no team rows.");

  const heads = rows[0].map(x => x.trim());
  const teams = [];

  for (const r of rows.slice(1)) {
    const team = find(r, heads, ["team", "teamname", "school"]);
    const adjoe = num(find(r, heads, ["adjoe", "adj_o", "adjoffense", "adjustedoffensiveefficiency"]));
    const adjde = num(find(r, heads, ["adjde", "adj_d", "adjdefense", "adjusteddefensiveefficiency"]));
    const tempo = num(find(r, heads, ["adjt", "adjtempo", "adj_t", "tempo", "adjustedtempo"]));

    if (team && adjoe !== null && adjde !== null && tempo !== null) {
      teams.push({ team: String(team).trim(), adjoe, adjde, tempo, conf: find(r, heads, ["conf", "conference"]) });
    }
  }

  if (!teams.length) {
    throw Error("Could not identify team, AdjOE, AdjDE and tempo columns.");
  }

  return teams;
}

async function ratings() {
  const key = new Request("https://cbb-edge-internal.invalid/api/ratings-cache?v=2");
  const cached = await caches.default.match(key);
  if (cached) return cached;

  const upstream = await fetch(RATINGS_URL);

  if (!upstream.ok) {
    return Response.json(
      { error: "Bart Torvik returned HTTP " + upstream.status },
      { status: 502 }
    );
  }

  let teams;
  try {
    teams = normalize(await upstream.text());
  } catch (e) {
    return Response.json({ error: e.message }, { status: 502 });
  }

  const response = Response.json({
    source: "Bart Torvik T-Rank",
    season: 2027,
    fetchedAt: new Date().toISOString(),
    teamCount: teams.length,
    teams
  }, {
    headers: { "Cache-Control": "public, max-age=21600" }
  });

  await caches.default.put(key, response.clone());
  return response;
}

// NEW: THE RUNDOWN ODDS INTEGRATION

// Odds are saved in D1 so page visits do not use up the TheRundown allowance
async function savedOdds(env, date) {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS odds_cache (date TEXT PRIMARY KEY, body TEXT, fetched INTEGER)").run();
  return env.DB.prepare("SELECT body, fetched FROM odds_cache WHERE date = ?").bind(date).first();
}

async function getOdds(date, env, maxAge = 2 * 60 * 60 * 1000, sport = 5) {
  const key = sport === 2 ? "nfl:" + date : date;
  if (!env.THERUNDOWN_API_KEY) {
    return Response.json(
      { error: "TheRundown API key is missing from Cloudflare secrets." },
      { status: 500 }
    );
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return Response.json(
      { error: "Invalid date. Use YYYY-MM-DD." },
      { status: 400 }
    );
  }

  const saved = await savedOdds(env, key);
  if (saved && Date.now() - saved.fetched < maxAge) {
    return Response.json(JSON.parse(saved.body));
  }
  // If TheRundown fails, show the last saved odds rather than nothing
  const fallback = error => saved
    ? Response.json({ ...JSON.parse(saved.body), stale: true })
    : Response.json(error, { status: 502 });

  const url = new URL(
    `https://therundown.io/api/v2/sports/${sport}/events/${date}`
  );

  // Group games by US Eastern date (otherwise evening games fall on the next day)
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "short" })
    .format(new Date(date + "T17:00:00Z"));
  url.searchParams.set("offset", zone.includes("EDT") ? "240" : "300");
  url.searchParams.set("market_ids", "1,2,3");
  url.searchParams.set("affiliate_ids", "19,22,23");
  url.searchParams.set("main_line", "true");
  url.searchParams.set("hide_closed", "true");

  let upstream;

  try {
    upstream = await fetch(url.toString(), {
      headers: {
        "X-TheRundown-Key": env.THERUNDOWN_API_KEY,
        "Accept": "application/json"
      }
    });
  } catch (e) {
    return fallback({ error: "Could not connect to TheRundown: " + e.message });
  }

  if (!upstream.ok) {
    const detail = (await upstream.text()).slice(0, 200);
    return fallback({ error: "TheRundown returned HTTP " + upstream.status + ": " + detail });
  }

  let data;

  try {
    data = await upstream.json();
  } catch {
    return Response.json(
      { error: "TheRundown returned invalid JSON." },
      { status: 502 }
    );
  }

  const body = {
    source: "TheRundown",
    sport: sport === 2 ? "NFL" : "NCAA Men's Basketball",
    sportId: sport,
    date,
    fetchedAt: new Date().toISOString(),
    dataPointsUsed: upstream.headers.get("X-Datapoints"),
    dataPointsRemaining: upstream.headers.get("X-Datapoints-Remaining"),
    events: data.events || []
  };

  try {
    await env.DB.prepare("INSERT OR REPLACE INTO odds_cache (date, body, fetched) VALUES (?, ?, ?)")
      .bind(key, JSON.stringify(body), Date.now()).run();
  } catch (e) {
    console.error("Could not save odds: " + e.message);
  }

  return Response.json(body);
}

// WEBSITE BUTTON INJECTION

const injected = `<script>
(()=>{
function add(){
 const section=document.getElementById("data");
 const card=section&&section.querySelector(".card.span6");
 if(!card||document.getElementById("autoTorvikButton"))return;

 const b=document.createElement("button");
 b.id="autoTorvikButton";
 b.className="primary";
 b.style.marginTop="10px";
 b.textContent="Load latest Bart Torvik ratings";

 const s=document.createElement("div");
 s.id="autoTorvikStatus";
 s.className="status";
 s.textContent="Retrieve current-season ratings.";

 card.append(b,s);

 b.onclick=async()=>{
 b.disabled=true;
 s.textContent="Fetching ratings…";

 try{
 const r=await fetch("/api/ratings");
 const d=await r.json();
 if(!r.ok)throw Error(d.error||"Ratings request failed");

 const csv=[
 "Team,AdjOE,AdjDE,AdjTempo",
 ...d.teams.map(t=>[t.team,t.adjoe,t.adjde,t.tempo]
 .map(v=>'"'+String(v).replaceAll('"','""')+'"').join(","))
 ].join("\\n");

 if(typeof importRows!=="function"||typeof parseCSV!=="function")
 throw Error("Dashboard import functions unavailable.");

 importRows(parseCSV(csv));
 s.className="status ok";
 s.textContent="Loaded "+d.teamCount+" teams from "+d.source+".";
 }catch(e){
 s.className="status err";
 s.textContent=e.message;
 }finally{
 b.disabled=false;
 }
 };
}

if(document.readyState==="loading")
 document.addEventListener("DOMContentLoaded",add);
else add();
})();
</script>`;

const MORNING_CRON = "0 11 * * *";

export default {
 async scheduled(controller, env) {
  // NFL lines twice a day, to spare the odds allowance. A failure here must not stop college records.
  if ([16, 23].includes(new Date(controller.scheduledTime).getUTCHours())) {
   try {
    await recordNfl(env, date => getOdds(date, env, 30 * 60 * 1000, 2), new Date(controller.scheduledTime));
   } catch (e) {
    console.error("NFL lines failed: " + e.message);
   }
  }
  await record(
   env,
   { loadRatings: ratings, loadOdds: date => getOdds(date, env, 30 * 60 * 1000) },
   new Date(controller.scheduledTime),
   controller.cron !== MORNING_CRON
  );
 },

 async fetch(request, env) {
  const url = new URL(request.url);

  if (url.pathname === "/api/ratings") {
    return ratings();
  }

  if (url.pathname === "/api/results") {
    return results(env);
  }

  if (url.pathname === "/api/nfl-lines") {
    return nflLines(env);
  }

  if (url.pathname === "/api/odds") {
    return getOdds(url.searchParams.get("date") || "", env, undefined,
      url.searchParams.get("sport") === "nfl" ? 2 : 5);
  }

  const asset = await env.ASSETS.fetch(request);

  if (url.pathname !== "/" && url.pathname !== "/index.html") {
    return asset;
  }

  if (!asset.ok) return asset;

  return new HTMLRewriter()
    .on("body", {
      element(el) {
        el.append(injected, { html: true });
      }
    })
    .transform(asset);
 }
};
