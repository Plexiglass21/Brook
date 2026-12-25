'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {webcrypto} = require('node:crypto');
let onMessage;
let downloaded;
let nativeMessage;
let nativeReply;
let onChanged;
let onHeaders;
let onCommitted;
let onHistory;
let download = {state:'in_progress'};
const removed = [];
const store = new Map();
const event = callback => ({addListener(fn) { if (callback) callback(fn); }});
const chrome = {
  action: {setBadgeBackgroundColor:async()=>{},setBadgeText:async()=>{}},
  webRequest: {onBeforeRequest:event(),onHeadersReceived:event(fn=>{onHeaders=fn;})},
  webNavigation: {onCommitted:event(fn=>{onCommitted=fn;}),onHistoryStateUpdated:event(fn=>{onHistory=fn;})},
  tabs: {onRemoved:event()},
  downloads: {onChanged:event(fn=>{onChanged=fn;}),search:async()=>[download],removeFile:async id=>{removed.push(id);},cancel:async()=>{},
    download: async opts => { downloaded = opts; return 5; }},
  storage: {session: {
    async get(keys) {const result = {};for(const key of Array.isArray(keys) ? keys : [keys]) result[key] = store.get(key);return result;},
    async set(obj) {for(const [key,value] of Object.entries(obj)) store.set(key,value);},
    async remove(keys) {for(const key of keys) store.delete(key);}
  }},
  runtime: {
    onMessage:event(fn=>{onMessage=fn;}),
    connectNative: () => {
      const port = {onMessage: event(fn=>{nativeReply=fn;}),onDisconnect: event(),postMessage(message) {nativeMessage=message;},disconnect(){}};
      return port;
    }
  }
};
const source = fs.readFileSync(path.join(__dirname,'..','extension','background.js'),'utf8');
vm.runInNewContext(source,{chrome,crypto:webcrypto,URL,Map,Promise,console});
function send(message) {return new Promise(resolve=>onMessage(message,{},resolve));}
(async()=>{
  let result = await send({type:'direct',tabId:12,item:{url:'https://example.com/video.webm',kind:'video'},fileName:'Il mio video',askWhere:true});
  assert.equal(result.ok,true);
  assert.equal(downloaded.filename,'Il mio video.webm');
  assert.equal(downloaded.saveAs,true);
  result = await send({type:'direct',tabId:12,item:{url:'https://example.com/video.webm',kind:'video'},fileName:'Titolo',askWhere:false});
  assert.equal(result.ok,true);
  assert.equal(downloaded.filename,'Brook/Titolo.webm');
  assert.equal(downloaded.saveAs,false);
  result = await send({type:'download',tabId:12,item:{url:'https://example.com/master.m3u8',kind:'hls',pageUrl:'https://example.com/'},fileName:'Film',askWhere:true});
  assert.equal(result.ok,true);
  assert.equal(result.via,'native');
  assert.equal(nativeMessage.fileName,'Film');
  assert.equal(nativeMessage.askWhere,true);
  assert.equal(nativeMessage.referer,'https://example.com/');
  await send({type:'cancel',tabId:12});
  assert.equal(nativeMessage.action,'cancel');
  nativeReply({type:'progress',status:'downloading',percent:50});
  assert.equal((await send({type:'get',tabId:12})).job.status,'cancelling');
  nativeReply({type:'done',ok:false,cancelled:true,message:'Download annullato.'});
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal((await send({type:'get',tabId:12})).job.status,'cancelled');
  await new Promise(resolve=>onMessage({type:'state',drm:true,playing:false},{tab:{id:12}},resolve));
  await new Promise(resolve=>onMessage({type:'state',drm:false,playing:true},{tab:{id:12}},resolve));
  const {state} = await send({type:'get',tabId:12});
  assert.equal(state.drm && state.playing,true);
  const wait = () => new Promise(resolve=>setTimeout(resolve,20));
  const items = async tabId => Array.from((await send({type:'get',tabId})).items);
  const found = item => new Promise(resolve=>onMessage({type:'found',item},{tab:{id:30,url:'https://example.com/'}},resolve));

  // A manifest proven by its content needs neither extension nor Content-Type.
  await found({url:'https://example.com/api/play/1',kind:'hls',source:'body',pageUrl:'https://example.com/'});
  await found({url:'https://example.com/api/play/2',kind:'hls',source:'DOM'});
  assert.deepEqual((await items(30)).map(x=>x.url),['https://example.com/api/play/1']);

  // A request made by a media element is a video even with a generic type; error pages and other requests are not.
  const response = (url,type,ct,extra={}) => onHeaders({tabId:31,url,type,statusCode:206,timeStamp:1000,responseHeaders:[{name:'Content-Type',value:ct}],...extra});
  response('https://example.com/s/1','media','application/octet-stream');
  response('https://example.com/s/2','xmlhttprequest','application/octet-stream');
  response('https://example.com/s/3','media','text/html');
  response('https://example.com/s/4','media','application/octet-stream',{statusCode:403});
  await wait();
  assert.deepEqual((await items(31)).map(x=>[x.url,x.kind]),[['https://example.com/s/1','video']]);

  // In-page navigation keeps the list; a new document drops only what came before it.
  onHistory({tabId:31,frameId:0,timeStamp:1500});
  response('https://example.com/new.mp4','media','video/mp4',{timeStamp:2100});
  await wait();
  assert.equal((await items(31)).length,2);
  assert.equal((await send({type:'get',tabId:31})).view,1500);
  onCommitted({tabId:31,frameId:7,timeStamp:9000});
  onCommitted({tabId:31,frameId:0,timeStamp:2000});
  await wait();
  assert.deepEqual((await items(31)).map(x=>x.url),['https://example.com/new.mp4']);

  // A refused direct download moves to the local engine; a saved one is reported; a cancelled one stops there.
  const direct = tabId => send({type:'direct',tabId,item:{url:'https://example.com/v.mp4',kind:'video',pageUrl:'https://example.com/p'},fileName:'V',askWhere:false});
  const finish = async state => { download = state; onChanged({id:5,state:{current:state.state}}); await wait(); download = {state:'in_progress'}; };
  nativeMessage = null;
  await direct(40); await finish({state:'complete',mime:'video/mp4'});
  assert.equal((await send({type:'get',tabId:40})).job.status,'done');
  await direct(41); await finish({state:'interrupted',error:'USER_CANCELED'});
  assert.equal((await send({type:'get',tabId:41})).job.status,'cancelled');
  assert.equal(nativeMessage,null);
  await direct(42); await finish({state:'interrupted',error:'SERVER_FORBIDDEN'});
  assert.equal(nativeMessage.action,'download');
  assert.equal(nativeMessage.referer,'https://example.com/p');
  nativeMessage = null;
  await direct(43); await finish({state:'complete',mime:'text/html'});
  assert.equal(nativeMessage.action,'download');
  assert.deepEqual(removed,[5]);
  console.log('OK: direct saveAs + filename, default folder, native message');
})().catch(error=>{console.error(error);process.exit(1);});
