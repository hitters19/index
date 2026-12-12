const RATINGS_URL = "https://barttorvik.com/2027_team_results.csv";
const CACHE_KEY = new Request("https://cbb-edge-internal.invalid/api/ratings-cache");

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
      teams.push({ team: String(team).trim(), adjoe, adjde, tempo });
    }
  }

  if (!teams.length) {
    throw Error("Could not identify team, AdjOE, AdjDE and tempo columns in Torvik CSV.");
  }

  return teams;
}

async function ratings() {
  const cached = await caches.default.match(CACHE_KEY);
  if (cached) return cached;

  const upstream = await fetch(RATINGS_URL, {
    headers: { "Accept": "text/csv,*/*" }
  });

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

  await caches.default.put(CACHE_KEY, response.clone());
  return response;
}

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
 s.textContent="Retrieve current-season ratings through the CBB Edge backend.";

 card.append(b,s);

 b.onclick=async()=>{
 b.disabled=true;
 s.className="status";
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
 throw Error("Dashboard import functions unavailable; refresh and retry.");

 importRows(parseCSV(csv));
 s.className="status ok";
 s.textContent="Loaded "+d.teamCount+" teams from "+d.source+
 " (season "+d.season+"). Retrieved "+
 new Date(d.fetchedAt).toLocaleString()+". Cached up to 6 hours.";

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

export default {
 async fetch(request, env) {
  const url = new URL(request.url);

  if (url.pathname === "/api/ratings") return ratings();

  const asset = await env.ASSETS.fetch(request);

  if (url.pathname !== "/" && url.pathname !== "/index.html") return asset;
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
