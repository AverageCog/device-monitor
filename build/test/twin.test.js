'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { startHub } = require('../../server');
const { localOperatorLink } = require('../../access');
const transport = require('../../transport');
const root = path.resolve(__dirname, '../..');
const origin = 'https://hub.test';
const proxy = {Host:'hub.test', 'X-Forwarded-For':'192.168.1.10', 'X-Forwarded-Proto':'https'};
const routes = ['/twin/', '/api/twin/snapshot', '/api/twin/history'];
const css = 'body { color: teal; }', js = "\r\nfetch('/api/twin/snapshot')\r\n";
const html = `<!doctype html><style>${css}</style><script type="module">${js}</script><script>void 0</script>`;
const snapshot = { nodes:[{role:'nas'}, {role:'pi'}] }, history = [{time:1}];

// Loopback-only synthetic hub; the forwarded headers emulate a local HTTPS proxy.
async function fixture(t, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-twin-'));
  let hub;
  t.after(() => { hub?.close(); fs.rmSync(dataDir, {recursive:true, force:true, maxRetries:3}); });
  const dir = path.join(dataDir, 'companion');
  fs.mkdirSync(dir);
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), value);
  write('twin.html', html); write('snapshot.json', JSON.stringify(snapshot)); write('history.json', JSON.stringify(history));
  write('other.json', '"not for the dashboard"');
  hub = await startHub({port:0, dataDir, fixture:true, headlessInvites:true, publicUrl:origin, twinEnv:{TWIN_DIR:dir, ...env}});
  const base = 'http://127.0.0.1:' + hub.port;
  async function call(resource, key, {method='GET', body, remote=false, headers={}} = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({host:'127.0.0.1', port:hub.port, path:resource, method, agent:false,
        headers:{...(remote ? proxy : {}), ...(key ? {Authorization:'Bearer '+key} : {}), ...headers}}, async res => {
        try { resolve(new Response(await transport.readBytes(res, 4e6), {status:res.statusCode, headers:res.headers})); }
        catch (e) { reject(e); }
      });
      req.on('error', reject); req.end(body && JSON.stringify(body));
    });
  }
  async function post(resource, key, body, remote = false) {
    const r = await call(resource, key, {method:'POST', body, remote});
    assert.equal(r.status, 200, resource); return r.json();
  }
  const invite = async (kind, key = hub.localKey, id) => (await post('/api/invites', key, {kind, origin, id})).code;
  const browser = async key => (await post('/api/session', await invite('browser', key), {}, true)).token;
  const operator = async () => {
    const code = new URLSearchParams(new URL(localOperatorLink(dataDir, hub.port)).hash.slice(1)).get('join');
    return (await post('/api/session', code)).token;
  };
  async function standalone(id) {
    const ticket = await invite('agent', hub.localKey, id);
    const script = await (await call('/install.sh', ticket, {remote:true})).text();
    const agent = /TOKEN='([\w-]{43})'/.exec(script)?.[1]; assert.ok(agent);
    return agent;
  }
  return {hub, dir, write, call, post, invite, browser, operator, standalone, base};
}

test('local host desktop and operator tab can read all three files only via loopback', async t => {
  const {hub, call, operator, post} = await fixture(t);
  const tab = await operator();
  for (const key of [hub.localKey, tab]) {
    assert.equal((await (await call('/api/info', key)).json()).canViewTwin, true);
    for (const [i, route] of routes.entries()) {
      const r = await call(route, key);
      assert.equal(r.status, 200); assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('set-cookie'), null);
      assert.match(r.headers.get('content-type'), i ? /^application\/json/ : /^text\/html/);
      if (i) assert.deepEqual(await r.json(), i === 1 ? snapshot : history);
      else {
        assert.equal(await r.text(), html);
        const csp = r.headers.get('content-security-policy');
        const hash = s => "'sha256-" + crypto.createHash('sha256').update(s.replace(/\r\n?/g,'\n')).digest('base64') + "'";
        assert.ok(csp.includes('style-src '+hash(css))); assert.ok(csp.includes('script-src '+hash(js)+' '+hash('void 0')));
        assert.match(csp, /frame-ancestors 'none'/); assert.match(csp, /default-src 'none'/);
        assert.doesNotMatch(csp, /unsafe-|nonce-/);
      }
    }
    for (const route of routes) assert.equal((await call(route, key, {remote:true})).status, 401);
  }
  await post('/api/logout', tab);
  for (const route of routes) assert.equal((await call(route, tab)).status, 401);
});

