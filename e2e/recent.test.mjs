import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const [proj, dist, allMachinesLabel] = process.argv.slice(2);
const require = createRequire(proj + '/');
const puppeteer = require('puppeteer');
const TYPES = { html: 'text/html', js: 'application/javascript', json: 'application/json', png: 'image/png', ico: 'image/x-icon', ttf: 'font/ttf', css: 'text/css' };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const tries = [p, p + '.html', p.startsWith('/project/') ? '/project/[project].html' : null, p.startsWith('/chat/') ? '/chat/[agentId].html' : null, '/index.html'].filter(Boolean);
  for (const t of tries) {
    const f = path.join(dist, t);
    if (fs.existsSync(f) && fs.statSync(f).isFile()) {
      res.writeHead(200, { 'content-type': TYPES[f.split('.').pop()] || 'application/octet-stream' });
      return res.end(fs.readFileSync(f));
    }
  }
  res.writeHead(404); res.end();
}).listen(0);
const base = `http://localhost:${server.address().port}`;
const mock = (u) => {
  const p = u.pathname;
  if (p === '/api/instances') return { owner: 't@x.com', instances: [
    { instanceId: 'i1', name: 'alpha-box', platform: 'linux', proxyHost: 'alpha.hub.test', proxyAvailable: true, online: true },
    { instanceId: 'i2', name: 'beta-box', platform: 'linux', proxyHost: 'beta.hub.test', proxyAvailable: true, online: true } ] };
  if (p === '/api/panes') return { panes: [
    { pane_id: 'w-1:main.0', title: 'agent-one', agent_type: 'claude', role: 'master' },
    { pane_id: 'w-2:main.0', title: 'agent-two', agent_type: 'claude', role: 'worker' },
    { pane_id: 'w-3:main.0', title: 'agent-three', agent_type: 'claude', role: 'worker' } ] };
  if (p === '/api/groups') return { groups: [
    { id: 1, name: 'ProjAlpha', pane_ids: ['w-1:main.0', 'w-2:main.0'] },
    { id: 2, name: 'ProjBeta', pane_ids: ['w-3:main.0'] } ] };
  if (p === '/api/poll') return { agents: [] };
  return {};
};
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--no-proxy-server'] });
const page = await browser.newPage();
await page.setViewport({ width: 400, height: 800 });
await page.setRequestInterception(true);
page.on('request', (r) => {
  const u = new URL(r.url());
  if (u.origin === base) return r.continue();
  if (r.method() === 'OPTIONS') return r.respond({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
  if (u.pathname.startsWith('/api/')) return r.respond({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(mock(u)) });
  return r.abort();
});
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 200)));
await page.evaluateOnNewDocument(() => {
  localStorage.setItem('cicy_session', 'hubtok'); localStorage.setItem('cicy_user_email', 't@x.com');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Topmost *visible* element whose own text equals `text` (hidden stacked screens are skipped via hit-testing).
const locate = (text) => page.evaluate((text) => {
  for (const el of document.querySelectorAll('div,span')) {
    if (el.children.length || el.textContent.trim() !== text) continue;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    if (hit && (hit === el || el.contains(hit) || hit.contains(el))) return { x, y };
  }
  return null;
}, text);
const waitText = async (text, ms = 15000) => { const t0 = Date.now(); for (;;) { const p = await locate(text); if (p) return p; if (Date.now() - t0 > ms) throw new Error('timeout waiting for "' + text + '" at ' + page.url()); await sleep(150); } };
const click = async (text) => { const p = await waitText(text); await page.mouse.click(p.x, p.y); await sleep(700); };
const visible = async (text) => !!(await locate(text));
const where = () => new URL(page.url()).pathname;
let fails = 0;
const check = (name, ok, extra = '') => { if (!ok) fails += 1; console.log(ok ? 'PASS' : 'FAIL', name, extra); };
const headerLeft = async () => { await page.mouse.click(36, 36); await sleep(700); };


const y = async (text) => (await waitText(text)).y;
await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
await click('alpha-box'); await waitText('ProjAlpha');
check('default: ProjAlpha above ProjBeta', (await y('ProjAlpha')) < (await y('ProjBeta')));
await click('ProjAlpha'); await waitText('agent-one');
check('default: agent-one above agent-two', (await y('agent-one')) < (await y('agent-two')));
await click('Recent');
check('recent on, nothing used yet: order unchanged', (await y('agent-one')) < (await y('agent-two')));
await click('agent-two'); await sleep(1200);
check('opened the chat', where().startsWith('/chat/w-2'), where());
await page.goBack(); await sleep(900); await waitText('agent-one');
check('RECENT: agent-two now above agent-one', (await y('agent-two')) < (await y('agent-one')));
await page.goBack(); await sleep(900); await waitText('ProjBeta');
check('recent: ProjAlpha (just used) still first', (await y('ProjAlpha')) < (await y('ProjBeta')));
await click('ProjBeta'); await click('agent-three'); await sleep(1200);
await page.goBack(); await sleep(900); await page.goBack(); await sleep(900); await waitText('ProjAlpha');
check('RECENT: ProjBeta card now above ProjAlpha', (await y('ProjBeta')) < (await y('ProjAlpha')));
await click('Default');
check('default again: ProjAlpha above ProjBeta', (await y('ProjAlpha')) < (await y('ProjBeta')));
await click('Recent');
await page.reload({ waitUntil: 'domcontentloaded' }); await waitText('ProjBeta');
check('persisted across reload: still recent order', (await y('ProjBeta')) < (await y('ProjAlpha')));
await page.screenshot({ path: process.argv[5] });
await browser.close(); server.close();
console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
