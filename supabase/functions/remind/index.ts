// YourScores push alerts (web push): pick reminders and game-day alerts.
// GET  ?key=1                                   -> { key }  public VAPID key (keys are made on first use and never leave the database)
// POST { action:'sub', kind, user, lgs, teams, tz, sub }
//        kind 'picks' (default) or 'gameday' turns that alert on; kind 'sync' only refreshes an existing phone (name, teams, zone)
//        -> { ok, picks, gameday }
// POST { action:'unsub', endpoint, kind }       -> turn one kind off (both off, or no kind: the phone is removed) -> { ok, gone, picks, gameday }
// POST { action:'test', user }                  -> send a test reminder to that player's phones
// POST { action:'preview', teams, tz, at }      -> the game-day alert these teams would get (nothing sent)
// POST { action:'run' }                         -> pg_cron every 15 min: pick reminders, then game-day alerts
// Game-day: one alert per phone per day at 9 AM local (2 hours before a game that starts before 11, never before 7), no catch-up later in the day.
// Pick reminders still go only to players who haven't picked; when both are due in the same run they go as one alert.
import webpush from 'npm:web-push@3.6.7';
import { createClient } from 'npm:@supabase/supabase-js@2';

const secretKey = () => { try { const k = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}'); return k.default || Object.values(k)[0]; } catch (_) { return undefined; } };
const sb = createClient(Deno.env.get('SUPABASE_URL')!, (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || secretKey()) as string);
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, apikey, authorization', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, 'Content-Type': 'application/json' } });
const APP = 'https://yourscores.github.io/';
const WINDOW_H = 8;          // pick reminders: game starts within this many hours
const CT = 'America/Chicago';

async function keys() {
  let { data } = await sb.from('push_keys').select('*').eq('id', 1).maybeSingle();
  if (!data) {
    const k = webpush.generateVAPIDKeys();
    await sb.from('push_keys').insert({ id: 1, public_key: k.publicKey, private_key: k.privateKey });
    ({ data } = await sb.from('push_keys').select('*').eq('id', 1).single());
  }
  webpush.setVapidDetails('mailto:yourscores@users.noreply.github.com', data.public_key, data.private_key);
  return data;
}

async function send(s: any, payload: object) {
  try {
    await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 6 * 3600 });
    return 'sent';
  } catch (e: any) {
    if (e?.statusCode === 404 || e?.statusCode === 410) { await sb.from('push_subs').delete().eq('endpoint', s.endpoint); return 'gone'; }
    return 'error ' + (e?.statusCode || e?.message);
  }
}
const logSent = (endpoint: string, key: string) => sb.from('push_log').upsert({ endpoint, game_id: key }, { ignoreDuplicates: true });

/* ---------- time, in each phone's own zone ---------- */
const tzOf = (s: any) => { const z = s?.tz || CT; try { new Intl.DateTimeFormat('en-US', { timeZone: z }); return z; } catch (_) { return CT; } };
const dayKey = (d: Date, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);
const minsOf = (d: Date, tz: string) => { const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(d);
  const g = (t: string) => +(p.find(x => x.type === t)?.value || 0); return (g('hour') % 24) * 60 + g('minute'); };
const clock = (d: Date, tz: string) => d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).replace(':00', '');
const EARLIEST = 7 * 60, USUAL = 9 * 60;
// the day's alert goes at 9 AM, or 2 hours before a game that starts before 11 AM, never before 7 AM
const sendMin = (firstMin: number | null) => firstMin == null ? USUAL : Math.max(EARLIEST, Math.min(USUAL, firstMin - 120));

