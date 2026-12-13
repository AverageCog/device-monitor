// Generate a new, synthetic export. Never overwrite an operator's live files.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const now = Date.now();
const ago = minutes => new Date(now - minutes * 60000).toISOString();
const timestamp = ago(0);
const nodes = [
  {id:'server', label:'Demo server', kind:'host', status:'running', metrics:{Image:'fixture:1'}},
  {id:'store', label:'Data store', kind:'database', status:'running'},
  {id:'portal', label:'Portal', kind:'service', status:'running'},
].map(n => ({...n, source:'Demo', detail:'Synthetic example'}));
// The dependent is the source, its dependency is the target.
const edges = [['portal','store'],['store','server']].map(([from,to]) =>
  ({from, to, relation:'depends on', soft:false, source:'Demo'}));
const snapshot = {timestamp, nodes, edges, history:[]};
const server = [18,23,16,25].map((cpu,i) => ({t:ago(3-i), state:'running', cpu, ram:40, disk:32}));
const history = {timestamp, series:{server}, events:[]};
const template = fs.readFileSync(path.join(__dirname,'viewer.html'), 'utf8');
// Escape markup even in a non-executable application/json element.
const html = template.replace('__DATA__', () => JSON.stringify(snapshot).replaceAll('<', '\\u003c'));
const dir = path.resolve(process.argv[2] || 'twin-demo');
fs.mkdirSync(dir, {mode:0o700});
for (const [name,data] of Object.entries({'snapshot.json':JSON.stringify(snapshot),
  'history.json':JSON.stringify(history), 'twin.html':html})) {
  fs.writeFileSync(path.join(dir,name), data, {flag:'wx', mode:0o600});
}
console.log('Demo export:', dir);
