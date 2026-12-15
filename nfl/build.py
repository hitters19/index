"""Builds nfl.json: ratings from play-by-play, projections, weather and an honest backtest.
Run by .github/workflows/nfl.yml. Data: nflverse (github.com/nflverse), weather: api.weather.gov"""
import td
import json, sys, time, datetime as dt, urllib.request
from zoneinfo import ZoneInfo
import pandas as pd, numpy as np

ET = ZoneInfo('America/New_York')
NOW = dt.datetime.now(ET)
SEASON = NOW.year if NOW.month >= 3 else NOW.year - 1
BASE = 'https://github.com/nflverse/nflverse-data/releases/download/'
D = sys.argv[1] + '/' if len(sys.argv) > 1 else None

def src(path):
    name = path.split('/')[-1].replace('play_by_play_', 'pbp').replace('ftn_charting_', 'ftn').replace('pbp_participation_', 'part').replace('injuries_', 'inj').replace('snap_counts_', 'snap').replace('depth_charts_', 'dc').replace('stats_player_week_', 'ps').replace('roster_weekly_', 'rost')
    return D + name if D else BASE + path

cols=['game_id','posteam','defteam','play_type','epa','success','wp','qb_dropback','passer_player_id','rusher_player_id','qb_scramble']
p=pd.concat(pd.read_csv(src(f'pbp/play_by_play_{y}.csv.gz'),usecols=cols,low_memory=False) for y in range(SEASON-4,SEASON+1))
p=p[p.play_type.isin(['pass','run'])&p.epa.notna()]
core=p[p.wp.between(.05,.95)]
def agg(df,name):
    return df.groupby(['game_id','posteam','defteam'])[name[0]].mean().rename(name[1])
tg=pd.concat([agg(core[core.qb_dropback==1],('epa','pass')),agg(core[core.qb_dropback==0],('epa','rush')),agg(core,('success','succ')),
   p.groupby(['game_id','posteam','defteam']).size().rename('plays')],axis=1).reset_index()
g=pd.read_csv(src('schedules/games.csv'),low_memory=False)
g=g[g.season>=SEASON-4].copy(); g['date']=pd.to_datetime(g.gameday)
info=g.set_index('game_id')
tg['date']=tg.game_id.map(info.date); tg['season']=tg.game_id.map(info.season)
tg['home']=np.where(tg.posteam==tg.game_id.map(info.home_team),1,-1)*np.where(tg.game_id.map(info.location)=='Neutral',0,1)
tg['pts']=np.where(tg.posteam==tg.game_id.map(info.home_team),tg.game_id.map(info.home_score),tg.game_id.map(info.away_score))
teams=sorted(set(tg.posteam)); ix={t:i for i,t in enumerate(teams)}; n=len(teams)
def ratings(prior,date,season,half,lam,carry):
    w=0.5**((date-prior.date).dt.days.values/half)*carry**(season-prior.season.values)
    X=np.zeros((len(prior),2*n+2)); r=np.arange(len(prior))
    X[r,prior.posteam.map(ix).values]=1; X[r,n+prior.defteam.map(ix).values]=1
    X[:,-2]=prior.home.values; X[:,-1]=1
    pen=np.r_[np.full(2*n,lam),0.01,0]
    A=X.T@(X*w[:,None])+np.diag(pen)
    return {m:np.linalg.solve(A,X.T@(w*prior[m].fillna(prior[m].mean()).values)) for m in ['pass','rush','succ','plays','pts']}
def features(half,lam,carry,upto=None):
    rows=[]
    for (season,week),wk in g[g.season>=SEASON-3].groupby(['season','week'],sort=True):
        date=wk.date.min(); prior=tg[tg.date<date]
        if not len(prior): continue
        R=ratings(prior,date,season,half,lam,carry)
        for _,x in wk.iterrows():
            h,a=ix[x.home_team],ix[x.away_team]; site=0 if x.location=='Neutral' else 1
            f={'game_id':x.game_id,'season':season,'week':week,'site':site,'rest':x.home_rest-x.away_rest}
            for m,c in R.items():
                hv=c[h]+c[n+a]; av=c[a]+c[n+h]
                f[m+'_d']=hv-av; f[m+'_s']=hv+av
            out=x.roof in ('outdoors','open')
            f['dome']=0 if out else 1
            f['wind']=max((x.wind if pd.notna(x.wind) else 8)-10,0) if out else 0
            f['cold']=max(40-(x.temp if pd.notna(x.temp) else 55),0) if out else 0
            f.update(margin=x.result,total=x.total,sl=x.spread_line,tl=x.total_line)
            rows.append(f)
    return pd.DataFrame(rows)
