// NFL tab. Projections come from nfl.json (built by nfl/build.py); odds from /api/odds?sport=nfl
const NFL_NAMES = {ARI:['arizona','cardinals'],ATL:['atlanta','falcons'],BAL:['baltimore','ravens'],BUF:['buffalo','bills'],CAR:['carolina','panthers'],CHI:['chicago','bears'],CIN:['cincinnati','bengals'],CLE:['cleveland','browns'],DAL:['dallas','cowboys'],DEN:['denver','broncos'],DET:['detroit','lions'],GB:['green bay','packers'],HOU:['houston','texans'],IND:['indianapolis','colts'],JAX:['jacksonville','jaguars'],KC:['kansas city','chiefs'],LA:['los angeles rams','rams'],LAC:['los angeles chargers','chargers'],LV:['las vegas','raiders'],MIA:['miami','dolphins'],MIN:['minnesota','vikings'],NE:['new england','patriots'],NO:['new orleans','saints'],NYG:['new york giants','giants'],NYJ:['new york jets','jets'],PHI:['philadelphia','eagles'],PIT:['pittsburgh','steelers'],SEA:['seattle','seahawks'],SF:['san francisco','49ers'],TB:['tampa bay','buccaneers'],TEN:['tennessee','titans'],WAS:['washington','commanders']};
let nfl = null, nflOdds = {}, nflLines = {}, nflNote = '';
const low = s => String(s || '').toLowerCase().trim();
const isTeam = (label, abbr) => { const [city, nick] = NFL_NAMES[abbr]; return low(label).includes(nick) || low(label) === city; };
const teamLabel = t => [t?.name, t?.mascot].filter(Boolean).join(' ');

// Every book's main spread and total for one game
function nflMarket(game){
  const books = {};
  for (const ev of nflOdds[game.date] || []){
    const teams = ev.teams || ev.teams_normalized || [];
    const h = teams.find(t => t.is_home) || ev.home_team, a = teams.find(t => t.is_away) || ev.away_team;
    if (!isTeam(teamLabel(h), game.home) || !isTeam(teamLabel(a), game.away)) continue;
    for (const m of ev.markets || []){
      const id = String(m.market_id ?? m.id);
      for (const part of m.participants || []){
        const side = id === '1' ? (isTeam(part.name, game.home) || low(part.name) === low(h.name) ? 'homeML'
          : isTeam(part.name, game.away) || low(part.name) === low(a.name) ? 'awayML' : null)
          : id === '3' ? (/^over$/i.test(part.name) ? 'over' : /^under$/i.test(part.name) ? 'under' : null)
          : id === '2' ? (isTeam(part.name, game.home) || low(part.name) === low(h.name) ? 'home'
          : isTeam(part.name, game.away) || low(part.name) === low(a.name) ? 'away' : null) : null;
        if (!side) continue;
        for (const line of part.lines || []){
          const value = parseFloat(line.value);
          for (const book of ['19','22','23']){
            const price = Number(line.prices?.[book]?.price);
            if ((id === '1' || Number.isFinite(value)) && Math.abs(price) >= 100) (books[side] ||= []).push({ line: value, price, book: BOOKS[book] });
          }
        }
      }
    }
    break;
  }
  return books;
}

// Bell curve around the projection, adjusted for how often each number really occurs (3, 7...)
function chances(table, projected, result){
  let win = 0, loss = 0, all = 0;
  table.key.forEach((weight, i) => {
    const n = i + table.lo, p = weight * Math.exp(-0.5 * ((n - projected) / table.sd) ** 2), v = result(n);
    all += p; if (v > 0) win += p; else if (v < 0) loss += p;
  });
  return { win: win / all, loss: loss / all };
}

