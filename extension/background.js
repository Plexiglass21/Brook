/* Brook v1.2 — estensione personale per media non protetti. */
'use strict';
const HOST = 'com.streamscout.personal';
const BROOK_VERSION = '1.2.0';
const activeByTab = new Map();
const jobQueues = new Map();
const MAX_ITEMS = 40;
const queues = new Map();
const activePorts = new Map();
const cancelling = new Set();
const RUNNING = new Set(['starting','selecting','downloading','merging','converting','cancelling']);
const allowedProtocols = /^https?:\/\//i;

function getKind(url, mime = '') {
  const u = String(url || '');
  if (!allowedProtocols.test(u)) return null;
  let path = '';
  try { path = new URL(u).pathname.toLowerCase(); } catch { return null; }
  const ct = String(mime).toLowerCase().split(';')[0].trim();
  if (/\.(?:m3u8)(?:$)/i.test(path) || ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'].includes(ct)) return 'hls';
  if (/\.mpd$/i.test(path) || ct === 'application/dash+xml') return 'dash';
  if (/\.(?:mp4|m4v|webm|mov|mkv|ogv)$/i.test(path) || /^(video\/)(?:mp4|webm|quicktime|x-matroska|ogg)$/i.test(ct)) return 'video';
  if (/\.(?:mp3|m4a|aac|ogg|opus|flac)$/i.test(path) || ['audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/aac', 'audio/flac'].includes(ct)) return 'audio';
  return null;
}

function isJunk(url) {
  // No segments or thumbnails; streams have independent manifest URLs.
  let path;
  try { path = new URL(url).pathname.toLowerCase(); } catch { return true; }
  return /\.(?:ts|m4s|cmfv|cmfa|vtt|srt|jpg|jpeg|png|gif|webp|avif)$/i.test(path);
}

function friendlyName(url, title) {
  if (title && String(title).trim()) return String(title).trim().slice(0, 140);
  try { return decodeURIComponent(new URL(url).pathname.split('/').pop()) || 'Video rilevato'; }
  catch { return 'Video rilevato'; }
}

function safeFileStem(raw) {
  const result = String(raw || 'Video').replace(/[\x00-\x1f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ').trim().replace(/^[. ]+|[. ]+$/g, '').slice(0, 105);
  if (!result) return 'Video';
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(result) ? `_${result}` : result;
}

function mediaExtHint(url, mime) {
  try {
    const match = new URL(url).pathname.match(/\.(mp4|m4v|webm|mov|mkv|ogv|mp3|m4a|aac|ogg|opus|flac)$/i);
    if (match) return match[1].toLowerCase();
  } catch { /* Ignore */ }
  const ct = String(mime || '').split(';')[0].trim().toLowerCase();
  return ({'video/mp4':'mp4','video/webm':'webm','video/quicktime':'mov',
           'video/x-matroska':'mkv','video/ogg':'ogv','audio/mp4':'m4a',
           'audio/mpeg':'mp3','audio/ogg':'ogg','audio/aac':'aac',
           'audio/flac':'flac'})[ct] || null;
}

function mediaExt(item) {
  try {
    const match = new URL(item.url).pathname.match(/\.(mp4|m4v|webm|mov|mkv|ogv|mp3|m4a|aac|ogg|opus|flac)$/i);
    if (match) return match[1].toLowerCase();
  } catch { /* Unknown extension. */ }
  const ext = String(item.ext || '').toLowerCase();
  return /^(?:mp4|m4v|webm|mov|mkv|ogv|mp3|m4a|aac|ogg|opus|flac)$/.test(ext) ? ext : (item.kind === 'audio' ? 'mp3' : 'mp4');
}

function enqueue(tabId, fn) {
  const prev = queues.get(tabId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(tabId, next);
  void next.finally(() => { if (queues.get(tabId) === next) queues.delete(tabId); }).catch(() => {});
  return next;
}

async function badge(tabId, count) {
  try {
    await chrome.action.setBadgeBackgroundColor({tabId, color: '#6c907f'});
    await chrome.action.setBadgeText({tabId, text: count > 0 ? String(count) : ''});
  } catch { /* Tab might have closed. */ }
}

async function addCandidate(tabId, data) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  if (!data || typeof data.url !== 'string' || data.url.length > 10000) return;
  // Evidence stronger than the URL: manifest content, or a request made by a <video>/<audio> element.
  const proven = data.source === 'body' && ['hls','dash'].includes(data.kind) ? data.kind : null;
  if (!proven && isJunk(data.url)) return;
  const kind = proven || getKind(data.url, data.mime) || (data.source === 'player' && ['video','audio'].includes(data.kind) ? data.kind : null);
  if (!kind) return;
  await enqueue(tabId, async () => {
    const key = `items_${tabId}`;
    const stored = (await chrome.storage.session.get(key))[key] || [];
    const existing = stored.findIndex(x => x.url === data.url);
    if (existing !== -1) {
      // A DOM observation may provide the full iframe URL as Referer and the video title,
      // whereas a network observation may have seen only the URL a moment earlier.
      const old = stored[existing];
      const improved = {...old};
      if (proven && old.kind !== proven) improved.kind = proven;
      if (allowedProtocols.test(data.pageUrl || '') && (!old.pageUrl || old.pageUrl.length < data.pageUrl.length)) improved.pageUrl = data.pageUrl;
      if (data.mime && !improved.ext) improved.ext = mediaExtHint(data.url, data.mime);
      if (data.source === 'DOM') {
        improved.source = 'DOM';
        if (data.title) improved.title = friendlyName(data.url, data.title);
        if (Number.isInteger(data.height) && data.height > 0) improved.height = data.height;
      }
      if (JSON.stringify(improved) !== JSON.stringify(old)) {
        stored[existing] = improved;
        await chrome.storage.session.set({[key]: stored});
      }
      return;
    }
    const item = {
      id: crypto.randomUUID(), url: data.url, kind,
      title: friendlyName(data.url, data.title), source: String(data.source || 'network'),
      pageUrl: allowedProtocols.test(data.pageUrl || '') ? data.pageUrl : '',
      height: Number.isInteger(data.height) && data.height > 0 ? data.height : null,
      ext: mediaExtHint(data.url, data.mime),
      discoveredAt: data.at || Date.now()
    };
    const items = [item, ...stored].slice(0, MAX_ITEMS);
    await chrome.storage.session.set({[key]: items});
    await badge(tabId, items.length);
  });
}

async function clearTab(tabId, before = Infinity) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  await enqueue(tabId, async () => {
    const key = `items_${tabId}`;
    // The new page may already have requested media before this event was handled.
    const kept = ((await chrome.storage.session.get(key))[key] || []).filter(x => x.discoveredAt >= before);
    await chrome.storage.session.remove([key, `probe_${tabId}`, `state_${tabId}`, `view_${tabId}`]);
    if (kept.length) await chrome.storage.session.set({[key]: kept});
    await badge(tabId, kept.length);
  });
}

// What the page's players are doing: explains to the user why the list is empty.
async function addState(tabId, data) {
  await enqueue(tabId, async () => {
    const key = `state_${tabId}`;
    const old = (await chrome.storage.session.get(key))[key] || {};
    await chrome.storage.session.set({[key]: {drm: !!(old.drm || data?.drm), playing: !!(old.playing || data?.playing)}});
  });
}

// Listener MUST be registered at top-level in Manifest V3.
chrome.webRequest.onBeforeRequest.addListener(details => {
  if (details.tabId < 0 || details.type === 'main_frame' || details.type === 'sub_frame') return;
  if (!getKind(details.url)) return;
  void addCandidate(details.tabId, {url: details.url, pageUrl: details.initiator || '', source: 'network', at: details.timeStamp});
}, {urls: ['http://*/*', 'https://*/*']});

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.type === 'main_frame' || details.type === 'sub_frame') return;
  const ct = details.responseHeaders?.find(h => h.name.toLowerCase() === 'content-type')?.value || '';
  const base = {url: details.url, mime: ct, pageUrl: details.initiator || '', at: details.timeStamp};
  if (getKind(details.url, ct)) { void addCandidate(details.tabId, {...base, source: 'content-type'}); return; }
  // A media element is loading it: the server's generic type does not matter.
  if (details.type !== 'media' || ![200, 206].includes(details.statusCode) || /^(?:text\/html|video\/mp2t)/i.test(ct)) return;
  void addCandidate(details.tabId, {...base, source: 'player', kind: /^audio\//i.test(ct) ? 'audio' : 'video'});
}, {urls: ['http://*/*', 'https://*/*']}, ['responseHeaders']);

// Only a new document empties the list. Single-page sites change URL while keeping their player.
chrome.webNavigation.onCommitted.addListener(details => {
  if (details.frameId === 0) void clearTab(details.tabId, details.timeStamp);
});
chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId === 0) void enqueue(details.tabId, () => chrome.storage.session.set({[`view_${details.tabId}`]: details.timeStamp}));
});
chrome.tabs.onRemoved.addListener(tabId => {
  void chrome.storage.session.remove([`items_${tabId}`, `probe_${tabId}`, `job_${tabId}`, `state_${tabId}`, `view_${tabId}`, `auto_${tabId}`]);
});

