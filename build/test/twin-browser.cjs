// Optional, offline Chromium gate: node build/test/twin-browser.cjs EXPORT_DIR [ui.html]
// EXPORT_DIR is a matching twin.html + snapshot.json + history.json export. With
// the optional template, reuse the exact inert capture in a scratch HTML build.
// From round3/ with the cached Puppeteer image, no network or host writes:
// tar cf - hub/*.js hub/public hub/build/test/twin-browser.cjs twin/{ui.html,twin.html,snapshot.json,history.json} | \
//   docker run --rm --pull=never --network none --init -i ghcr.io/puppeteer/puppeteer:latest \
//   sh -c 'tar xf - && node hub/build/test/twin-browser.cjs twin twin/ui.html'
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {startHub} = require('../../server');
const puppeteer = require('puppeteer');

const source = path.resolve(process.argv[2]);
const read = name => fs.readFileSync(path.join(source, name), 'utf8');
const original = read('twin.html'), snapshot = JSON.parse(read('snapshot.json')), history = JSON.parse(read('history.json'));
const capture = /<script type="application\/json" id="data">([\s\S]+?)<\/script>/.exec(original)[1];
assert.ok(!capture.includes('<') && JSON.stringify(JSON.parse(capture)) === JSON.stringify(snapshot), 'mismatched embedded capture');
assert.equal(Date.parse(history.timestamp), Date.parse(snapshot.timestamp));
const html = process.argv[3] ? fs.readFileSync(process.argv[3], 'utf8').replace('__DATA__', () => capture) : original;
const host = snapshot.nodes.findIndex(n => n.kind === 'host' && history.series[n.id]?.some(p => p.cpu != null));
assert.ok(host >= 0, 'fixture needs a host with CPU history');
const {id, kind, status} = snapshot.nodes[host];
const routes = ['/twin/', '/api/twin/snapshot', '/api/twin/history'];
const counts = reads => routes.map(r => reads.filter(x => x === r).length);
const text = (frame, selector) => frame.$eval(selector, e => e.innerText);
const idle = frame => frame.waitForFunction(() => !document.querySelector('#refresh').disabled);

async function fits(frame, width) {
  const overflow = await frame.evaluate(() => [document.documentElement, ...document.querySelectorAll(
    '#twinView:not([hidden]),.twin-bar,.nav,.tools,#sync,.map,.paper,dialog[open],.plots,#reading,.comparison')]
    .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => [e.id || e.className, e.scrollWidth, e.clientWidth]));
  assert.deepEqual(overflow, [], `Overflow at ${width}px: ${JSON.stringify(overflow)}`);
}

// Drive the export's timers only. Use real tab visibility and keep
// the actual network, message channel, AbortSignal and CSP enforcement intact.
function clock() {
  if (window === parent) return;
  if (window.name === 'ordinary') window.hubFetch = window.fetch;
  const timeout = window.setTimeout;
  window.setTimeout = (fn, ms, ...args) => {
    if (ms === 12000) window.expireRead = fn;
    return timeout(fn, ms, ...args);
  };
  const schedule = window.setInterval, timers = new Map();
  window.setInterval = (fn, ms, ...args) => {
    const id = schedule(ms === 60000 ? () => {} : fn, ms, ...args);
    if (ms === 60000) timers.set(id, fn);
    return id;
  };
  const cancel = window.clearInterval;
  window.clearInterval = id => { timers.delete(id); cancel(id); };
  window.tick = () => { for (const fn of timers.values()) fn(); return timers.size; };
}

async function skipToContent(page, frame) {
  await frame.focus('.skip');
  await page.keyboard.press('Enter');
  assert.equal(await frame.evaluate(() => document.activeElement.id), 'main');
  await page.keyboard.press('Tab');
  assert.ok(await frame.evaluate(() => document.activeElement.closest('main') !== null));
}

async function offline(page, filename) {
  await page.goto(pathToFileURL(filename).href);
  assert.equal(await text(page, '#mode'), 'Offline');
  assert.equal(Number(await text(page, '#stats b')), snapshot.nodes.length);
  assert.ok(await page.$('.core'));
  await skipToContent(page, page);
  await page.click('#tab-health');
  assert.match(await text(page, '#workspace'), /not embedded/);
  assert.ok(await page.$eval('#refresh', el => el.hidden));
}

