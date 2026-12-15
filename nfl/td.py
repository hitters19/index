"""Anytime touchdown chances (rushing or receiving) for each player in the upcoming games.
Used by nfl/build.py. A logistic model on goal-line work, usage, expected team points and the defense,
tested by predicting each season with a model fitted only on earlier seasons."""
import re
import numpy as np, pandas as pd

KINDS = ['car', 'gl', 'tgt', 'rz', 'ez']   # carries, carries inside the 5, targets, red zone targets, end zone targets
RECENT, DECAY = 10, 0.82                    # games of history, weight drop per game back
SHRINK = {'car': 10, 'gl': 2.5, 'tgt': 12, 'rz': 2.5, 'ez': 1.5}


def norm(name):
    s = re.sub(r'[^a-z ]', '', str(name).lower())
    return ' '.join(w for w in s.split() if w not in ('jr', 'sr', 'ii', 'iii', 'iv', 'v'))


def implied(spread, total, home):
    """Points the betting line expects from a team. spread is the home margin."""
    return (total + spread if home else total - spread) / 2


def fit(X, y, alpha=3.0):
    mu, sd = X.mean(0), X.std(0) + 1e-9
    Z = np.c_[(X - mu) / sd, np.ones(len(X))]
    pen = np.diag(np.r_[np.full(X.shape[1], alpha), 0])
    b = np.zeros(Z.shape[1])
    for _ in range(25):
        p = 1 / (1 + np.exp(-Z @ b))
        step = np.linalg.solve(Z.T @ (Z * (p * (1 - p))[:, None]) + pen, Z.T @ (y - p) - pen @ b)
        b += step
        if np.abs(step).max() < 1e-7: break
    return lambda A: 1 / (1 + np.exp(-(np.c_[(A - mu) / sd, np.ones(len(A))] @ b)))


def trained(X, y):
    """The model plus a correction so stated chances match how often players really scored."""
    base = fit(X, y)
    def curve(p):
        z = np.log(p / (1 - p))
        return np.c_[z, z ** 2, np.maximum(z, 0) ** 2]
    fix = fit(curve(base(X)), y, alpha=0.5)
    # no past prediction reached 70% in testing, so nothing above that can be checked
    return lambda A: np.minimum(fix(curve(base(A))), 0.7)


OTHER = 0.25   # touchdowns per game from defense, returns and players with no usual role


def first_chances(p):
    """Chance each player scores the game's first touchdown, from everyone's anytime chances."""
    rate = -np.log1p(-p)
    total = rate.sum() + OTHER
    return rate / total * (1 - np.exp(-total))