function nflPlays(game, books){
  const b = nfl.backtest, out = {};
  for (const [side, offers] of Object.entries(books)){
    if (side === 'homeML' || side === 'awayML') continue;   // moneylines are shown, not rated
    const market = side === 'home' || side === 'away' ? 'spread' : 'total';
    for (const o of offers){
      let c;
      if (market === 'spread'){
        const line = side === 'home' ? -o.line : o.line;            // market's home margin
        const blend = line + b.spread.weight * (game.margin - line);
        c = chances(nfl.dist.margin, blend, m => side === 'home' ? Math.sign(m + o.line) : Math.sign(o.line - m));
      } else {
        const blend = o.line + b.total.weight * (game.total - o.line);
        c = chances(nfl.dist.total, blend, t => Math.sign(t - o.line) * (side === 'over' ? 1 : -1));
      }
      const ev = c.win * (o.price > 0 ? o.price / 100 : 100 / -o.price) - c.loss;
      if (ev > 0.02 && (!out[market] || ev > out[market].ev)) out[market] = { market, side, ...o, ...c, ev };
    }
  }
  return Object.values(out);
}

function nflPath(game, market, books){
  const path = (nflLines[game.id] || []).map(p => p[market === 'spread' ? 1 : 2]).filter(v => v != null);
  const now = median((books[market === 'spread' ? 'home' : 'over'] || []).map(o => o.line));
  if (now != null) path.push(now);
  return path.filter((v, i) => i === 0 || v !== path[i - 1]);
}

const signed1 = v => (v > 0 ? '+' : '') + v.toFixed(1);
const fair = g => `${g.margin >= 0 ? g.home : g.away} -${Math.abs(g.margin).toFixed(1)}`;
const weatherText = g => g.dome ? 'Indoors' : g.weather ? `${g.weather.temp}°F, ${g.weather.wind} mph wind, ${g.weather.rain}% rain` : 'No forecast';
const pickText = (g, play) => play.market === 'total' ? `${play.side === 'over' ? 'Over' : 'Under'} ${play.line}` : `${play.side === 'home' ? g.home : g.away} ${play.line > 0 ? '+' : ''}${play.line}`;

// Each book's current prices, with the best number for each side highlighted
function renderBooks(games){
  const names = [BOOKS['19'], BOOKS['23'], BOOKS['22']];
  let any = false;
  const rows = games.flatMap(g => {
    const books = nflMarket(g);
    if (!Object.keys(books).length) return [];
    any = true;
    // Best for the bettor: most points (lowest total for Over), then the better price
    const best = side => [...(books[side] || [])].sort((a, b) => side.endsWith('ML') ? b.price - a.price
      : ((side === 'over' ? a.line - b.line : b.line - a.line) || b.price - a.price))[0];
    const cell = (side, book) => {
      const o = (books[side] || []).find(x => x.book === book), top = best(side);
      if (!o) return '—';
      const text = side.endsWith('ML') ? formatML(o.price)
        : `${side === 'over' ? 'O ' : side === 'under' ? 'U ' : o.line > 0 ? '+' : ''}${o.line} (${formatML(o.price)})`;
      return o.price === top.price && o.line === top.line ? `<span class="best">${text}</span>` : text;
    };
    return [['away', g.away, 'over', 'awayML'], ['home', g.home, 'under', 'homeML']].map(([side, team, ou, ml], i) =>
      `<tr><td>${i ? '@ ' : ''}<b>${team}</b></td>${names.map(n => `<td>${cell(side, n)}</td><td>${cell(ou, n)}</td><td>${cell(ml, n)}</td>`).join('')}</tr>`);
  });
  $('nflBooks').innerHTML = any ? `<table><thead><tr><th rowspan="2">Team</th>${names.map(n => `<th colspan="3" class="bookhead">${n}</th>`).join('')}</tr>
    <tr>${names.map(() => '<th>Spread</th><th>Total</th><th>ML</th>').join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>
    <p class="help">Green is the best of the three for that side. Odds may be up to 4 hours old.</p>`
    : '<div class="empty">No sportsbook lines loaded yet.</div>';
}

