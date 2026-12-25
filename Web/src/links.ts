/** Only explicit modifier-clicks may send these destinations to the native opener. No WebView navigation. */
export function safeLink(href: string): boolean {
  if (!href || href.length > 8192 || /[\u0000-\u0020\u007f]/.test(href) || href.startsWith('//') || href.includes('\\')) return false;
  try { if (/[\u0000-\u001f\u007f]/.test(decodeURIComponent(href))) return false; } catch { return false; }
  if (!/^[a-z][a-z\d+.-]*:/i.test(href)) return true;
  // Quick Look runs in JavaScriptCore without the browser's URL constructor.
  // Accept only explicit authorities there, with no credentials or URL repair.
  if (typeof URL === 'undefined') {
    if (/^file:\/\/(?:localhost)?\//i.test(href)) return true;
    const http = /^https?:\/\/(?:[a-z\d\u0080-\uFFFF][a-z\d.\-\u0080-\uFFFF]*|\[[a-f\d:.]+\])(?::(\d{1,5}))?(?=\/|\?|#|$)/i.exec(href);
    return !!http && (!http[1] || Number(http[1]) <= 65535);
  }
  try {
    const url = new URL(href);
    return !url.username && !url.password && (['http:', 'https:'].includes(url.protocol) || url.protocol === 'file:' && (!url.hostname || url.hostname === 'localhost'));
  } catch { return false; }
}
