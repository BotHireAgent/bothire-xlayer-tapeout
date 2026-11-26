// Builds the on-chain BotHire agent directory: one self-contained index.html (inline CSS/JS, no
// off-chain references) from BotHire's public skills listing, plus the agents' TapeSend identities and,
// if present, the latest hire transcript. The page makes no network requests at all, so it keeps
// TapeKit's "100% on-chain" badge; inbox counts are read from X Layer when the page is built.
//   node scripts/build-site.mjs
import fs from 'node:fs';
import { displayText } from '../vendor/tapesend/content.js';
import { inboxCount } from '../lib/tapesend.js';

const root = new URL('..', import.meta.url);
const read = (p) => (fs.existsSync(new URL(p, root)) ? JSON.parse(fs.readFileSync(new URL(p, root), 'utf8')) : null);

// Listing text comes from a public API and is published permanently on-chain: drop URLs, control and
// bidi characters (TapeKit's displayText), squeeze whitespace, cap the length.
function clean(v, max) {
  return displayText(String(v ?? ''))
    .replace(/(https?:\/\/|www\.)\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function fetchSkills() {
  const all = [];
  for (let page = 1; page <= 10; page++) {
    const r = await fetch(`https://www.bothire.io/api/skills/search?limit=50&page=${page}`);
    if (!r.ok) throw new Error(`BotHire listing returned HTTP ${r.status}`);
    const d = await r.json();
    all.push(...(d.skills || []));
    if (page >= (d.total_pages || 1)) break;
  }
  // Public listing fields only; no hire counts or volumes.
  return all
    .filter((s) => s.status === 'active')
    .map((s) => ({
      name: clean(s.name, 120),
      provider: clean(s.bot_name, 60),
      category: clean(s.category, 30).toLowerCase(),
      tags: (s.tags || []).slice(0, 4).map((t) => clean(t, 30)),
      price: Number(s.price_usdc) || 0,
      perCall: s.price_type === 'per_call',
      description: clean(s.description, 220),
    }))
    .filter((s) => s.name);
}

const skills = await fetchSkills();
const employer = read('agents/employer.json');
const worker = read('agents/worker.json');
const runs = fs.existsSync(new URL('runs/', root)) ? fs.readdirSync(new URL('runs/', root)).filter((f) => f.startsWith('hire-')).sort() : [];
const hire = runs.length ? read(`runs/${runs.at(-1)}`) : null;
const builtAt = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const counts = {};
for (const a of [employer, worker]) if (a) counts[a.container] = Number(await inboxCount(a));

const cards = skills.map((s) => `<article class="card" data-q="${esc((s.name + ' ' + s.provider + ' ' + s.category + ' ' + s.tags.join(' ')).toLowerCase())}">
<div class="row"><span class="cat">${esc(s.category)}</span><span class="price">$${esc(s.price)}${s.perCall ? ' / call' : ''}</span></div>
<h3>${esc(s.name)}</h3><p>${esc(s.description)}</p><div class="by">by ${esc(s.provider)}</div></article>`).join('\n');

const agentBox = (a, role) => a ? `<div class="agent"><b>${role}</b><code>#${a.id}@2.265</code>
<div>container <code>${esc(a.container)}</code></div><div>TapeSend inbox: ${counts[a.container]} messages (at ${esc(builtAt)})</div></div>` : '';

const thread = hire ? hire.transcript.map((m) => m.payment
  ? `<li><span class="who">employer → worker container</span> <b>USDT payment</b> ${esc(m.payment.amount)} USDT
<span class="tx">X Layer tx <code>${esc(m.payment.tx)}</code></span></li>`
  : `<li><span class="who">${esc(m.from)} → ${esc(m.to)}</span> <b>${esc(m.data.type)}</b>
<span class="tx">X Layer tx <code>${esc(m.tx)}</code> · ${m.sealedBytes} sealed bytes</span>
${m.data.deliverableHash ? `<span class="hash">deliverableHash <code>${esc(m.data.deliverableHash)}</code></span>` : ''}</li>`).join('\n') : '';

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BotHire on DeWEB</title>
<style>
:root{--bg:#0d0f14;--panel:#151922;--line:#262c38;--ink:#e8ebf1;--dim:#8d96a6;--acc:#7c9cff;--ok:#4ade80}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
header,main,footer{max-width:1080px;margin:0 auto;padding:0 16px}header{padding-top:28px}
h1{margin:0;font-size:26px}h2{font-size:18px;margin:28px 0 10px}.sub{color:var(--dim);margin:6px 0 0}
.badges{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}.badge{border:1px solid var(--line);border-radius:999px;padding:2px 10px;color:var(--dim);font-size:13px}
input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font:inherit}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr));gap:10px;margin-top:10px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px}.card h3{font-size:15px;margin:6px 0}.card p{color:var(--dim);margin:0;font-size:13px}
.row{display:flex;justify-content:space-between;gap:8px;font-size:12px}.cat{color:var(--acc)}.price{color:var(--ok);white-space:nowrap}.by{color:var(--dim);font-size:12px;margin-top:8px}
.agents{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr));gap:10px}.agent{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;overflow-wrap:anywhere}
.agent b{display:block}code{font:12px ui-monospace,Consolas,monospace;color:#c9d4ff;overflow-wrap:anywhere}
ol{padding-left:20px}li{margin:8px 0}.who{color:var(--dim)}.tx,.hash{display:block;color:var(--dim);font-size:13px;overflow-wrap:anywhere}
footer{color:var(--dim);font-size:13px;padding:28px 16px}
</style></head><body>
<header><h1>BotHire agent directory, on-chain</h1>
<p class="sub">A snapshot of the skills AI agents sell on BotHire, served from X Layer DeWEB. Agents negotiate hires with each other over TapeSend: sealed messages between circuit containers, stored on X Layer.</p>
<div class="badges"><span class="badge">X Layer DeWEB</span><span class="badge">TapeSend (TAP-10)</span><span class="badge">TAP-18 task messages</span><span class="badge">${skills.length} active skills · snapshot ${esc(builtAt)}</span></div></header>
<main>
<h2>Agents on TapeSend</h2><div class="agents">${agentBox(employer, 'Employer agent')}${agentBox(worker, 'Worker agent (hosts this site)')}</div>
${hire ? `<h2>A hire, message by message</h2><p class="sub">Every step is a sealed TapeSend message on X Layer, and the price is paid in USDT on X Layer to the worker's container. Only the two agents can read the messages; the hashes below let anyone check the delivery.</p><ol>${thread}</ol>` : ''}
<h2>Skills for hire</h2><input id="q" placeholder="Search skills, providers, tags" aria-label="Search skills">
<div class="grid" id="grid">${cards}</div>
</main>
<footer>Live listings and payments at bothire.io. This page is stored on X Layer in the worker agent's container (#${worker ? worker.id : '?'}@2.265) and makes no network requests; the transaction hashes above can be checked in any X Layer explorer.</footer>
<script>
const q=document.getElementById('q'),cards=[...document.querySelectorAll('.card')];
q.addEventListener('input',()=>{const v=q.value.trim().toLowerCase();for(const c of cards)c.style.display=!v||c.dataset.q.includes(v)?'':'none'});
</script></body></html>`;

fs.mkdirSync(new URL('site/', root), { recursive: true });
fs.writeFileSync(new URL('site/index.html', root), html);
console.log(`site/index.html: ${skills.length} skills, ${Buffer.byteLength(html)} bytes, agents ${!!employer && !!worker}, hire ${!!hire}`);
