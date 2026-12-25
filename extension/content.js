/* Isolated content script. Reads public DOM / performance metadata; never captures credentials. */
(() => {
  'use strict';
  const seen = new Map();
  const manifests = new Map();
  const MEDIA_RE = /\.(m3u8|mpd|mp4|m4v|webm|mov|mkv|ogv|mp3|m4a|aac|ogg|opus|flac)(?:[?#]|$)/i;
  let pending = false;
  let drm = false;
  let playing = false;
  let reported = '';
  function emit(raw, title = '', height = 0, source = 'DOM') {
    if (!raw || typeof raw !== 'string' || raw.startsWith('blob:') || raw.startsWith('data:')) return;
    let url;
    try { url = new URL(raw, location.href); } catch { return; }
    if (!['http:', 'https:'].includes(url.protocol)) return;
    if (!MEDIA_RE.test(url.href)) return;
    const signature = `${title}|${height}|${source}`;
    const old = seen.get(url.href);
    if (old && (old.source === 'DOM' && (source !== 'DOM' || (old.height >= height && old.title === title)))) return;
    if (old && old.signature === signature) return;
    seen.set(url.href, {signature, title, height, source});
    chrome.runtime.sendMessage({type:'found',item:{url:url.href,title,pageUrl:location.href,source,height}}).catch(() => {});
  }
  function sendManifest(item) { chrome.runtime.sendMessage({type:'found',item}).catch(() => {}); }
  // Manifests recognised by hook.js from their content. The page could forge this event: treat it as untrusted.
  document.addEventListener('brook:media', event => {
    let url, kind;
    try { ({url, kind} = JSON.parse(event.detail)); url = new URL(url).href; } catch { return; }
    if (!/^https?:/.test(url) || !['hls','dash'].includes(kind) || manifests.has(url)) return;
    const item = {url,kind,title:document.title,pageUrl:location.href,source:'body',height:0};
    manifests.set(url, item);
    if (manifests.size > 40) manifests.delete(manifests.keys().next().value);
    sendManifest(item);
  });
  function reportAgain() {
    seen.clear();
    reported = '';
    scan();
    manifests.forEach(sendManifest);
  }
  // Large embedded frames: players hosted elsewhere that yt-dlp may know.
  function frameUrls() {
    return [...document.querySelectorAll('iframe')]
      .filter(el => /^https?:/.test(el.src) && el.clientWidth >= 200 && el.clientHeight >= 110)
      .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)
      .map(el => el.src).slice(0, 4);
  }
  function reportState() {
    document.querySelectorAll('video').forEach(el => {
      if (el.mediaKeys) drm = true;
      if (el.currentTime > 0 || !el.paused) playing = true;
    });
    const signature = `${drm}|${playing}`;
    if (signature === reported || (!drm && !playing)) return;
    reported = signature;
    chrome.runtime.sendMessage({type:'state',drm,playing}).catch(() => {});
  }
  function scan() {
    pending = false;
    reportState();
    const title = document.querySelector('meta[property="og:title"]')?.content || document.querySelector('h1')?.textContent?.trim() || document.title;
    document.querySelectorAll('video, audio').forEach(el => {
      const label = el.getAttribute('aria-label') || el.getAttribute('title') || title;
      const height = Number(el.videoHeight) || 0;
      emit(el.currentSrc || '', label, height);
      emit(el.src || '', label, height);
      el.querySelectorAll('source').forEach(source => emit(source.src || '', label, height));
    });
    document.querySelectorAll('meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"],meta[name="twitter:player:stream"]').forEach(meta => emit(meta.content || '', document.title));
    for (const perf of performance.getEntriesByType('resource')) emit(perf.name, '', 0, 'performance');
  }
  function scheduleScan() {
    if (pending) return;
    pending = true;
    setTimeout(scan, 300);
  }
  new MutationObserver(scheduleScan).observe(document, {subtree:true,childList:true,attributes:true,attributeFilter:['src','content']});
  // Back/forward cache: the document comes back, the list was emptied meanwhile.
  window.addEventListener('pageshow', event => { if (event.persisted) reportAgain(); });
  document.addEventListener('play', scheduleScan, true);
  document.addEventListener('encrypted', () => { drm = true; scheduleScan(); }, true);
  document.addEventListener('loadedmetadata', scheduleScan, true);
  try { new PerformanceObserver(list => { for(const entry of list.getEntries()) emit(entry.name, '', 0, 'performance'); }).observe({type:'resource',buffered:true}); } catch { /* Ignore on older pages. */ }
  // The list can be emptied (navigation, clear button): on request, report everything again.
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'hello') { sendResponse({ok:true}); return; }
    if (message?.type === 'frames') { sendResponse({ok:true,frames:frameUrls()}); return; }
    if (message?.type !== 'rescan') return;
    reportAgain();
    sendResponse({ok:true});
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scheduleScan, {once:true});
  scheduleScan();
})();
