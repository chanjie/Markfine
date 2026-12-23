import type { EditorState } from '@codemirror/state';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { markdown } from './renderer';
import { projectSource } from './source-projection';
import { projectedRange } from './search-highlights';

const textBlock = /^(Paragraph|Task|ATXHeading[1-6]|SetextHeading[12]|TableCell|FencedCode|CodeBlock)$/;

/** Map only the selected source block when searching a rendered document. */
export function readingMatchRange(state: EditorState, block: HTMLElement, from: number, to: number): Range | undefined {
  const tree = ensureSyntaxTree(state, to, 15) ?? syntaxTree(state);
  let node = tree.resolveInner(from, 1);
  while (node.parent && !textBlock.test(node.name)) node = node.parent;
  if (!textBlock.test(node.name) || to > node.to) return;
  let target = block;
  if (node.name === 'TableCell' && block.tagName === 'TR') {
    const cells = node.parent?.getChildren('TableCell') ?? [];
    const index = cells.findIndex(cell => cell.from === node.from && cell.to === node.to);
    const cell = block.children[index];
    if (!(cell instanceof HTMLElement)) return;
    target = cell;
  }
  const projection = projectSource(state.sliceDoc(node.from, node.to), node, node.from, markdown.utils.unescapeAll);
  let text = '', start = -1, end = -1;
  for (const piece of projection.groups[0]?.pieces ?? []) {
    if (piece.kind !== 'text') continue;
    const base = node.from + piece.from, limit = node.from + piece.to;
    if (from >= base && from < limit && (piece.linear || from === base))
      start = text.length + (piece.linear ? from - base : 0);
    if (to > base && to <= limit && (piece.linear || to === limit))
      end = text.length + (piece.linear ? to - base : piece.text.length);
    text += piece.text;
  }
  return start >= 0 && end > start ? projectedRange(target, text, start, end) : undefined;
}

/** Project the two logical endpoints independently when a match spans blocks. */
export function readingCrossBlockRange(state: EditorState, first: HTMLElement, last: HTMLElement, from: number, to: number): Range | undefined {
  if (to <= from) return;
  const head = readingMatchRange(state, first, from, from + 1);
  const tail = readingMatchRange(state, last, to - 1, to);
  if (!head || !tail) return;
  const range = document.createRange();
  try { range.setStart(head.startContainer, head.startOffset); range.setEnd(tail.endContainer, tail.endOffset); }
  catch { return; }
  if (!range.collapsed) return range;
}
