import { findClusterBreak, StateEffect, type EditorState } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { SyntaxNode, Tree } from '@lezer/common';
import { emptyReferences, linkTarget, automaticLinkTarget, approvedInlineHTML, decodedHTMLText, serializeStaticTag, imageRenderStamp, type ReferenceContext } from './renderer';
import type { StaticTag } from './html-policy';

/** Resolve a modifier-click in source mode without adding presentation decorations. */
export function sourceLinkTarget(state: EditorState, position: number, context: ReferenceContext = emptyReferences): string | null {
  if (position < 0 || position > state.doc.length) return null;
  const tree = ensureSyntaxTree(state, Math.min(state.doc.length, position + 1), 20) ?? syntaxTree(state);
  let link: { from: number; to: number } | undefined;
  let automatic: { from: number; to: number } | undefined;
  for (let node = tree.resolveInner(position, 1); ; ) {
    if (['Image', 'InlineCode', 'FencedCode', 'CodeBlock'].includes(node.name)) return null;
    if (!link && (node.name === 'Link' || node.name === 'Autolink')) link = node;
    if (!automatic && node.name === 'URL') automatic = node;
    if (!node.parent) break;
    node = node.parent;
  }
  return link ? linkTarget(state.sliceDoc(link.from, link.to), context) :
    automatic ? automaticLinkTarget(state.sliceDoc(automatic.from, automatic.to)) : null;
}

type InlineRange = ReturnType<Decoration['range']>;
const closingRun = /^[、。，．；：！？…％,.;:!?%\p{Pe}\p{Pf}]+/u;
const punctuationJoin = Decoration.mark({ class: 'keep-closing-punctuation' });
const htmlContainers = /^(?:Paragraph|Task|ATXHeading[1-6]|SetextHeading[12]|TableCell|Document)$/;
const hiddenHTMLTag = Decoration.mark({ class: 'syntax-marker html-syntax-marker' });
interface HTMLEditorContext { documentID: string; hydrate: (element: HTMLElement) => void }
interface InlinePart {
  from: number; to: number;
  source?: string; entity?: string; level: number; boundary?: boolean; insideLink?: boolean; link?: boolean;
}
class StaticInlineWidget extends WidgetType {
  private readonly stamp: string;
  constructor(readonly value: string | StaticTag, readonly html: HTMLEditorContext | undefined) {
    super();
    this.stamp = typeof value !== 'string' && value.name === 'img' && html ? imageRenderStamp(html.documentID) : '';
  }
  get lineBreaks(): number { return typeof this.value !== 'string' && this.value.name === 'br' ? 1 : 0; }
  eq(other: StaticInlineWidget): boolean {
    return this.value === other.value && this.html === other.html && this.stamp === other.stamp;
  }
  toDOM() {
    if (typeof this.value !== 'string' && this.value.name === 'br') return document.createElement('br');
    const element = document.createElement('span'); element.className = 'live-html-inline-widget';
    if (typeof this.value === 'string') element.textContent = this.value;
    else if (this.html) {
      element.innerHTML = serializeStaticTag(this.value, { documentID: this.html.documentID, interactiveImages: true }, true);
      this.html.hydrate(element);
    }
    return element;
  }
  ignoreEvent(event: Event): boolean { return event.type === 'contextmenu' && typeof this.value !== 'string' && this.value.name === 'img'; }
}