MF=['site','rest','pts_d','pass_d','rush_d','succ_d']
TF=['pts_s','pass_s','rush_s','succ_s','plays_s','dome','wind','cold']
def fit(F,cols,target,alpha=5.0):
    X=F[cols].values.astype(float); y=F[target].values.astype(float)
    mu=X.mean(0); sd=X.std(0)+1e-9; Z=np.c_[(X-mu)/sd,np.ones(len(X))]
    pen=np.diag(np.r_[np.full(len(cols),alpha),0])
    b=np.linalg.solve(Z.T@Z+pen,Z.T@y)
    return lambda G: np.c_[(G[cols].values.astype(float)-mu)/sd,np.ones(len(G))]@b

# ---------- quarterbacks ----------
q = core[core.qb_dropback == 1].copy()
q['qb'] = np.where(q.qb_scramble == 1, q.rusher_player_id, q.passer_player_id)
q['date'] = q.game_id.map(info.date)
q = q.dropna(subset=['qb']).groupby(['qb', 'date'])['epa'].agg(['sum', 'count']).reset_index()
hist = {k: v for k, v in q.groupby('qb')}

def qb_rating(qb, date):
    h = hist.get(qb)
    if h is None: return -0.05
    h = h[h.date < date]
    w = 0.5 ** ((date - h.date).dt.days.values / 365)
    return ((h['sum'].values * w).sum() - 10) / ((h['count'].values * w).sum() + 200)

long = pd.concat([g[['date', s + '_team', s + '_qb_id', s + '_qb_name']].set_axis(['date', 'team', 'qb', 'name'], axis=1)
                  for s in ['home', 'away']]).dropna().sort_values('date')

def starter(team, qb, name, date):
    """(change versus recent starters, name). Unlisted starter = whoever started last."""
    past = long[(long.team == team) & (long.date < date)].tail(8)
    if not len(past): return 0.0, None
    if pd.isna(qb): qb, name = past.qb.iloc[-1], past['name'].iloc[-1]
    return qb_rating(qb, date) - np.mean([qb_rating(x, date) for x in past.qb]), name

# ---------- features and backtest ----------
F = features(240, 8, 0.3)
x = g.set_index('game_id')
qbs = {i: (starter(x.home_team[i], x.home_qb_id[i], x.home_qb_name[i], x.date[i]),
           starter(x.away_team[i], x.away_qb_id[i], x.away_qb_name[i], x.date[i])) for i in F.game_id}
F['qb_d'] = [qbs[i][0][0] - qbs[i][1][0] for i in F.game_id]
F['qb_s'] = [qbs[i][0][0] + qbs[i][1][0] for i in F.game_id]

# ---------- missing players: share of recent snaps ruled Out or Doubtful (quarterbacks handled above) ----------
seasons = range(SEASON - 3, SEASON + 1)
snaps = pd.concat(pd.read_csv(src(f'snap_counts/snap_counts_{y}.csv'), low_memory=False,
                  usecols=['game_id', 'team', 'player', 'position', 'offense_pct', 'defense_pct']) for y in seasons)
snaps['date'] = snaps.game_id.map(info.date)
snaps = {t: v for t, v in snaps.dropna(subset=['date']).groupby('team')}
reports = []
for y in seasons:
    try:
        reports.append(pd.read_csv(src(f'injuries/injuries_{y}.csv'), low_memory=False,
                       usecols=['season', 'week', 'team', 'full_name', 'position', 'report_status']))
    except Exception as e:
        if y != SEASON: raise
        print('injury report unavailable', e)
reports = pd.concat(reports)
ruled_out = reports[reports.report_status.isin(['Out', 'Doubtful'])].groupby(['season', 'week', 'team']).full_name.apply(set).to_dict()

