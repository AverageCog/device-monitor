// Run with electron build/test/twin-desktop.cjs (under Xvfb on headless Linux).
// Exercise the real packaged-origin protocol, preload, CSP and iframe, not a file:// mock.
'use strict';
const {app} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-desktop-'));
Object.assign(process.env, {DM_USER_DATA:profile, DM_FIXTURE_HUB:'1', DM_WINDOW_SIZE:'1152x800'});
fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({mode:'host'}));
const dir = path.join(profile,'twin');
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir,'snapshot.json'), '{"nodes":[{"id":"sample"}]}');
fs.writeFileSync(path.join(dir,'history.json'), '{"series":{}}');
fs.writeFileSync(path.join(dir,'twin.html'), `<!doctype html><body><script>
  (async () => {
    const a = await (await hubFetch('/api/twin/snapshot')).json();
    const b = await (await hubFetch('/api/twin/history')).json();
    if (a.nodes[0].id === 'sample' && b.series && self.origin === 'null' && typeof require === 'undefined')
      document.title = 'Verified';
  })();
</script></body>`);
app.on('quit', () => fs.rmSync(profile, {recursive:true, force:true, maxRetries:3}));
const deadline = setTimeout(() => { console.error('Twin test timed out'); app.exit(1); }, 20000);
async function until(check, description) {
  for (let n=0; n<80; n++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  throw Error(description);
}
app.once('browser-window-created', (_, win) => {
  const wc = win.webContents;
  const js = code => wc.executeJavaScript(code);
  wc.once('did-finish-load', async () => {
    try {
      assert.equal(wc.getURL(), 'dmapp://dashboard/');
      await until(() => js('!document.querySelector("#twinBtn").hidden'), 'Missing Twin action');
      await js('document.querySelector("#twinBtn").click()');
      await until(async () => {
        const frame = wc.mainFrame.frames.find(f => f.url === 'about:srcdoc');
        return frame && await frame.executeJavaScript('document.title') === 'Verified';
      }, 'Sandbox did not read both feeds');
      assert.equal(await js('location.hash'), '#/twin');
      assert.equal(await js('document.querySelector("#twinFrame").contentDocument === null'), true);
      await js('document.querySelector("#twinClose").click()');
      await until(() => js('document.querySelector("#twinView").hidden && !document.querySelector("#twinFrame")'), 'Twin did not detach');
      console.log('PASS: Electron Twin navigation, isolated frame, both feeds and close');
      clearTimeout(deadline); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
  });
});
require('../../main');