/** Prove balance and nesting on the authoritative source ranges before hiding a tag. */
function htmlInlineMarks(state: EditorState, root: SyntaxNode, context: HTMLEditorContext | undefined, reveal: boolean): InlineRange[] {
  if (root.to - root.from > 32 * 1024 || !state.sliceDoc(root.from, root.to).includes('<')) return [];
  const parts: InlinePart[] = [];
  const walk = (node: SyntaxNode, level: number, inLink: boolean) => {
    if (node.name === 'HTMLTag') { parts.push({ from: node.from, to: node.to, source: state.sliceDoc(node.from, node.to), level, insideLink: inLink }); return; }
    if (node.name === 'Entity') { parts.push({ from: node.from, to: node.to, entity: state.sliceDoc(node.from, node.to), level }); return; }
    if (['Image', 'InlineCode', 'HTMLBlock', 'Comment', 'CommentBlock', 'FencedCode', 'CodeBlock'].includes(node.name)) return;
    if (['Autolink', 'Link'].includes(node.name)) {
      parts.push({ from: node.from, to: node.from, level, boundary: true, link: true }); inLink = true;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child, level + 1, inLink);
    parts.push({ from: node.to, to: node.to, level, boundary: true });
  };
  walk(root, 0, false);
  const groups = approvedInlineHTML(parts, part => part.source ? { source: part.source, level: part.level, insideLink: part.insideLink } : undefined,
    part => part.boundary ? { depth: part.level, link: !!part.link } : undefined);
  const result: InlineRange[] = [];
  for (const group of groups) {
    const from = parts[group.first].from, to = parts[group.last].to;
    if (reveal && state.selection.ranges.some(selection => selection.from <= to && selection.to >= from)) continue;
    if ([...group.tags].some(([index, tag]) => tag.empty && state.doc.lineAt(parts[index].from).number !== state.doc.lineAt(parts[index].to).number)) continue;
    const paired: { tag: StaticTag; contentStart: number }[] = [];
    for (const [index, tag] of group.tags) {
      const part = parts[index];
      if (tag.empty) {
        if (tag.name === 'br' || tag.name === 'img' && !!context)
          result.push(Decoration.replace({ widget: new StaticInlineWidget(tag, context), inclusive: false }).range(part.from, part.to));
        continue;
      }
      result.push(hiddenHTMLTag.range(part.from, part.to));
      if (!tag.closing) { paired.push({ tag, contentStart: part.to }); continue; }
      const open = paired.pop()!;
      if (open.contentStart >= part.from) continue;
      const attributes: Record<string, string> = {};
      for (const key of ['style', 'title']) {
        const value = open.tag.attributes.get(key); if (value) attributes[key] = value;
      }
      if (open.tag.name === 'a') attributes['data-link-href'] = open.tag.attributes.get('href')!;
      const className = `live-html-${open.tag.name}` + (open.tag.name === 'a' ? ' live-link' : '');
      result.push(Decoration.mark({ class: className, attributes }).range(open.contentStart, part.from));
    }
    for (let i = group.first + 1; i < group.last; i++) {
      const part = parts[i], raw = part.entity;
      if (raw) {
        const text = decodedHTMLText(raw);
        if (text !== raw) result.push(Decoration.replace({ widget: new StaticInlineWidget(text, undefined), inclusive: false }).range(part.from, part.to));
      }
    }
  }
  return result;
}

