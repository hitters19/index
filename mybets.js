// My Bets tab: log the bets you take, grade them from ESPN final scores and keep the record.
// Bets are saved in this browser only.
(() => {
  const ESPN = { cbb: 'basketball/mens-college-basketball', nfl: 'football/nfl' };
  const KEY = 'myBets';
  const el = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const flat = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const num = v => v === '' || v == null || !isFinite(Number(v)) ? null : Number(v);
  const today = () => new Date().toLocaleDateString('en-CA');
  const signed = v => (v > 0 ? '+' : '') + v;

  let memory = [];
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch(e){ return memory; } };
  const save = bets => { memory = bets; try { localStorage.setItem(KEY, JSON.stringify(bets)); } catch(e){} };

  // Accept only the fields we expect (bets can arrive through a link)
  const clean = b => ({
    id: String(b.id || Date.now() + '-' + Math.random().toString(36).slice(2, 7)),
    league: b.league === 'nfl' ? 'nfl' : 'cbb',
    date: /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : today(),
    event: b.event ? String(b.event) : null,
    team: String(b.team || ''), game: String(b.game || b.team || ''),
    type: ['spread', 'total', 'ml', 'td'].includes(b.type) ? b.type : 'spread',
    side: b.side === 'over' || b.side === 'under' ? b.side : null,
    player: String(b.player || ''),
    line: num(b.line), odds: num(b.odds) ?? -110, stake: num(b.stake),
    model: num(b.model),           // picked team's projected margin, or the projected total
    manual: ['won', 'lost', 'push'].includes(b.manual) ? b.manual : '',
    score: b.score && num(b.score.us) != null && num(b.score.them) != null ? { us: num(b.score.us), them: num(b.score.them) } : null
  });

  function result(b){
    if (b.manual) return b.manual;
    if (b.type === 'td' || !b.score) return 'pending';
    const { us, them } = b.score;
    if (b.type !== 'ml' && b.line == null) return 'pending';
    const diff = b.type === 'ml' ? us - them : b.type === 'spread' ? us + b.line - them
      : b.side === 'over' ? us + them - b.line : b.line - (us + them);
    return diff > 0 ? 'won' : diff < 0 ? 'lost' : 'push';
  }

  const profit = (b, r) => b.stake == null || r === 'push' || r === 'pending' ? 0
    : r === 'lost' ? -b.stake : b.stake * (b.odds > 0 ? b.odds / 100 : 100 / -b.odds);

  // Did the model agree with the bet? null when there is no model number to compare
  function agrees(b){
    if (b.model == null || b.type === 'td') return null;
    if (b.type === 'ml') return b.model > 0;
    if (b.line == null) return null;
    if (b.type === 'spread') return b.model + b.line > 0;
    return b.side === 'over' ? b.model > b.line : b.model < b.line;
  }

  function describe(b){
    if (b.type === 'td') return `${b.player} to score`;
    if (b.type === 'total') return `${b.side === 'over' ? 'Over' : 'Under'} ${b.line ?? '?'}`;
    if (b.type === 'ml') return `${b.team} moneyline`;
    return `${b.team} ${b.line == null ? '(add the spread)' : signed(b.line)}`;
  }

  // ---------- scores ----------
  async function scoreboard(league, date){
    const extra = league === 'cbb' ? '&groups=50&limit=500' : '';
    const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${ESPN[league]}/scoreboard?dates=${date.replaceAll('-', '')}${extra}`);
    if (!res.ok) throw Error('ESPN request failed: ' + res.status);
    return ((await res.json()).events || []).map(e => {
      const cs = e.competitions?.[0]?.competitors || [];
      const side = which => { const c = cs.find(x => x.homeAway === which); return c && { name: c.team?.displayName || '', abbr: c.team?.abbreviation || '', score: Number(c.score) }; };
      return { id: String(e.id), start: e.date, home: side('home'), away: side('away'), final: !!e.status?.type?.completed, status: e.status?.type?.shortDetail || '' };
    }).filter(g => g.home && g.away);
  }

  const live = {};   // bet id -> current score text for unfinished games
  async function grade(){
    const bets = load();
    const open = bets.filter(b => !b.score && b.date <= today());
    const boards = {};
    let failed = false;
    for (const b of open){
      const key = b.league + b.date;
      try { boards[key] ||= await scoreboard(b.league, b.date); } catch(e){ failed = true; continue; }
      const g = boards[key].find(x => b.event ? x.id === b.event : [x.home, x.away].some(t => flat(t.name).includes(flat(b.team))));
      if (!g) continue;
      const home = b.event && b.type === 'total' ? true : flat(g.home.name).includes(flat(b.team));
      const us = home ? g.home : g.away, them = home ? g.away : g.home;
      b.event = g.id;
      b.game = `${g.away.name} at ${g.home.name}`;
      if (g.final) b.score = { us: us.score, them: them.score };
      else live[b.id] = /\d/.test(g.status) && (us.score || them.score) ? `${us.score}-${them.score}, ${g.status}` : g.status;
    }
    save(bets);
    render();
    el('mineStatus').textContent = failed ? 'Could not reach ESPN for some scores. Tap Update scores to try again.' : '';
  }

  // ---------- the model's number for a game ----------
  let cbbGames, nflData;
  async function modelFor(league, game, home, total){
    try {
      let margin, points;                         // home margin and total points
      if (league === 'cbb'){
        cbbGames ||= (await (await fetch('/api/results')).json()).games || [];
        const m = cbbGames.find(x => String(x.id) === game.id);
        if (m) [margin, points] = [m.proj_margin, m.proj_total];
      } else {
        nflData ||= await (await fetch('/nfl.json')).json();
        const code = a => ({ WSH: 'WAS', LAR: 'LA' }[a] || a);
        const m = nflData.games.find(x => x.home === code(game.home.abbr) && x.away === code(game.away.abbr)
          && Math.abs(new Date(x.kickoff) - new Date(game.start)) < 2 * 864e5);
        if (m) [margin, points] = [m.margin, m.total];
      }
      if (margin == null) return null;
      return total ? num(points) : home ? margin : -margin;
    } catch(e){ return null; }
  }

  // ---------- screen ----------
  function record(list){
    let won = 0, lost = 0, push = 0, money = 0, staked = 0;
    for (const b of list){
      const r = result(b);
      if (r === 'won') won++; else if (r === 'lost') lost++; else if (r === 'push') push++; else continue;
      if (b.stake != null){ money += profit(b, r); staked += b.stake; }
    }
    return { won, lost, push, money, staked, text: `${won}-${lost}${push ? '-' + push : ''}` };
  }

  const dollars = v => (v < 0 ? '−$' : '+$') + Math.abs(v).toFixed(2);

  function render(){
    const bets = load().sort((a, b) => b.date.localeCompare(a.date));
    const all = record(bets);
    const groups = [
      ['College basketball', b => b.league === 'cbb'], ['NFL', b => b.league === 'nfl'],
      ['Spreads', b => b.type === 'spread'], ['Totals', b => b.type === 'total'],
      ['Moneylines', b => b.type === 'ml'], ['Touchdowns', b => b.type === 'td'],
      ['Model agreed', b => agrees(b) === true], ['Model disagreed', b => agrees(b) === false]
    ].map(([name, test]) => [name, record(bets.filter(test))]).filter(([, r]) => r.won + r.lost + r.push);

    el('mineRecord').innerHTML = `<p style="font-size:28px;margin:4px 0"><b>${all.text}</b></p>
      <p class="help">${all.staked ? `<b class="${all.money >= 0 ? 'good' : ''}">${dollars(all.money)}</b> on $${all.staked.toFixed(2)} staked (${(100 * all.money / all.staked).toFixed(1)}% return)` : 'Add a stake to your bets to see money won or lost.'}
      · ${bets.filter(b => result(b) === 'pending').length} still open</p>` +
      (groups.length ? `<table><thead><tr><th>Group</th><th>Record</th><th>Money</th></tr></thead><tbody>${groups.map(([name, r]) =>
        `<tr><td>${name}</td><td>${r.text}</td><td>${r.staked ? dollars(r.money) : '—'}</td></tr>`).join('')}</tbody></table>` : '');

    const badge = { won: '✅ Won', lost: '❌ Lost', push: '➖ Push', pending: '⏳ Open' };
    el('mineList').innerHTML = bets.length ? bets.map(b => {
      const r = result(b), a = agrees(b);
      const score = b.score ? `Final ${b.score.us}-${b.score.them}` : live[b.id] || '';
      const field = (name, label, value) => `<label class="muted">${label} <input data-f="${name}" type="text" value="${esc(value ?? '')}" style="width:70px"></label>`;
      return `<div data-id="${esc(b.id)}" style="padding:10px 0;border-bottom:1px solid var(--line)">
        <div><b>${esc(describe(b))}</b> · ${badge[r]}${r !== 'pending' && b.stake != null ? ' ' + dollars(profit(b, r)) : ''}</div>
        <div class="muted">${esc(b.date)} · ${esc(b.game)}${score ? ' · ' + esc(score) : ''}${a == null ? '' : a ? ' · model agreed' : ' · model disagreed'}</div>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:6px">
          ${b.type === 'spread' || b.type === 'total' ? field('line', 'Line', b.line) : ''}${field('odds', 'Odds', b.odds)}${field('stake', 'Stake $', b.stake)}
          <select data-f="manual">${[['', 'Grade automatically'], ['won', 'Mark won'], ['lost', 'Mark lost'], ['push', 'Mark push']].map(([v, t]) => `<option value="${v}"${b.manual === v ? ' selected' : ''}>${t}</option>`).join('')}</select>
          <button data-del>Delete</button></div></div>`;
    }).join('') : '<div class="empty">No bets yet. Add your first one above.</div>';
  }

  // ---------- adding a bet ----------
  let games = [];
  async function loadGames(){
    const league = el('mbLeague').value, date = el('mbDate').value;
    el('mbGame').innerHTML = '<option value="">Loading games…</option>';
    try {
      const list = await scoreboard(league, date);
      if (league !== el('mbLeague').value || date !== el('mbDate').value) return;
      games = list.sort((a, b) => a.away.name.localeCompare(b.away.name));
      el('mbGame').innerHTML = `<option value="">${games.length ? 'Pick a game' : 'No games that day'}</option>` +
        games.map(g => `<option value="${esc(g.id)}">${esc(g.away.name)} at ${esc(g.home.name)}</option>`).join('');
    } catch(e){
      games = [];
      el('mbGame').innerHTML = '<option value="">Could not load games</option>';
    }
    choices();
  }

  function choices(){
    const g = games.find(x => x.id === el('mbGame').value), type = el('mbType').value;
    el('mbSide').innerHTML = type === 'total' ? '<option value="over">Over</option><option value="under">Under</option>'
      : g ? `<option value="away">${esc(g.away.name)}</option><option value="home">${esc(g.home.name)}</option>` : '';
    el('mbSide').style.display = type === 'td' ? 'none' : '';
    el('mbPlayer').style.display = type === 'td' ? '' : 'none';
    el('mbLine').style.display = type === 'spread' || type === 'total' ? '' : 'none';
    el('mbLine').placeholder = type === 'total' ? 'Total, like 144.5' : 'Spread, like +9.5';
  }

  async function add(){
    const g = games.find(x => x.id === el('mbGame').value), type = el('mbType').value, league = el('mbLeague').value;
    const line = num(el('mbLine').value.trim()), player = el('mbPlayer').value.trim();
    const problem = !g ? 'Pick a game first.' : (type === 'spread' || type === 'total') && line == null ? 'Type the line.'
      : type === 'td' && !player ? "Type the player's name." : '';
    el('mbMessage').textContent = problem;
    if (problem) return;
    const total = type === 'total', home = el('mbSide').value === 'home';
    const bet = clean({
      league, date: el('mbDate').value, event: g.id, type, line, player,
      team: type === 'td' ? '' : total || home ? g.home.name : g.away.name, side: total ? el('mbSide').value : null,
      game: `${g.away.name} at ${g.home.name}`, odds: num(el('mbOdds').value.trim()), stake: num(el('mbStake').value.replace('$', '').trim()),
      model: type === 'td' ? null : await modelFor(league, g, home, total)
    });
    save([...load(), bet]);
    el('mbLine').value = el('mbPlayer').value = el('mbOdds').value = '';
    el('mbMessage').textContent = 'Saved.';
    render();
    grade();
  }

  // ---------- page wiring ----------
  document.head.insertAdjacentHTML('beforeend', '<style>body.mine main>.tabs:not(#sports),body.mine main>section{display:none!important}#mine{display:none}body.mine #mine{display:block}#mine .card{margin-bottom:14px}#mine input,#mine select{max-width:100%;margin:3px 0}</style>');
  el('sports').insertAdjacentHTML('beforeend', '<button class="tab" data-sport="mine">📒 My Bets</button>');
  document.querySelector('main').insertAdjacentHTML('beforeend', `<div id="mine">
    <div class="card"><h2>My record</h2><div id="mineRecord"></div></div>
    <div class="card"><h2>Add a bet</h2>
      <select id="mbLeague"><option value="cbb">College basketball</option><option value="nfl">NFL</option></select>
      <input type="date" id="mbDate">
      <select id="mbGame"></select>
      <select id="mbType"><option value="spread">Spread</option><option value="total">Total (over/under)</option><option value="ml">Moneyline</option><option value="td">Anytime touchdown</option></select>
      <select id="mbSide"></select>
      <input type="text" id="mbPlayer" placeholder="Player name">
      <input type="text" id="mbLine">
      <input type="text" id="mbOdds" placeholder="Odds (-110)">
      <input type="text" id="mbStake" inputmode="decimal" placeholder="Stake $">
      <button id="mbAdd">Add bet</button> <span class="muted" id="mbMessage"></span></div>
    <div class="card"><h2>My bets</h2><p class="help">Saved on this device only. Spreads, totals and moneylines grade from ESPN final scores. Mark touchdown bets yourself.</p>
      <button id="mineRefresh">Update scores</button> <span class="muted" id="mineStatus"></span><div id="mineList"></div></div></div>`);

  el('mbDate').value = today();
  el('mbLeague').onchange = () => {
    el('mbType').querySelector('[value=td]').disabled = el('mbLeague').value !== 'nfl';
    if (el('mbLeague').value !== 'nfl' && el('mbType').value === 'td') el('mbType').value = 'spread';
    loadGames();
  };
  el('mbDate').onchange = loadGames;
  el('mbGame').onchange = el('mbType').onchange = choices;
  el('mbAdd').onclick = add;
  el('mineRefresh').onclick = grade;
  el('mineList').addEventListener('change', e => {
    const card = e.target.closest('[data-id]'), name = e.target.dataset.f;
    if (!card || !name) return;
    const bets = load(), b = bets.find(x => x.id === card.dataset.id);
    if (!b) return;
    b[name] = name === 'manual' ? e.target.value : num(e.target.value.replace('$', '').trim());
    if (name === 'odds' && b.odds == null) b.odds = -110;
    save(bets);
    render();
  });
  el('mineList').addEventListener('click', e => {
    if (!e.target.matches('[data-del]') || !confirm('Delete this bet?')) return;
    const id = e.target.closest('[data-id]').dataset.id;
    save(load().filter(b => b.id !== id));
    render();
  });

  let opened = false;
  function open(){
    document.body.classList.add('mine');
    render();
    grade();
    if (!opened){ opened = true; el('mbLeague').onchange(); }
  }
  document.querySelectorAll('[data-sport]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.sport === 'mine') open(); else document.body.classList.remove('mine');
  }));

  // A link ending in #addbets=... adds bets to this device. The part after # never reaches the server.
  const link = location.hash.match(/^#addbets=(.+)$/);
  if (link){
    try {
      const incoming = JSON.parse(decodeURIComponent(link[1])).slice(0, 50).map(clean);
      const have = new Set(load().map(b => b.id));
      save([...load(), ...incoming.filter(b => !have.has(b.id))]);
    } catch(e){ console.log('could not read the bets link', e); }
    window.history.replaceState(null, '', location.pathname);
    el('sports').querySelector('[data-sport=mine]').click();
  }
})();