def missing(team, season, week, date):
    names, s = ruled_out.get((season, week, team)), snaps.get(team)
    if not names or s is None: return 0.0, 0.0
    s = s[(s.date < date) & (s.date > date - pd.Timedelta(days=70)) & (s.position != 'QB')]
    played = max(s.game_id.nunique(), 1); s = s[s.player.isin(names)]
    return float(s.offense_pct.sum()) / played, float(s.defense_pct.sum()) / played

lost = {i: (missing(x.home_team[i], x.season[i], x.week[i], x.date[i]), missing(x.away_team[i], x.season[i], x.week[i], x.date[i])) for i in F.game_id}
F['injo_d'] = [lost[i][0][0] - lost[i][1][0] for i in F.game_id]
F['injd_d'] = [lost[i][0][1] - lost[i][1][1] for i in F.game_id]
F['injo_s'] = [lost[i][0][0] + lost[i][1][0] for i in F.game_id]
F['injd_s'] = [lost[i][0][1] + lost[i][1][1] for i in F.game_id]
MF = MF + ['qb_d', 'injo_d', 'injd_d']
TF = TF + ['qb_s', 'injo_s', 'injd_s']
done = F[F.margin.notna() & F.sl.notna() & F.tl.notna()]

def walk(cols, target):
    """Each season predicted by a model trained only on earlier seasons."""
    out = []
    for s in sorted(done.season.unique())[1:]:
        te = done[done.season == s]
        out.append(te.assign(pred=fit(done[done.season < s], cols, target)(te)))
    return pd.concat(out)

def summary(B, target, line):
    y, L, pred = B[target].values, B[line].values, B.pred.values
    side = np.sign(pred - L); rows = []
    for th in [0, 2, 3, 5]:
        m = (np.abs(pred - L) >= th) & (y != L) & (side != 0)
        w = int((np.sign(y - L) == side)[m].sum())
        rows.append({'edge': th, 'wins': w, 'losses': int(m.sum()) - w})
    d, r = pred - L, y - L
    return {'games': len(B), 'modelError': float(np.abs(pred - y).mean()), 'marketError': float(np.abs(L - y).mean()),
            'weight': float(np.clip((d * r).sum() / (d * d).sum(), 0, 1)), 'records': rows}

backtest = {'spread': summary(walk(MF, 'margin'), 'margin', 'sl'), 'total': summary(walk(TF, 'total'), 'total', 'tl'),
            'seasons': sorted(int(s) for s in done.season.unique())[1:]}

# ---------- how often each final margin / total happens (captures 3 and 7) ----------
h = pd.read_csv(src('schedules/games.csv'), low_memory=False)
h = h[(h.season >= 2010) & h.result.notna() & h.spread_line.notna() & h.total_line.notna()]
lines = np.r_[h.spread_line.values, -h.spread_line.values]
margins = np.r_[h.result.values, -h.result.values].astype(int)

def key_weights(values, centers, lo, hi):
    """How much more (or less) often each number occurs than a smooth curve predicts."""
    nums = np.arange(lo, hi + 1)
    sd = float(np.std(values - centers))
    smooth = np.exp(-0.5 * ((nums[:, None] - centers[None, :]) / sd) ** 2)
    smooth = (smooth / smooth.sum(axis=0)).sum(axis=1)
    seen = np.bincount(np.clip(values, lo, hi) - lo, minlength=len(nums))
    weight = (seen + 3) / (smooth + 3)   # shrink rare numbers toward 1
    return {'lo': lo, 'sd': round(sd, 2), 'key': [round(float(v), 3) for v in weight]}

dist = {'margin': key_weights(margins, lines, -45, 45),
        'total': key_weights(h.total.values.astype(int), h.total_line.values, 0, 100)}