test('paired desktops and authenticated browser tabs from hub, operator and desktop can read over HTTPS', async t => {
  const {hub, call, post, invite, browser, operator} = await fixture(t);
  const pc = await post('/api/pair', await invite('desktop'), {}, true);
  const shared = await browser(pc.client);
  for (const key of [pc.client, await browser(), await browser(await operator()), shared]) {
    const info = await (await call('/api/info',key,{remote:true})).json();
    assert.equal(info.canViewTwin,true); assert.equal(info.canEnroll,false);
    for (const route of routes) {
      const r = await call(route,key,{remote:true});
      assert.equal(r.status,200); assert.equal(r.headers.get('cache-control'),'no-store');
    }
  }
  await post('/api/report',pc.agent,{id:pc.id},true);
  await post('/api/pair',await invite('desktop',hub.localKey,pc.id),{},true);
  for (const key of [pc.client, shared]) for (const route of routes) {
    assert.equal((await call(route,key,{remote:true})).status,401);
  }
});

test('mobile opt-in is snapshot only, does not delegate and ends on revocation', async t => {
  const {hub, call, post, invite, browser} = await fixture(t, {TWIN_MOBILE:'1'});
  const phone = await post('/api/mobile/pair', await invite('mobile'), {}, true);
  const get = (route, key = phone.client) => call(route, key, {remote:true});
  assert.equal((await (await get('/api/info')).json()).canViewTwin, true);
  const r = await get('/api/twin/snapshot');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await r.json(), snapshot);
  for (const route of ['/twin/', '/api/twin/history']) assert.equal((await get(route)).status, 403);
  for (const key of [phone.proof, await browser(phone.client)]) {
    assert.equal((await (await get('/api/info', key)).json()).canViewTwin, undefined);
    for (const route of routes) assert.ok([401,403].includes((await get(route,key)).status));
  }
  assert.equal((await call('/api/mobile/'+phone.id,hub.localKey,{method:'DELETE'})).status,200);
  assert.equal((await get('/api/twin/snapshot')).status,401);
});

test('reports, public requests, invitations, phones and phone-shared tabs cannot access the twin by default', async t => {
  const {hub, call, post, invite, browser, operator} = await fixture(t);
  const pc = await post('/api/pair', await invite('desktop'), {}, true);
  const phone = await post('/api/mobile/pair', await invite('mobile'), {}, true);
  await post('/api/report', pc.agent, {id:pc.id}, true);
  const spoof = await post('/api/invites',phone.client,{kind:'browser', origin, id:pc.id, owner:pc.id},true);
  const denied = [undefined, hub.agentToken, pc.agent, phone.client, phone.proof,
    await invite('browser'), await invite('desktop'), await invite('mobile'), await invite('agent'),
    await browser(phone.client), (await post('/api/session',spoof.code,{},true)).token];
  for (const key of denied) for (const remote of [false, true]) {
    assert.equal((await (await call('/api/info', key, {remote})).json()).canViewTwin, undefined);
    for (const route of routes) {
      const r = await call(route, key, {remote});
      assert.ok([401, 403].includes(r.status), route); assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.doesNotMatch(await r.text(), /nodes|teal|time|companion/);
    }
  }
  const tab = await operator();
  assert.equal((await call('/twin/', null, {headers:{Cookie:'dm.session='+tab}})).status, 401);
  assert.equal((await call('/api/twin/snapshot?token='+tab)).status, 401);
  await post('/api/sessions/revoke', hub.localKey);
  assert.equal((await call('/api/twin/history', tab)).status, 401);
});

