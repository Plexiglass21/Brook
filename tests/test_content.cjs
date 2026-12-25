'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
let onMessage;
let onManifest;
const sent = [];
const context = {
  URL, Map, setTimeout: () => 0,
  location: {href:'https://example.com/watch'},
  window: {addEventListener(){}},
  document: {readyState:'complete',title:'Demo',addEventListener(type,fn){if(type==='brook:media')onManifest=fn;},querySelector:()=>null,querySelectorAll:()=>[]},
  performance: {getEntriesByType:()=>[{name:'https://example.com/master.m3u8'}]},
  MutationObserver: class { observe(){} },
  PerformanceObserver: class { observe(){} },
  chrome: {runtime:{sendMessage:async m=>{sent.push(m);},onMessage:{addListener(fn){onMessage=fn;}}}}
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','extension','content.js'),'utf8'),context);
let reply;
const rescan = () => onMessage({type:'rescan'},{},r=>{reply=r;});
rescan();
assert.equal(reply.ok,true);
assert.equal(sent.length,1);
rescan();
assert.equal(sent.length,2,'known media must be reported again after a rescan');
assert.equal(sent[1].item.url,'https://example.com/master.m3u8');
onManifest({detail:JSON.stringify({url:'https://example.com/api/1',kind:'hls'})});
onManifest({detail:JSON.stringify({url:'https://example.com/api/1',kind:'hls'})});
onManifest({detail:JSON.stringify({url:'javascript:alert(1)',kind:'hls'})});
onManifest({detail:JSON.stringify({url:'https://example.com/api/2',kind:'evil'})});
onManifest({detail:'not json'});
assert.equal(sent.length,3,'one valid manifest, reported once; forged events ignored');
assert.equal(sent[2].item.source,'body');
rescan();
assert.equal(sent.length,5,'manifests are reported again after a rescan');
onMessage({type:'other'},{},()=>assert.fail('unexpected reply'));
console.log('OK: rescan reports known media again');