# ---------- weather ----------
STADIUMS = {'ARI': (33.53, -112.26), 'ATL': (33.76, -84.40), 'BAL': (39.28, -76.62), 'BUF': (42.77, -78.79),
    'CAR': (35.23, -80.85), 'CHI': (41.86, -87.62), 'CIN': (39.10, -84.52), 'CLE': (41.51, -81.70),
    'DAL': (32.75, -97.09), 'DEN': (39.74, -105.02), 'DET': (42.34, -83.05), 'GB': (44.50, -88.06),
    'HOU': (29.68, -95.41), 'IND': (39.76, -86.16), 'JAX': (30.32, -81.64), 'KC': (39.05, -94.48),
    'LA': (33.95, -118.34), 'LAC': (33.95, -118.34), 'LV': (36.09, -115.18), 'MIA': (25.96, -80.24),
    'MIN': (44.97, -93.26), 'NE': (42.09, -71.26), 'NO': (29.95, -90.08), 'NYG': (40.81, -74.07),
    'NYJ': (40.81, -74.07), 'PHI': (39.90, -75.17), 'PIT': (40.45, -80.02), 'SEA': (47.60, -122.33),
    'SF': (37.40, -121.97), 'TB': (27.98, -82.50), 'TEN': (36.17, -86.77), 'WAS': (38.91, -76.86)}

# US National Weather Service: free, no key. Hourly forecasts reach about 6 days ahead.
_hourly = {}

def nws(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'cbb-edge (github.com/hitters19/index)', 'Accept': 'application/geo+json'})
    return json.load(urllib.request.urlopen(req, timeout=30))['properties']

def hourly(team):
    if team not in _hourly:
        lat, lon = STADIUMS[team]
        for attempt in range(3):
            try:
                _hourly[team] = nws(nws(f'https://api.weather.gov/points/{lat},{lon}')['forecastHourly'])['periods']
                break
            except Exception as e:
                print('weather failed', team, e); time.sleep(3)
    return _hourly.get(team, [])

def forecast(team, kickoff):
    hours = [p for p in hourly(team)
             if 0 <= (dt.datetime.fromisoformat(p['startTime']) - kickoff).total_seconds() < 3 * 3600]
    if not hours: return None
    wind = [max(int(n) for n in p['windSpeed'].split() if n.isdigit()) for p in hours]
    return {'temp': round(float(np.mean([p['temperature'] for p in hours]))), 'wind': round(float(np.mean(wind))),
            'rain': max((p.get('probabilityOfPrecipitation') or {}).get('value') or 0 for p in hours)}

# ---------- upcoming games ----------
try: old = json.load(open('nfl.json'))
except Exception: old = {}
log = old.get('log', {})

def kickoff_of(r):
    return dt.datetime.strptime(f'{r.gameday} {r.gametime}', '%Y-%m-%d %H:%M').replace(tzinfo=ET)

try:
    depth = pd.read_csv(src(f'depth_charts/depth_charts_{SEASON}.csv'), usecols=['dt', 'team', 'player_name', 'gsis_id', 'pos_abb', 'pos_rank'])
    depth = depth[depth.pos_abb == 'QB']
    depth = depth[depth.dt == depth.groupby('team').dt.transform('max')].sort_values('pos_rank')
except Exception as e:
    print('depth chart unavailable', e); depth = None

def backup(team, unavailable):
    if depth is None: return None
    for q_ in depth[depth.team == team].itertuples():
        if q_.player_name not in unavailable: return q_.gsis_id, q_.player_name
    return None

