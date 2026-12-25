import MarkdownIt, { type Token } from 'markdown-it';
import { annotateSourceMaps, boundaryAttribute, mappedText, projectSource, sourceMeta, type SyntaxBranch } from './source-projection';
import { installSelectedGFM, gfmAutolinkDestination } from './gfm-extensions';
import { safeLink } from './links';
import { t } from './localization';
import { highlightCode } from './code-highlighting';
import { imageLabel } from './image-syntax';
import { decodeHTMLEntities, inlineHTMLGroups, projectHTMLText, staticHTMLBlock, type StaticTag, type StaticHTMLPart } from './html-policy';
import { listBullet } from './list-bullets';
export { validateDiagram } from './diagrams';

export const markdown = new MarkdownIt('commonmark', { html: true, typographer: false });
installSelectedGFM(markdown);
// Comments remain opaque escaped text in the editor, never Markdown or HTML.
markdown.inline.ruler.before('text', 'markfine-comment', (state, silent) => {
  if (!state.src.startsWith('<!--', state.pos)) return false;
  const end = state.src.indexOf('-->', state.pos + 4), to = end < 0 ? state.posMax : end + 3;
  if (!silent) { const token = state.push('markfine_comment', '', 0); token.content = state.src.slice(state.pos, to); }
  state.pos = to; return true;
});
markdown.renderer.rules.markfine_comment = (tokens, index) => `<span class="markdown-comment">${mappedText(markdown.utils.escapeHtml(tokens[index].content), tokens[index].meta)}</span>`;
markdown.block.ruler.before('html_block', 'markfine-comment-block', (state, start, end, silent) => {
  const from = state.bMarks[start] + state.tShift[start];
  if (state.sCount[start] - state.blkIndent >= 4 || !state.src.startsWith('<!--', from)) return false;
  const limit = end < state.bMarks.length ? state.bMarks[end] : state.src.length;
  const close = state.src.indexOf('-->', from + 4); let next = start + 1;
  if (close >= 0 && close < limit) {
    while (next < end && state.bMarks[next] <= close + 2) next++;
    if (state.src.slice(close + 3, state.eMarks[next - 1]).trim()) return false;
  } else next = end;
  if (silent) return true;
  const token = state.push('markfine_comment_block', '', 0); token.block = true; token.map = [start, next];
  token.content = state.getLines(start, next, state.blkIndent, false).replace(/\n$/, ''); state.line = next; return true;
});
markdown.renderer.rules.markfine_comment_block = (tokens, index) => `<pre class="markdown-comment comment-block" data-source-line="${tokens[index].map?.[0] ?? 0}">${mappedText(markdown.utils.escapeHtml(tokens[index].content), tokens[index].meta)}</pre>\n`;
markdown.block.ruler.before('paragraph', 'markfine-conflict-block', (state, start, end, silent) => {
  const from = state.bMarks[start] + state.tShift[start];
  if (!state.src.startsWith('<<<<<<<', from)) return false;
  let next = start + 1, close = -1;
  while (next < end) {
    const lineFrom = state.bMarks[next] + state.tShift[next];
    if (state.src.startsWith('>>>>>>>', lineFrom)) { close = next; next++; break; }
    next++;
  }
  if (close < 0) return false;
  if (silent) return true;
  const token = state.push('markfine_conflict_block', '', 0);
  token.block = true; token.map = [start, next];
  token.content = state.getLines(start, next, state.blkIndent, false).replace(/\n$/, '');
  state.line = next; return true;
});
markdown.renderer.rules.markfine_conflict_block = (tokens, index) =>
  `<pre class="external-conflict-block">${markdown.utils.escapeHtml(tokens[index].content)}</pre>\n`;
const validateLink = markdown.validateLink;
markdown.validateLink = href => validateLink(href) || /^file:/i.test(href) && safeLink(href);

const defaultText = markdown.renderer.rules.text!;
markdown.renderer.rules.text = (tokens, index, options, env, renderer) =>
  mappedText(defaultText(tokens, index, options, env, renderer), tokens[index].meta);
