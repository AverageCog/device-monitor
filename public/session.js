// Web sessions live in one tab and origin (including port). Native dashboards
// use a bundled origin; their main process authenticates data requests.
const nativeDashboard = location.protocol === 'dmapp:';
function hubFetch(resource, options = {}) {
  const url = new URL(resource, location.href);
  const twinPage = resource === '/twin/' && (options.method ?? 'GET') === 'GET';
  if (url.protocol !== location.protocol || url.host !== location.host || !(url.pathname.startsWith('/api/') || twinPage)) throw new Error('Invalid dashboard request');
  const headers = new Headers(options.headers);
  if (!nativeDashboard) {
    const token = sessionStorage.getItem('dm.session');
    if (token) headers.set('Authorization', 'Bearer ' + token);
  }
  return fetch(url, { ...options, headers, redirect:'error', credentials:'omit', cache:'no-store' }).then(res => {
    if (res.status === 401 && !nativeDashboard) { sessionStorage.removeItem('dm.session'); location.replace('/unlock'); }
    return res;
  });
}

// A normal link can't carry the tab's Authorization header. Keep the bearer in
// the dashboard and give the standalone export an opaque, script-only sandbox.
function twinCompanion(nonce) {
  const button = document.getElementById('twinBtn'), view = document.getElementById('twinView');
  const frame = document.getElementById('twinFrame'), status = document.getElementById('twinStatus');
  frame.remove();
  const reads = new Set();
  let generation = 0, check = 0;
  function activate(on) {
    view.hidden = !on;
    document.body.classList.toggle('twin-mode', on);
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
  }
  function close() {
    if (view.hidden) return;
    activate(false);
    generation++;
    for (const read of reads) read.abort();
    // Detach before clearing srcdoc: a live about:blank navigation steals Back.
    frame.remove();
    frame.removeAttribute('srcdoc'); status.textContent = '';
  }
  function hide() {
    check++;
    button.hidden = true;
    close();
    if (location.hash === '#/twin') location.hash = '#/';
  }
  async function refresh() {
    const request = ++check;
    const info = await hubFetch('/api/info').then(r => r.json()).catch(() => null);
    if (request !== check) return;
    if (info?.canViewTwin === true) { button.hidden = false; return route(); }
    else hide();
  }

  // Timestamp each sample, rather than treating a static export as a live feed.
  function summary(samples) {
    const labels = [];
    for (const [role, name] of [['nas','NAS'], ['pi','Pi']]) {
      const s = samples?.[role];
      if (s?.source !== 'device-monitor' || !Number.isFinite(s.receivedAt)) continue;
      const fields = [`${name} at ${new Date(s.receivedAt).toLocaleTimeString()}`];
      if (!s.fresh) fields.push('stale');
      else {
        if (Number.isFinite(s.cpuPct)) fields.push(`CPU ${Math.round(s.cpuPct)}%`);
        if (Number.isFinite(s.cpuTempC)) fields.push(`${Math.round(s.cpuTempC)}°C`);
        if (Number.isFinite(s.memoryPct)) fields.push(`RAM ${Math.round(s.memoryPct)}%`);
        if (Number.isFinite(s.cpuPowerW)) fields.push(`CPU ${s.cpuPowerW.toFixed(1)} W`);
      }
      labels.push(fields.join(' · '));
    }
    return labels.length ? 'Device Monitor — ' + labels.join('  /  ') : '';
  }

  // Runs inside the frame, without access to storage, the parent DOM or network.
  function reader() {
    window.hubFetch = window.fetch = async (url, options = {}) => {
      if ((options.method ?? 'GET') !== 'GET' || !['/api/twin/snapshot','/api/twin/history'].includes(url)) throw Error('Invalid twin request');
      // AbortSignals aren't transferable. Forward cancellation over this
      // read's private port, including the viewer's timeout and tab hiding.
      const {signal} = options;
      signal?.throwIfAborted();
      const {port1, port2} = new MessageChannel();
      const {body, status} = await new Promise((resolve, reject) => {
        function abort() {
          port1.postMessage('abort'); port1.close(); reject(signal.reason);
        }
        signal?.addEventListener('abort', abort, {once:true});
        port1.onmessage = e => {
          signal?.removeEventListener('abort', abort); port1.close(); resolve(e.data);
        };
        parent.postMessage(url, '*', [port2]);
      });
      return new Response(body, {status, headers:{'Content-Type':'application/json', 'Cache-Control':'no-store'}});
    };
    // The export normally polls only on /twin/. Opt this opaque srcdoc in
    // explicitly, without passing it the dashboard origin or credentials.
    window.hubFetch.twinBridge = true;
  }
  addEventListener('message', async e => {
    if (view.hidden || button.hidden || e.source !== frame.contentWindow || e.origin !== 'null' || e.ports.length !== 1 ||
        (e.data !== '/api/twin/snapshot' && e.data !== '/api/twin/history')) return;
    const port = e.ports[0], request = generation;
    const read = new AbortController();
    reads.add(read);
    port.onmessage = msg => { if (msg.data === 'abort') read.abort(); };
    try {
      if (document.hidden) return port.postMessage({status:503, body:'{}'});
      const r = await hubFetch(e.data, {signal:read.signal});
      if (r.status === 401 || r.status === 403) return hide();
      const body = await r.text();
      if (read.signal.aborted || request !== generation || view.hidden) return;
      if (e.data === '/api/twin/snapshot') status.textContent = r.ok ? summary(JSON.parse(body)?.deviceMonitor) : 'Snapshot unavailable.';
      port.postMessage({status:r.status, body});
    } catch { port.postMessage({status:503, body:'{}'}); }
    finally { reads.delete(read); port.close(); }
  });
  button.onclick = () => { if (!button.hidden) location.hash = view.hidden ? '#/twin' : '#/'; };
  async function route() {
    if (location.hash !== '#/twin') return close();
    if (button.hidden || !view.hidden) return;
    activate(true);
    const read = new AbortController();
    reads.add(read);
    const request = ++generation;
    status.textContent = 'Loading twin…';
    try {
      const r = await hubFetch('/twin/', {signal:read.signal});
      if (view.hidden || request !== generation) return;
      if (r.status === 401 || r.status === 403) return hide();
      if (!r.ok) throw Error();
      const html = await r.text();
      if (view.hidden || request !== generation) return;
      // srcdoc inherits the dashboard nonce policy, not the fetched response's
      // hash policy. Restrict it further: no network, forms or external assets.
      const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; base-uri 'none'; form-action 'none'`;
      frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${policy}">` +
        `<script nonce="${nonce}">(${reader})();</script>` + html.replace(/<(script|style)(?=[\s>])/gi, `<$1 nonce="${nonce}"`);
      view.append(frame);
      status.textContent = '';
    } catch { if (!view.hidden && request === generation) status.textContent = 'Twin unavailable. Toggle the view to retry.'; }
    finally { reads.delete(read); }
  }
  return {refresh, hide, route};
}

class HubEvents {
  constructor() {
    this.controller = new AbortController();
    addEventListener('pagehide', () => this.controller.abort(), { once:true });
    queueMicrotask(() => this.read());
  }
  async read() {
    const signal = this.controller.signal;
    try {
      const response = await hubFetch('/api/stream', {signal});
      if (!response.ok) throw new Error('Stream unavailable');
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let pending = '';
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, {stream:true});
          if (pending.length > 48 * 1024 * 1024) throw new Error('Snapshot too large');
          let end;
          while ((end = pending.indexOf('\n\n')) !== -1) {
            const frame = pending.slice(0, end); pending = pending.slice(end + 2);
            if (frame.startsWith('data: ')) this.onmessage?.({ data:frame.slice(6) });
          }
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch {}
    if (!signal.aborted) { this.onerror?.(); setTimeout(() => { if (!signal.aborted) this.read(); }, 3000); }
  }
}
