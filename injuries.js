// Manual college injury adjustments. Saved in this browser only; the site's own records stay unadjusted.
const INJ_KEY = 'cbbInjuries';
let injuryLog = {};
try{ injuryLog = JSON.parse(localStorage.getItem(INJ_KEY) || '{}'); }catch(e){}
let finals = [];
const saveInjuries = () => { try{ localStorage.setItem(INJ_KEY, JSON.stringify(injuryLog)); }catch(e){} };
// Points added to the home margin
const homeShift = id => { const e = injuryLog[id]; return e ? e.away - e.home : 0; };

const plainProjection = makeGameProjection;
makeGameProjection = g => {
  const p = plainProjection(g), e = injuryLog[g.id];
  if (p.error || !e) return p;
  const shift = homeShift(g.id), margin = p.margin + shift;
  return { ...p, baseMargin: p.margin, margin, hp: p.hp + shift / 2, ap: p.ap - shift / 2, winProb: normCdf(margin / MARGIN_SD) };
};

const injCard = document.createElement('div');
injCard.className = 'card span12';
injCard.innerHTML = `<h2>College injuries (your entries)</h2>
  <p class="help">Check <a href="https://www.covers.com/sport/basketball/ncaab/injuries" target="_blank" rel="noopener" style="color:var(--blue)">Covers</a> or
  <a href="https://www.rotowire.com/cbasketball/injury-report.php" target="_blank" rel="noopener" style="color:var(--blue)">RotoWire</a>, then enter who is missing. Point values are rough guides, not measured.</p>
  <div class="form three"><div><label>Game</label><select id="injGame"></select></div>
  <div><label>Team missing a player</label><select id="injSide"><option value="home">Home team</option><option value="away">Away team</option></select></div>
  <div><label>Impact</label><select id="injPoints"><option value="1">Bench player (1 pt)</option><option value="2.5">Starter (2.5 pts)</option><option value="5">Star (5 pts)</option></select></div></div>
  <div class="actions"><button class="primary" id="injAdd">Add</button></div><div class="status" id="injStatus"></div><div id="injList" class="tablewrap"></div>`;
$('boardTable').closest('.card').before(injCard);

function renderInjuries(){
  const select = $('injGame'), chosen = select.value;
  const open = slate.filter(g => new Date(g.date) > new Date());
  select.innerHTML = open.map(g => `<option value="${g.id}">${g.away} @ ${g.home}</option>`).join('') || '<option value="">No upcoming games</option>';
  if (open.some(g => String(g.id) === chosen)) select.value = chosen;

  const tally = { base: [0, 0, 0], mine: [0, 0, 0] };
  const rows = Object.entries(injuryLog).map(([id, e]) => {
    const r = finals.find(x => String(x.id) === id);
    // graded only against the spread on screen when the entry was made
    if (r && r.home_score != null && e.spread != null){
      const result = r.home_score - r.away_score + e.spread;
      for (const [key, m] of [['base', e.margin], ['mine', e.margin + e.away - e.home]]){
        const v = Math.sign(m + e.spread) * Math.sign(result);
        if (m + e.spread !== 0) tally[key][v > 0 ? 0 : v < 0 ? 1 : 2]++;
      }
    }
    const upcoming = new Date(e.tip) > new Date();
    return upcoming ? `<tr><td>${e.game}</td><td>${e.home ? 'Home' : ''}${e.home && e.away ? ' / ' : ''}${e.away ? 'Away' : ''}</td><td>home ${e.home}, away ${e.away} pts</td>
      <td><button class="danger" data-inj="${id}">Remove</button></td></tr>` : '';
  }).join('');
  const record = a => a.join('-');
  $('injList').innerHTML = (rows ? `<table><thead><tr><th>Game</th><th>Short-handed</th><th>Points</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : '')
    + `<p class="help">Spread record on games you adjusted (W-L-P): without your adjustment ${record(tally.base)}, with it ${record(tally.mine)}.</p>`;
  $('injList').querySelectorAll('[data-inj]').forEach(b => b.onclick = () => { delete injuryLog[b.dataset.inj]; saveInjuries(); renderBoard(); });
}

$('injAdd').onclick = () => {
  const g = slate.find(x => String(x.id) === $('injGame').value);
  if (!g || new Date(g.date) <= new Date()){ $('injStatus').textContent = 'Pick a game that has not started.'; return; }
  const p = plainProjection(g);
  if (p.error){ $('injStatus').textContent = 'No ratings for this game yet.'; return; }
  const event = oddsFor(g), spread = event ? median(Object.values(event.books).map(b => b.homeSpread).filter(v => v != null)) : null;
  const e = injuryLog[g.id] || { home: 0, away: 0 };
  e[$('injSide').value] += parseFloat($('injPoints').value);
  Object.assign(e, { game: `${g.away} @ ${g.home}`, tip: g.date, margin: p.margin, spread });
  injuryLog[g.id] = e; saveInjuries();
  $('injStatus').textContent = spread == null ? 'Added. No spread loaded, so this one will not be graded.' : 'Added.';
  renderBoard();
};

const boardBeforeInjuries = renderBoard;
renderBoard = () => { boardBeforeInjuries(); renderInjuries(); };
fetch('/api/results').then(r => r.json()).then(d => { finals = d.games || []; renderInjuries(); }).catch(() => {});
renderInjuries();