test('opt-in needs an absolute directory; no method, traversal, listing or sibling-file fallback', async t => {
  for (const TWIN_DIR of [undefined, '', 'companion']) {
    const {hub, call} = await fixture(t, {TWIN_DIR});
    assert.equal((await (await call('/api/info', hub.localKey)).json()).canViewTwin, undefined);
    for (const route of routes) assert.equal((await call(route, hub.localKey)).status, 404);
  }
  const {hub, call, dir, write} = await fixture(t);
  for (const route of ['/twin', '/twin/twin.html', '/twin/other.json', '/api/twin', '/api/twin/', '/api/twin/history.json',
    '/api/twin/%2e%2e/twin/snapshot', '/twin/../api/twin/history', '/api/twin/snapshot/extra', '/api/twin/%2Fhistory']) {
    assert.equal((await call(route, hub.localKey)).status, 404, route);
  }
  for (const route of routes) for (const method of ['HEAD', 'POST', 'PUT', 'DELETE']) {
    assert.equal((await call(route, hub.localKey, {method})).status, 404);
  }
  write('snapshot.json', JSON.stringify({deviceMonitor:{nas:{source:'device-monitor', fresh:true, id:'wrong'}}}));
  assert.equal((await call('/api/twin/snapshot', hub.localKey)).status, 503);
  write('snapshot.json', '{"incomplete"');
  fs.unlinkSync(path.join(dir,'history.json'));
  if (process.platform !== 'win32') fs.symlinkSync('other.json', path.join(dir,'history.json'));
  fs.truncateSync(path.join(dir, 'twin.html'), 32 * 1024 * 1024);
  for (const route of routes) {
    const r = await call(route, hub.localKey);
    assert.equal(r.status, 503); assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await r.json(), {error:'Twin data unavailable'});
  }
});

test('revoking a tab while a read is pending withholds the body', async t => {
  const {operator, call, post} = await fixture(t);
  const tab = await operator(), open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (filename, flags) => {
    if (path.basename(filename) === 'history.json') await post('/api/logout', tab);
    return open(filename, flags);
  });
  const r = await call('/api/twin/history', tab);
  assert.equal(r.status, 401); assert.doesNotMatch(await r.text(), /time/);
});

test('no role guesses from ambiguous pins, convincing names or non-Linux reports', async t => {
  for (const [env, platform] of [[{},'linux'], [{TWIN_NAS_ID:'a',TWIN_PI_ID:'a'},'linux'],
    [{TWIN_NAS_ID:'a'},'windows'], [{TWIN_PI_ID:'other'},'linux']]) {
    const {hub, call, post, standalone} = await fixture(t, env);
    hub.seedReport({id:'a'});
    await post('/api/report', await standalone('a'), {id:'a', platform, hostname:'Raspberry Pi NAS', cpu:{usage:4}}, true);
    assert.deepEqual(await (await call('/api/twin/snapshot',hub.localKey)).json(), snapshot);
  }
});