function renderNfl(){
  const upcoming = nfl.games.filter(g => new Date(g.kickoff) > new Date());
  const plays = [], rows = [];
  for (const g of upcoming){
    const books = nflMarket(g);
    for (const play of nflPlays(g, books)) plays.push({ g, play, advice: timing(nflPath(g, play.market, books), play.side) });
    const cell = market => {
      const path = nflPath(g, market, books);
      if (!path.length) return '<td>—</td><td class="muted">—</td>';
      const now = path[path.length - 1];
      const side = market === 'spread' ? (g.margin + now >= 0 ? 'home' : 'away') : (g.total >= now ? 'over' : 'under');
      const advice = timing(path, side);
      const lean = market === 'spread' ? (side === 'home' ? g.home : g.away) : side === 'over' ? 'Over' : 'Under';
      return `<td>${path.map(v => market === 'spread' && v > 0 ? '+' + v : v).join(' → ')}</td><td class="${advice.cls}">${lean}: ${advice.label}</td>`;
    };
    rows.push(`<tr data-game="${g.id}" style="cursor:pointer"><td><b>${g.away} @ ${g.home}</b>${qbWarning(g) ? ' <span class="tag">⚠ QB out/doubtful</span>' : ''}</td>
      <td>${new Date(g.kickoff).toLocaleString([], {weekday:'short', hour:'numeric', minute:'2-digit'})}</td>
      <td>${((g.total - g.margin) / 2).toFixed(1)}–${((g.total + g.margin) / 2).toFixed(1)}</td><td>${fair(g)}</td>${cell('spread')}
      <td>${g.total.toFixed(1)}</td>${cell('total')}<td>${weatherText(g)}</td></tr>`);
  }
  renderBooks(upcoming);
  plays.sort((a, b) => b.play.ev - a.play.ev);
  $('nflBoard').innerHTML = rows.length ? `<table><thead><tr><th>Matchup</th><th>Kickoff (your time)</th><th>Score (away–home)</th><th>Model spread</th>
    <th>Home spread</th><th>Lean and timing</th><th>Model total</th><th>Total</th><th>Lean and timing</th><th>Weather</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
    : '<div class="empty">No upcoming games in the data yet.</div>';
  $('nflPlays').innerHTML = plays.length ? `<table><thead><tr><th>Matchup</th><th>Play</th><th>Price</th><th>Book</th><th>Win chance</th><th>Est. value</th><th>Timing</th></tr></thead><tbody>${
    plays.map(({g, play, advice}) => `<tr><td>${g.away} @ ${g.home}${qbWarning(g) ? ' <span class="tag">⚠ QB</span>' : ''}</td><td><b>${pickText(g, play)}</b></td><td>${formatML(play.price)}</td><td>${play.book}</td>
    <td>${(100 * play.win).toFixed(1)}%</td><td class="good">${(100 * play.ev).toFixed(1)}%</td><td class="${advice.cls}">${advice.label}</td></tr>`).join('')}</tbody></table>`
    : '<div class="empty">No bets with at least 2% estimated value. In past testing the model added little beyond the market line, so this will be common.</div>';
  document.querySelectorAll('[data-game]').forEach(tr => tr.onclick = () => showGame(nfl.games.find(g => g.id === tr.dataset.game)));
  $('nflStatus').textContent = `Model updated ${new Date(nfl.updated).toLocaleString()}. ${nflNote} Tap a game for details.`;
}

// Scheme matchups for one offense against one defense
function matchupHtml(off, def){
  const m = nfl.matchups;
  if (!m) return '';
  const pct = v => v == null ? '—' : (100 * v).toFixed(0) + '%';
  const epa = v => v == null ? '—' : signed1(100 * v);
  const rank = (key, t) => m.ranks[key]?.[t] ? `#${m.ranks[key][t][1]} (${epa(m.ranks[key][t][0])})` : '—';
  const row = (...c) => `<tr>${c.map(x => `<td>${x}</td>`).join('')}</tr>`;
  let html = `<h3>${off} offense vs ${def} defense: matchup</h3><table><tbody>
    ${row('Pass rank (of 32)', `${off} offense ${rank('off_pass', off)}`, `${def} defense ${rank('def_pass', def)}`)}
    ${row('Run rank (of 32)', `${off} offense ${rank('off_rush', off)}`, `${def} defense ${rank('def_rush', def)}`)}`;
  const bo = m.blitz?.offense[off], bd = m.blitz?.defense[def];
  if (bo && bd) html += row('Blitz', `${def} blitzes ${pct(bd.rate)} of dropbacks`, `${off}: ${epa(bo.yes)} vs blitz, ${epa(bo.no)} without`);
  const c = m.coverage, co = c?.offense[off], cd = c?.defense[def];
  if (co && cd){
    html += row(`Man / zone (${c.season})`, `${def} plays man ${pct(cd.rate)}`, `${off}: ${epa(co.yes)} vs man, ${epa(co.no)} vs zone`);
    for (const [name, share] of Object.entries(c.calls[def] || {}))
      html += row(name.replace('_', ' ').toLowerCase().replace(/^./, x => x.toUpperCase()) + ` (${c.season})`, `${def} uses it ${pct(share)}`, `${off}: ${epa(c.versus[off]?.[name])} against it`);
  }
  return html + '</tbody></table>';
}