upcoming = [(r, kickoff_of(r)) for r in g[g.result.isna() & g.gametime.notna()].itertuples()]
upcoming = [(r, k) for r, k in upcoming if NOW < k < NOW + dt.timedelta(days=9)]
margin_model, total_model = fit(done, MF, 'margin'), fit(done, TF, 'total')
games = []
for r, k in upcoming:
    row = F[F.game_id == r.game_id].copy()
    if not len(row): continue
    outdoors = r.roof in ('outdoors', 'open')
    weather = forecast(r.home_team, k) if outdoors and r.location != 'Neutral' else None
    if weather:
        row['wind'], row['cold'] = max(weather['wind'] - 10, 0), max(40 - weather['temp'], 0)
    (hq, hname), (aq, aname) = qbs[r.game_id]
    # if the assumed starter is ruled out, use the next quarterback on the depth chart
    switched, out_flags = [], {}
    sides = []
    for side, team, name, q_ in [('home', r.home_team, hname, hq), ('away', r.away_team, aname, aq)]:
        gone = ruled_out.get((r.season, r.week, team), set())
        out_flags[side] = name in gone
        if name in gone:
            sub = backup(team, gone)
            if sub:
                switched.append(f'{team}: {sub[1]} replaces {name}')
                q_, name = starter(team, sub[0], sub[1], x.date[r.game_id])
                out_flags[side] = False
        sides.append((q_, name))
    (hq, hname), (aq, aname) = sides
    row['qb_d'], row['qb_s'] = hq - aq, hq + aq
    item = {'id': r.game_id, 'week': int(r.week), 'date': r.gameday, 'kickoff': k.isoformat(), 'home': r.home_team, 'away': r.away_team,
            'margin': float(margin_model(row)[0]), 'total': float(total_model(row)[0]), 'neutral': r.location == 'Neutral',
            'dome': not outdoors, 'weather': weather, 'homeRest': int(r.home_rest), 'awayRest': int(r.away_rest),
            'homeQb': hname, 'awayQb': aname, 'qbChange': float(row.qb_d.iloc[0]),
            'qbSwitch': switched, 'homeQbOut': out_flags['home'], 'awayQbOut': out_flags['away']}
    healthy = row.assign(injo_d=0.0, injd_d=0.0, injo_s=0.0, injd_s=0.0)
    item['injuryMargin'] = item['margin'] - float(margin_model(healthy)[0])
    item['injuryTotal'] = item['total'] - float(total_model(healthy)[0])
    games.append(item)
    log[r.game_id] = {'margin': item['margin'], 'total': item['total']}  # frozen once the game starts

# live record: the last projection made before kickoff, graded against the closing line
live = {'spread': [0, 0, 0], 'total': [0, 0, 0]}
for gid, p in log.items():
    if gid not in x.index or pd.isna(x.result[gid]): continue
    for key, mine, line, actual in [('spread', p['margin'], x.spread_line[gid], x.result[gid]),
                                    ('total', p['total'], x.total_line[gid], x.total[gid])]:
        if pd.isna(line): continue
        v = np.sign(mine - line) * np.sign(actual - line)
        live[key][0 if v > 0 else 1 if v < 0 else 2] += 1

# ---------- team play-by-play profile (this season) ----------
now = tg[tg.season == SEASON]
opp = now.rename(columns={'posteam': 'x', 'defteam': 'posteam'})
off = now.groupby('posteam')[['pass', 'rush', 'succ', 'pts']].mean()
dfn = opp.groupby('posteam')[['pass', 'rush', 'succ', 'pts']].mean()
profile = {t: {'off': {k: round(float(v), 3) for k, v in off.loc[t].items()},
               'def': {k: round(float(v), 3) for k, v in dfn.loc[t].items()}} for t in off.index}

# ---------- matchup detail: shown on the page, not used in projections (testing found no gain) ----------
def season_plays(season):
    d = pd.read_csv(src(f'pbp/play_by_play_{season}.csv.gz'), low_memory=False,
                    usecols=['game_id', 'play_id', 'posteam', 'defteam', 'play_type', 'qb_dropback', 'epa', 'wp'])
    return d[d.play_type.isin(['pass', 'run']) & d.epa.notna() & d.posteam.notna() & d.wp.between(.05, .95)]

def ranked(series, best_is_high):
    r = series.rank(ascending=not best_is_high, method='min')
    return {t: [round(float(series[t]), 3), int(r[t])] for t in series.index}

def split_by(d, flag, side):
    """EPA per dropback when the flag is true / false, and how often it is true."""
    out = {}
    for t, x in d.dropna(subset=[flag]).groupby(side):
        yes, no = x[x[flag] == 1].epa, x[x[flag] == 0].epa
        out[t] = {'rate': round(float(x[flag].mean()), 3), 'yes': round(float(yes.mean()), 3) if len(yes) >= 20 else None,
                  'no': round(float(no.mean()), 3) if len(no) >= 20 else None}
    return out

