'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const found = [];
let next;
class XHR { send(){} }
const window = {fetch: async () => next};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'..','extension','hook.js'),'utf8'), {
  window, XMLHttpRequest:XHR, TextDecoder, Uint8Array,
  CustomEvent: class { constructor(type,init){this.type=type;this.detail=init.detail;} },
  document: {dispatchEvent(event){found.push(JSON.parse(event.detail));}}
});
async function load(url, body, type, status = 200) {
  next = new Response(body,{status,headers:{'content-type':type}});
  Object.defineProperty(next,'url',{value:url});
  const clone = next.clone.bind(next);
  next.clone = () => { const copy = clone(); Object.defineProperty(copy,'url',{value:url}); return copy; };
  const response = await window.fetch(url);
  assert.equal(await response.text(),body,'the page must still read the whole body');
  await new Promise(resolve=>setTimeout(resolve,10));
}
(async()=>{
  await load('https://e.com/1','#EXTM3U\n#EXT-X-VERSION:3\n'+'x'.repeat(5000),'text/plain');
  await load('https://e.com/2','<?xml version="1.0"?>\n<MPD xmlns="x"></MPD>','application/octet-stream');
  await load('https://e.com/3','{"a":"#EXTM3U"}','application/json');
  await load('https://e.com/4','<rss></rss>','application/xml');
  await load('https://e.com/5','#EXTM3U','text/plain',404);
  assert.deepEqual(found,[{url:'https://e.com/1',kind:'hls'},{url:'https://e.com/2',kind:'dash'}]);
  console.log('OK: manifests recognised by content, page responses untouched');
})().catch(error=>{console.error(error);process.exit(1);});
