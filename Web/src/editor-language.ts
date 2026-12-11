import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { InlineContext } from '@lezer/markdown';

const singleStrike = { resolve: 'Strikethrough', mark: 'StrikethroughMark' };
const doubleStrike = { resolve: 'Strikethrough', mark: 'StrikethroughMark' };
const punctuation = /[\p{P}\p{S}]/u;
function delimiterSides(context: InlineContext, from: number, to: number) {
  // The neighbors are Unicode code points; delimiter and selection offsets stay in UTF-16.
  const before = [...context.slice(Math.max(context.offset, from - 2), from)].at(-1) ?? '';
  const after = [...context.slice(to, Math.min(context.end, to + 2))][0] ?? '';
  const spaceBefore = !before || /\s/u.test(before), spaceAfter = !after || /\s/u.test(after);
  const punctBefore = punctuation.test(before), punctAfter = punctuation.test(after);
  return { punctBefore, punctAfter,
    left: !spaceAfter && (!punctAfter || spaceBefore || punctBefore),
    right: !spaceBefore && (!punctBefore || spaceAfter || punctAfter) };
}

const support = markdown({ base: markdownLanguage, extensions: {
  // The GFM base also adds these three extras, which are outside our declared rendering scope.
  remove: ['Subscript', 'Superscript', 'Emoji'],
  parseInline: [
    { name: 'Emphasis', parse(context, next, from) {
      if (next !== 42 && next !== 95) return -1;
      let to = from + 1;
      while (context.char(to) === next) to++;
      const { left, right, punctBefore, punctAfter } = delimiterSides(context, from, to);
      // Keep Lezer's built-in pairing (including strong, nesting and the rule of three).
      const star = next === 42;
      return context.addDelimiter(star ? InlineContext.emphasisAsterisk : InlineContext.emphasisUnderscore, from, to,
        left && (star || !right || punctBefore), right && (star || !left || punctAfter));
    } },
    { name: 'Strikethrough', after: 'Emphasis', parse(context, next, position) {
      if (next !== 126) return -1;
      if (context.char(position - 1) === 126) {
        let slash = position - 2;
        while (context.char(slash) === 92) slash--;
        if ((position - 2 - slash) % 2 === 0) return -1;
      }
      let length = 1;
      while (context.char(position + length) === 126) length++;
      if (length > 2) return -1;
      const { left, right } = delimiterSides(context, position, position + length);
      return context.addDelimiter(length === 1 ? singleStrike : doubleStrike, position, position + length, left, right);
    } }
  ]
} });
export const editorMarkdownLanguage = support.language;
export function editorMarkdown() { return support; }
