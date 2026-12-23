const inlineTags = new Set(['span','strong','b','em','i','u','s','del','ins','mark','small','sub','sup','kbd','samp','var','q','abbr','ruby','rt','rp','br']);
const blockTags = new Set(['div','p','section','article','aside','address','header','footer','main','h1','h2','h3','h4','h5','h6','hr','pre','details','summary','ul','ol','li','dl','dt','dd','figure','figcaption','table','caption','thead','tbody','tfoot','tr','th','td','colgroup','col']);
const allowedStyle = new Set(['color','background-color','font-size','font-weight','font-style','text-decoration','text-align','vertical-align','line-height','padding']);
function cleanStyle(value: string): string | undefined {
  const result: string[] = [];
  for (const part of value.split(';')) {
    if (!part.trim()) continue;
    const [key, ...rest] = part.split(':'); const name = key.trim().toLowerCase(), raw = rest.join(':').trim();
    if (!allowedStyle.has(name) || !raw || raw.length > 160 || /url\s*\(|@|expression|behavior|-moz-binding|--/i.test(raw)) return;
    result.push(`${name}:${raw}`);
  }
  return result.length ? result.join(';') : undefined;
}
function safeURL(value: string, image: boolean): boolean {
  if (image) return !value.includes('://') && !value.startsWith('//') && !value.includes('\\');
  if (value.startsWith('#') || !value.includes(':')) return true;
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password; } catch { return false; }
}
export function sanitizeHTML(source: string, inline = false): string | undefined {
  const template = document.createElement('template'); template.innerHTML = source;
  const allowed = inline ? inlineTags : blockTags;
  const visit = (node: Node): Node | undefined => {
    if (node.nodeType === Node.TEXT_NODE) return document.createTextNode(node.textContent ?? '');
    if (!(node instanceof HTMLElement) || !allowed.has(node.tagName.toLowerCase())) return;
    const tag = node.tagName.toLowerCase(), output = document.createElement(tag);
    for (const attribute of [...node.attributes]) {
      const name = attribute.name.toLowerCase(), value = attribute.value;
      if (name === 'style') { const safe = cleanStyle(value); if (!safe) return; output.setAttribute('style', safe); }
      else if (['title','alt','rowspan','colspan'].includes(name)) output.setAttribute(name, value);
      else if (name === 'href' && safeURL(value, false)) output.setAttribute(name, value);
      else if (name === 'src' && safeURL(value, true)) output.setAttribute(name, value);
      else return;
    }
    for (const child of [...node.childNodes]) { const clean = visit(child); if (!clean) return; output.append(clean); }
    return output;
  };
  const result = [...template.content.childNodes].map(visit);
  if (result.some(node => !node)) return;
  const output = document.createElement('div'); result.forEach(node => output.append(node!)); return output.innerHTML;
}
