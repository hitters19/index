// Best Bets tab: the strongest rated plays from both sports, plus books that are out of line
let four = null;
const fourReady = fetch('/cbb.json', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).then(d => { four = d; }).catch(() => {});

// Same calculation as src/four.js
function fourAdjust(home, away, neutral){
  if (!four) return null;
  const find = name => Object.entries(four.teams).find(([k]) => teamKey(k) === teamKey(name))?.[1];
  const h = find(home), a = find(away);
  if (!h || !a) return null;
  const site = neutral ? 0 : 1, i = m => four.metrics.indexOf(m);
  const exp = (off, def, j, s) => off.off[j] + def.def[j] + four.const[j] + four.home[j] * s;
  const pace = (exp(h, a, i('poss'), 0) + exp(a, h, i('poss'), 0)) / 2;
  const he = exp(h, a, i('eff'), 0), ae = exp(a, h, i('eff'), 0);
  const f = { site, pace, eff_d: (he - ae) * pace / 100, eff_s: (he + ae) * pace / 100 };
  for (const m of ['efg','to','orb','ftr','r3']){
    const x = exp(h, a, i(m), site), y = exp(a, h, i(m), -site);
    f[m + '_d'] = x - y; f[m + '_s'] = x + y;
  }
  const sum = part => Math.max(-4, Math.min(4, part.const + Object.entries(part.weights).reduce((n, [k, w]) => n + w * f[k], 0)));
  return { margin: sum(four.margin), total: sum(four.total) };
}

function cbbBets(){
  const out = [];
  for (const p of lastProjections){
    const g = slate.find(x => String(x.id) === String(p.gameId));
    if (!g || new Date(g.date) <= new Date()) continue;
    const event = oddsFor(g);
    if (!event) continue;
    const d = fourAdjust(p.home, p.away, g.neutral);
    for (const play of bestPlays(p, event)){
      // Past results: college totals lost money, and spread picks with under a 3-point edge were a coin flip
      if (play.market === 'total') continue;
      const edge = play.side === 'home' ? p.margin + play.line : -p.margin + play.line;
      if (edge < 3) continue;
      const notes = flags(p, play);
      // does the four-factor version still favor this side at this line?
      let second = null;
      if (d) second = play.market === 'total' ? (play.side === 'over' ? 1 : -1) * (p.total + d.total - play.line) > 0
        : play.side === 'home' ? p.margin + d.margin + play.line > 0 : -(p.margin + d.margin) + play.line > 0;
      out.push({ sport: 'CBB', game: `${p.away} @ ${p.home}`, time: g.date, play, second, notes,
        pick: play.market === 'total' ? `${play.side === 'over' ? 'Over' : 'Under'} ${play.line}` : `${play.side === 'home' ? p.home : p.away} ${play.line > 0 ? '+' : ''}${play.line}`,
        timing: timing(linePath(p.gameId, play.market, event), play.side) });
    }
  }
  return out;
}

function nflBets(){
  if (!nfl) return [];
  const out = [];
  for (const g of nfl.games){
    if (new Date(g.kickoff) <= new Date()) continue;
    const books = nflMarket(g);
    for (const play of nflPlays(g, books)){
      const gap = Math.abs(play.market === 'spread' ? g.margin - (play.side === 'home' ? -play.line : play.line) : g.total - play.line);
      out.push({ sport: 'NFL', game: `${g.away} @ ${g.home}`, time: g.kickoff, play, second: null, pick: pickText(g, play),
        notes: [gap >= 6 && 'Big gap: check injuries', qbWarning(g) && `QB out: ${qbWarning(g)}`, ...(g.qbSwitch || []).map(t => `Backup QB (${t})`)].filter(Boolean), timing: timing(nflPath(g, play.market, books), play.side) });
    }
  }
  return out;
}

// A book offering a clearly better number than the middle of the three
function offMarket(){
  const out = [];
  const check = (sport, game, time, market, side, offers) => {
    if (offers.length < 3) return;
    const mid = median(offers.map(o => o.line));
    for (const o of offers){
      const better = side === 'over' ? mid - o.line : o.line - mid;     // points in the bettor's favor
      const key = sport === 'NFL' && market === 'spread' && [3, 7].some(k => [k, -k].some(n => (o.line - n) * (mid - n) <= 0 && o.line !== mid));
      if (better >= (market === 'total' ? 1.5 : 1) || (key && better > 0))
        out.push({ sport, game, time, better, book: o.book, price: o.price, key, mid, pick: `${market === 'total' ? (side === 'over' ? 'Over ' : 'Under ') : side + ' '}${market === 'spread' && o.line > 0 ? '+' : ''}${o.line}` });
    }
  };
  for (const g of slate){
    if (new Date(g.date) <= new Date()) continue;
    const event = oddsFor(g);
    if (!event) continue;
    const books = Object.entries(event.books).map(([id, b]) => ({ book: BOOKS[id], ...b }));
    const list = (line, price) => books.filter(b => b[line] != null && b[price] != null).map(b => ({ book: b.book, line: b[line], price: b[price] }));
    const game = `${g.away} @ ${g.home}`;
    check('CBB', game, g.date, 'spread', g.home, list('homeSpread', 'homeSpreadPrice'));
    check('CBB', game, g.date, 'spread', g.away, list('awaySpread', 'awaySpreadPrice'));
    check('CBB', game, g.date, 'total', 'over', list('total', 'overPrice'));
    check('CBB', game, g.date, 'total', 'under', list('total', 'underPrice'));
  }
  for (const g of nfl ? nfl.games : []){
    if (new Date(g.kickoff) <= new Date()) continue;
    for (const [side, offers] of Object.entries(nflMarket(g))){
      if (side.endsWith('ML')) continue;
      const spread = side === 'home' || side === 'away';
      check('NFL', `${g.away} @ ${g.home}`, g.kickoff, spread ? 'spread' : 'total', spread ? g[side] : side, offers);
    }
  }
  return out.sort((a, b) => (b.key - a.key) || (b.better - a.better));
}