const qbWarning = g => [g.awayQbOut && `${g.awayQb} (${g.away})`, g.homeQbOut && `${g.homeQb} (${g.home})`].filter(Boolean).join(', ');

function injuryHtml(g){
  if (!nfl.injuriesChecked || !g.homeInjuries) return '<p class="tag">Injury report not loaded.</p>';
  const list = (team, rows) => `<h3>${team} injury report</h3>${rows.length
    ? `<table><tbody>${rows.map(([name, pos, status]) => `<tr><td>${name}</td><td>${pos}</td><td class="${status === 'Questionable' ? 'muted' : 'bad'}">${status}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted">Nobody listed yet for this week.</p>'}`;
  return `${(g.qbSwitch || []).length ? `<p class="tag">Backup quarterback used: ${g.qbSwitch.join('; ')}.</p>` : ''}${qbWarning(g) ? `<p class="status err">Assumed quarterback listed out or doubtful: ${qbWarning(g)}. No backup was found, so the projection still assumes this player.</p>` : ''}
    <div class="tablewrap">${list(g.away, g.awayInjuries)}${list(g.home, g.homeInjuries)}</div>
    <p class="help">From the official weekly report, checked ${new Date(nfl.injuriesChecked).toLocaleString()}. Late scratches may be missing. Players listed Out or Doubtful are built into the projection, weighted by how much they have played. Questionable players are not. Missing-player effect on this game: ${g.injuryMargin == null ? '—' : `${Math.abs(g.injuryMargin).toFixed(1)} pts toward ${g.injuryMargin >= 0 ? g.home : g.away}, total ${signed1(g.injuryTotal)}`}.</p>`;
}

function showGame(g){
  const h = nfl.teams[g.home], a = nfl.teams[g.away];
  const row = (label, x, y, better) => `<tr><td>${label}</td><td>${x}</td><td>${y}</td><td class="muted">${better}</td></tr>`;
  const table = (off, def, offName, defName) => `<h3>${offName} offense vs ${defName} defense</h3><table><thead><tr><th>Per play</th><th>${offName} gains</th><th>${defName} allows</th><th></th></tr></thead><tbody>
    ${row('Pass EPA', signed1(100 * off.off.pass), signed1(100 * def.def.pass), 'per 100 dropbacks')}
    ${row('Rush EPA', signed1(100 * off.off.rush), signed1(100 * def.def.rush), 'per 100 runs')}
    ${row('Success rate', (100 * off.off.succ).toFixed(1) + '%', (100 * def.def.succ).toFixed(1) + '%', '')}
    ${row('Points per game', off.off.pts.toFixed(1), def.def.pts.toFixed(1), '')}</tbody></table>`;
  $('nflDetail').style.display = '';
  $('nflDetail').innerHTML = `<h2>${g.away} @ ${g.home}</h2>
    <p>Quarterbacks assumed: <b>${g.awayQb || 'unknown'}</b> and <b>${g.homeQb || 'unknown'}</b>. <span class="tag">Check injury reports: a change is not picked up until it appears in the data.</span></p>
    ${injuryHtml(g)}
    <p>Rest: ${g.away} ${g.awayRest} days, ${g.home} ${g.homeRest} days · ${g.neutral ? 'Neutral site · ' : ''}${weatherText(g)}</p>
    <div class="tablewrap">${table(a, h, g.away, g.home)}${matchupHtml(g.away, g.home)}${table(h, a, g.home, g.away)}${matchupHtml(g.home, g.away)}</div>
    <p class="help">EPA is expected points added. These are season averages, not adjusted for opponent; the projection does adjust. Matchup numbers are EPA per 100 plays; rank 1 is best. Higher favors the offense. Coverage from an earlier season may not reflect current coaches or players. Matchup data is for your judgment and does not change the projection: it did not improve accuracy in testing.</p>`;
  $('nflDetail').scrollIntoView({ behavior: 'smooth' });
}

function renderNflAccuracy(){
  const b = nfl.backtest, rec = a => `${a[0]}-${a[1]}-${a[2]}`;
  const line = (name, s) => `<tr><td>${name}</td><td>${s.modelError.toFixed(2)}</td><td>${s.marketError.toFixed(2)}</td>${
    s.records.map(r => `<td>${r.wins}-${r.losses} (${(100 * r.wins / Math.max(1, r.wins + r.losses)).toFixed(1)}%)</td>`).join('')}</tr>`;
  $('nflAccuracy').innerHTML = `<p>Past seasons ${b.seasons.join(', ')} (${b.spread.games} games), each predicted by a model fitted on earlier seasons only. You need 52.4% to break even at -110.</p>
    <div class="tablewrap"><table><thead><tr><th></th><th>Model error</th><th>Closing line error</th><th>All picks</th><th>Edge 2+</th><th>Edge 3+</th><th>Edge 5+</th></tr></thead>
    <tbody>${line('Spread', b.spread)}${line('Total', b.total)}</tbody></table></div>
    <p class="help">The test uses game-day weather and the actual starting quarterback, so live results may be worse. A good-looking record in a small group can be luck.</p>
    <p>Live picks since launch (W-L-P, graded at the closing line): spread ${rec(nfl.live.spread)}, total ${rec(nfl.live.total)}.</p>`;
}

// ---------- anytime touchdown scorers ----------
const tdOdds = () => { try { return JSON.parse(localStorage.getItem('tdOdds')) || {}; } catch(e){ return {}; } };
const fairOdds = p => p >= 0.5 ? '-' + Math.round(100 * p / (1 - p)) : '+' + Math.round(100 * (1 - p) / p);

const isFirst = () => $('tdType').value === 'first';
const tdOut = () => { try { return JSON.parse(localStorage.getItem('tdOut')) || []; } catch(e){ return []; } };
const saveOut = list => { try { localStorage.setItem('tdOut', JSON.stringify(list.slice(-100))); } catch(e){} };

// Drop players marked out and give most of their scoring chances to teammates in the same role (an estimate)
function withoutOut(g, out){
  const rate = r => -Math.log(1 - Math.min(r[3], 0.99));
  const gone = r => out.includes(g.id + '|' + r[0]);
  const group = r => r[2] === 'RB' ? 'run' : r[2] === 'QB' ? 'qb' : 'pass';
  const freed = {}, have = {};
  for (const r of g.scorers){
    const key = r[1] + group(r);
    if (gone(r)) freed[key] = (freed[key] || 0) + rate(r);
    else have[key] = (have[key] || 0) + rate(r);
  }
  return g.scorers.filter(r => !gone(r)).map(r => {
    const key = r[1] + group(r);
    if (!freed[key]) return r;
    const factor = Math.min(1 + 0.75 * freed[key] / have[key], 2), row = [...r];    // nobody more than doubles
    row[3] = Math.min(1 - Math.exp(-rate(r) * factor), 0.7);
    if (row[8] != null) row[8] = r[8] * rate(row) / rate(r);
    row.adjusted = true;
    return row;
  });
}

function tdVerdict(chance, text){
  const odds = Number(String(text || '').replace(/[^0-9+-]/g, ''));
  if (!(Math.abs(odds) >= 100)) return { cls: 'muted', label: '' };
  const needs = odds > 0 ? 100 / (odds + 100) : -odds / (100 - odds);
  // first touchdown chances are small, so compare them by ratio rather than by points
  const edge = isFirst() ? (chance / needs - 1) / 0.2 : (chance - needs) / 0.05;
  const label = `${edge >= 1 ? (edge >= 3 ? 'Big gap, check news' : 'Worth a look') : 'Pass'} (needs ${(100 * needs).toFixed(0)}%)`;
  return { cls: edge >= 3 ? 'tag' : edge >= 1 ? 'good' : 'muted', label };
}

function renderScorers(){
  const upcoming = nfl.games.filter(g => new Date(g.kickoff) > new Date() && (g.scorers || []).length);
  const week = Math.min(...upcoming.map(g => g.week));
  upcoming.splice(0, upcoming.length, ...upcoming.filter(g => g.week === week));   // one week at a time
  const pick = $('tdGame'), was = pick.value;
  pick.innerHTML = '<option value="">Top 15 across all games</option>' + upcoming.map(g =>
    `<option value="${g.id}">${g.away} @ ${g.home}, ${new Date(g.kickoff).toLocaleString([], {weekday:'short', hour:'numeric', minute:'2-digit'})}</option>`).join('');
  pick.value = upcoming.some(g => g.id === was) ? was : '';
  if (!upcoming.length){ $('tdBody').innerHTML = '<div class="empty">Touchdown chances will appear after the next NFL data update.</div>'; return; }
  const first = isFirst(), col = first ? 8 : 3;
  const out = tdOut(), shown = upcoming.filter(g => !pick.value || g.id === pick.value);
  const marked = shown.flatMap(g => g.scorers.filter(r => out.includes(g.id + '|' + r[0])).map(r => ({ key: g.id + '|' + r[0], name: r[0] })));
  let rows = shown.flatMap(g => withoutOut(g, out).map(r => ({ g, r })))
    .filter(({r}) => r[col] != null).sort((a, b) => b.r[col] - a.r[col]);
  if (!rows.length){ $('tdBody').innerHTML = '<div class="empty">First touchdown chances will appear after the next NFL data update.</div>'; $('tdNote').textContent = ''; return; }
  if (!pick.value) rows = rows.slice(0, 15);
  const saved = tdOdds(), pct = v => (100 * v).toFixed(0) + '%';
  $('tdBody').innerHTML = `<table><thead><tr><th>Player</th><th>Chance</th><th>Fair price</th><th>DraftKings odds</th><th></th></tr></thead><tbody>${rows.map(({g, r}) => {
    const [name, team, pos, , goal, carries, targets, questionable, , returning] = r, chance = r[col], key = (first ? 'first|' : '') + g.id + '|' + name, v = tdVerdict(chance, saved[key]);
    const work = pos === 'RB' || pos === 'QB' ? `${pct(goal)} of goal-line runs, ${pct(carries)} of carries` : `${pct(targets)} of targets`;
    return `<tr><td style="white-space:normal;min-width:150px"><b>${name}</b>${questionable ? ' <span class="tag">Q</span>' : ''}${returning ? ' <span class="tag">Back from injury</span>' : ''}${r.adjusted ? ' <span class="tag">Adjusted</span>' : ''}<br><span class="muted">${team} ${pos} · ${work}</span><br><button data-out="${g.id}|${name.replace(/"/g, '')}" style="font-size:12px;padding:2px 8px;white-space:nowrap">Mark as out</button></td>
      <td><b>${pct(chance)}${chance >= 0.7 ? '+' : ''}</b></td><td>${fairOdds(chance)}</td>
      <td><input type="text" data-td="${key.replace(/"/g, '')}" data-chance="${chance}" value="${String(saved[key] || '').replace(/[^0-9+-]/g, '')}" placeholder="${first ? '+800' : '+150'}" style="width:80px"></td>
      <td class="${v.cls}">${v.label}</td></tr>`;
  }).join('')}</tbody></table>` + (marked.length ? `<p class="help">Marked out (teammates' chances are estimates): ${marked.map(m =>
    `<button data-back="${m.key.replace(/"/g, '')}" style="font-size:12px;padding:2px 8px">${m.name} ✕ undo</button>`).join(' ')}</p>` : '');
  document.querySelectorAll('[data-out]').forEach(b => b.onclick = () => { saveOut([...tdOut(), b.dataset.out]); renderScorers(); });
  document.querySelectorAll('[data-back]').forEach(b => b.onclick = () => { saveOut(tdOut().filter(k => k !== b.dataset.back)); renderScorers(); });
  document.querySelectorAll('[data-td]').forEach(input => input.oninput = () => {
    const all = tdOdds(); all[input.dataset.td] = input.value;
    try { localStorage.setItem('tdOdds', JSON.stringify(all)); } catch(e){}
    const v = tdVerdict(Number(input.dataset.chance), input.value), cell = input.closest('tr').lastElementChild;
    cell.className = v.cls; cell.textContent = v.label;
  });
  const t = nfl.tdBacktest;
  const f = t?.first;
  $('tdNote').textContent = first ? (f ? `Tested on ${f.games} games. The top pick scored first ${pct(f.top1)} of the time, and one of the top 3 did ${pct(f.top3)} of the time. ` +
    f.buckets.filter(b => b.lo >= 0.05).map(b => `Given ${Math.round(100 * b.lo)}${b.hi < 1 ? '–' + Math.round(100 * b.hi) : '+'}%: scored first ${pct(b.actual)}`).join(' · ') +
    `. Not tested against sportsbook odds. These miss most of the time, so bet very small.` : '') : t ? `Tested on ${t.players.toLocaleString()} player games (${t.seasons.join(', ')}). ` +
    t.buckets.filter(b => b.lo >= 0.2).map(b => `Given ${Math.round(100 * b.lo)}–${Math.round(100 * b.hi)}%: scored ${pct(b.actual)}`).join(' · ') +
    `. Not tested against sportsbook touchdown odds, so profit is unproven. Q means questionable. Players back from injured reserve have shakier numbers, and newcomers with no history are missing.` : '';
}

