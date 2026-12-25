/* Runs in the page's own world. Looks at the first bytes of fetch/XHR responses to recognise
   HLS and DASH manifests whose URL and Content-Type say nothing. Only the manifest URL leaves this file. */
(() => {
  'use strict';
  const HEAD = 1024;
  const SKIP = /^(?:image|video|audio|font)\/|^text\/(?:css|html|javascript|event-stream)|javascript/i;
  const manifestType = /mpegurl|dash\+xml/i;
  function report(url, text) {
    const head = text.replace(/^\uFEFF/, '').trimStart();
    const kind = head.startsWith('#EXTM3U') ? 'hls' : /^<(?:\?xml|!--|MPD)/.test(head) && /<MPD[\s>]/.test(head) ? 'dash' : null;
    if (kind && url) document.dispatchEvent(new CustomEvent('brook:media', {detail:JSON.stringify({url,kind})}));
  }
  const decode = bytes => new TextDecoder().decode(bytes.subarray(0, HEAD));
  function worthReading(type) { return manifestType.test(type || '') || !SKIP.test(type || ''); }

  async function inspectResponse(copy) {
    const reader = copy.body.getReader();
    let head = new Uint8Array(0);
    while (head.length < HEAD) {
      const {done, value} = await reader.read();
      if (done) break;
      const joined = new Uint8Array(head.length + value.length);
      joined.set(head); joined.set(value, head.length);
      head = joined;
      // Everything that cannot be a manifest is dropped after its first chunk.
      if (!/^\s*[#<]/.test(decode(head).replace(/^\uFEFF/, ''))) break;
    }
    void reader.cancel().catch(() => {});
    report(copy.url, decode(head));
  }

  // The page receives the original promise: timing, errors and body are unchanged.
  if (typeof window.fetch === 'function') window.fetch = new Proxy(window.fetch, {
    apply(target, self, args) {
      const result = Reflect.apply(target, self, args);
      result.then(response => {
        if (response.ok && response.body && !response.bodyUsed && worthReading(response.headers.get('content-type'))) {
          const copy = response.clone();
          inspectResponse(copy).catch(() => {});
        }
      }).catch(() => {});
      return result;
    }
  });

  XMLHttpRequest.prototype.send = new Proxy(XMLHttpRequest.prototype.send, {
    apply(target, self, args) {
      try {
        self.addEventListener('load', () => {
          try {
            if (!worthReading(self.getResponseHeader('content-type'))) return;
            if (self.responseType === '' || self.responseType === 'text') report(self.responseURL, self.responseText.slice(0, HEAD));
            else if (self.responseType === 'arraybuffer' && self.response) report(self.responseURL, decode(new Uint8Array(self.response, 0, Math.min(HEAD, self.response.byteLength))));
          } catch { /* Never disturb the page. */ }
        }, {once:true});
      } catch { /* Never disturb the page. */ }
      return Reflect.apply(target, self, args);
    }
  });
})();