function isHttpUrl(url) { return typeof url === 'string' && url.length <= 10000 && allowedProtocols.test(url); }

function setJob(tabId, item) {
  const prev=jobQueues.get(tabId)||Promise.resolve();
  const next=prev.catch(()=>{}).then(()=>chrome.storage.session.set({[`job_${tabId}`]:{...item,updatedAt:Date.now()}}));
  jobQueues.set(tabId,next);
  void next.finally(()=>{if(jobQueues.get(tabId)===next)jobQueues.delete(tabId);}).catch(()=>{});
  return next;
}

async function startNativeDownload(tabId, item, options = {}) {
  const url = item?.url;
  if (!isHttpUrl(url)) return Promise.resolve({ok:false,error:'Indirizzo video non valido.'});
  if (activeByTab.has(tabId)) return {ok:false,error:'Un download è già in corso per questa scheda.'};
  const portKey = crypto.randomUUID();
  const askWhere = options.askWhere !== false;
  const fileName = safeFileStem(options.fileName || item.title || 'Video');
  const windowsMp4 = options.windowsMp4 !== false;
  try {
    const port = chrome.runtime.connectNative(HOST);
    activePorts.set(portKey, port);
    activeByTab.set(tabId, portKey);
    await setJob(tabId, {status:askWhere?'selecting':'starting',title:fileName,sourceUrl:url,jobId:portKey,message:askWhere?'Scegli la cartella nella finestra di Windows…':'Avvio download…'});
    port.onMessage.addListener(msg => {
      if (msg?.type === 'progress') {
        if (cancelling.has(portKey)) return;
        void setJob(tabId, {status:msg.status || 'downloading',title:fileName,message:msg.message||'Download in corso', percent:msg.percent ?? null,sourceUrl:url,jobId:portKey});
      } else if (msg?.type === 'done') {
        void setJob(tabId, {status:msg.cancelled?'cancelled':(msg.ok?'done':'error'),title:fileName,sourceUrl:url,jobId:portKey,message:msg.message || (msg.ok?'Download completato':'Download non riuscito')});
        activePorts.delete(portKey);
        activeByTab.delete(tabId);
        cancelling.delete(portKey);
        port.disconnect();
      } else if (msg?.type === 'error') {
        void setJob(tabId, {status:'error',title:fileName,sourceUrl:url,jobId:portKey,message:msg.message||'Errore durante il download'});
      }
    });
    port.onDisconnect.addListener(() => {
      const wasActive = activePorts.delete(portKey);
      cancelling.delete(portKey);
      if (wasActive) {
        activeByTab.delete(tabId);
        void setJob(tabId, {status:'error',title:fileName,sourceUrl:url,jobId:portKey,message:(options.reason?`${options.reason} `:'')+`Motore locale non disponibile: ${chrome.runtime.lastError?.message || 'collegamento interrotto'}`});
      }
    });
    port.postMessage({action:'download',url,referer:item.pageUrl || '',title:item.title || '',fileName,askWhere,windowsMp4,
      quality:options.quality ?? null,audioLanguage:options.audioLanguage||'',audioUrl:options.audioUrl||'',container:options.container||'mp4',
      kind:item.kind||'',expectAudio:options.expectAudio===true,allowSilent:options.allowSilent===true});
    return {ok:true,via:'native'};
  } catch (e) {
    activeByTab.delete(tabId);
    activePorts.delete(portKey);
    void setJob(tabId, {status:'error',title:fileName,sourceUrl:url,jobId:portKey,message:String(e.message||e)});
    return {ok:false,error:String(e.message||e)};
  }
}

