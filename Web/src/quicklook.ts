import { markdown, renderDocument, localImageURL } from './renderer';
import { imageLabel } from './image-syntax';

declare global {
  var markfineQuickLookImage: (source: string) => string | null;
  var markfineQuickLookRender: (source: string) => string;
}

const escape = markdown.utils.escapeHtml;
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index], source = String(token.attrGet('src') ?? ''), { alt, width } = imageLabel(token.content);
  const data = localImageURL(source, 'preview') ? globalThis.markfineQuickLookImage(source) : null;
  return data?.startsWith('data:image/') ? `<img src="${escape(data)}" alt="${escape(alt)}"${width ? ` width="${width}"` : ''}>` :
    escape(alt);
};
const fence = markdown.renderer.rules.fence!;
markdown.renderer.rules.fence = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  if (token.info.trim() !== 'mermaid') return fence(tokens, index, options, env, renderer);
  return `<pre><code>${escape(token.content)}</code></pre>\n`;
};

globalThis.markfineQuickLookRender = source => renderDocument(source, 'preview');