/* ---------- ESPN ---------- */
// ESPN sometimes refuses requests from Supabase's servers, so look like a browser
const ESPN_H = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', Accept: 'application/json' };
const espn = (u: string) => fetch('https://site.api.espn.com/apis/site/v2/sports/' + u, { headers: ESPN_H }).then(r => r.ok ? r.json() : null).catch(() => null);
function tvOf(bc: any) {
  const list = Array.isArray(bc) ? [...bc] : [];
  const nat = (b: any) => /national/i.test(String(b?.market?.type ?? b?.market ?? '')) ? 0 : 1;
  list.sort((a, b) => nat(a) - nat(b));
  for (const b of list) { const n = b?.names?.[0] || b?.media?.shortName || b?.media?.name || ''; if (n) return String(n); }
  return '';
}
// Wolves games also stream on DAZN. ESPN lists it as "DAZN MIN", often after another channel, or shows only League Pass.
function wolvesTv(tv: string, bc: any) {
  if (/^DAZN/i.test(tv)) return 'DAZN';
  if (/league pass/i.test(tv)) return 'DAZN / League Pass';
  return (Array.isArray(bc) ? bc : []).some((b: any) => [...(b?.names || []), b?.media?.shortName].some(n => /^DAZN MIN/i.test(n || ''))) ? tv + ' / DAZN' : tv;
}
const isWolves = (cs: any) => (cs || []).some((x: any) => /Timberwolves/.test(x.team?.displayName || ''));
const LGPATH = { nba: 'basketball/nba', nfl: 'football/nfl' } as const;
const TEAM = { nba: { me: 'Wolves', path: LGPATH.nba }, nfl: { me: 'Vikings', path: LGPATH.nfl } } as const;

// one team's schedule, once per run
type Game = { id: string; path: string; date: string; tbd: boolean; tv: string; teams: { id: string; home: boolean; name: string }[] };
function schedCache() {
  const c: Record<string, Promise<{ id: string; games: Game[] } | null>> = {};
  return (path: string, team: string) => c[path + '|' + team] ||= espn(`${path}/teams/${team}/schedule`).then(j => j && ({
    id: String(j.team?.id || ''),
    games: (j.events || []).map((ev: any): Game | null => {
      const comp = ev.competitions?.[0] || {}, st = (comp.status || ev.status || {}).type || {};
      if (st.state === 'post' || st.completed || /postpon|cancel|suspend|forfeit/i.test(String(st.name || ''))) return null;
      return { id: String(ev.id), path, date: ev.date, tbd: comp.timeValid === false || ev.timeValid === false, tv: isWolves(comp.competitors) ? wolvesTv(tvOf(comp.broadcasts), comp.broadcasts) : tvOf(comp.broadcasts),
        teams: (comp.competitors || []).map((x: any) => ({ id: String(x.team?.id || ''), home: x.homeAway === 'home', name: x.team?.shortDisplayName || x.team?.location || x.team?.displayName || '' })) };
    }).filter(Boolean)
  }));
}
// a phone's followed teams' games on its own today, earliest first
async function todayGames(s: any, now: Date, sched: ReturnType<typeof schedCache>) {
  const tz = tzOf(s), today = dayKey(now, tz), names: Record<string, string> = {}, out = new Map<string, Game>();
  const teams = (Array.isArray(s.teams) ? s.teams : []).slice(0, 30);
  const rs = await Promise.all(teams.map((t: any) => sched(t.p, t.t)));
  rs.forEach((r, i) => { if (!r) return; if (teams[i].n) names[teams[i].p + '|' + r.id] = teams[i].n;
    r.games.forEach(g => { if (dayKey(new Date(g.date), tz) === today) out.set(g.id, g); }); });
  const list: any = [...out.values()].sort((a, b) => +new Date(a.date) - +new Date(b.date)).map(g => {
    const nm = (x: any) => names[g.path + '|' + x.id] || x.name;
    const away = g.teams.find(x => !x.home) || g.teams[0], home = g.teams.find(x => x.home) || g.teams[1];
    return { ...g, text: away && home ? `${nm(away)} at ${nm(home)}` : nm(away || home || { name: 'Game' }) };
  });
  list.failed = rs.some(r => !r);   // ESPN didn't answer for a team: try again next run
  return list as (Game & { text: string })[] & { failed?: boolean };
}
// "Vikings at Packers, 7:20 PM tonight, NBC"
function gameLine(g: any, tz: string, withDay: boolean) {
  const d = new Date(g.date), m = minsOf(d, tz);
  const t = g.tbd ? 'time TBD' : clock(d, tz) + (withDay ? (m >= 17 * 60 ? ' tonight' : ' today') : '');
  return `${g.text}, ${t}${g.tv ? ', ' + g.tv : ''}${g.pick ? ', picks open' : ''}`;
}
function dayMsg(games: any[], tz: string, key: string) {
  if (games.length === 1) { const g = games[0];
    return { title: 'Game day', body: gameLine(g, tz, true) + '.', tag: 'gd-' + key, url: `${APP}?tab=mn#g=${g.id}~${g.path}` }; }
  return { title: `Game day: ${games.length} games`, body: games.map(g => gameLine(g, tz, false)).join('. ') + '.', tag: 'gd-' + key, url: `${APP}?tab=mn` };
}