async function run(browser, hub, dir) {
  const root = `http://127.0.0.1:${hub.port}`;
  const page = await browser.newPage(), errors = [], reads = [], denied = [], policies = [];
  let hold = false;
  page.setDefaultTimeout(7000);
  page.on('pageerror', err => errors.push(err.name));
  page.on('console', msg => { if (/content security policy|refused to|unsafe-inline/i.test(msg.text())) errors.push('CSP violation'); });
  await page.evaluateOnNewDocument(clock);
  await page.setRequestInterception(true);
  page.on('request', req => {
    const u = new URL(req.url());
    if (u.protocol === 'data:' || (u.protocol === 'file:' && req.isNavigationRequest())) return req.continue();
    if (u.origin !== root || req.frame() !== page.mainFrame()) { errors.push('unexpected network request'); return req.abort(); }
    if (routes.includes(u.pathname)) {
      const h = req.headers();
      if (u.search || h.cookie || req.method() !== 'GET' || !/^Bearer [\w-]{43}$/.test(h.authorization)) errors.push('bad transport');
      reads.push(u.pathname);
      if (hold && u.pathname !== routes[0]) return; // Stall until the browser aborts.
    }
    return req.continue();
  });
  page.on('response', res => {
    const u = new URL(res.url());
    if (u.origin !== root || !routes.includes(u.pathname)) return;
    if (res.status() === 401 || res.status() === 403) denied.push(res.status());
    if (res.headers()['cache-control'] !== 'no-store') errors.push('cacheable twin');
    if (u.pathname === routes[0]) policies.push(res.headers()['content-security-policy']);
  });
  await offline(page, path.join(source, 'twin.html'));
  if (html !== original) await offline(page, path.join(dir, 'twin.html'));
  await page.goto('about:blank');
  await page.evaluate(content => {
    const frame = document.createElement('iframe');
    frame.name = 'ordinary'; frame.sandbox = 'allow-scripts'; frame.srcdoc = content;
    document.body.append(frame);
  }, html);
  const plain = await page.waitForFrame(f => f.url() === 'about:srcdoc');
  await plain.waitForSelector('.core');
  assert.ok(await plain.evaluate(() => typeof window.hubFetch === 'function' && !window.hubFetch.twinBridge));
  assert.equal(await text(plain, '#mode'), 'Offline');
  assert.equal(await plain.evaluate(() => window.tick()), 0);
  assert.deepEqual(reads, []);
  assert.deepEqual(errors, []);
  console.log(`PASS offline file and unmarked srcdoc: ${snapshot.nodes.length} nodes, ${snapshot.edges.length} links; ${html === original ? 'published' : 'published and re-templated'} HTML`);
  for (const route of routes) assert.equal((await fetch(root + route)).status, 401);
  await page.goto(hub.browserLink(), {waitUntil:'domcontentloaded'});
  await page.waitForSelector('#twinBtn:not([hidden])', {visible:true});
  assert.equal(page.url(), root + '/');
  assert.deepEqual(reads, []);
  await page.click('#twinBtn');
  const frame = await page.waitForFrame(f => f.url() === 'about:srcdoc');
  await frame.waitForSelector('.core');
  assert.deepEqual(errors, []);
  assert.notEqual(await text(frame, '#mode'), 'Offline', 'sandbox ignored the live hub transport');
  await idle(frame);
  await skipToContent(page, frame);
  assert.equal(frame.url(), 'about:srcdoc');
  assert.deepEqual(counts(reads), [1,1,1]);
  assert.doesNotMatch(await text(frame, '#sync'), /invalid|cannot connect|timed out|HTTP \d/i);
  assert.match(policies[0], /script-src 'sha256-.*frame-ancestors 'none'/);
  assert.doesNotMatch(policies[0], /unsafe-|nonce-/);
  assert.ok(await page.evaluate(() => location.hash === '#/twin' && document.querySelector('#twinBtn.on[aria-pressed=true]') !== null && !document.querySelector('dialog[open]') && !document.querySelector('#grid').getClientRects().length));
  assert.equal(await frame.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
  assert.equal(await frame.evaluate(() => getComputedStyle(document.querySelector('.logo')).display), 'none');
  assert.ok(await page.$eval('#twinFrame', e => e.sandbox.value === 'allow-scripts' && !e.srcdoc.includes(sessionStorage.getItem('dm.session'))));
  assert.ok(await frame.evaluate(async () => {
    try { void parent.document; return false; } catch {}
    try { void sessionStorage; return false; } catch {}
    try { await fetch('/api/info'); return false; } catch {}
    try { await fetch('/api/twin/history', {method:'POST'}); return false; } catch {}
    return self.origin === 'null' && [...document.querySelectorAll('meta[http-equiv]')].filter(m => m.content.includes("default-src 'none'")).length === 2;
  }));
  assert.equal(Number(await text(frame, '#stats b')), snapshot.nodes.length);
  console.log(`PASS authenticated opaque srcdoc, CSP and both feeds: ${Object.keys(history.series).length} series, ${history.events.length} events`);

  const action = name => frame.click(`[data-action="${name}"]`);
  const hostRow = `.inventory[data-node="${host}"]`;
  for (const width of [1440,1024,768,390,320]) {
    await page.setViewport({width,height:860});
    await fits(page, width); await fits(frame, width);
    await frame.click('#tab-list'); await action('physical');
    await frame.select('#kind', kind); await frame.select('#status', status);
    await frame.type('#search', id); await fits(frame, width);
    await frame.click(hostRow); await fits(frame, width);
    await action('compare');
    assert.equal(await frame.$eval('#compareTo', el => el.value), 'baseline');
    assert.equal((await frame.$$('.comparison .diff')).length, 0);
    await frame.click('#diffOnly'); assert.match(await text(frame, '#comparison'), /Kind/);
    await fits(frame, width); await action('close');
    await frame.click('#tab-health'); await fits(frame, width);
    assert.equal((await frame.$$('.states span')).length, history.series[id].length);
    assert.ok(await frame.$('.plot.cpu path.trend'));
    await frame.click('#tab-history'); await fits(frame, width);
    await frame.click('#tab-map');
    console.log(`PASS ${width}px: map, inventory filters, comparison, history plots and changes`);
  }

  // Scratch-only subsequent capture: force an actual change, a null gap and
  // a real zero, even when the supplied export has just one point and no events.
  const now = Math.max(Date.now(), Date.parse(snapshot.timestamp) + 1000);
  const iso = i => new Date(now - 60000 * i).toISOString();
  const later = structuredClone(snapshot);
  later.timestamp = iso(0);
  Object.assign(later.nodes[host], {status:'observed', state:'offline', metrics:{CPU:'11%', Image:'fixture:2'}});
  later.history = [{timestamp:iso(0), changes:['Image: fixture:1 → fixture:2', 'Unrelated field']}];
  const readings = Array.from({length:1440}, (_, i) => ({
    t:iso(1439-i), state:i<1438?'failed':'running', cpu:10, ram:43, disk:null
  }));
  readings.at(-2).cpu = null;
  readings.at(-1).cpu = 0;
  const series = {[id]:readings};
  const chart = {timestamp:iso(0),series,events:[{id,t:iso(1),from:'failed',to:'running'}]};
  const put = (name, data) => fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify(data));
  put('snapshot', later); put('history', chart);
  await frame.click('#tab-list'); await action('physical'); await frame.select('#kind',kind); await frame.type('#search',id);
  const tick = () => frame.evaluate(() => window.tick());
  assert.equal(await tick(), 1); await idle(frame);
  assert.deepEqual(counts(reads), [1,2,2]);
  assert.equal(await frame.$eval('#search', el => el.value), id);
  assert.ok(await frame.$('[data-action="physical"][aria-pressed="true"]'));
  await frame.click(hostRow);
  assert.match(await text(frame, '#inspector .status'), /offline/i);
  for (const query of ['offline', 'observed']) {
    await frame.type('#search', query);
    assert.ok(await frame.$(hostRow), `Missing host when searching for ${query}`);
    await frame.click(hostRow);
  }
  await action('compare');
  assert.match(await text(frame, '#comparison'), /fixture:2/);
  assert.doesNotMatch(await text(frame, '#comparison'), /11%/);
  await action('close'); await frame.click('#tab-health');
  assert.equal(await text(frame, '.plot.cpu strong'), '0%');
  assert.equal(await frame.$('.plot.disk svg'), null);
  assert.equal(await frame.$eval('.plot.cpu .trend', e => e.getAttribute('d').split('M').length), 3);
  for (const width of [1440, 320]) {
    await page.setViewport({width,height:860});
    await fits(frame, width);
    assert.ok(await frame.$eval('.states', strip => {
      const dots = [...strip.children], bounds = strip.getBoundingClientRect();
      return dots.length === 1440 && dots.every(dot => dot.getBoundingClientRect().width > 0) &&
        Math.abs(dots.at(-1).getBoundingClientRect().right - bounds.right) < 1;
    }), `Day of health samples must fill the strip at ${width}px`);
    await frame.focus('#cursor');
    for (const [key, end, state] of [['Home','first',/failed/i], ['End','last',/running/i]]) {
      await page.keyboard.press(key);
      const title = await frame.$eval(`.states :${end}-child`, el => el.title);
      assert.equal(await frame.$eval('#cursor', el => el.getAttribute('aria-valuetext')), title);
      assert.match(await text(frame, '#reading .status'), state);
    }
  }
  await page.keyboard.press('ArrowLeft');
  assert.equal(await text(frame, '.plot.cpu strong'), '—');
  assert.match(await text(frame, '#timeline'), /failed/i);
  await frame.click('#tab-history'); await frame.type('#historySearch','image');
  put('history', {}); await frame.click('#refresh'); await idle(frame);
  assert.match(await text(frame, '#sync'), /history: invalid data/i);
  assert.match(await text(frame, '#changes'), /fixture:2/);
  assert.doesNotMatch(await text(frame, '#changes'), /Unrelated/);
  await frame.click('#tab-health'); assert.ok(await frame.$('.plot.cpu svg'));
  put('history', chart);
  console.log('PASS minute refresh, filters retained, config diff, chart gap/zero, timeline and last-good history');

  await page.evaluate(() => {
    const send = window.fetch;
    window.canceled = 0;
    window.fetch = (url, opts) => {
      if (url.pathname.startsWith('/api/twin/')) opts.signal?.addEventListener('abort', () => canceled++);
      return send(url, opts);
    };
  });
  const stall = () => {
    hold = true;
    return Promise.all([page.waitForRequest(root + routes[1]), page.waitForRequest(root + routes[2]), tick()]);
  };
  await stall();
  await tick(); assert.deepEqual(counts(reads), [1,4,4]);
  const background = await browser.newPage();
  await background.bringToFront();
  await frame.waitForFunction(() => document.hidden, {polling:50});
  assert.equal(await tick(), 0);
  await page.waitForFunction(() => canceled === 2, {polling:50,timeout:2000});
  assert.deepEqual(counts(reads), [1,4,4]);
  hold = false;
  await page.bringToFront();
  await frame.waitForFunction(() => !document.hidden); await idle(frame);
  assert.deepEqual(counts(reads), [1,5,5]);
  assert.doesNotMatch(await text(frame, '#sync'), /invalid data/);
  await background.close();
  await stall();
  await frame.evaluate(() => window.expireRead()); await idle(frame);
  await page.waitForFunction(() => canceled === 4);
  assert.match(await text(frame, '#sync'), /request timed out/i);
  assert.ok(await frame.$('.plot.cpu svg'));
  await stall();
  await page.click('#twinClose');
  await page.waitForFunction(() => location.hash === '#/' && !document.querySelector('#twinBtn.on') && document.querySelector('#twinView').hidden);
  await page.waitForFunction(() => canceled === 6 && !document.getElementById('twinFrame'));
  assert.deepEqual(counts(reads), [1,7,7]);
  hold = false;
  await page.click('#twinBtn');
  const next = await page.waitForFrame(f => f.url() === 'about:srcdoc');
  await next.waitForSelector('.core'); await idle(next);
  assert.deepEqual(counts(reads), [2,8,8]);
  await page.click('#advBtn');
  await page.waitForFunction(() => !document.querySelector('#advView').hidden && document.querySelector('#twinView').hidden && !document.querySelector('#twinFrame'));
  await page.evaluate(() => window.history.back());
  await page.waitForFunction(() => location.hash === '#/twin' && document.querySelector('#advView').hidden && document.querySelector('#twinBtn.on'));
  const restored = await page.waitForFrame(f => f.url() === 'about:srcdoc');
  await restored.waitForSelector('.core'); await idle(restored);
  console.log('PASS tab hide/resume, timeout, dashboard return, Advanced and browser back');
  assert.ok(await page.evaluate(() => hubFetch('/api/logout', {method:'POST'}).then(r => r.ok)));
  await restored.evaluate(() => window.tick());
  await page.waitForSelector('#invite');
  assert.ok(denied.includes(401));
  assert.ok(await page.evaluate(() => !sessionStorage.getItem('dm.session')));
  assert.deepEqual(errors, []);
  console.log('PASS revocation returns to locked dashboard without leaking a session');
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-chromium-'));
  let browser, hub;
  try {
    const dir = path.join(tmp, 'export'); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,'twin.html'), html);
    for (const file of ['snapshot.json','history.json']) fs.copyFileSync(path.join(source,file), path.join(dir,file));
    hub = await startHub({fixture:true, port:0, dataDir:tmp, twinEnv:{TWIN_DIR:dir}});
    browser = await puppeteer.launch({args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking']});
    console.log(await browser.version());
    await run(browser, hub, dir);
  } finally {
    await browser?.close(); hub?.close(); fs.rmSync(tmp,{recursive:true,force:true});
  }
})().catch(e => { console.error(e); process.exitCode=1; });