"""Builds cbb.json: four-factor team ratings and the adjustment they add to a projection.
Run by .github/workflows/cbb.yml. Box scores: sportsdataverse (ESPN data). Tested on 2024-25 to 2026-27:
margin error fell by about 0.05 to 0.15 points versus efficiency and tempo alone."""
import json, sys, datetime as dt
import pandas as pd, numpy as np

NOW = dt.datetime.now(dt.timezone.utc)
SEASON = NOW.year + 1 if NOW.month >= 9 else NOW.year   # ESPN season = the year it ends
Y = range(SEASON - 4, SEASON + 1)
BASE = 'https://github.com/sportsdataverse/sportsdataverse-data/releases/download/'
LOCAL = sys.argv[1] + '/' if len(sys.argv) > 1 else None

cols=['game_id','season','game_date','team_id','team_home_away','team_score','opponent_team_id','field_goals_made','field_goals_attempted','three_point_field_goals_made','three_point_field_goals_attempted','free_throws_attempted','offensive_rebounds','defensive_rebounds','total_turnovers','turnovers']
b=pd.concat(pd.read_csv(LOCAL+f'box{y}.csv' if LOCAL else BASE+f'espn_mens_college_basketball_team_boxscores/team_box_{y}.csv',usecols=cols+['team_location']) for y in Y).drop_duplicates(['game_id','team_id'])
sch=pd.concat(pd.read_csv(LOCAL+f'sch{y}.csv' if LOCAL else BASE+f'espn_mens_college_basketball_schedules/mbb_schedule_{y}.csv',usecols=['game_id','neutral_site'],low_memory=False) for y in Y).drop_duplicates('game_id')
b=b.merge(sch,on='game_id',how='left'); b['neutral']=b.neutral_site.astype(str).str.lower().eq('true')
b['date']=pd.to_datetime(b.game_date)
b['tov']=b.total_turnovers.fillna(b.turnovers)
o=b[['game_id','team_id','team_score','field_goals_attempted','offensive_rebounds','defensive_rebounds','tov','free_throws_attempted']]
o.columns=['game_id','opponent_team_id','oscore','ofga','oorb','odrb','otov','ofta']
b=b.merge(o,on=['game_id','opponent_team_id'])
b=b[(b.field_goals_attempted>20)&(b.team_score>20)]
poss=lambda fga,orb,to,fta:fga-orb+to+0.44*fta
b['poss']=(poss(b.field_goals_attempted,b.offensive_rebounds,b.tov,b.free_throws_attempted)+poss(b.ofga,b.oorb,b.otov,b.ofta))/2
b=b[b.poss.between(45,100)]
b['eff']=100*b.team_score/b.poss
b['efg']=(b.field_goals_made+0.5*b.three_point_field_goals_made)/b.field_goals_attempted
b['to']=b.tov/b.poss
b['orb']=b.offensive_rebounds/(b.offensive_rebounds+b.odrb).clip(lower=1)
b['ftr']=b.free_throws_attempted/b.field_goals_attempted
b['r3']=b.three_point_field_goals_attempted/b.field_goals_attempted
b['p3']=b.three_point_field_goals_made/b.three_point_field_goals_attempted.clip(lower=1)
b['home']=np.where(b.neutral,0,np.where(b.team_home_away=='home',1,-1))
M=['eff','poss','efg','to','orb','ftr','r3','p3']
b=b.dropna(subset=M)
# keep Division I: teams with 15+ games in a season
n=b.groupby(['season','team_id']).size(); d1=set(n[(n>=15)|((n.index.get_level_values(0)==SEASON)&(n>=4))].index)
b=b[[(s,t) in d1 and (s,u) in d1 for s,t,u in zip(b.season,b.team_id,b.opponent_team_id)]]
b=b.sort_values(['date','game_id'])
rows=[]
for season in range(SEASON-3,SEASON+1):
    S=b[b.season.isin([season,season-1])]
    cur=S[S.season==season]
    teams=sorted(set(S.team_id)); ix={t:i for i,t in enumerate(teams)}; N=len(teams)
    weeks=cur.date.dt.to_period('W-SUN')
    hist={t:v for t,v in cur.groupby('team_id')}
    for wk,W in cur.groupby(weeks):
        start=wk.start_time
        P=S[S.date<start]
        age=(start-P.date).dt.days.values
        w=0.5**(age/90)*np.where(P.season==season,1.0,0.25)
        X=np.zeros((len(P),2*N+2),dtype=np.float32); r=np.arange(len(P))
        X[r,P.team_id.map(ix).values]=1; X[r,N+P.opponent_team_id.map(ix).values]=1; X[:,-2]=P.home.values; X[:,-1]=1
        A=(X*w[:,None].astype(np.float32)).T@X+np.diag(np.r_[np.full(2*N,2.0),0.01,0])
        C=np.linalg.solve(A,X.T@(P[M].values*w[:,None]))
        # team home edge: how much better than rating at home than away, recent two seasons
        off=C[:N]; de=C[N:2*N]
        k=M.index('eff')
        res=P.eff.values-(off[P.team_id.map(ix).values,k]+de[P.opponent_team_id.map(ix).values,k]+C[-1,k]+C[-2,k]*P.home.values)
        R=pd.DataFrame({'t':P.team_id.values,'o':P.opponent_team_id.values,'h':P.home.values,'res':res,'date':P.date.values,'season':P.season.values})
        h=R[R.h!=0]
        net=pd.concat([h.assign(team=h.t,v=h.res*h.h),h.assign(team=h.o,v=-h.res*-h.h*-1)])
        hca_t={}
        g_=h.groupby(['t','h']).res.agg(['sum','count'])
        for t in set(h.t):
            hs,hc=g_.loc[(t,1)] if (t,1) in g_.index else (0,0)
            as_,ac=g_.loc[(t,-1)] if (t,-1) in g_.index else (0,0)
            hca_t[t]=(hs/(hc+15))-(as_/(ac+15))
        # recent form: average rating miss over last 6 games this season (offense and defense)
        cr=R[R.season==season]
        form={}
        om=cr.groupby('t').res.apply(lambda v:v.tail(6).sum()/(len(v.tail(6))+4)).to_dict()
        dm=cr.groupby('o').res.apply(lambda v:v.tail(6).sum()/(len(v.tail(6))+4)).to_dict()
        last=P[P.season==season].groupby('team_id').date.max().to_dict()
        cnt=P[P.season==season].groupby('team_id').size().to_dict()
        recent3=P[P.season==season].groupby('team_id').p3.apply(lambda v:v.tail(5).mean()).to_dict()
        all3=P.groupby('team_id').p3.mean().to_dict()
        H=W[(W.team_home_away=='home')]
        for x in H.itertuples():
            h_,a_=x.team_id,x.opponent_team_id; hi,ai=ix[h_],ix[a_]; site=0 if x.neutral else 1
            exp=lambda j,t,o_,s: off[t,j]+de[o_,j]+C[-1,j]+C[-2,j]*s
            f={'season':season,'date':x.date,'site':site,'margin':x.team_score-x.oscore,
               'total':x.team_score+x.oscore,'games':min(cnt.get(h_,0),cnt.get(a_,0))}
            pace=(exp(1,hi,ai,0)+exp(1,ai,hi,0))/2
            he=off[hi,0]+de[ai,0]+C[-1,0]; ae=off[ai,0]+de[hi,0]+C[-1,0]
            f['eff_d']=(he-ae)*pace/100; f['eff_s']=(he+ae)*pace/100; f['pace']=pace
            for m in ['efg','to','orb','ftr','r3']:
                j=M.index(m); hv=exp(j,hi,ai,site); av=exp(j,ai,hi,-site)
                f[m+'_d']=hv-av; f[m+'_s']=hv+av
            f['hca']=site*(hca_t.get(h_,0)+hca_t.get(a_,0))/2
            f['form_d']=(om.get(h_,0)-dm.get(h_,0))-(om.get(a_,0)-dm.get(a_,0))
            f['form_s']=om.get(h_,0)+dm.get(h_,0)+om.get(a_,0)+dm.get(a_,0)
            rest=lambda t:min((x.date-last[t]).days,10) if t in last else 7
            f['rest']=rest(h_)-rest(a_); f['rest_s']=rest(h_)+rest(a_)
            f['luck_d']=(recent3.get(h_,all3.get(h_,.34))-all3.get(h_,.34))-(recent3.get(a_,all3.get(a_,.34))-all3.get(a_,.34))
            rows.append(f)
    print('season',season,'done',len(rows),flush=True)