const when = t => new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });

function renderBets(){
  if (!document.body.classList.contains('bets')) return;
  // strongest first; plays the second model disagrees with, or with a huge gap, are left out
  const all = [...cbbBets(), ...nflBets()];
  const good = all.filter(b => b.second !== false && !b.notes.some(n => n.startsWith('Big gap') || n.startsWith('QB out'))).sort((a, b) => b.play.ev - a.play.ev).slice(0, 10);
  const stake = (parseFloat($('bankroll').value) || 0) * 0.01;
  $('betsBody').innerHTML = good.length ? `<table><thead><tr><th>#</th><th>Sport</th><th>Game</th><th>Start</th><th>Bet</th><th>Price</th><th>Book</th><th>Win chance</th><th>Est. value</th><th>Timing</th><th>Stake</th><th>Notes</th></tr></thead><tbody>${
    good.map((b, i) => `<tr><td>${i + 1}</td><td>${b.sport}</td><td>${b.game}</td><td>${when(b.time)}</td><td><b>${b.pick}</b></td><td>${formatML(b.play.price)}</td><td>${b.play.book}</td>
    <td>${(100 * b.play.win).toFixed(1)}%</td><td class="good">${(100 * b.play.ev).toFixed(1)}%</td><td class="${b.timing.cls}">${b.timing.label}</td>
    <td>${stake ? '$' + stake.toFixed(2) : '1%'}</td><td class="tag">${[b.second ? '✓ four factors agree' : '', ...b.notes].filter(Boolean).join(' · ') || '—'}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">No bet passes the filters right now. Passing is better than forcing one.</div>';
  $('betsCount').textContent = `${good.length} shown; ${all.length - good.length} other rated plays filtered out or ranked lower.`;
  const off = offMarket().slice(0, 15);
  $('offBody').innerHTML = off.length ? `<table><thead><tr><th>Sport</th><th>Game</th><th>Start</th><th>Bet</th><th>Price</th><th>Book</th><th>Middle line</th></tr></thead><tbody>${
    off.map(o => `<tr><td>${o.sport}</td><td>${o.game}</td><td>${when(o.time)}</td><td><b>${o.pick}</b>${o.key ? ' <span class="tag">key number 3 or 7</span>' : ''}</td><td>${formatML(o.price)}</td><td>${o.book}</td><td>${o.mid}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">All three books are close together right now.</div>';
}

document.head.insertAdjacentHTML('beforeend', '<style>body.bets main>.tabs:not(#sports),body.bets main>section{display:none!important}#bets{display:none}body.bets #bets{display:block}#bets .card{margin-bottom:14px}</style>');
$('sports').insertAdjacentHTML('afterbegin', '<button class="tab" data-sport="bets">⭐ Best Bets</button>');
document.querySelector('main').insertAdjacentHTML('beforeend', `<div id="bets">
  <div class="card"><h2>Best bets</h2><p class="help">The highest estimated value across college basketball and NFL. College shows only spread picks with a 3+ point edge, because totals and smaller edges haven't beaten the books so far. These are the model's top-rated plays, not proven winners. Check injuries and the live price first.</p>
  <div class="tablewrap" id="betsBody"><div class="empty">Loading…</div></div><p class="help" id="betsCount"></p></div>
  <div class="card"><h2>Off-market lines</h2><p class="help">One book's number is better than the middle of the three. Odds may be up to 4 hours old, so it may be gone.</p><div class="tablewrap" id="offBody"></div></div></div>`);
document.querySelectorAll('[data-sport]').forEach(b => b.onclick = async () => {
  document.querySelectorAll('[data-sport]').forEach(x => x.classList.toggle('active', x === b));
  const sport = b.dataset.sport;
  document.body.classList.toggle('nfl', sport === 'nfl');
  document.body.classList.toggle('bets', sport === 'bets');
  if (sport === 'nfl' && !nfl) loadNfl();
  if (sport === 'bets'){
    await fourReady; renderBets();
    if (!nfl){ await loadNfl(); renderBets(); }
  }
});
const boardBeforeBets = renderBoard;
renderBoard = () => { boardBeforeBets(); renderBets(); };

// Results tab: is the four-factor version actually more accurate?
fetch('/api/results').then(r => r.json()).then(d => {
  const f = d.summary?.fourFactors;
  if (!f) return;
  const n = v => v == null ? '—' : v.toFixed(2);
  $('results').querySelector('.card').insertAdjacentHTML('beforeend', `<h3>College: current model vs four-factor version</h3>
    <table><thead><tr><th>Average miss (${f.games} games)</th><th>Current</th><th>With four factors</th></tr></thead><tbody>
    <tr><td>Spread</td><td>${n(f.currentSpread)}</td><td>${n(f.adjustedSpread)}</td></tr><tr><td>Total</td><td>${n(f.currentTotal)}</td><td>${n(f.adjustedTotal)}</td></tr></tbody></table>`);
}).catch(() => {});
