'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
let onMessage;
const sent = [];
const context = {
  URL, Map, setTimeout: () => 0,
  location: {href:'https://example.com/watch'},
  document: {readyState:'complete',title:'Demo',addEventListener(){},querySelector:()=>null,querySelectorAll:()=>[]},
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
onMessage({type:'other'},{},()=>assert.fail('unexpected reply'));
console.log('OK: rescan reports known media again');