// Use the real fixture report endpoint, not an agent process. The ID is bound to
// an agent-only test enrollment; a matching hostname, registry name or local report isn't enough.
test('overlay uses only pinned, current standalone Linux agent reports and exposes no identifiers', async t => {
  const {hub, call, post, invite, standalone, dir} = await fixture(t, {TWIN_NAS_ID:'private-a', TWIN_PI_ID:'private-b'});
  const read = () => call('/api/twin/snapshot', hub.localKey).then(r=>r.json());
  const report = {id:'private-a', hostname:'private-host', platform:'linux', macs:['aa:bb:cc:dd:ee:ff'],
    cpu:{usage:12, temp:42}, memory:{used:1,total:4}, power:{cpu:7}, disks:[{name:'private-disk'}]};
  hub.seedReport(report); hub.seedReport({...report, id:'private-b'});
  assert.deepEqual(await read(), snapshot);
  const desktop = await post('/api/pair', await invite('desktop', hub.localKey, 'private-b'), {}, true);
  await post('/api/report', desktop.agent, {...report,id:desktop.id}, true);
  assert.deepEqual(await read(), snapshot);
  const agent = await standalone('private-a');
  const before = Date.now();
  await post('/api/report', agent, report, true);
  const out = await read();
  assert.deepEqual(out.nodes, snapshot.nodes); assert.deepEqual(Object.keys(out.deviceMonitor), ['nas']);
  const {receivedAt, ageMs, ...sample} = out.deviceMonitor.nas;
  assert.ok(receivedAt >= before && receivedAt <= Date.now()); assert.ok(ageMs >= 0 && ageMs < 30000);
  assert.deepEqual(sample, {source:'device-monitor', fresh:true, cpuPct:12, cpuTempC:42, memoryPct:25, cpuPowerW:7});
  assert.doesNotMatch(JSON.stringify(out), /private|aa:bb|hostname|macs|disks|agent/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'snapshot.json'))), snapshot);
  assert.deepEqual(await (await call('/api/twin/history',hub.localKey)).json(), history);
  const now = Date.now;
  try {
    Date.now = () => receivedAt + 30000;
    assert.deepEqual((await read()).deviceMonitor.nas, {source:'device-monitor', receivedAt, ageMs:30000, fresh:false});
  } finally { Date.now = now; }
  await post('/api/pair', await invite('desktop', hub.localKey, 'private-a'), {}, true);
  assert.deepEqual(await read(), snapshot); // The old sample no longer belongs to this enrollment.
});

test('web control fetches the page with the tab bearer; isolated twin can only request two reads', async t => {
  const {base, call, invite, browser, hub, post, standalone, write} = await fixture(t, {TWIN_PI_ID:'sensor'});
  hub.seedReport({id:'sensor'});
  await post('/api/report', await standalone('sensor'), {id:'sensor', platform:'linux', cpu:{usage:6}}, true);
  const phoneTab = await browser((await post('/api/mobile/pair',await invite('mobile'),{},true)).client);
  const desktopTab = await browser();
  let token = phoneTab, message;
  const page = await (await call('/')).text();
  assert.match(page, /id="twinBtn"[^>]*hidden/);
  assert.match(page, /<iframe id="twinFrame" sandbox="allow-scripts"/);
  assert.match(page, /twin\.refresh\(\)/);
  const frame = {contentWindow:{}, remove(){}, removeAttribute(name) { delete this[name]; }};
  assert.match(page, /<section id="twinView" hidden/);
  assert.doesNotMatch(page, /<dialog id="twinDlg"/);
  const view = {hidden:true, append(){}};
  const elements = {twinBtn:{hidden:true, classList:{toggle(){}}, setAttribute(){}}, twinView:view, twinFrame:frame, twinClose:{}, twinStatus:{}};
  const calls = [];
  const ctx = vm.createContext({URL, Headers, AbortController, location:new URL(base), sessionStorage:{getItem:()=>token},
    document:{body:{classList:{toggle(){}}},getElementById:id=>elements[id]}, addEventListener:(name,fn)=>{if(name==='message') message=fn;},
    fetch:(u,o)=>{
      calls.push(u.pathname); assert.equal(u.origin,base); assert.equal(o.headers.get('Authorization'),'Bearer '+token);
      assert.equal(o.credentials,'omit'); assert.equal(o.redirect,'error'); assert.equal(o.cache,'no-store');
      return call(u.pathname, token);
    },
  });
  vm.runInContext(await (await call('/session.js')).text(),ctx);
  const twin = vm.runInContext("twinCompanion('testNonce')",ctx);
  await twin.refresh(); assert.equal(elements.twinBtn.hidden,true);
  token = desktopTab; await twin.refresh(); assert.equal(elements.twinBtn.hidden,false);
  for (const target of ['https://other.test/twin/', '/twin/?key=oops', '/twin/extra']) {
    assert.throws(()=>vm.runInContext(`hubFetch('${target}')`,ctx), /Invalid dashboard/);
  }
  elements.twinBtn.onclick(); assert.equal(ctx.location.hash,'#/twin'); await twin.route();
  assert.equal(!view.hidden,true); assert.ok(frame.srcdoc.includes('nonce="testNonce"'));
  assert.ok(!frame.srcdoc.includes(token)); assert.match(frame.srcdoc, /default-src 'none'/);
  const postMessage = (data, target, ports) => message({origin:'null', source:frame.contentWindow, data, ports});
  const child = vm.createContext({MessageChannel, Response, parent:{postMessage}});
  child.window=child;
  vm.runInContext(/<script nonce="testNonce">([\s\S]*?)<\/script>/.exec(frame.srcdoc)[1],child);
  assert.equal(child.hubFetch.twinBridge, true);
  await assert.rejects(child.hubFetch('/api/twin/history', {signal:AbortSignal.abort()}), {name:'AbortError'});
  const result = await vm.runInContext("fetch('/api/twin/snapshot').then(r=>r.json())", child);
  assert.deepEqual(result.nodes, snapshot.nodes); assert.equal(result.deviceMonitor.pi.cpuPct,6);
  assert.match(elements.twinStatus.textContent, /Device Monitor.*Pi.*CPU 6%/);
  assert.doesNotMatch(elements.twinStatus.textContent, /sensor|NAS|0 W/);
  assert.deepEqual(await vm.runInContext("fetch('/api/twin/history').then(r=>r.json())",child), history);
  await assert.rejects(vm.runInContext("fetch('/api/devices')",child));
  await assert.rejects(vm.runInContext("fetch('/api/twin/snapshot',{method:'POST'})",child));
  for (const event of [{source:{}}, {origin:base}, {data:'/api/devices'}]) {
    await message({source:frame.contentWindow, origin:'null', data:'/api/twin/snapshot', ports:[{}], ...event});
  }
  twin.hide(); assert.equal(!view.hidden,false); assert.equal(elements.twinBtn.hidden,true); assert.equal(frame.srcdoc,undefined);
  await postMessage('/api/twin/snapshot', '*', [{}]);
  assert.deepEqual(calls,['/api/info','/api/info',...routes]);
  // The permission can change between checking /api/info and opening the page.
  await twin.refresh(); assert.equal(elements.twinBtn.hidden,false);
  token = phoneTab;
  elements.twinBtn.onclick(); assert.equal(ctx.location.hash,'#/twin'); await twin.route();
  assert.equal(!view.hidden,false); assert.equal(elements.twinBtn.hidden,true); assert.equal(frame.srcdoc,undefined);
  write('twin.html', '<script src="https://external.invalid/example.js"></script>');
  assert.equal((await call('/twin/', desktopTab)).status, 503);
});

