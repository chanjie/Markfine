import { t } from './localization';

export function markdownFilename(value: string): string | undefined {
  const name = value.trim();
  if (!name || name === '.' || name === '..' || /[\\/:\u0000-\u001f\u007f]/.test(name)) return;
  const result = /\.(?:md|markdown)$/i.test(name) ? name : `${name}.md`;
  const basename = result.replace(/\.(?:md|markdown)$/i, '');
  if (!basename.trim() || basename === '.' || basename === '..' || new TextEncoder().encode(result).length > 255) return;
  return result;
}

/** Reuse the filename validation for the tree and existing-file rename dialog. */
export function renameMarkdownDialog(original: string, submit: (name: string) => void): void {
  const dialog = document.createElement('dialog');
  const title = document.createElement('h2'); title.textContent = t('重命名 Markdown 文件', 'Rename Markdown File');
  const form = document.createElement('form'); form.method = 'dialog';
  const input = document.createElement('input'); input.type = 'text'; input.value = original;
  input.setAttribute('aria-label', t('文件名', 'File name')); input.autocomplete = 'off';
  const hint = document.createElement('p');
  const actions = document.createElement('div'); actions.className = 'dialog-actions';
  const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = t('取消', 'Cancel');
  const confirm = document.createElement('button'); confirm.type = 'submit'; confirm.className = 'primary'; confirm.textContent = t('重命名', 'Rename');
  const refresh = () => {
    const name = markdownFilename(input.value);
    hint.textContent = name ? t('文件名：', 'File name: ') + name : t('请输入有效的 Markdown 文件名。', 'Enter a valid Markdown file name.');
    confirm.disabled = !name;
  };
  let composing = false;
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.onkeydown = event => { if (event.isComposing || event.keyCode === 229 || composing) event.stopPropagation(); };
  input.oninput = refresh;
  const close = () => { dialog.close(); dialog.remove(); };
  form.onsubmit = event => {
    event.preventDefault(); const name = markdownFilename(input.value);
    if (name && !composing) { close(); submit(name); }
  };
  cancel.onclick = close; dialog.oncancel = event => { event.preventDefault(); close(); };
  actions.append(cancel, confirm); form.append(title, input, hint, actions); dialog.append(form);
  document.body.append(dialog); refresh(); dialog.showModal();
  input.focus(); input.setSelectionRange(0, original.replace(/\.(?:md|markdown)$/i, '').length);
}
