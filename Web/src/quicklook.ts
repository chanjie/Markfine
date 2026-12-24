import { markdown, renderDocument, localImageURL, configureQuickLookHTMLImages } from './renderer';
import { imageLabel } from './image-syntax';
import type { Ruler, Token } from 'markdown-it';

declare global {
  var markfineQuickLookImage: (source: string) => string | null;
  var markfineQuickLookRender: (source: string) => string;
}

const escape = markdown.utils.escapeHtml;
configureQuickLookHTMLImages(source => globalThis.markfineQuickLookImage(source));

// Keep markdown-it's parsing decisions. Find the original rule by its registered
// name, not the function name (which can change when bundled).
function originalRule<Args extends unknown[], Result>(ruler: Ruler<Args, Result>, name: string): (...args: Args) => Result {
  const enabled = ruler.getRules('');
  ruler.disable(name);
  const without = new Set(ruler.getRules(''));
  ruler.enable(name);
  return enabled.find(rule => !without.has(rule))!;
}

const imageSource = new WeakMap<Token, { text: string; from: number; to: number }>();
const imageRule = originalRule(markdown.inline.ruler, 'image');
markdown.inline.ruler.at('image', (state, silent) => {
  const from = state.pos;
  if (!imageRule(state, silent)) return false;
  if (!silent) imageSource.set(state.tokens[state.tokens.length - 1], { text: state.src, from, to: state.pos });
  return true;
});

// markdown-it removes one backslash from each escaped pipe before parsing a
// table cell. Recover the raw spelling for the fallback without changing the
// cell contents used for layout or image loading.
const rawCells = new WeakMap<Token, string>();
const tableRule = originalRule(markdown.block.ruler, 'table');
markdown.block.ruler.at('table', (state, start, end, silent) => {
  const first = state.tokens.length;
  if (!tableRule(state, start, end, silent)) return false;
  if (silent) return true;
  let cells: string[] = [], column = 0;
  for (let i = first; i < state.tokens.length; i++) {
    const token = state.tokens[i];
    if (token.type === 'tr_open' && token.map) {
      const line = token.map[0];
      const source = state.src.slice(state.bMarks[line] + state.tShift[line], state.eMarks[line]).trim();
      cells = source.includes('\\|') ? source.split(/(?<!\\)\|/) : [];
      if (cells[0] === '') cells.shift();
      column = 0;
    } else if (token.type === 'inline') {
      const raw = cells[column++]?.trim();
      if (raw?.includes('\\|')) rawCells.set(token, raw);
    }
  }
  return true;
}, { alt: ['paragraph', 'reference'] });

markdown.core.ruler.after('inline', 'quicklook-table-image-source', state => {
  for (const token of state.tokens) {
    const raw = rawCells.get(token);
    if (!raw || !token.children?.some(child => imageSource.has(child))) continue;
    const removed: number[] = [];
    const normalized = raw.replace(/\\\|/g, (_match, offset: number) => {
      removed.push(offset - removed.length);
      return '|';
    });
    if (normalized !== token.content) continue;
    const rawOffset = (offset: number) => {
      let lo = 0, hi = removed.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (removed[mid] < offset) lo = mid + 1;
        else hi = mid;
      }
      return offset + lo;
    };
    for (const child of token.children) {
      const source = imageSource.get(child);
      if (source) imageSource.set(child, { text: raw, from: rawOffset(source.from), to: rawOffset(source.to) });
    }
  }
});

markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index], source = String(token.attrGet('src') ?? ''), { alt, width } = imageLabel(token.content);
  const data = localImageURL(source, 'preview') ? globalThis.markfineQuickLookImage(source) : null;
  if (data?.startsWith('data:image/')) return `<img src="${escape(data)}" alt="${escape(alt)}"${width ? ` width="${width}"` : ''}>`;
  const original = imageSource.get(token);
  return `<span class="image-reference-source">${escape(original ? original.text.slice(original.from, original.to) : alt)}</span>`;
};
const fence = markdown.renderer.rules.fence!;
markdown.renderer.rules.fence = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  if (token.info.trim() !== 'mermaid') return fence(tokens, index, options, env, renderer);
  return `<pre><code>${escape(token.content)}</code></pre>\n`;
};

globalThis.markfineQuickLookRender = source => renderDocument(source, 'preview');