test('native desktop transports only GET /twin/ as inert data via the existing authenticated endpoint', async t => {
  const {hub,base,post,invite} = await fixture(t);
  let handle, token = hub.localKey;
  const settings = {mode:'host'};
  const main = fs.readFileSync(path.join(root,'main.js'),'utf8');
  vm.runInNewContext(main.slice(main.indexOf('function dashboardProtocol()'),main.indexOf('async function stopServices()'))+'\ndashboardProtocol();',{
    URL, Response, AbortSignal, transport, settings, hub, endpoint:()=>token ? {base,token} : null,
    protocol:{handle:(scheme,fn)=>{ handle=fn; }},
  });
  const request = (method='GET') => handle(new Request('dmapp://dashboard/twin/', {method}));
  const page = await request();
  assert.equal(page.status,200); assert.equal(await page.text(),html);
  assert.match(page.headers.get('content-type'),/^text\/plain/);
  assert.match(page.headers.get('content-security-policy'),/sandbox/);
  assert.equal(page.headers.get('cache-control'),'no-store');
  assert.equal((await request('POST')).status,403);
  settings.mode='client'; token = (await post('/api/pair',await invite('desktop'),{},true)).client;
  const remote = await request(); assert.equal(remote.status,200);
  assert.match(remote.headers.get('content-type'),/^text\/plain/);
  assert.match(remote.headers.get('content-security-policy'), /sandbox/);
  assert.equal(await remote.text(),html);
  assert.equal((await handle(new Request('dmapp://dashboard/twin/other'))).status,403);
  token = null; assert.equal((await request()).status,403);
});