def build(src, season, games, upcoming, ruled_out, questionable):
    """games: nflverse schedule. upcoming: list of projection dicts (from build.py).
    Returns ({game_id: [player rows]}, backtest)."""
    years = range(season - 4, season + 1)
    cols = ['game_id', 'posteam', 'defteam', 'yardline_100', 'air_yards', 'rush_attempt', 'pass_attempt', 'qb_kneel',
            'two_point_attempt', 'rusher_player_id', 'receiver_player_id', 'rush_touchdown', 'pass_touchdown',
            'play_id', 'touchdown', 'td_player_id']
    p = pd.concat(pd.read_csv(src(f'pbp/play_by_play_{y}.csv.gz'), usecols=cols, low_memory=False) for y in years)
    firsts = (p[(p.touchdown == 1) & p.td_player_id.notna()].sort_values('play_id')
              .drop_duplicates('game_id').set_index('game_id').td_player_id.to_dict())
    p = p[(p.two_point_attempt != 1) & (p.qb_kneel != 1) & p.posteam.notna()]
    r = p[(p.rush_attempt == 1) & p.rusher_player_id.notna()]
    t = p[(p.pass_attempt == 1) & p.receiver_player_id.notna()]
    r = r.assign(player=r.rusher_player_id, car=1, gl=(r.yardline_100 <= 5).astype(int), tgt=0, rz=0, ez=0,
                 td=r.rush_touchdown.fillna(0))
    t = t.assign(player=t.receiver_player_id, car=0, gl=0, tgt=1, rz=(t.yardline_100 <= 20).astype(int),
                 ez=(t.air_yards >= t.yardline_100).astype(int), td=t.pass_touchdown.fillna(0))
    plays = pd.concat([r, t])
    use = plays.groupby(['game_id', 'posteam', 'defteam', 'player'])[KINDS + ['td']].sum().reset_index()
    team_tot = use.groupby(['game_id', 'posteam'])[KINDS].sum()

    who = pd.concat(pd.read_csv(src(f'stats_player/stats_player_week_{y}.csv'), low_memory=False,
                                usecols=['player_id', 'player_display_name', 'position']) for y in years)
    who = who.dropna(subset=['player_id']).drop_duplicates('player_id', keep='last').set_index('player_id')
    names, positions = who.player_display_name.to_dict(), who.position.to_dict()

    snaps = pd.concat(pd.read_csv(src(f'snap_counts/snap_counts_{y}.csv'), low_memory=False,
                                  usecols=['game_id', 'team', 'player', 'offense_snaps']) for y in years)
    snaps = snaps[snaps.offense_snaps > 0]
    by_name = {}
    for pid, name in names.items():
        by_name.setdefault(norm(name), set()).add(pid)
    touched = set(use.player)

    info = games.set_index('game_id')
    used = {(row.game_id, row.player): row for row in use.itertuples(index=False)}
    played = {(x.game_id, x.player): x.posteam for x in use.itertuples(index=False)}
    for s in snaps.itertuples(index=False):                 # players who were on the field without a touch
        for pid in by_name.get(norm(s.player), ()):
            if pid in touched: played.setdefault((s.game_id, pid), s.team)

    appearances = {}                                        # game_id -> [(player, team)]
    for (gid, pid), team in played.items():
        if gid in info.index: appearances.setdefault(gid, []).append((pid, team))

    order = sorted(appearances, key=lambda gid: (info.gameday[gid], gid))
    history = {}       # player -> [(team, counts, team totals, touchdowns)]
    last_seen = {}     # player -> (team, team game number)
    last_season = {}   # player -> season of their last game
    team_games = {}    # team -> games so far
    allowed = {}       # defense -> [(rushing, WR, TE, RB receiving) touchdowns allowed]

    def shares(pid):
        h = history.get(pid, [])[-RECENT:]
        w = DECAY ** np.arange(len(h))[::-1]
        out = {}
        for k in KINDS:
            got = sum(wi * x[1][k] for wi, x in zip(w, h))
            of = sum(wi * x[2][k] for wi, x in zip(w, h))
            out[k] = got / (of + SHRINK[k])
        long = history.get(pid, [])[-20:]
        out['tdrate'] = (sum(x[3] for x in long) + 1.0) / (len(long) + 6)
        out['n'] = len(h)
        return out

    def defense(team, pos):
        h = allowed.get(team, [])[-12:]
        i = {'WR': 1, 'TE': 2}.get(pos, 3)
        league = [x for v in allowed.values() for x in v[-12:]]
        if not league: return 1.0, 1.0
        lr, lc = np.mean([x[0] for x in league]), np.mean([x[i] for x in league])
        rush = (sum(x[0] for x in h) + 6 * lr) / (len(h) + 6) / max(lr, 0.05)
        recv = (sum(x[i] for x in h) + 6 * lc) / (len(h) + 6) / max(lc, 0.05)
        return rush, recv

    def candidates(pids, team, opp, points):
        """Feature rows for one team. Shares are rescaled so work of absent players moves to those available."""
        rows = []
        for pid in pids:
            s = shares(pid)
            if s['n'] and s['car'] + s['tgt'] > 0.01:
                rows.append((pid, s))
        total = {k: sum(s[k] for _, s in rows) for k in KINDS}
        for _, s in rows:
            for k in KINDS:
                if total[k] > 0: s[k] = min(s[k] * min(max(0.93 / total[k], 0.7), 1.5), 0.95)
        out = []
        tds = max(points, 6) / 8.0                        # rough rushing + receiving touchdowns expected
        for pid, s in rows:
            pos = positions.get(pid, '')
            dr, dc = defense(opp, pos)
            rush = tds * (0.55 * s['gl'] + 0.45 * s['car'])
            recv = tds * (0.4 * s['ez'] + 0.25 * s['rz'] + 0.35 * s['tgt'])
            x = [np.log(max(points, 6)), rush, recv, s['car'], s['gl'], s['tgt'], s['rz'], s['ez'], s['tdrate'],
                 rush * dr, recv * dc, np.sqrt(rush * dr), np.sqrt(recv * dc), np.sqrt(rush + recv), min(s['n'], 6), pos == 'QB', pos == 'RB', pos == 'WR', pos == 'TE']
            out.append((pid, s, np.array(x, dtype=float)))
        return out

    X, y, meta = [], [], []
    for gid in order:
        g = info.loc[gid]
        by_team = {}
        for pid, team in appearances[gid]:
            by_team.setdefault(team, []).append(pid)
        for team, pids in by_team.items():
            home = team == g.home_team
            opp = g.away_team if home else g.home_team
            if pd.notna(g.spread_line) and pd.notna(g.total_line) and g.season > season - 4:
                for pid, s, x in candidates(pids, team, opp, implied(g.spread_line, g.total_line, home)):
                    row = used.get((gid, pid))
                    X.append(x); y.append(float(row is not None and row.td > 0))
                    meta.append((int(g.season), gid, team, pid))
        # only now add this game to the history, so nothing sees its own result
        for team, pids in by_team.items():
            opp = g.away_team if team == g.home_team else g.home_team
            if (gid, team) not in team_tot.index: continue
            totals = team_tot.loc[(gid, team)].to_dict()
            team_games[team] = team_games.get(team, 0) + 1
            conceded = [0, 0, 0, 0]
            for pid in pids:
                row = used.get((gid, pid))
                counts = {k: getattr(row, k) if row else 0 for k in KINDS}
                td = row.td if row else 0
                history.setdefault(pid, []).append((team, counts, totals, td))
                last_seen[pid] = (team, team_games[team])
                last_season[pid] = int(info.season[gid])
                if row and td:
                    if row.car and not row.tgt: conceded[0] += td
                    else: conceded[{'WR': 1, 'TE': 2}.get(positions.get(pid), 3)] += td
            allowed.setdefault(opp, []).append(tuple(conceded))

    X, y = np.array(X), np.array(y)
    seasons = np.array([m[0] for m in meta])

    # ---- backtest: each season predicted from earlier seasons only ----
    pred = np.full(len(y), np.nan)
    for s in sorted(set(seasons))[1:]:
        pred[seasons == s] = trained(X[seasons < s], y[seasons < s])(X[seasons == s])
    ok = ~np.isnan(pred)
    buckets = []
    for lo, hi in [(0, .1), (.1, .2), (.2, .3), (.3, .4), (.4, .5), (.5, .6), (.6, 1.01)]:
        m = ok & (pred >= lo) & (pred < hi)
        if m.sum():
            buckets.append({'lo': lo, 'hi': min(hi, 1), 'n': int(m.sum()),
                            'predicted': float(pred[m].mean()), 'actual': float(y[m].mean())})
    tops = {}
    for i in np.where(ok)[0]:
        key = (meta[i][1], meta[i][2])
        if key not in tops or pred[i] > pred[tops[key]]: tops[key] = i
    top = list(tops.values())
    backtest = {'players': int(ok.sum()), 'buckets': buckets, 'seasons': sorted(int(s) for s in set(seasons[ok])),
                'topChance': float(pred[top].mean()), 'topScored': float(y[top].mean()), 'teamGames': len(top)}

    # ---- first touchdown: same test, game by game ----
    by_game = {}
    for i in np.where(ok)[0]:
        by_game.setdefault(meta[i][1], []).append(i)
    fp, fy, best = [], [], []
    for gid, idx in by_game.items():
        chance = first_chances(pred[idx])
        hit = np.array([float(meta[i][3] == firsts.get(gid)) for i in idx])
        fp += list(chance); fy += list(hit)
        best.append(hit[np.argsort(-chance)[:3]])
    fp, fy, best = np.array(fp), np.array(fy), np.array(best)
    backtest['first'] = {
        'games': len(by_game), 'top1': float(best[:, 0].mean()), 'top3': float(best.sum(1).mean()),
        'buckets': [{'lo': lo, 'hi': hi, 'n': int(m.sum()), 'predicted': float(fp[m].mean()), 'actual': float(fy[m].mean())}
                    for lo, hi in [(0, .05), (.05, .1), (.1, .15), (.15, .2), (.2, 1)]
                    for m in [(fp >= lo) & (fp < hi)] if m.sum()]}

    # ---- upcoming games ----
    model = trained(X, y)
    try:
        dc = pd.read_csv(src(f'depth_charts/depth_charts_{season}.csv'), usecols=['dt', 'team', 'gsis_id'])
        dc = dc[dc.dt == dc.groupby('team').dt.transform('max')].dropna(subset=['gsis_id'])
        current = dict(zip(dc.gsis_id, dc.team))
    except Exception as e:
        print('depth chart unavailable for scorers', e)
        current = {}
    # weekly rosters: who is on injured reserve, and who has just come back from it
    status, back = {}, set()
    try:
        ro = pd.read_csv(src(f'weekly_rosters/roster_weekly_{season}.csv'), usecols=['gsis_id', 'team', 'week', 'status'],
                         low_memory=False).dropna(subset=['gsis_id']).sort_values('week')
        latest = ro.drop_duplicates('gsis_id', keep='last')
        latest = latest[latest.week >= ro.week.max() - 1]
        status = dict(zip(latest.gsis_id, latest.status))
        current.update(zip(latest.gsis_id, latest.team))
        reserve = set(ro[ro.status == 'RES'].gsis_id)
        hurt = pd.read_csv(src(f'injuries/injuries_{season}.csv'), usecols=['gsis_id', 'report_status'])
        reserve |= set(hurt[hurt.report_status.isin(['Out', 'Doubtful'])].gsis_id)
        back = {pid for pid in reserve if status.get(pid) == 'ACT'}
    except Exception as e:
        print('rosters unavailable for scorers', e)

    def recent(pid):
        old, number = last_seen[pid]
        return team_games.get(old, 0) - number < 3

    out = {}
    for game in upcoming:
        row = info.loc[game['id']]
        # use the betting line for expected points when the schedule file has it, otherwise the model
        line = pd.notna(row.spread_line) and pd.notna(row.total_line)
        spread, total = (row.spread_line, row.total_line) if line else (game['margin'], game['total'])
        rows, sides = [], []
        for side in ('home', 'away'):
            team, opp = game[side], game['away' if side == 'home' else 'home']
            gone = {norm(n) for n in ruled_out.get((season, game['week'], team), set())}
            doubt = {norm(n) for n in questionable.get((season, game['week'], team), set())}
            pids = [pid for pid, (old, number) in last_seen.items()
                    if current.get(pid, old) == team and status.get(pid) not in ('RES', 'RET', 'CUT')
                    and (recent(pid) or (pid in back and last_season[pid] >= season - 1 and positions.get(pid) != 'QB'))
                    and norm(names.get(pid, '')) not in gone]
            cands = candidates(pids, team, opp, implied(spread, total, side == 'home'))
            if not cands: continue
            probs = model(np.array([c[2] for c in cands]))
            sides.append((team, doubt, probs, cands))
        # the first touchdown depends on everyone in the game, so work it out with both teams together
        both = first_chances(np.concatenate([v[2] for v in sides])) if len(sides) == 2 else None
        start = 0
        for team, doubt, probs, cands in sides:
            firsts_here = both[start:start + len(probs)] if both is not None else [0] * len(probs)
            start += len(probs)
            ranked = sorted(zip(probs, firsts_here, cands), key=lambda v: -v[0])[:10]
            for prob, first, (pid, s, _) in ranked:
                name = names.get(pid)
                if not name or prob < 0.05: continue
                rows.append([name, team, positions.get(pid, ''), round(float(prob), 3), round(float(s['gl']), 2),
                             round(float(s['car']), 2), round(float(s['tgt']), 2), int(norm(name) in doubt),
                             round(float(first), 3), int(not recent(pid))])
        out[game['id']] = sorted(rows, key=lambda v: -v[3])
    return out, backtest