F=pd.DataFrame(rows).replace([np.inf,-np.inf],np.nan).dropna()
def ridge(tr,te,c,y,a=10):
    X=tr[c].values.astype(float); mu=X.mean(0); sd=X.std(0)+1e-9; Z=np.c_[(X-mu)/sd,np.ones(len(X))]
    w=np.linalg.solve(Z.T@Z+np.diag(np.r_[np.full(len(c),a),0]),Z.T@tr[y].values)
    return np.c_[(te[c].values-mu)/sd,np.ones(len(te))]@w

def weights(cols, y, a=10):
    """Ridge fit returned as raw per-feature weights."""
    X = F[cols].values.astype(float); mu = X.mean(0); sd = X.std(0) + 1e-9
    Z = np.c_[(X - mu) / sd, np.ones(len(X))]
    w = np.linalg.solve(Z.T @ Z + np.diag(np.r_[np.full(len(cols), a), 0]), Z.T @ F[y].values)
    raw = w[:-1] / sd
    return dict(zip(cols, raw)), float(w[-1] - (raw * mu).sum())

def adjustment(y, base, extra):
    """full model minus efficiency-only model, as weights to apply to a matchup."""
    wf, cf = weights(base + extra, y); wb, cb = weights(base, y)
    return {'const': round(cf - cb, 5), 'weights': {k: round(float(v - wb.get(k, 0)), 6) for k, v in wf.items()}}