/* ---------- pick reminders ---------- */
const lgOf = (qs: any) => (Array.isArray(qs) && qs.some((q: any) => q?.lg === 'nfl')) ? 'nfl' : 'nba';
async function matchup(lg: 'nba' | 'nfl', id: string, qs?: any) {
  const s = await espn(`${TEAM[lg].path}/summary?event=${id}`);
  const comp = s?.header?.competitions?.[0], cs = comp?.competitors || [];
  const away = cs.find((c: any) => c.homeAway === 'away'), home = cs.find((c: any) => c.homeAway === 'home');
  const nm = (c: any) => c?.team?.abbreviation === 'MIN' ? TEAM[lg].me : (c?.team?.location || c?.team?.shortDisplayName || c?.team?.displayName || '');
  const bc = tvOf(comp?.broadcasts) ? comp.broadcasts : s?.broadcasts;
  const tv = isWolves(cs) ? wolvesTv(tvOf(bc), bc) : tvOf(bc);
  if (away && home) return { text: `${nm(away)} at ${nm(home)}`, tv };
  const sp = Array.isArray(qs) ? qs.find((q: any) => q?.t === 'spread') : null, opp = sp ? (sp.fav === 'MIN' ? sp.dog : sp.fav) : '';
  return { text: opp ? `${TEAM[lg].me} vs ${opp}` : `${TEAM[lg].me} game`, tv: '' };
}
function when(iso: string, tz: string) {
  const d = new Date(iso), t = d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  return (dayKey(d, tz) === dayKey(new Date(), tz) ? (minsOf(d, tz) >= 17 * 60 ? 'tonight' : 'today') : d.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' })) + ` at ${t}`;
}
// the body leads with the action because Android's collapsed view shows only the body
function nudge(lg: 'nba' | 'nfl', id: string, iso: string, mu: { text: string; tv: string }, tz: string, others: any[] = []) {
  const d = new Date(iso), short = dayKey(d, tz) === dayKey(new Date(), tz) ? `${clock(d, tz)} ${minsOf(d, tz) >= 17 * 60 ? 'tonight' : 'today'}` : `${clock(d, tz)} ${d.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' })}`;
  const also = others.length ? ` Also today: ${others.map(g => gameLine(g, tz, false)).join('. ')}.` : '';
  return { title: `${TEAM[lg].me} picks lock ${when(iso, tz)}`, body: `Make your picks: ${mu.text}, ${short}${mu.tv ? ', ' + mu.tv : ''}.${also}`, tag: 'pick-' + id, url: `${APP}?tab=pk&lg=${lg}` };
}

async function run() {
  await keys();
  const now = new Date(), until = new Date(now.getTime() + WINDOW_H * 3600e3), sched = schedCache(), out: any[] = [];
  const { data: subs0 } = await sb.from('push_subs').select('*');
  const subs = subs0 || [];
  const { data: logRows } = await sb.from('push_log').select('endpoint,game_id').gte('sent_at', new Date(now.getTime() - 3 * 864e5).toISOString());
  const logged = new Set((logRows || []).map((l: any) => l.endpoint + '|' + l.game_id));
  const isLogged = (ep: string, k: string) => logged.has(ep + '|' + k);
  const mark = async (ep: string, k: string) => { logged.add(ep + '|' + k); await logSent(ep, k); };

  // 1) pick reminders: games with questions out, starting within 8 hours, for players who haven't picked
  const { data: games } = await sb.from('games').select('game_id,game_date,qs').gt('game_date', now.toISOString()).lte('game_date', until.toISOString());
  for (const g of games || []) {
    const gid = String(g.game_id), lg = lgOf(g.qs);
    const { data: picks } = await sb.from('picks').select('user_name,picks').eq('game_id', g.game_id);
    const done = new Set((picks || []).filter((p: any) => p.picks && Object.keys(p.picks).length).map((p: any) => String(p.user_name).toLowerCase()));
    const todo = subs.filter((s: any) => s.picks && s.user_name && (!s.lgs || s.lgs.includes(lg)) && !done.has(String(s.user_name).toLowerCase()) && !isLogged(s.endpoint, gid));
    let mu: any = null, n = 0;
    for (const s of todo) {
      const tz = tzOf(s), d = new Date(g.game_date), key = dayKey(now, tz);
      // same send time as the game-day alert: 9 AM, or 2 hours before an early game, never before 7 AM
      if (dayKey(d, tz) === key && minsOf(now, tz) < sendMin(minsOf(d, tz))) continue;
      if (dayKey(d, tz) !== key && minsOf(now, tz) < EARLIEST) continue;
      mu ||= await matchup(lg, gid, g.qs);
      // the day's game-day alert due in this same run: send one alert, the pick reminder with the day's other games
      let fold = false, others: any[] = [];
      if (s.gameday && dayKey(d, tz) === key && !isLogged(s.endpoint, 'day:' + key)) {
        const all = await todayGames(s, now, sched), timed = all.filter(x => !x.tbd), sm = sendMin(timed.length ? minsOf(new Date(timed[0].date), tz) : null), nm = minsOf(now, tz);
        if (nm >= sm && nm < sm + 60) { fold = true; others = all.filter(x => x.id !== gid); }
      }
      const r = await send(s, nudge(lg, gid, g.game_date, mu, tz, others));
      if (r === 'sent') { n++; await mark(s.endpoint, gid); if (fold) await mark(s.endpoint, 'day:' + key); }
      else out.push({ game: gid, user: s.user_name, result: r });
    }
    out.push({ game: gid, lg, sent: n });
  }

  // 2) game-day alerts: one per phone per day, only on days a followed team plays, sent in the hour after its send time
  let gd = 0;
  const { data: open } = await sb.from('games').select('game_id,qs').gt('game_date', now.toISOString()).lte('game_date', new Date(now.getTime() + 24 * 3600e3).toISOString());
  const openLg: Record<string, string> = {}; (open || []).forEach((g: any) => openLg[String(g.game_id)] = lgOf(g.qs));
  const pickedBy: Record<string, Promise<Set<string>>> = {};
  const picked = (gid: string) => pickedBy[gid] ||= sb.from('picks').select('user_name,picks').eq('game_id', gid)
    .then(({ data }) => new Set((data || []).filter((p: any) => p.picks && Object.keys(p.picks).length).map((p: any) => String(p.user_name).toLowerCase())));
  for (const s of subs.filter((x: any) => x.gameday)) {
    const tz = tzOf(s), key = dayKey(now, tz), nowMin = minsOf(now, tz);
    if (isLogged(s.endpoint, 'day:' + key) || nowMin < EARLIEST) continue;
    const all = await todayGames(s, now, sched);
    if (!all.length) { if (!all.failed) await mark(s.endpoint, 'day:' + key); continue; }          // no games today: checked, nothing to send
    const timed = all.filter(g => !g.tbd), sm = sendMin(timed.length ? minsOf(new Date(timed[0].date), tz) : null);
    if (nowMin < sm) continue;
    if (nowMin >= sm + 60) { await mark(s.endpoint, 'day:' + key); continue; }      // turned on after today's send time: starts tomorrow
    const left = all.filter(g => g.tbd || +new Date(g.date) > now.getTime() - 2 * 3600e3);
    if (!left.length) { await mark(s.endpoint, 'day:' + key); continue; }
    // board players see which games still need their picks
    for (const g of left as any[]) { const lg = openLg[g.id];
      g.pick = !!lg && !!s.user_name && (!s.lgs || s.lgs.includes(lg)) && !(await picked(g.id)).has(String(s.user_name).toLowerCase()); }
    const msg: any = dayMsg(left, tz, key);
    if (left.length === 1 && (left[0] as any).pick) msg.url = `${APP}?tab=pk&lg=${openLg[left[0].id]}`;
    const r = await send(s, msg);
    if (r === 'sent') { gd++; await mark(s.endpoint, 'day:' + key); } else out.push({ gameday: s.user_name || s.endpoint.slice(-8), result: r });
  }
  return { checked: (games || []).length, results: out, gameday: gd };
}

const cleanTeams = (a: any) => Array.isArray(a) ? a.slice(0, 30).map((t: any) => ({ p: String(t?.p || ''), t: String(t?.t || ''), n: String(t?.n || '').slice(0, 40) }))
  .filter((t: any) => /^[a-z]+\/[a-z0-9.\-]+$/.test(t.p) && /^[a-z0-9]{1,12}$/i.test(t.t)) : null;

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    if (req.method === 'GET') return json({ key: (await keys()).public_key });
    const b = await req.json().catch(() => ({}));
    if (b.action === 'sub') {
      const s = b.sub || {}, kind = b.kind === 'gameday' || b.kind === 'sync' ? b.kind : 'picks';
      if (!s.endpoint || !s.keys?.p256dh || !s.keys?.auth || (kind === 'picks' && !b.user)) return json({ error: 'missing fields' }, 400);
      const row: any = { endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth, updated_at: new Date().toISOString() };
      if (b.user) { row.user_name = String(b.user).slice(0, 40);
        row.lgs = Array.isArray(b.lgs) && b.lgs.length ? b.lgs.filter((x: string) => x === 'nba' || x === 'nfl') : ['nba', 'nfl']; }
      const teams = cleanTeams(b.teams); if (teams) row.teams = teams;
      if (b.tz && tzOf({ tz: b.tz }) === b.tz) row.tz = b.tz;
      const { data: ex } = await sb.from('push_subs').select('picks,gameday').eq('endpoint', s.endpoint).maybeSingle();
      if (ex) {
        if (kind !== 'sync') row[kind] = true;
        const { error } = await sb.from('push_subs').update(row).eq('endpoint', s.endpoint);
        return error ? json({ error: error.message }, 500) : json({ ok: true, picks: kind === 'picks' || ex.picks, gameday: kind === 'gameday' || ex.gameday });
      }
      if (kind === 'sync') return json({ ok: true, picks: false, gameday: false });
      const { error } = await sb.from('push_subs').insert({ user_name: '', ...row, picks: kind === 'picks', gameday: kind === 'gameday' });
      return error ? json({ error: error.message }, 500) : json({ ok: true, picks: kind === 'picks', gameday: kind === 'gameday' });
    }
    if (b.action === 'unsub') {
      const ep = String(b.endpoint || ''), kind = b.kind === 'gameday' || b.kind === 'picks' ? b.kind : null;
      const { data: ex } = await sb.from('push_subs').select('picks,gameday').eq('endpoint', ep).maybeSingle();
      const left = ex && kind ? { picks: kind === 'picks' ? false : ex.picks, gameday: kind === 'gameday' ? false : ex.gameday } : { picks: false, gameday: false };
      if (!left.picks && !left.gameday) { await sb.from('push_subs').delete().eq('endpoint', ep); return json({ ok: true, gone: true, ...left }); }
      await sb.from('push_subs').update(left).eq('endpoint', ep);
      return json({ ok: true, gone: false, ...left });
    }
    if (b.action === 'test') {
      await keys();
      const { data: subs } = await sb.from('push_subs').select('*').ilike('user_name', String(b.user || ''));
      const r = [];
      for (const s of subs || []) r.push(await send(s, { title: 'YourScores reminders are on', body: "You'll get a nudge a few hours before game time if you haven't picked.", tag: 'test', url: `${APP}?tab=pk` }));
      return json({ phones: r.length, results: r });
    }
    if (b.action === 'preview') {
      const s = { teams: cleanTeams(b.teams) || [], tz: b.tz }, at = b.at ? new Date(b.at) : new Date(), tz = tzOf(s);
      const g = await todayGames(s, at, schedCache()), timed = g.filter(x => !x.tbd);
      const sm = sendMin(timed.length ? minsOf(new Date(timed[0].date), tz) : null);
      return json({ day: dayKey(at, tz), sendAt: `${Math.floor(sm / 60)}:${String(sm % 60).padStart(2, '0')}`, games: g.length, msg: g.length ? dayMsg(g, tz, dayKey(at, tz)) : null });
    }
    if (b.action === 'run') return json(await run());
    return json({ error: 'unknown action' }, 400);
  } catch (e: any) { return json({ error: e?.message || String(e) }, 500); }
});
