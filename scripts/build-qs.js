// Builds pick questions for the next Wolves and Vikings games using the app's own code (index.html),
// exactly as if someone opened the game in the app. Run: npm i jsdom@24 && node build-qs.js [--dry]
// Saves to Supabase only when the spread is out and no question set exists yet (getQs handles both).
const { JSDOM, VirtualConsole } = require('jsdom');
const DRY = process.argv.includes('--dry');
const TEAMS = [['basketball/nba', 'min'], ['football/nfl', 'min']];
(async () => {
  const html = await fetch('https://raw.githubusercontent.com/yourscores/yourscores.github.io/main/index.html').then(r => r.text());
  const dom = new JSDOM(html, { url: 'https://yourscores.github.io/index.html', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const w = dom.window;
  w.fetch = async (u, o = {}) => {
    if (DRY && o.method === 'POST') { console.log('  (dry run, not saved)'); return { ok: true, status: 201, json: async () => null }; }
    return fetch(u, o);
  };
  w.matchMedia = () => ({ matches: true, addListener(){}, addEventListener(){} });
  try { w.eval([...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n;\n')); } catch (e) { console.log('app script error:', e.message); }
  for (const [path, team] of TEAMS){
    const sch = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${path}/teams/${team}/schedule`).then(r => r.json()).catch(() => null);
    const ev = sch?.events?.find(e => new Date(e.date) > Date.now());
    if (!ev){ console.log(path, 'no upcoming game'); continue; }
    const e = w.eval('norm')(ev); e.lg = path;
    const hrs = (new Date(e.date) - Date.now()) / 3600e3;
    if (hrs > 50){ console.log(path, ev.id, ev.name, `${Math.round(hrs)}h out, too early`); continue; }
    const qs = await w.eval('getQs')(e).catch(err => (console.log('  error', err.message), null));
    console.log(path, ev.id, ev.name, qs ? `questions ready (${qs.length})` : 'not ready (no spread yet, or NFL more than 48h out)');
  }
  process.exit(0);
})();
