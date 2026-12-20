import { spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const [proj, dist, allMachinesLabel] = process.argv.slice(2);
const require = createRequire(proj + '/');
const puppeteer = require('puppeteer');
const TYPES = { html: 'text/html', js: 'application/javascript', json: 'application/json', png: 'image/png', ico: 'image/x-icon', ttf: 'font/ttf', css: 'text/css' };
const server = http.createServer((req, res) => {
  if (req.url === '/__stt') {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      const raw = Buffer.concat(chunks); const ct = req.headers['content-type'] || ''; const b = '--' + ct.split('boundary=')[1];
      const head = raw.indexOf('filename="'); const nameEnd = raw.indexOf('"', head + 10); const fname = raw.slice(head + 10, nameEnd).toString();
      const start = raw.indexOf('\r\n\r\n', head) + 4; const end = raw.indexOf('\r\n' + b, start);
      const file = path.join(process.env.E2E_DIR, 'browser-' + fname); fs.writeFileSync(file, raw.slice(start, end));
      const lang = (raw.toString('latin1').match(/name="language"\r\n\r\n([^\r]*)/) || [])[1] || '';
      const g = { url: 'https://api.openai.com/v1', defaultModel: 'whisper-1', apiKey: process.env.OPENAI_API_KEY };
      const t0 = Date.now();
      // key goes in through a curl config on stdin, never argv or a log
      const r = spawnSync('curl', ['-s', '-m', '60', '-K', '-', '--form', 'file=@' + file, '--form-string', 'model=' + g.defaultModel, ...(lang ? ['--form-string', 'language=' + lang] : []), g.url + '/audio/transcriptions'], { input: 'header = "Authorization: Bearer ' + g.apiKey + '"\n', encoding: 'utf8' });
      console.log('REAL-STT', JSON.stringify({ file: fname, bytes: end - start, lang, ms: Date.now() - t0, reply: (r.stdout || '').slice(0, 200) }));
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(r.stdout || '{}');
    });
    return;
  }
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
  const res = (cpu, mem) => ({ cpuPercent: cpu, memoryUsedMB: mem, memoryTotalMB: 32000, diskUsedGB: 82, diskTotalGB: 96 });
  if (p === '/api/instances') return { owner: 't@x.com', instances: [
    { instanceId: 'i1', name: 'dev-box', platform: 'linux', proxyHost: 'dev-box.hub.test', proxyAvailable: true, online: true, version: '2.1.373', cpuCores: 8, memoryTotalMB: 32000, resources: { cpu_usage_pct: 37, mem_usage_pct: 51 }, agents: [{ agentId: 'w-101', title: 'cicy-mobile 开发', agentType: 'claude', latestResponse: '已发布:热更新 u202612192020 上线,Web 端也已更新' }, { agentId: 'w-102', title: 'OTA 发布助手', agentType: 'codex', working: true, latestQuestion: '把 chrome/ 加到 .gitignore,看下 mobile 做 ota,找到可优化的 issue' }, { agentId: 'w-103', title: '安全审计', agentType: 'cicy', latestResponse: '高危 3 项,中危 3 项,详见报告' }, { agentId: 'w-104', title: 'hub 运维', agentType: 'claude', latestResponse: 'NATS 已重启,写入恢复' }], lastSeenAt: new Date().toISOString() },
    { instanceId: 'i2', name: 'mac-studio', platform: 'darwin', proxyHost: 'mac-studio.hub.test', proxyAvailable: true, online: true, version: '2.1.373', cpuCores: 12, memoryTotalMB: 64000, resources: { cpu_usage_pct: 8, mem_usage_pct: 33 }, agents: [{ agentId: 'w-201', title: '文档整理', agentType: 'claude' }, { agentId: 'w-202', title: 'Luckgram 桌面端', agentType: 'codex', working: true, latestQuestion: '用 self-hosted 重新构建 Windows 安装包' }], lastSeenAt: new Date().toISOString() },
    { instanceId: 'i3', name: 'win-office', platform: 'win32', proxyHost: 'win-office.hub.test', proxyAvailable: true, online: true, version: '2.1.370', cpuCores: 16, memoryTotalMB: 32000, resources: { cpu_usage_pct: 92, mem_usage_pct: 74 }, agents: [{ agentId: 'w-301', title: '数据看板', agentType: 'cicy' }], lastSeenAt: new Date().toISOString() } ] };
  const names = ['cicy-mobile 开发', 'OTA 发布助手', '安全审计', 'hub 运维', 'Luckgram 桌面端', '文档整理', '客服话术', '数据看板'];
  if (p === '/api/panes') return { panes: names.map((t, i) => ({ pane_id: `w-10${i + 1}:main.0`, title: t, agent_type: ['claude', 'codex', 'cicy'][i % 3], role: i === 0 ? 'master' : 'worker', workspace: '/home/cicy/projects/x' })) };
  if (p === '/api/groups') return { groups: [
    { id: 1, name: 'cicy-mobile', description: '移动端 App 与热更新', pane_ids: ['w-101:main.0', 'w-102:main.0', 'w-103:main.0'], is_default: true },
    { id: 2, name: '基础设施', description: 'hub、NATS、网关', pane_ids: ['w-104:main.0'] },
    { id: 3, name: 'Luckgram', pane_ids: ['w-105:main.0', 'w-106:main.0'] },
    { id: 4, name: '运营', pane_ids: ['w-107:main.0', 'w-108:main.0'] } ] };
  if (p === '/api/poll') return { agents: names.map((t, i) => ({ name: `w-10${i + 1}`, pane_id: 'w-101', title: t, agent_type: ['claude', 'codex', 'cicy'][i % 3], status: i % 3 === 1 ? 'working' : 'idle' })) };
  if (p === '/api/agents/current-reply-batch') return { success: true, metrics: Object.fromEntries(names.map((t, i) => [`w-10${i + 1}`, { status: i % 3 === 1 ? 'working' : 'idle', ctx_pct: 12 + i * 9, model: 'claude-fable-5-2', last_active_at: Date.now() / 1000 - i * 900 }])) };
  return {};
};
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--no-proxy-server', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--use-file-for-fake-audio-capture=' + process.env.SAY_WAV + '%noloop'] });
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
await page.evaluateOnNewDocument(() => { Object.defineProperty(navigator, 'language', { get: () => 'zh-CN' }); Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh'] }); });
const posts = [];
await page.setRequestInterception(true);
page.on('request', (r) => {
  const u = new URL(r.url());
  if (u.origin === base) return r.continue();
  if (u.pathname.startsWith('/api/') && r.method() === 'POST') posts.push({ path: u.pathname, body: (r.postData() || '').slice(0, 4000), ct: r.headers()['content-type'] || '' });
  if (u.pathname === '/api/stt' && r.method() === 'POST') return r.continue({ url: base + '/__stt' });
  if (r.method() === 'OPTIONS') return r.respond({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' } });
  if (u.pathname.startsWith('/api/')) return r.respond({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(mock(u)) });
  return r.abort();
});
page.on('console', (m) => { if (['error','warning'].includes(m.type())) console.log('CONSOLE', m.text().slice(0,200)); });
page.on('requestfailed', (r) => console.log('REQFAIL', r.url().slice(0,120), r.failure()?.errorText));
page.on('pageerror', (e) => console.log('PAGEERROR', String(e).slice(0, 200)));
await page.evaluateOnNewDocument(() => {
  localStorage.setItem('cicy_session', 'hubtok'); localStorage.setItem('cicy_recent_agents_v1', JSON.stringify({ sortRecent: false, byTeam: { 'inst:i1': { 'w-101': Date.now() - 6e4, 'w-103': Date.now() - 9e5 }, 'inst:i2': { 'w-201': Date.now() - 4e6 } } })); localStorage.setItem('cicy_user_email', 't@x.com');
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


const out = process.argv[5]; const tag = process.argv[6] || 'before';
const dark = process.argv[7] === 'dark';
if (dark) await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
const shot = async (n) => { await sleep(900); await page.screenshot({ path: `${out}/${tag}-${n}${dark ? '-dark' : ''}.png` }); };
await page.evaluateOnNewDocument(() => {
  window.__files = []; window.__streams = [];
  const ap = FormData.prototype.append;
  FormData.prototype.append = function (k, v, name) { if (v instanceof Blob) window.__files.push({ name, type: v.type, size: v.size }); return ap.apply(this, arguments); };
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => { const s = await gum(c); window.__streams.push(s); return s; };
});
await page.evaluateOnNewDocument((relay) => {
  const Real = window.WebSocket;
  window.WebSocket = function (url, protocols) {
    const u = String(url);
    return new Real(u.includes('/api/stt/live') ? relay + u.slice(u.indexOf('/api/stt/live')) : u, protocols);
  };
  window.WebSocket.prototype = Real.prototype;
  for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) window.WebSocket[k] = Real[k];
}, process.env.E2E_LIVE_RELAY);
await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
const body = () => page.evaluate(() => document.body.innerText);
const mic = () => page.evaluate(() => { const e = document.querySelector('[aria-label="语音输入"]'); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
const draft = () => page.evaluate(() => document.querySelector('textarea')?.value ?? null);
const stt = () => posts.filter((p) => p.path === '/api/stt');
const sends = () => posts.filter((p) => p.path === '/api/tmux/send');
await waitText('dev-box'); await click('安全审计'); await sleep(2500);
let m = await mic(); check('mic button present', !!m);
await page.mouse.click(m.x, m.y);
// the words must show up WHILE the speech is still playing
let during = '';
for (let k = 0; k < 14; k += 1) { await sleep(500); const b = await body(); const hit = b.match(/请帮我[^\n|]*/); if (hit) during = hit[0]; if (k === 7) await shot('live-recording'); }
console.log('LIVE-DURING', JSON.stringify(during));
check('live: words appear while still recording', during.length >= 6 && (await body()).includes('回车完成'), during);
const t0 = Date.now();
await page.keyboard.press('Enter');
for (let k = 0; k < 80 && !(await draft()); k += 1) await sleep(100);
const got = await draft();
console.log('TRANSCRIPT', JSON.stringify(got), 'after', Date.now() - t0, 'ms');
check('live: full sentence lands in the box', /发布日志/.test(got || '') && /报错/.test(got || ''), String(got));
check('live: came from the socket — nothing was uploaded', stt().length === 0, String(stt().length));
check('live: finished fast (<2.5 s after Enter)', Date.now() - t0 < 2500, String(Date.now() - t0));
check('not sent', sends().length === 0);
await shot('live-draft');
await browser.close(); server.close(); console.log(fails ? fails + ' FAILED' : 'ALL PASSED'); process.exit(fails ? 1 : 0);