// Direct downloads: Chrome does the work, Brook follows the outcome.
// Checks on the same download run one after another, so that no outcome is lost or handled twice.
const settleDirectDownload = id => enqueue(`direct_${id}`, () => settleDirect(id)).catch(() => {});
async function startDirectDownload(tabId, item, options) {
  const name = safeFileStem(options.fileName || item.title || 'Video');
  const filename = `${options.askWhere === false ? 'Brook/' : ''}${name}.${mediaExt(item)}`;
  const id = await chrome.downloads.download({url:item.url,filename,saveAs:options.askWhere !== false,conflictAction:'uniquify'});
  await chrome.storage.session.set({[`direct_${id}`]:{tabId,item,fileName:name,askWhere:options.askWhere}});
  if (!activeByTab.has(tabId)) await setJob(tabId, {status:'downloading',title:name,sourceUrl:item.url,jobId:`direct-${id}`,downloadId:id,message:'Download in corso in Chrome…'});
  // It may have failed before the record above was stored.
  void settleDirectDownload(id);
  return {ok:true,id};
}

async function settleDirect(id) {
  const key = `direct_${id}`;
  const record = (await chrome.storage.session.get(key))[key];
  if (!record) return;
  const [entry] = await chrome.downloads.search({id});
  if (entry?.state === 'in_progress') return;
  await chrome.storage.session.remove([key]);
  const {tabId, item, fileName, askWhere} = record;
  const report = data => activeByTab.has(tabId) ? undefined : setJob(tabId, {title:fileName,sourceUrl:item.url,jobId:`direct-${id}`,...data});
  // Some servers answer 200 with an error page instead of the video.
  const wrongContent = entry?.state === 'complete' && /^(?:text\/html|application\/json)/i.test(entry.mime || '');
  if (entry?.state === 'complete' && !wrongContent) return await report({status:'done',message:'Salvato da Chrome.'});
  const error = entry?.error || '';
  if (!entry || /^USER_/.test(error)) return await report({status:'cancelled',message:'Download annullato.'});
  if (/^FILE_/.test(error)) return await report({status:'error',message:`Chrome non è riuscito a scrivere il file (${error}).`});
  if (wrongContent) await chrome.downloads.removeFile(id).catch(() => {});
  const reason = wrongContent ? 'Il sito ha risposto con una pagina invece del video.' : `Download diretto rifiutato (${error || 'errore sconosciuto'}).`;
  if (activeByTab.has(tabId)) return;
  // The local engine can send the Referer header that Chrome omits.
  await startNativeDownload(tabId, item, {fileName,askWhere,windowsMp4:false,reason});
}
chrome.downloads.onChanged.addListener(delta => { if (delta.state) void settleDirectDownload(delta.id); });

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (message?.type === 'found' && sender.tab?.id != null) {
      const tab = sender.tab;
      await addCandidate(tab.id, {...message.item, pageUrl: message.item?.pageUrl || tab.url});
      return {ok:true};
    }
    if (message?.type === 'state' && sender.tab?.id != null) {
      await addState(sender.tab.id, message);
      return {ok:true};
    }
    const tabId = message?.tabId;
    if (!Number.isInteger(tabId) || tabId < 0) return {ok:false,error:'Scheda non valida'};
    if (message.type === 'get') {
      const keys = [`items_${tabId}`, `probe_${tabId}`, `job_${tabId}`, `state_${tabId}`, `view_${tabId}`];
      const data = await chrome.storage.session.get(keys);
      return {ok:true,items:data[keys[0]]||[],probe:data[keys[1]]||null,job:data[keys[2]]||null,state:data[keys[3]]||null,view:data[keys[4]]||0};
    }
    if (message.type === 'cancel') {
      const jobKey = `job_${tabId}`;
      const current = (await chrome.storage.session.get(jobKey))[jobKey];
      const portKey = activeByTab.get(tabId);
      const port = activePorts.get(portKey);
      if (!port && current?.downloadId && current.status === 'downloading') {
        await chrome.downloads.cancel(current.downloadId);
        return {ok:true};
      }
      if (!port) {
        // The connection is already gone: do not leave the popup stuck on "running".
        if (current && RUNNING.has(current.status)) await setJob(tabId, {...current,status:'cancelled',percent:null,message:'Il download non era più attivo.'});
        return {ok:true};
      }
      if (cancelling.has(portKey)) return {ok:true};
      cancelling.add(portKey);
      await setJob(tabId, {...current,status:'cancelling',percent:null,message:'Annullo il download…'});
      port.postMessage({action:'cancel'});
      return {ok:true};
    }
    if (message.type === 'clear') {
      await clearTab(tabId);
      return {ok:true};
    }
    if (message.type === 'verify') {
      const url = message.url;
      if (!isHttpUrl(url)) return {ok:false,error:'Sorgente non valida'};
      const key = `items_${tabId}`;
      const items = (await chrome.storage.session.get(key))[key] || [];
      if (!items.some(x => x.url === url)) return {ok:false,error:'Sorgente non presente nella scheda'};
      let reply;
      try {
        reply = await chrome.runtime.sendNativeMessage(HOST,{action:'inspect',url,referer:items.find(x=>x.url===url)?.pageUrl||''});
      } catch (e) { return {ok:false,error:`Verifica non disponibile: ${e.message||e}`}; }
      await enqueue(tabId, async () => {
        const latest = (await chrome.storage.session.get(key))[key] || [];
        const item = latest.find(x => x.url === url);
        if (!item) return;
        item.check = {status:reply?.status||'unknown',height:reply?.height||null,
          qualities:Array.isArray(reply?.qualities)?reply.qualities:[],
          languages:Array.isArray(reply?.languages)?reply.languages:[],
          relatedUrls:Array.isArray(reply?.relatedUrls)?reply.relatedUrls:[],
          duration:reply?.duration??null,title:reply?.title||'',
          message:reply?.message||'',checkedAt:Date.now()};
        await chrome.storage.session.set({[key]:latest});
      });
      return {ok:true,check:reply};
    }
    if (message.type === 'probe') {
      if (!isHttpUrl(message.url)) return {ok:false,error:'Indirizzo pagina non valido'};
      try {
        const reply = await chrome.runtime.sendNativeMessage(HOST, {action:'probe',url:message.url,
          frames:Array.isArray(message.frames)?message.frames.filter(isHttpUrl).slice(0,4):[]});
        // The user may have moved to another page during a long analysis.
        const current = await chrome.tabs.get(tabId).catch(() => null);
        if (reply?.ok && current?.url === message.url) await chrome.storage.session.set({[`probe_${tabId}`]:reply.items||[reply.item]});
        return reply || {ok:false,error:'Nessuna risposta dal motore locale'};
      } catch (e) { return {ok:false,error:`Motore locale non disponibile: ${e.message||e}`}; }
    }
    if (message.type === 'download') {
      const audioUrl = message.audioUrl || '';
      if (audioUrl) {
        const items = (await chrome.storage.session.get(`items_${tabId}`))[`items_${tabId}`] || [];
        if (!items.some(x => x.url === audioUrl && (x.kind === 'audio' || x.check?.status === 'audio_only' || x.kind === 'hls' || x.kind === 'dash'))) {
          return {ok:false,error:'Traccia audio non presente tra le sorgenti della pagina'};
        }
      }
      return await startNativeDownload(tabId, message.item, {fileName:message.fileName,askWhere:message.askWhere,windowsMp4:message.windowsMp4,
        quality:message.quality,audioLanguage:message.audioLanguage,audioUrl,container:message.container,
        expectAudio:message.expectAudio,allowSilent:message.allowSilent});
    }
    if (message.type === 'direct') {
      if (!isHttpUrl(message.item?.url)) return {ok:false,error:'URL non valido'};
      try {
        return await startDirectDownload(tabId, message.item, {fileName:message.fileName,askWhere:message.askWhere});
      } catch(e) { return {ok:false,error:String(e.message||e)}; }
    }
    if (message.type === 'preview') {
      if (!isHttpUrl(message.item?.url)) return {ok:false,error:'Sorgente non valida'};
      try { return await chrome.runtime.sendNativeMessage(HOST,{action:'preview',url:message.item.url,
        audioUrl:message.audioUrl||'',referer:message.item.pageUrl||''}); }
      catch(e) { return {ok:false,error:`Anteprima non disponibile: ${e.message||e}`}; }
    }
    if (message.type === 'ping') {
      try { return {...(await chrome.runtime.sendNativeMessage(HOST,{action:'ping'})),extensionVersion:BROOK_VERSION,previewSupported:true}; }
      catch(e) { return {ok:false,error:String(e.message||e)}; }
    }
    return {ok:false,error:'Comando sconosciuto'};
  })().then(sendResponse).catch(e => sendResponse({ok:false,error:String(e.message||e)}));
  return true;
});
