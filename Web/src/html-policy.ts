import { safeLink } from './links';
import type { SourceSegment } from './source-projection';

type DecodeEntity = (reference: string) => string;
const phrasing = new Set('span strong b em i u s del ins mark small sub sup kbd samp var q abbr ruby rt rp br a img'.split(' '));
const flow = new Set('div p section article aside address header footer main h1 h2 h3 h4 h5 h6 hr pre details summary ul ol li dl dt dd figure figcaption blockquote table caption thead tbody tfoot tr th td colgroup col'.split(' '));
const voidTags = new Set(['br', 'img', 'hr', 'col']);
const structuralChildren: ReadonlyMap<string, readonly string[]> = new Map([
  ['ul', ['li']], ['ol', ['li']], ['dl', ['dt', 'dd', 'div']],
  ['table', ['caption', 'colgroup', 'thead', 'tbody', 'tfoot', 'tr']],
  ['thead', ['tr']], ['tbody', ['tr']], ['tfoot', ['tr']], ['tr', ['td', 'th']], ['colgroup', ['col']]
]);
const restrictedParents: ReadonlyMap<string, readonly string[]> = new Map([
  ['li', ['ul', 'ol']], ['dt', ['dl', 'div']], ['dd', ['dl', 'div']], ['figcaption', ['figure']],
  ['caption', ['table']], ['colgroup', ['table']], ['col', ['colgroup']], ['thead', ['table']],
  ['tbody', ['table']], ['tfoot', ['table']], ['tr', ['table', 'thead', 'tbody', 'tfoot']], ['th', ['tr']], ['td', ['tr']],
  ['summary', ['details']], ['rt', ['ruby']], ['rp', ['ruby']]
]);
const textOnly = /^(?:p|pre|h[1-6]|summary|dt)$/;
const controls = /[\u0000-\u001f\u007f-\u009f]/;
const entity = /&(?:#[xX][0-9a-fA-F]{1,8}|#\d{1,10}|[A-Za-z][A-Za-z0-9]{1,31});/g;

export function decodeHTMLEntities(text: string, decode: DecodeEntity): string {
  // The existing entity decoder is applied to references only. Markdown
  // backslash escapes have no special meaning in HTML attributes or raw text.
  return text.replace(entity, value => decode(value));
}
export function projectHTMLText(source: string, from: number, decode: DecodeEntity): { text: string; segments: SourceSegment[] } {
  const segments: SourceSegment[] = [];
  let raw = 0, display = 0;
  const literal = (end: number) => {
    if (end > raw) {
      const next = display + end - raw;
      segments.push([display, next, from + raw, from + end, 0]);
      display = next;
    }
  };
  const text = source.replace(entity, (reference: string, start: number) => {
    const decoded = decode(reference);
    if (decoded === reference) return reference;
    literal(start);
    raw = start + reference.length;
    const end = display + decoded.length;
    segments.push([display, end, from + start, from + raw, 1]);
    display = end;
    return decoded;
  });
  literal(source.length);
  return { text, segments };
}

function dimension(value: string, unitRanges: Record<string, readonly [number, number]>): boolean {
  const match = /^(\d{1,4}(?:\.\d{1,4})?|\.\d{1,4})(px|pt|em|rem|%)?$/.exec(value);
  const range = match && unitRanges[match[2] ?? ''];
  return !!range && Number(match![1]) >= range[0] && Number(match![1]) <= range[1];
}
function color(value: string): boolean {
  if (/^(?:#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8}|[a-z]{1,25})$/.test(value)) return true;
  const functional = /^(rgb|rgba|hsl|hsla)\(([0-9.% ,/+-]{1,70})\)$/.exec(value);
  if (!functional) return false;
  const values = functional[2].trim().split(/\s*[,/]\s*|\s+/), rgb = functional[1].startsWith('rgb');
  if (values.length < 3 || values.length > 4) return false;
  return values.every((part, i) => i === 3 ? dimension(part, { '': [0, 1], '%': [0, 100] }) :
    rgb ? dimension(part, { '': [0, 255], '%': [0, 100] }) :
      i === 0 ? dimension(part, { '': [0, 360] }) : dimension(part, { '%': [0, 100] }));
}
const isBorderStyle = (value: string) => /^(?:none|solid|dashed|dotted|double)$/.test(value);
const boxLength = (value: string) => dimension(value, { '': [0, 0], px: [0, 32], pt: [0, 24], em: [0, 2] });
function cssDeclarations(style: string, tag: string): string | undefined {
  if (!style.trim() || style.length > 1024 || /[\\<>{}@!*]/.test(style)) return;
  const entries = new Map<string, string>(), table = /^(?:table|th|td)$/.test(tag);
  for (const item of style.split(';')) {
    if (!item.trim()) continue;
    const pair = /^\s*([a-z-]+)\s*:\s*([^:]+?)\s*$/i.exec(item);
    if (!pair) return;
    let property = pair[1].toLowerCase();
    const value = pair[2].toLowerCase(), words = value.split(/\s+/);
    if (property === 'background') property = 'background-color'; // This shorthand accepts only a color.
    if (entries.has(property) || /[\u0000-\u001f\u007f-\u009f]/.test(value)) return;
    const valid = (() => {
      switch (property) {
        case 'color': case 'background-color': case 'text-decoration-color': return color(value);
        case 'font-size': return dimension(value, { px: [6, 72], pt: [5, 54], em: [.5, 4], rem: [.5, 4], '%': [50, 400] });
        case 'font-weight': return /^(?:normal|bold|bolder|lighter|[1-9]00)$/.test(value);
        case 'font-style': return /^(?:normal|italic|oblique)$/.test(value);
        case 'text-decoration': case 'text-decoration-line':
          return words.length <= 3 && words.every(word => /^(?:none|underline|overline|line-through)$/.test(word));
        case 'text-align': return /^(?:left|right|center|justify|start|end)$/.test(value);
        case 'vertical-align': return /^(?:baseline|sub|super|top|text-top|middle|bottom|text-bottom)$/.test(value);
        case 'line-height': return value === 'normal' || dimension(value, { '': [.75, 3], em: [.75, 3], '%': [75, 300], px: [8, 100], pt: [6, 75] });
        case 'border-collapse': return tag === 'table' && /^(?:collapse|separate)$/.test(value);
        default: break;
      }
      if (!table) return false;
      if (/^padding(?:-(?:top|right|bottom|left))?$/.test(property)) return words.length <= 4 && words.every(boxLength);
      if (!/^border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?$/.test(property)) return false;
      if (property.endsWith('-width')) return words.length <= 4 && words.every(boxLength);
      if (property.endsWith('-style')) return words.length <= 4 && words.every(isBorderStyle);
      if (property.endsWith('-color')) return color(value);
      const border = /^(\S+)\s+(\S+)\s+(.+)$/.exec(value);
      return !!border && boxLength(border[1]) && isBorderStyle(border[2]) && color(border[3]);
    })();
    if (!valid) return;
    entries.set(property, value);
  }
  if (entries.size) return [...entries].map(([name, value]) => `${name}:${value}`).join(';');
}

interface LexicalTag {
  name: string; closing: boolean; selfClosing: boolean; attributes: [string, string | null][]; end: number;
}
const tagHead = /<(\/?)([A-Za-z][A-Za-z0-9-]*)/y;
const tagAttribute = /[ \t\r\n\f]+([A-Za-z_:][A-Za-z0-9_.:-]*)(?:[ \t\r\n\f]*=[ \t\r\n\f]*(?:"([^"]*)"|'([^']*)'|([^ \t\r\n\f"'=<>`]+)))?/y;
const tagEnd = /[ \t\r\n\f]*(\/?)>/y;
/** CommonMark selects the source ranges. This lexer accepts only complete tags, without DOM error recovery. */
function lexTag(source: string, start: number): LexicalTag | undefined {
  tagHead.lastIndex = start;
  const head = tagHead.exec(source);
  if (!head) return;
  const name = head[2].toLowerCase(), closing = !!head[1], attributes: LexicalTag['attributes'] = [];
  let at = tagHead.lastIndex;
  while (at - start <= 8192 && attributes.length <= 24) {
    tagEnd.lastIndex = at;
    const end = tagEnd.exec(source);
    if (end) {
      if (closing && end[1]) return;
      return { name, closing, selfClosing: !!end[1], attributes, end: tagEnd.lastIndex };
    }
    if (closing) return;
    tagAttribute.lastIndex = at;
    const attr = tagAttribute.exec(source);
    if (!attr) return;
    attributes.push([attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4] ?? null]); at = tagAttribute.lastIndex;
  }
}

export interface StaticTag {
  name: string; closing: boolean; empty: boolean; attributes: ReadonlyMap<string, string>;
}
function authorize(tag: LexicalTag, decode: DecodeEntity, normalizeLink: (href: string) => string): StaticTag | undefined {
  const { name, closing } = tag, empty = voidTags.has(name), attributes = new Map<string, string>();
  if ((!phrasing.has(name) && !flow.has(name)) || (closing && empty) || (tag.selfClosing && !empty)) return;
  for (const [attribute, raw] of tag.attributes) {
    if (attributes.has(attribute)) return;
    const value = decodeHTMLEntities(raw ?? '', decode);
    if (value.length > 8192 || controls.test(value)) return;
    switch (attribute) {
      case 'title':
        if (value.length > 1024) return;
        attributes.set(attribute, value); break;
      case 'style': {
        const declarations = cssDeclarations(value, name);
        if (!declarations) return;
        attributes.set(attribute, declarations); break;
      }
      case 'href': {
        if (name !== 'a' || value.includes('\\')) return;
        const href = normalizeLink(value);
        if (!safeLink(href)) return;
        attributes.set(attribute, href); break;
      }
      case 'src':
        if (name !== 'img' || !value || value.includes('\\') || value.startsWith('//')) return;
        attributes.set(attribute, value); break; // Never serialized as a browser URL; sent through the image policy.
      case 'alt':
        if (name !== 'img' || value.length > 2048) return;
        attributes.set(attribute, value); break;
      case 'rowspan': case 'colspan': case 'span':
        if ((attribute === 'span' ? name !== 'col' && name !== 'colgroup' : name !== 'th' && name !== 'td') ||
            !/^[1-9]\d{0,2}$/.test(value) || Number(value) > 100) return;
        attributes.set(attribute, value); break;
      case 'start':
        if (name !== 'ol' || !/^[1-9]\d{0,5}$/.test(value)) return;
        attributes.set(attribute, value); break;
      case 'open':
        if (name !== 'details' || !['', 'open'].includes(value.toLowerCase())) return;
        attributes.set(attribute, ''); break;
      default: return;
    }
  }
  if (!closing && (name === 'a' && !attributes.has('href') || name === 'img' && !attributes.has('src'))) return;
  return { name, closing, empty, attributes };
}
function validChild(parent: string | undefined, name: string, ancestors: readonly string[]): boolean {
  const parents = restrictedParents.get(name), children = parent && structuralChildren.get(parent);
  if (parents && !parents.includes(parent ?? '') || children && !children.includes(name)) return false;
  if (parent && (phrasing.has(parent) || textOnly.test(parent)) && !phrasing.has(name)) return false;
  if (ancestors.includes('a') && (name === 'a' || name === 'details')) return false;
  if (ancestors.includes('table') && name === 'table') return false;
  return true;
}

export type StaticHTMLPart = { kind: 'tag'; tag: StaticTag } | { kind: 'text' | 'comment'; text: string; from: number };
export interface InlineTagSource { source: string; level: number; insideLink?: boolean }
export interface InlineHTMLGroup { first: number; last: number; tags: ReadonlyMap<number, StaticTag> }

/** Validate paired Markdown inline tags as groups. Never let a raw tag straddle Markdown's own nesting. */
export function inlineHTMLGroups<T>(
  children: readonly T[], tagAt: (token: T) => InlineTagSource | undefined,
  boundary: (token: T) => { depth: number; link: boolean } | undefined,
  decode: DecodeEntity, normalizeLink: (href: string) => string
): InlineHTMLGroup[] {
  const result: InlineHTMLGroup[] = [], stack: { name: string; level: number }[] = [];
  let tags = new Map<number, StaticTag>(), valid = true, first = 0;
  for (let index = 0; index < children.length; index++) {
    const source = tagAt(children[index]);
    if (!source) {
      const marker = boundary(children[index]);
      if (marker && stack.length && (marker.depth < stack.at(-1)!.level || marker.link && stack.some(tag => tag.name === 'a'))) valid = false;
      continue;
    }
    const raw = lexTag(source.source, 0);
    if (!raw || raw.end !== source.source.length) { if (stack.length) valid = false; continue; }
    const safe = authorize(raw, decode, normalizeLink);
    if (!stack.length) { first = index; tags = new Map(); valid = true; }
    if (raw.closing) {
      const top = stack.pop();
      if (!top || top.name !== raw.name) { stack.length = 0; continue; }
      if (top.level !== source.level) valid = false;
    } else {
      const ancestors = stack.map(item => item.name);
      if (stack.length >= 32 || index - first > 2048) { stack.length = 0; continue; }
      if (!phrasing.has(raw.name) || !validChild(stack.at(-1)?.name, raw.name, ancestors) || source.insideLink && raw.name === 'a') valid = false;
      if (!voidTags.has(raw.name)) stack.push({ name: raw.name, level: source.level });
    }
    if (!safe) valid = false;
    else if (valid) tags.set(index, safe);
    if (!stack.length && valid) result.push({ first, last: index, tags });
  }
  return result;
}

/** A balanced, bounded static fragment. Structural whitespace is accepted but
 * content that would make a browser implicitly move or close elements is not. */
export function staticHTMLBlock(source: string, decode: DecodeEntity, normalizeLink: (href: string) => string): StaticHTMLPart[] | undefined {
  if (source.length > 256 * 1024) return;
  const result: StaticHTMLPart[] = [], stack: string[] = [];
  let from = 0, foundMarkup = false;
  while (from < source.length && result.length < 16_384) {
    if (source.startsWith('<!--', from)) {
      const end = source.indexOf('-->', from + 4);
      if (end < 0) return;
      foundMarkup = true;
      result.push({ kind: 'comment', from, text: source.slice(from, end + 3) }); from = end + 3; continue;
    }
    if (source[from] !== '<') {
      const next = source.indexOf('<', from), end = next < 0 ? source.length : next;
      const text = source.slice(from, end);
      if (stack.length && structuralChildren.has(stack.at(-1)!) && text.trim()) return;
      result.push({ kind: 'text', text, from }); from = end; continue;
    }
    const raw = lexTag(source, from), tag = raw && authorize(raw, decode, normalizeLink);
    if (!raw || !tag || stack.length >= 32) return;
    if (tag.closing) {
      if (stack.pop() !== tag.name) return;
    } else {
      if (!validChild(stack.at(-1), tag.name, stack)) return;
      if (!tag.empty) stack.push(tag.name);
    }
    foundMarkup = true;
    result.push({ kind: 'tag', tag }); from = raw.end;
  }
  if (foundMarkup && !stack.length && from === source.length) return result;
}