/** The same inline presentation is used in paragraphs and table cell editors. Source is never rewritten. */
export function inlineDecorations(state: EditorState, tree: Tree, from: number, to: number, context: ReferenceContext = emptyReferences, reveal = true, inTables = false, joins?: InlineRange[], html?: HTMLEditorContext,
                                 exclude?: (from: number, to: number) => boolean): InlineRange[] {
  const result: InlineRange[] = [];
  const hiddenEnds = new Map<number, number>();
  const mark = (from: number, to: number, className: string, attributes?: Record<string, string>) => {
    if (to > from && !exclude?.(from, to)) result.push(Decoration.mark({ class: className, attributes }).range(from, to));
  };
  tree.iterate({ from, to, enter(ref) {
    const node = ref.node, name = node.name;
    if (exclude?.(node.from, node.to)) return false;
    if (['FencedCode', 'CodeBlock', 'Image'].includes(name) || name === 'Table' && !inTables) return false;
    if (name === 'HTMLTag' || name === 'HTMLBlock') return false;
    if (name !== 'Document' && htmlContainers.test(name) && (!node.parent || node.parent.name === 'Document' || !htmlContainers.test(node.parent.name)))
      result.push(...htmlInlineMarks(state, node, html, reveal));
    const inline: Record<string, string> = { StrongEmphasis: 'live-strong', Emphasis: 'live-emphasis', Strikethrough: 'live-strike', InlineCode: 'live-inline-code' };
    if (inline[name]) mark(node.from, node.to, inline[name]);
    if (['EmphasisMark', 'StrikethroughMark', 'CodeMark'].includes(name)) {
      const editing = reveal && state.selection.ranges.some(range => range.empty && range.head >= node.from && range.head <= node.to);
      mark(node.from, node.to, editing ? 'editing-syntax-marker' : 'syntax-marker');
      if (joins && !editing && node.to === node.parent?.to) hiddenEnds.set(node.to, node.from);
    }
    if (name === 'Link' || name === 'Autolink') {
      const href = linkTarget(state.sliceDoc(node.from, node.to), context);
      mark(node.from, node.to, 'live-link', href ? { 'data-link-href': href } : undefined);
      if (name === 'Autolink') return;
      const marks = node.getChildren('LinkMark');
      if (marks.length < 2) return;
      const expanded = reveal && state.selection.ranges.some(range => range.empty ? range.head >= node.from && range.head <= node.to : range.from < node.to && range.to > node.from);
      const className = 'link-syntax' + (expanded ? ' expanded' : '');
      mark(node.from, marks[0].to, className); mark(marks[1].from, node.to, className);
      if (joins && !expanded) hiddenEnds.set(node.to, marks[1].from);
    }
    if (name === 'URL') {
      for (let parent = node.parent; parent; parent = parent.parent)
        if (['Link', 'Autolink', 'Image', 'InlineCode'].includes(parent.name)) return false;
      const href = automaticLinkTarget(state.sliceDoc(node.from, node.to));
      if (href) mark(node.from, node.to, 'live-link', { 'data-link-href': href });
    }
  } });
  // Zero-size syntax can still introduce Unicode break opportunities. Keep the last
  // visible grapheme, hidden closing syntax and following punctuation in one run.
  if (joins && hiddenEnds.size) {
    const hiddenStarts = new Set(hiddenEnds.values());
    for (const [end, closingStart] of hiddenEnds) {
      if (hiddenStarts.has(end) || !closingRun.test(state.sliceDoc(end, Math.min(end + 2, state.doc.length)))) continue;
      let start = closingStart;
      while (hiddenEnds.has(start)) start = hiddenEnds.get(start)!;
      const line = state.doc.lineAt(start);
      if (start <= line.from || end >= line.to) continue;
      const offset = findClusterBreak(line.text, start - line.from, false);
      const run = closingRun.exec(line.text.slice(end - line.from))?.[0];
      if (run && !/\s/u.test(line.text.slice(offset, start - line.from))) joins.push(punctuationJoin.range(line.from + offset, end + run.length));
    }
  }
  return result;
}
export function cellInlinePresentation(html?: HTMLEditorContext) {
  const focusEffect = StateEffect.define<null>();
  const plugin = ViewPlugin.fromClass(class {
    decorations: DecorationSet = Decoration.none;
    joins: DecorationSet = Decoration.none;
    constructor(readonly view: EditorView) { this.refresh(); }
    refresh() {
      const state = this.view.state, focused = this.view.dom.contains(this.view.contentDOM.ownerDocument.activeElement);
      const joins: InlineRange[] = [];
      this.decorations = Decoration.set(inlineDecorations(state, syntaxTree(state), 0, state.doc.length, emptyReferences, focused, false, joins, html), true);
      this.joins = Decoration.set(joins, true);
    }
    update(update: ViewUpdate) { if (update.docChanged || update.selectionSet || update.focusChanged || update.startState !== update.state) this.refresh(); }
  }, { decorations: value => value.decorations });
  const changed = (_event: Event, view: EditorView) => {
    queueMicrotask(() => { if (view.dom.isConnected) view.dispatch({ effects: focusEffect.of(null) }); }); return false;
  };
  return [plugin, EditorView.outerDecorations.of(view => view.plugin(plugin)?.joins ?? Decoration.none), EditorView.domEventHandlers({ focus: changed, blur: changed })];
}
