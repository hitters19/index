// Best plays (blended with the market), warning flags, and results by category
const SD = { spread: 11, total: 17 };   // assumed spread of outcomes; revisit with data
const BIG_GAP = 6, MOVED = 1.5;
let history = { weights: { spread: 0.3, total: 0.3, spreadGames: 0, totalGames: 0 }, games: [], breakdown: [], history: {}, trends: null };

// Chance of winning and losing a bet that clears the line by `edge` points on average
function odds2(edge, line, sd){
  const half = Number.isInteger(line) ? 0.5 : 0;   // whole numbers can push
  return { win: normCdf((edge - half) / sd), loss: normCdf((-edge - half) / sd) };
}
function expectedValue(edge, line, price, sd){
  const p = odds2(edge, line, sd);
  return { ...p, ev: p.win * (price > 0 ? price / 100 : 100 / -price) - p.loss };
}

function bestPlays(p, event){
  const w = history.weights, out = {};
  const consider = (market, side, line, price, book, mktValue, model, edge) => {
    if (line == null || price == null) return;
    const r = { market, side, line, price, book, gap: Math.abs(model - mktValue), ...expectedValue(edge, line, price, SD[market]) };
    if (!out[market] || r.ev > out[market].ev) out[market] = r;
  };
  for (const [id, b] of Object.entries(event.books)){
    if (b.homeSpread != null){
      const market = -b.homeSpread;                                   // market's home margin
      const blend = w.spread * p.margin + (1 - w.spread) * market;
      consider('spread', 'home', b.homeSpread, b.homeSpreadPrice, BOOKS[id], market, p.margin, blend + b.homeSpread);
      consider('spread', 'away', b.awaySpread ?? -b.homeSpread, b.awaySpreadPrice, BOOKS[id], market, p.margin, -blend + (b.awaySpread ?? -b.homeSpread));
    }
    if (b.total != null){
      const blend = w.total * p.total + (1 - w.total) * b.total;
      consider('total', 'over', b.total, b.overPrice, BOOKS[id], b.total, p.total, blend - b.total);
      consider('total', 'under', b.total, b.underPrice, BOOKS[id], b.total, p.total, b.total - blend);
    }
  }
  return Object.values(out).filter(r => r.ev > 0);
}

function flags(p, play){
  const list = [], rec = history.games.find(g => String(g.id) === String(p.gameId));
  if (play.gap >= BIG_GAP) list.push('Big gap: check injuries');
  if (rec){
    // positive = the market has moved away from our side since the first record
    const first = play.market === 'spread' ? rec.open_spread : rec.open_total;
    if (first != null){
      const against = { home: play.line - first, away: play.line + first, over: first - play.line, under: play.line - first }[play.side];
      if (against >= MOVED) list.push(`Line moved ${against.toFixed(1)} against`);
    }
    if (rec.home_rest != null && rec.away_rest != null && Math.abs(rec.home_rest - rec.away_rest) >= 3)
      list.push(`Rest: home ${rec.home_rest}d, away ${rec.away_rest}d`);
  }
  return list;
}

const card = document.createElement('div');
card.className = 'card span12';
card.innerHTML = `<div class="row"><h2 class="grow">Best plays by expected value</h2>
  <label style="margin:0">Bankroll $</label><input id="bankroll" type="number" min="0" style="width:120px"></div>
  <div id="playsBody" class="empty">Waiting for games and odds…</div>`;
$('boardTable').closest('.card').before(card);
try{ $('bankroll').value = localStorage.getItem('cbbBankroll') || ''; }catch(e){}
$('bankroll').oninput = () => { try{ localStorage.setItem('cbbBankroll', $('bankroll').value); }catch(e){} renderPlays(); };

// Lines are turned into "value to our side": higher is better for the bettor
const valueFor = { home: s => s, away: s => -s, over: t => -t, under: t => t };
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Recorded lines plus the one on screen now
function linePath(id, market, event){
  const k = market === 'spread' ? 1 : 2;
  const path = (history.history[id] || []).map(p => p[k]).filter(v => v !== null);
  const now = median(Object.values(event.books).map(b => market === 'spread' ? b.homeSpread : b.total).filter(v => v != null));
  if (now != null) path.push(now);
  return path.filter((v, i) => i === 0 || v !== path[i - 1]);
}

function timing(path, side){
  if (path.length < 2) return { label: 'No movement yet', cls: 'muted' };
  const v = path.map(valueFor[side]);
  const net = v[v.length - 1] - v[0], last = v[v.length - 1] - v[v.length - 2];
  if (Math.abs(net) < 0.5 || net * last < 0) return { label: 'No clear direction', cls: 'muted' };
  const big = Math.abs(net) >= 2 ? ' (big move: check injuries)' : '';
  return net > 0 ? { label: '⏳ Consider waiting' + big, cls: 'tag' } : { label: '⚡ Consider betting now' + big, cls: 'good' };
}

const sideName = (p, side) => side === 'home' ? p.home : side === 'away' ? p.away : side === 'over' ? 'Over' : 'Under';
const showPath = (p, market, path) => !path.length ? '—' : path.map(v => market === 'total' ? v : (v > 0 ? '+' : '') + v).join(' → ')
  + (path.length > 1 ? (path[path.length - 1] > path[0] ? ' ▲' : ' ▼') : '');

const moveCard = document.createElement('div');
moveCard.className = 'card span12';
moveCard.innerHTML = '<h2>Line movement</h2><div id="moveBody" class="empty">Waiting for games and odds…</div>';
card.after(moveCard);