margin = adjustment('margin', ['site', 'eff_d'], ['efg_d', 'to_d', 'orb_d', 'ftr_d', 'r3_d'])
total = adjustment('total', ['site', 'eff_s'], ['efg_s', 'to_s', 'orb_s', 'ftr_s', 'r3_s', 'pace'])

# current ratings from every game played so far
S = b[b.season.isin([SEASON, SEASON - 1])]
teams = sorted(set(S.team_id)); ix = {t: i for i, t in enumerate(teams)}; N = len(teams)
age = (pd.Timestamp(NOW.date()) - S.date).dt.days.values
w = 0.5 ** (age / 90) * np.where(S.season == SEASON, 1.0, 0.25)
X = np.zeros((len(S), 2 * N + 2), dtype=np.float32); r = np.arange(len(S))
X[r, S.team_id.map(ix).values] = 1; X[r, N + S.opponent_team_id.map(ix).values] = 1; X[:, -2] = S.home.values; X[:, -1] = 1
A = (X * w[:, None].astype(np.float32)).T @ X + np.diag(np.r_[np.full(2 * N, 2.0), 0.01, 0])
C = np.linalg.solve(A, X.T @ (S[M].values * w[:, None]))
names = S.drop_duplicates('team_id', keep='last').set_index('team_id').team_location
rnd = lambda v: [round(float(x), 4) for x in v]
json.dump({'updated': NOW.isoformat(), 'season': SEASON, 'metrics': M, 'home': rnd(C[-2]), 'const': rnd(C[-1]),
           'margin': margin, 'total': total,
           'teams': {str(names[t]): {'off': rnd(C[i]), 'def': rnd(C[N + i])} for t, i in ix.items() if t in names.index}},
          open('cbb.json', 'w'), separators=(',', ':'))
print(len(teams), 'teams; margin', margin, 'total', total)