async function loadNfl(){
  try{
    $('nflStatus').textContent = 'Loading NFL data…';
    const res = await fetch('/nfl.json', { cache: 'no-cache' });
    if (!res.ok) throw Error('NFL data is not built yet (HTTP ' + res.status + ').');
    nfl = await res.json();
    renderNflAccuracy(); renderNfl(); renderScorers();
    fetch('/api/nfl-lines').then(r => r.json()).then(d => { nflLines = d.history || {}; renderNfl(); }).catch(() => {});
    const dates = [...new Set(nfl.games.filter(g => new Date(g.kickoff) > new Date() && new Date(g.kickoff) - Date.now() < 5 * 864e5).map(g => g.date))];
    for (const d of dates){
      const r = await fetch(`/api/odds?sport=nfl&date=${d}`), data = await r.json();
      if (r.ok) nflOdds[d] = data.events || []; else nflNote = 'Odds unavailable: ' + String(data.error).slice(0, 80);
      renderNfl();
      await new Promise(done => setTimeout(done, 1200));   // provider allows one request a second
    }
  }catch(e){ $('nflStatus').textContent = e.message; $('nflStatus').className = 'status err'; }
}

document.head.insertAdjacentHTML('beforeend', '<style>body.nfl main>.tabs:not(#sports),body.nfl main>section{display:none!important}#nfl{display:none}body.nfl #nfl{display:block}#nfl .card{margin-bottom:14px}</style>');
document.querySelector('main .tabs').insertAdjacentHTML('beforebegin', '<div class="tabs" id="sports"><button class="tab active" data-sport="cbb">College Basketball</button><button class="tab" data-sport="nfl">NFL</button></div>');
document.querySelector('main').insertAdjacentHTML('beforeend', `<div id="nfl">
  <div class="status" id="nflStatus"></div>
  <div class="card"><h2>Best NFL plays</h2><div class="tablewrap" id="nflPlays"></div></div>
  <div class="card"><h2>Touchdown scorers</h2><p class="help">Chance of a rushing or receiving touchdown. Type in DraftKings' odds to compare. Touchdown bets are very swingy, so keep them small.</p>
    <select id="tdType"><option value="anytime">Anytime touchdown</option><option value="first">First touchdown of the game</option></select> <select id="tdGame"></select><div class="tablewrap" id="tdBody"></div><p class="help" id="tdNote"></p></div>
  <div class="card"><h2>Sportsbook lines</h2><div class="tablewrap" id="nflBooks"></div></div>
  <div class="card"><h2>NFL board</h2><div class="tablewrap" id="nflBoard"></div></div>
  <div class="card" id="nflDetail" style="display:none"></div>
  <div class="card"><h2>How accurate is this model?</h2><div id="nflAccuracy"></div></div></div>`);
$('tdGame').onchange = $('tdType').onchange = renderScorers;
document.querySelectorAll('[data-sport]').forEach(b => b.onclick = () => {
  document.querySelectorAll('[data-sport]').forEach(x => x.classList.toggle('active', x === b));
  document.body.classList.toggle('nfl', b.dataset.sport === 'nfl');
  if (b.dataset.sport === 'nfl' && !nfl) loadNfl();
});