const defaultInlineCode = markdown.renderer.rules.code_inline!;
markdown.renderer.rules.code_inline = (tokens, index, options, env, renderer) => sourceMeta(tokens[index].meta).spikeSegments ?
  `<code>${mappedText(markdown.utils.escapeHtml(tokens[index].content), tokens[index].meta)}</code>` :
  defaultInlineCode(tokens, index, options, env, renderer);

const rasterExtension = /\.(png|jpe?g|gif|webp|tiff?|heic)$/i;
export function localImageURL(source: string, documentID: string): string | null {
  let decoded: string;
  try { decoded = decodeURIComponent(source); } catch { return null; }
  if (!decoded || /[\\:%?#\u0000-\u001f]/.test(decoded) || !rasterExtension.test(decoded)) return null;
  const parts = decoded.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  return `markfine://app/image/${encodeURIComponent(documentID)}/${parts.map(encodeURIComponent).join('/')}`;
}

let remoteImagePrefixes: string[] = [];
let imageStorageRevision = 0;
export function configureImageSources(prefixes: unknown): void {
  remoteImagePrefixes = Array.isArray(prefixes) ? prefixes.filter((value): value is string => typeof value === 'string' && value.startsWith('https://') && value.length <= 8192).slice(0,2) : [];
  imageStorageRevision++;
  cache.clear();
}
export function remoteImageURL(source: string, documentID: string): string | null {
  if (!remoteImagePrefixes.some(prefix => source.startsWith(prefix))) return null;
  const sourceID = opaqueImageSource(source);
  return sourceID ? `markfine://app/remote-image/${encodeURIComponent(documentID)}/${sourceID}` : null;
}

export type ImageFailureReason = 'local-policy' | 'remote-policy' | 'no-location' | 'directory-changed' | 'unavailable' | 'unsupported' | 'network';
interface InteractiveImagePolicy {
  revision: string; directory: string | null; workspaceDirectory: string | null;
  local: boolean; remote: boolean; localOnce: Set<string>; remoteOnce: Set<string>; failures: Map<string, ImageFailureReason>; changes: number;
}
const imagePolicies = new Map<string, InteractiveImagePolicy>();
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export function configureImagePolicy(documentID: string, input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  const value = input as Record<string, unknown>;
  if (typeof value.revision !== 'string' || !uuid.test(value.revision)) return false;
  const once = (sources: unknown) => new Set(Array.isArray(sources) ? sources.filter(source => typeof source === 'string') as string[] : []);
  imagePolicies.set(documentID, { revision: value.revision, directory: typeof value.directory === 'string' ? value.directory : null,
    workspaceDirectory: typeof value.workspaceDirectory === 'string' ? value.workspaceDirectory : null,
    local: value.local === true, remote: value.remote === true, localOnce: once(value.localOnce), remoteOnce: once(value.remoteOnce), failures: new Map(), changes: 0 });
  cache.clear();
  return true;
}
export function clearImagePolicy(documentID: string): void { if (imagePolicies.delete(documentID)) cache.clear(); }
export function imageRenderStamp(documentID: string): string {
  const policy = imagePolicies.get(documentID);
  return `${imageStorageRevision}:${policy?.revision ?? ''}:${policy?.changes ?? 0}`;
}
export function rememberImageFailure(documentID: string, revision: string, source: string, reason: unknown): boolean {
  const policy = imagePolicies.get(documentID);
  if (!policy || policy.revision !== revision || policy.failures.get(source) === reason ||
      !['local-policy', 'remote-policy', 'no-location', 'directory-changed', 'unavailable', 'unsupported', 'network'].includes(String(reason))) return false;
  if (policy.failures.size >= 2048 && !policy.failures.has(source)) return false;
  policy.failures.set(source, reason as ImageFailureReason); policy.changes++; cache.clear(); return true;
}
function opaqueImageSource(source: string): string | null {
  const bytes = new TextEncoder().encode(source); if (!bytes.length || bytes.length > 8192) return null;
  return btoa(Array.from(bytes, b => String.fromCharCode(b)).join('')).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function referenceType(source: string): { kind: 'remote' } | { kind: 'local'; path: string } | null {
  if (!source || source.length > 8192 || /[\\\u0000-\u001f\u007f-\u009f]/.test(source) || source.startsWith('//')) return null;
  if (/^https:\/\//i.test(source)) {
    try {
      const uri = new URL(source), labels = uri.hostname.toLowerCase().split('.'), suffix = labels.at(-1) ?? '';
      if (uri.username || uri.password || uri.port || labels.length < 2 ||
          ['local', 'localhost', 'internal', 'lan', 'home', 'arpa'].includes(suffix) || !/[a-z]/.test(suffix) ||
          labels.some(label => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label))) return null;
      return { kind: 'remote' };
    } catch { return null; }
  }
  const file = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(source);
  if (!file && /[:?#]/.test(source)) return null;
  try {
    const path = decodeURIComponent(file?.[1] ?? source);
    return rasterExtension.test(path) && !path.startsWith('//') && !/[\\\u0000-\u001f\u007f-\u009f]/.test(path) ? { kind: 'local', path } : null;
  } catch { return null; }
}
function normalizedParts(path: string): string[] {
  const result: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') result.pop();
    else if (part && part !== '.') result.push(part);
  }
  return result;
}
export function interactiveImage(documentID: string, source: string): { url: string | null; reason?: ImageFailureReason; local?: boolean } {
  const configuredS3 = remoteImageURL(source, documentID);
  if (configuredS3) return { url: configuredS3 };
  const policy = imagePolicies.get(documentID), type = referenceType(source);
  if (!type) return { url: null, reason: 'unsupported' };
  if (!policy) {
    return type.kind === 'remote' ? { url: null, reason: 'remote-policy' }
      : { url: localImageURL(source, documentID), local: true, reason: 'local-policy' };
  }
  const failure = policy.failures.get(source);
  if (failure) return { url: null, reason: failure, local: type.kind === 'local' };
  if (type.kind === 'remote' && !policy.remote && !policy.remoteOnce.has(source)) return { url: null, reason: 'remote-policy' };
  if (type.kind === 'local' && !type.path.startsWith('markfine-staging/')) {
    const absolute = type.path.startsWith('/');
    if (policy.directory === null && !absolute) return { url: null, reason: 'no-location', local: true };
    if (!policy.local && !policy.localOnce.has(source)) {
      const base = policy.directory === null ? null : normalizedParts(policy.directory);
      const projectDepth = policy.workspaceDirectory?.split('/').filter(Boolean).length ?? 0;
      const boundary = base?.slice(0, Math.max(0, base.length - projectDepth));
      const target = normalizedParts(absolute ? type.path : `${policy.directory}/${type.path}`);
      const inScope = boundary && target.length > boundary.length && boundary.every((part, index) => target[index] === part);
      if (!inScope) return { url: null, reason: 'local-policy', local: true };
    }
  }
  const opaque = opaqueImageSource(source);
  return opaque ? { url: `markfine://app/image-preview/${encodeURIComponent(documentID)}/${policy.revision}/${opaque}`, local: type.kind === 'local' }
    : { url: null, reason: 'unsupported' };
}
export function describeImageFailure(reason: ImageFailureReason): string {
  switch (reason) {
    case 'local-policy': return t('超出本地图片读取范围', 'Outside the local image scope');
    case 'remote-policy': return t('远程图片默认不加载', 'Remote images are off by default');
    case 'no-location': return t('请先保存文档以解析相对路径', 'Save the document to resolve relative paths');
    case 'directory-changed': return t('文档所在目录已变化或无法访问，请重新打开文档', 'The document folder has changed or is unavailable. Reopen the document.');
    case 'network': return t('远程图片加载失败', 'Could not load the remote image');
    case 'unavailable': return t('图片不存在或无法读取', 'Image not found or unreadable');
    case 'unsupported': return t('不支持的图片链接或格式', 'Unsupported image link or format');
  }
}
export function imagePlaceholder(source: string, alt: string, reason: ImageFailureReason, boundary = ''): string {
  const escape = markdown.utils.escapeHtml;
  return `<span class="image-placeholder" data-image-source="${escape(source)}" data-image-reason="${reason}" role="button" tabindex="0" aria-expanded="false"${boundary}><span class="image-placeholder-icon" aria-hidden="true">▧</span><strong>${escape(alt || t('图片', 'Image'))}</strong> · ${describeImageFailure(reason)} <code>${escape(source)}</code></span>`;
}

function renderImageReference(source: string, alt: string, id: string, interactive: boolean,
                              { width, boundary = '', attributes = '' }: { width?: number; boundary?: string; attributes?: string } = {}): string {
  const decision = interactive ? interactiveImage(id, source) : null;
  const url = decision ? decision.url : localImageURL(source, id) ?? remoteImageURL(source, id);
  const escape = markdown.utils.escapeHtml;
  if (!url) return decision ? imagePlaceholder(source, alt, decision.reason ?? 'unsupported', boundary)
    : `<span class="image-placeholder" data-image-source="${escape(source)}"${boundary}>${t('图片未加载', 'Image not loaded')} · ${escape(alt)} <code>${escape(source)}</code></span>`;
  return `<img src="${escape(url)}" alt="${escape(alt)}" data-image-source="${escape(source)}"${width ? ` width="${width}" data-image-width="${width}"` : ''} loading="lazy" decoding="async"${attributes}${boundary}>`;
}
markdown.renderer.rules.image = (tokens, index, _options, env) => {
  const token = tokens[index], { alt, width } = imageLabel(token.content);
  return renderImageReference(String(token.attrGet('src') ?? ''), alt, String(env?.documentID ?? ''), env?.interactiveImages === true,
    { width, boundary: boundaryAttribute(token.meta) });
};

const verifiedHTMLTags = new WeakMap<Token, StaticTag>();
const verifiedHTMLBlocks = new WeakMap<Token, StaticHTMLPart[] | null>();
const decode = markdown.utils.unescapeAll, escape = markdown.utils.escapeHtml;
const normalize = (href: string) => markdown.normalizeLink(href);
export const decodedHTMLText = (text: string) => decodeHTMLEntities(text, decode);
export const approvedHTMLBlock = (source: string) => staticHTMLBlock(source, decode, normalize);
export function approvedInlineHTML<T>(tokens: readonly T[],
  tagAt: Parameters<typeof inlineHTMLGroups<T>>[1], boundary: Parameters<typeof inlineHTMLGroups<T>>[2]) {
  return inlineHTMLGroups(tokens, tagAt, boundary, decode, normalize);
}
function approvedBlockToken(token: Token): StaticHTMLPart[] | null {
  const stored = verifiedHTMLBlocks.get(token);
  if (stored !== undefined) return stored;
  const parsed = approvedHTMLBlock(token.content) ?? null;
  verifiedHTMLBlocks.set(token, parsed); return parsed;
}
function authorizeInlineTokens(tokens: readonly Token[]): void {
  if (!tokens.some(token => token.type === 'html_inline')) return;
  let links = 0;
  const nesting = tokens.map(token => {
    if (token.type === 'link_close') links--;
    const insideLink = links > 0;
    if (token.type === 'link_open') links++;
    return { token, insideLink };
  });
  const pairs = approvedInlineHTML(nesting,
    item => item.token.type === 'html_inline' ? { source: item.token.content, level: item.token.level, insideLink: item.insideLink } : undefined,
    ({ token }) => token.nesting || token.type === 'image' ? { depth: token.level, link: token.type === 'link_open' } : undefined);
  for (const group of pairs) for (const [index, tag] of group.tags) verifiedHTMLTags.set(tokens[index], tag);
}
markdown.core.ruler.push('markfine-static-html', state => {
  for (const token of state.tokens) if (token.children) authorizeInlineTokens(token.children);
});

interface HTMLRenderOptions { documentID?: string; interactiveImages?: boolean; hideComments?: boolean }
let quickLookHTMLImage: ((source: string) => string | null) | undefined;
export function configureQuickLookHTMLImages(resolve: (source: string) => string | null): void { quickLookHTMLImage = resolve; }
export function serializeStaticTag(tag: StaticTag, env: HTMLRenderOptions, inline = false): string {
  if (tag.closing) return `</${tag.name}>`;
  const metadata = inline ? ' class="safe-html-inline"' : '';
  const attributes = metadata + [...tag.attributes].filter(([name]) => name !== 'src' && name !== 'alt')
    .map(([name, value]) => ` ${name}="${escape(value)}"`).join('');
  if (tag.name === 'img') {
    const source = tag.attributes.get('src')!, alt = tag.attributes.get('alt') ?? '';
    if (quickLookHTMLImage) {
      const data = localImageURL(source, 'preview') ? quickLookHTMLImage(source) : null;
      return data?.startsWith('data:image/') ? `<img src="${escape(data)}" alt="${escape(alt)}"${attributes}>`
        : imagePlaceholder(source, alt, 'unavailable');
    }
    return renderImageReference(source, alt, env.documentID ?? '', env.interactiveImages === true, { attributes });
  }
  return `<${tag.name}${attributes}${tag.name === 'a' ? ' rel="noreferrer noopener"' : ''}>`;
}
export function serializeHTMLBlock(parts: readonly StaticHTMLPart[], env: HTMLRenderOptions, sourceLine = 0, mapSource = false): string {
  if (env.hideComments && parts.every(part => part.kind === 'comment' || part.kind === 'text' && !part.text.trim())) return '';
  const html = parts.map(part => {
    if (part.kind === 'tag') return serializeStaticTag(part.tag, env);
    if (part.kind === 'comment') return env.hideComments ? '' : `<span class="markdown-comment">${escape(part.text)}</span>`;
    if (!mapSource || !part.text.trim()) return escape(decodedHTMLText(part.text));
    const { text, segments } = projectHTMLText(part.text, part.from, decode);
    return mappedText(escape(text), { spikeSegments: segments });
  }).join('');
  return `<div class="safe-html-block" data-source-line="${sourceLine}">${html}</div>\n`;
}
markdown.renderer.rules.markfine_task = (tokens, index) => {
  const checked = tokens[index].meta?.checked === true;
  return `<input ${checked ? 'checked="" ' : ''}disabled="" type="checkbox" class="task-marker" aria-label="${checked ? t('已完成', 'Completed') : t('未完成', 'Incomplete')}"> `;
};
markdown.renderer.rules.html_inline = (tokens, index, _options, env) => {
  const token = tokens[index], tag = verifiedHTMLTags.get(token);
  return tag ? serializeStaticTag(tag, env as HTMLRenderOptions | undefined ?? {}, true) : mappedText(escape(token.content), token.meta);
};
markdown.renderer.rules.html_block = (tokens, index, _options, env) => {
  const token = tokens[index], safe = approvedBlockToken(token), line = token.map?.[0] ?? 0;
  return safe ? serializeHTMLBlock(safe, env as HTMLRenderOptions | undefined ?? {}, line)
    : `<pre class="unsafe-html-source" data-source-line="${line}">${escape(token.content)}</pre>\n`;
};
export function htmlImageSources(tokens: readonly Token[]): string[] {
  const result: string[] = [];
  for (const token of tokens) {
    if (token.type === 'html_block') {
      for (const part of approvedBlockToken(token) ?? []) if (part.kind === 'tag' && part.tag.name === 'img') result.push(part.tag.attributes.get('src')!);
    } else if (token.type === 'html_inline') {
      const tag = verifiedHTMLTags.get(token);
      if (tag?.name === 'img') result.push(tag.attributes.get('src')!);
    }
    if (token.children) result.push(...htmlImageSources(token.children));
  }
  return result;
}

markdown.renderer.rules.link_open = (tokens, index) => {
  const token = tokens[index];
  const href = String(token.attrGet('href') ?? '');
  const allowed = safeLink(href);
  token.meta = { allowed };
  const title = token.attrGet('title');
  const titleAttribute = title === null ? '' : ` title="${markdown.utils.escapeHtml(String(title))}"`;
  return allowed ? `<a href="${markdown.utils.escapeHtml(href)}"${titleAttribute} rel="noreferrer noopener">` : `<span class="blocked-link"${titleAttribute}>`;
};
markdown.renderer.rules.link_close = (tokens, index) => {
  let depth = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (tokens[i].type === 'link_close') depth++;
    if (tokens[i].type === 'link_open') {
      if (depth-- === 0) return tokens[i].meta?.allowed ? '</a>' : '</span>';
    }
  }
  return '</span>';
};

const defaultFence = markdown.renderer.rules.fence!;
markdown.renderer.rules.fence = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  if (token.info.trim() === 'mermaid') return `<div class="diagram"${boundaryAttribute(token.meta)} data-source-line="${token.map?.[0] ?? 0}" data-diagram="${markdown.utils.escapeHtml(token.content)}"><pre><code>${markdown.utils.escapeHtml(token.content)}</code></pre><small>${t('离线图表加载中', 'Loading offline diagram')}</small></div>`;
  const language = markdown.utils.unescapeAll(token.info.trim()).split(/\s+/)[0];
  if (!sourceMeta(token.meta).spikeSegments && !language || options.highlight) return defaultFence(tokens, index, options, env, renderer);
  const attr = language ? ` class="${markdown.utils.escapeHtml((options.langPrefix ?? 'language-') + language)}"` : '';
  return `<pre data-source-line="${token.map?.[0] ?? 0}"><code${attr}>${mappedText(highlightCode(token.content, language).html, token.meta)}</code></pre>\n`;
};
const defaultCodeBlock = markdown.renderer.rules.code_block!;
markdown.renderer.rules.code_block = (tokens, index, options, env, renderer) => sourceMeta(tokens[index].meta).spikeSegments ?
  `<pre data-source-line="${tokens[index].map?.[0] ?? 0}"><code>${mappedText(markdown.utils.escapeHtml(tokens[index].content), tokens[index].meta)}</code></pre>\n` :
  defaultCodeBlock(tokens, index, options, env, renderer);

markdown.core.ruler.push('spike-source-map', state => {
  let listDepth = 0;
  for (const token of state.tokens) {
    if (token.map && token.nesting !== -1) token.attrSet('data-source-line', String(token.map[0]));
    if (!state.env.interactiveImages) continue;
    if (token.type === 'ordered_list_open' || token.type === 'bullet_list_open') listDepth++;
    if (token.type === 'bullet_list_open') token.attrSet('data-bullet-style', listBullet(listDepth).style);
    if (token.type === 'ordered_list_close' || token.type === 'bullet_list_close') listDepth--;
  }
});

export interface ReferenceDefinition { readonly href: string; readonly title: string }
export type References = Readonly<Record<string, ReferenceDefinition>>;
export interface ReferenceContext { readonly key: number; readonly references: References }
export const emptyReferences: ReferenceContext = Object.freeze({ key: 0, references: Object.freeze(Object.create(null)) });

/** Parse only a syntax block that might contain definitions, never render the whole document for this index. */
export function extractReferences(source: string): References {
  const references: Record<string, ReferenceDefinition> = Object.create(null);
  const env = { references };
  const normalized = source.replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD');
  markdown.block.parse(normalized, markdown, env, []);
  for (const definition of Object.values(references)) Object.freeze(definition);
  return Object.freeze(references);
}

const cache = new Map<string, string>();
export function renderBlock(source: string, documentID: string, context: ReferenceContext = emptyReferences,
                            syntax?: { node: SyntaxBranch; from: number }, hideComments = false, interactiveImages = false): string {
  const projection = syntax ? projectSource(source, syntax.node, syntax.from, markdown.utils.unescapeAll) : undefined;
  const key = `${t('zh', 'en')}\0${documentID}\0${context.key}\0${hideComments}\0${interactiveImages}\0${source}\0${projection?.signature ?? 'unmapped'}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  // The block parser may add definitions to env. Never mutate a shared document context.
  const references = Object.assign(Object.create(null), context.references);
  const env = { documentID, references, interactiveImages, hideComments };
  const parsed = markdown.parse(source, env);
  const tokens = hideComments ? withoutComments(parsed) : parsed;
  if (projection) annotateSourceMaps(tokens, projection);
  const html = markdown.renderer.render(tokens, markdown.options, env);
  if (cache.size >= 96) cache.delete(cache.keys().next().value!);
  cache.set(key, html);
  return html;
}

function withoutComments(tokens: ReturnType<typeof markdown.parse>): ReturnType<typeof markdown.parse> {
  const visible = tokens.filter(token => token.type !== 'markfine_comment' && token.type !== 'markfine_comment_block');
  for (const token of visible) if (token.children) token.children = withoutComments(token.children);
  // Adjacent inline comments may form a paragraph rather than a comment block.
  // Do not leave an empty paragraph occupying a reading line after removing them.
  return visible.filter((token, index) => {
    const at = token.type === 'paragraph_open' ? index : token.type === 'inline' ? index - 1 : token.type === 'paragraph_close' ? index - 2 : -1;
    if (at < 0 || visible[at]?.type !== 'paragraph_open' || visible[at + 2]?.type !== 'paragraph_close') return true;
    const inline = visible[at + 1];
    return inline.type !== 'inline' || !!inline.children?.some(child => !['softbreak', 'hardbreak'].includes(child.type) && (child.type !== 'text' || child.content.trim()));
  });
}

/** Reading and output share the same comment-free rendering; editable source is untouched. */
export function renderDocument(source: string, documentID: string, context: ReferenceContext = emptyReferences, interactiveImages = false): string {
  const blocks = conflictSourceBlocks(source);
  if (!blocks.length) return renderBlock(source, documentID, context, undefined, true, interactiveImages);
  let html = '', cursor = 0;
  for (const block of blocks) {
    if (cursor < block.from) html += renderBlock(source.slice(cursor, block.from), documentID, context, undefined, true, interactiveImages);
    html += `<pre class="external-conflict-block">${markdown.utils.escapeHtml(source.slice(block.from, block.to).replace(/\n$/, ''))}</pre>\n`;
    cursor = block.to;
  }
  if (cursor < source.length) html += renderBlock(source.slice(cursor), documentID, context, undefined, true, interactiveImages);
  return html;
}

interface ConflictSourceBlock { from: number; to: number }
function conflictSourceBlocks(source: string): ConflictSourceBlock[] {
  const blocks: ConflictSourceBlock[] = [];
  const lines = source.split('\n'); let offset = 0, start = -1;
  for (const line of lines) {
    const lineStart = offset, lineEnd = offset + line.length + (offset + line.length < source.length ? 1 : 0);
    if (start < 0 && /^\s*<<<<<<<(?:\s|$)/.test(line)) start = lineStart;
    else if (start >= 0 && /^\s*>>>>>>>(?:\s|$)/.test(line)) {
      blocks.push({ from: start, to: lineEnd }); start = -1;
    }
    offset = lineEnd;
  }
  if (start >= 0) blocks.push({ from: start, to: source.length });
  return blocks;
}

export function linkTarget(source: string, context: ReferenceContext = emptyReferences): string | null {
  const tokens = markdown.parseInline(source, { references: Object.assign(Object.create(null), context.references) });
  const token = tokens.flatMap(token => token.children ?? []).find(token => token.type === 'link_open');
  const href = token?.attrGet('href');
  return typeof href === 'string' && safeLink(href) ? href : null;
}
/** The Lezer URL ranges used by the renderer and the editor have the same target rules. */
export function automaticLinkTarget(source: string): string | null {
  const href = markdown.normalizeLink(gfmAutolinkDestination(source));
  return safeLink(href) ? href : null;
}