matchups = {'ranks': {}, 'blitz': None, 'coverage': None}
cur = season_plays(SEASON)
db_, run = cur[cur.qb_dropback == 1], cur[cur.qb_dropback == 0]
for key, frame in [('pass', db_), ('rush', run)]:
    matchups['ranks']['off_' + key] = ranked(frame.groupby('posteam').epa.mean(), True)
    matchups['ranks']['def_' + key] = ranked(frame.groupby('defteam').epa.mean(), False)

try:  # blitzes: this season (FTN charting via nflverse)
    b = pd.read_csv(src(f'ftn_charting/ftn_charting_{SEASON}.csv'), usecols=['nflverse_game_id', 'nflverse_play_id', 'n_blitzers'])
    b = db_.merge(b.rename(columns={'nflverse_game_id': 'game_id', 'nflverse_play_id': 'play_id'}), on=['game_id', 'play_id'])
    b['blitz'] = (b.n_blitzers > 0).astype(float)
    matchups['blitz'] = {'season': SEASON, 'offense': split_by(b, 'blitz', 'posteam'), 'defense': split_by(b, 'blitz', 'defteam')}
except Exception as e:
    print('blitz data unavailable', e)

for season in (SEASON, SEASON - 1):  # coverage is usually published after a season ends
    try:
        c = pd.read_csv(src(f'pbp_participation/pbp_participation_{season}.csv'), low_memory=False,
                        usecols=['nflverse_game_id', 'play_id', 'defense_man_zone_type', 'defense_coverage_type'])
        c = (db_ if season == SEASON else season_plays(season).query('qb_dropback == 1')).merge(
            c.rename(columns={'nflverse_game_id': 'game_id'}), on=['game_id', 'play_id'])
        c['man'] = c.defense_man_zone_type.map({'MAN_COVERAGE': 1.0, 'ZONE_COVERAGE': 0.0})
        c = c.dropna(subset=['man'])
        calls = {t: x.defense_coverage_type.value_counts(normalize=True).head(4).round(3).to_dict() for t, x in c.groupby('defteam')}
        versus = {t: {k: round(float(v.epa.mean()), 3) for k, v in x.groupby('defense_coverage_type') if len(v) >= 20}
                  for t, x in c.groupby('posteam')}
        matchups['coverage'] = {'season': season, 'offense': split_by(c, 'man', 'posteam'), 'defense': split_by(c, 'man', 'defteam'),
                                'calls': calls, 'versus': versus}
        break
    except Exception as e:
        print('coverage data unavailable', season, e)

# ---------- official injury report for each upcoming game (shown and flagged, not modeled) ----------
injury_status = None
try:
    inj = pd.read_csv(src(f'injuries/injuries_{SEASON}.csv'), low_memory=False,
                      usecols=['week', 'team', 'full_name', 'position', 'report_status'])
    inj = inj[inj.report_status.isin(['Out', 'Doubtful', 'Questionable'])]
    order = {'Out': 0, 'Doubtful': 1, 'Questionable': 2}
    for game in games:
        for side in ('home', 'away'):
            rows = inj[(inj.week == game['week']) & (inj.team == game[side])]
            rows = rows.sort_values('report_status', key=lambda c: c.map(order))
            game[side + 'Injuries'] = [[r.full_name, r.position, r.report_status] for r in rows.itertuples()]
    injury_status = NOW.isoformat()
except Exception as e:
    print('injury report unavailable', e)

# ---------- anytime touchdown chances (a failure here must not stop the rest of the update) ----------
td_test = None
try:
    doubtful = reports[reports.report_status == 'Questionable'].groupby(['season', 'week', 'team']).full_name.apply(set).to_dict()
    scorers, td_test = td.build(src, SEASON, g, games, ruled_out, doubtful)
    for game in games:
        game['scorers'] = scorers.get(game['id'], [])
except Exception as e:
    print('touchdown model failed', repr(e))

json.dump({'tdBacktest': td_test, 'injuriesChecked': injury_status, 'matchups': matchups, 'updated': NOW.isoformat(), 'season': SEASON, 'games': games, 'teams': profile, 'backtest': backtest,
           'live': live, 'log': log, 'dist': dist}, open('nfl.json', 'w'), separators=(',', ':'))
print(f'{len(games)} upcoming games; backtest spread', backtest['spread'], 'total', backtest['total'])