function renderMovement(){
  const rows = [];
  for (const p of lastProjections){
    const g = slate.find(x => String(x.id) === String(p.gameId));
    if (!g || new Date(g.date) <= new Date()) continue;
    const event = oddsFor(g);
    if (!event) continue;
    for (const market of ['spread', 'total']){
      const path = linePath(p.gameId, market, event);
      if (!path.length) continue;
      const now = path[path.length - 1];
      // The side the model leans to at the current line
      const side = market === 'spread' ? (p.margin + now >= 0 ? 'home' : 'away') : (p.total >= now ? 'over' : 'under');
      rows.push({ p, market, path, side, size: Math.abs(now - path[0]), advice: timing(path, side) });
    }
  }
  rows.sort((a, b) => b.size - a.size);
  const t = history.trends, n = t ? t.continued + t.reversed + t.stayed : 0;
  const body = $('moveBody');
  body.className = rows.length ? 'tablewrap' : 'empty';
  body.innerHTML = (rows.length ? `<table><thead><tr><th>Matchup</th><th>Market</th><th>Path (home spread or total)</th><th>Model side</th><th>Timing</th></tr></thead><tbody>${
    rows.map(r => `<tr><td>${r.p.away} @ ${r.p.home}</td><td>${r.market}</td><td>${showPath(r.p, r.market, r.path)}</td>
    <td>${sideName(r.p, r.side)}</td><td class="${r.advice.cls}">${r.advice.label}</td></tr>`).join('')}</tbody></table>`
    : 'No lines for upcoming games right now.')
    + `<p class="help">Timing assumes the move continues, which is not guaranteed. ${n
      ? `In the last 14 days, moves continued ${t.continued} of ${n} times, reversed ${t.reversed} and held ${t.stayed}.`
      : 'How often moves continue will appear here as games are recorded.'} Lines are the middle value across books and may be up to 2 hours old.</p>`;
}

function renderPlays(){
  renderMovement();
  const rows = [];
  for (const p of lastProjections){
    const g = slate.find(x => String(x.id) === String(p.gameId));
    if (!g || new Date(g.date) <= new Date()) continue;
    const event = oddsFor(g);
    if (!event) continue;
    for (const play of bestPlays(p, event)) rows.push({ p, play, notes: flags(p, play), timing: timing(linePath(p.gameId, play.market, event), play.side) });
  }
  rows.sort((a, b) => b.play.ev - a.play.ev);
  const stake = (parseFloat($('bankroll').value) || 0) * 0.01, w = history.weights;
  const pick = ({ p, play }) => play.market === 'total'
    ? `${play.side === 'over' ? 'Over' : 'Under'} ${play.line}`
    : `${play.side === 'home' ? p.home : p.away} ${play.line > 0 ? '+' : ''}${play.line}`;
  const body = $('playsBody');
  body.className = rows.length ? 'tablewrap' : 'empty';
  body.innerHTML = (rows.length ? `<table><thead><tr><th>Matchup</th><th>Play</th><th>Price</th><th>Book</th><th>Win chance</th><th>Est. value</th><th>Timing</th><th>Flat stake</th><th>Check first</th></tr></thead><tbody>${
    rows.slice(0, 25).map(r => `<tr><td>${r.p.away} @ ${r.p.home}</td><td><b>${pick(r)}</b></td><td>${formatML(r.play.price)}</td><td>${r.play.book}</td>
    <td>${(100 * r.play.win).toFixed(1)}%</td><td class="good">${(100 * r.play.ev).toFixed(1)}%</td>
    <td class="${r.timing.cls}">${r.timing.label}</td>
    <td>${stake ? '$' + stake.toFixed(2) : '1%'}</td><td class="tag">${r.notes.join(' · ') || '—'}</td></tr>`).join('')}</tbody></table>`
    : 'No plays with positive estimated value right now. Passing is a normal result.')
    + `<p class="help">Uses ${Math.round(100 * w.spread)}% model for spreads and ${Math.round(100 * w.total)}% for totals; the rest is the market line.
    ${w.spreadGames < 200 ? 'These weights are assumptions until 200 finished games.' : 'Weights are fitted from your results.'}
    Values are unproven estimates, not advice. Upcoming games only.</p>`;
}

function renderBreakdown(){
  const box = document.createElement('div');
  box.innerHTML = '<h3>By category (first recorded line)</h3>' + (history.breakdown.length
    ? `<div class="tablewrap"><table><thead><tr><th>Category</th><th>Picks</th><th>W-L-P</th><th>Win %</th><th>Avg line movement your way</th></tr></thead><tbody>${
      history.breakdown.map(c => `<tr><td>${c.name}</td><td>${c.picks}</td><td>${c.wins}-${c.losses}-${c.pushes}</td>
      <td>${c.wins + c.losses ? (100 * c.wins / (c.wins + c.losses)).toFixed(1) + '%' : '—'}${c.picks < 200 ? ' <span class="tag">small sample</span>' : ''}</td>
      <td>${c.clv === null ? '—' : c.clv.toFixed(2)}</td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">No finished picks yet.</div>');
  $('results').querySelector('.card').append(box);
}

const boardBeforePlays = renderBoard;
renderBoard = () => { boardBeforePlays(); renderPlays(); };

fetch('/api/results').then(r => r.ok ? r.json() : Promise.reject()).then(d => {
  history = { weights: d.weights || history.weights, games: d.games || [], breakdown: d.breakdown || [], history: d.history || {}, trends: d.trends || null };
  renderBreakdown(); renderPlays();
}).catch(() => {});
renderPlays();
