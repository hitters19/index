// Best plays (blended with the market), warning flags, and results by category
const SD = { spread: 11, total: 17 };   // assumed spread of outcomes; revisit with data
const BIG_GAP = 6, MOVED = 1.5;
let history = { weights: { spread: 0.3, total: 0.3, spreadGames: 0, totalGames: 0 }, games: [], breakdown: [] };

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

function renderPlays(){
  const rows = [];
  for (const p of lastProjections){
    const g = slate.find(x => String(x.id) === String(p.gameId));
    if (!g || new Date(g.date) <= new Date()) continue;
    const event = oddsFor(g);
    if (!event) continue;
    for (const play of bestPlays(p, event)) rows.push({ p, play, notes: flags(p, play) });
  }
  rows.sort((a, b) => b.play.ev - a.play.ev);
  const stake = (parseFloat($('bankroll').value) || 0) * 0.01, w = history.weights;
  const pick = ({ p, play }) => play.market === 'total'
    ? `${play.side === 'over' ? 'Over' : 'Under'} ${play.line}`
    : `${play.side === 'home' ? p.home : p.away} ${play.line > 0 ? '+' : ''}${play.line}`;
  const body = $('playsBody');
  body.className = rows.length ? 'tablewrap' : 'empty';
  body.innerHTML = (rows.length ? `<table><thead><tr><th>Matchup</th><th>Play</th><th>Price</th><th>Book</th><th>Win chance</th><th>Est. value</th><th>Flat stake</th><th>Check first</th></tr></thead><tbody>${
    rows.slice(0, 25).map(r => `<tr><td>${r.p.away} @ ${r.p.home}</td><td><b>${pick(r)}</b></td><td>${formatML(r.play.price)}</td><td>${r.play.book}</td>
    <td>${(100 * r.play.win).toFixed(1)}%</td><td class="good">${(100 * r.play.ev).toFixed(1)}%</td>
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
  history = { weights: d.weights || history.weights, games: d.games || [], breakdown: d.breakdown || [] };
  renderBreakdown(); renderPlays();
}).catch(() => {});
renderPlays();
