import { EditorState } from '@codemirror/state';

export interface MenuAction { label: string; run: () => void; disabled?: boolean; destructive?: boolean; separatorBefore?: boolean; action?: string; scope?: string }
interface MenuSpec { actions: MenuAction[]; className?: string }
interface ContextGesture {
  target: Element;
  x: number;
  y: number;
  focus: Element | null;
  native?: { anchor: Node; anchorOffset: number; focus: Node; focusOffset: number };
  menu?: MenuSpec;
}
let gesture: ContextGesture | undefined;
let dismissCurrent: ((restore?: boolean) => void) | undefined;
let menuSequence = 0;
export function dismissContextMenu(): void { dismissCurrent?.(false); }
export function isContextGesture(event: MouseEvent): boolean { return event.button === 2 || event.button === 0 && event.ctrlKey; }
const protectedArea = '#editor,#reader,#outline-panel,#tab-strip,#files-panel';
function contextTarget(event: MouseEvent): Element | undefined {
  const target = event.target;
  if (!(target instanceof Element) || !target.closest(protectedArea) || target.closest('input,textarea,select')) return;
  return target;
}

/** Selection-only transactions originating in a protected secondary gesture are not edits. */
export const contextSelectionFilter = EditorState.transactionFilter.of(
  transaction => gesture && !transaction.docChanged && transaction.selection && transaction.isUserEvent('select') ? [] : transaction);

/** WebKit can select a nearby word or a newline after a cancelled mousedown. */
export function preserveContextSelection(actions: (target: Element, x: number, y: number) => MenuSpec | undefined): void {
  const clear = () => { gesture = undefined; };
  const begin = (event: MouseEvent, target: Element) => {
    const selection = document.getSelection();
    const anchor = selection?.anchorNode, focus = selection?.focusNode;
    gesture = { target, x: event.clientX, y: event.clientY, focus: document.activeElement,
      native: anchor && focus && selection ? { anchor, anchorOffset: selection.anchorOffset, focus, focusOffset: selection.focusOffset } : undefined };
    // Capture logical selection and hit position before any component handles the menu.
    gesture.menu = actions(target, gesture.x, gesture.y);
  };
  const repair = () => {
    if (!gesture) return;
    const selection = document.getSelection(), saved = gesture.native;
    if (!selection) return;
    if (!saved) { if (selection.rangeCount) selection.removeAllRanges(); return; }
    if (!saved.anchor.isConnected || !saved.focus.isConnected ||
        selection.anchorNode === saved.anchor && selection.anchorOffset === saved.anchorOffset &&
        selection.focusNode === saved.focus && selection.focusOffset === saved.focusOffset) return;
    try { selection.setBaseAndExtent(saved.anchor, saved.anchorOffset, saved.focus, saved.focusOffset); }
    catch { /* Source and menu ranges remain bound to their original gesture. */ }
  };
  document.addEventListener('pointerdown', event => {
    if (!isContextGesture(event)) clear();
  }, true);
  document.addEventListener('mousedown', event => {
    const target = contextTarget(event);
    if (!isContextGesture(event) || !target) { clear(); return; }
    dismissContextMenu();
    begin(event, target);
    event.preventDefault();
  }, true);
  document.addEventListener('selectstart', event => {
    if (gesture) event.preventDefault();
  }, true);
  document.addEventListener('selectionchange', repair, true);
  document.addEventListener('contextmenu', event => {
    const target = contextTarget(event);
    if (!target) { clear(); return; }
    if (!gesture) begin(event, target);
    // Repair synchronously if WebKit has already moved the native selection.
    repair();
  }, true);
  // A macOS Control-click can emit a regular click after contextmenu. Consume
  // that click in the protected area so a heading, tab or file cannot also
  // activate. Ordinary pointerdown/keydown clears the gesture before its click.
  const preventContextActivation = (event: MouseEvent) => {
    const target = contextTarget(event);
    const sameGesture = gesture && (target === gesture.target || !!target &&
      (target.contains(gesture.target) || gesture.target.contains(target) ||
        event.detail > 0 && Math.abs(event.clientX - gesture.x) <= 2 && Math.abs(event.clientY - gesture.y) <= 2));
    if (!target || !(isContextGesture(event) || sameGesture)) return;
    event.preventDefault(); event.stopImmediatePropagation();
  };
  for (const type of ['click', 'dblclick', 'auxclick'] as const) document.addEventListener(type, preventContextActivation, true);
  for (const type of ['keydown', 'beforeinput', 'compositionstart', 'pointercancel', 'wheel'])
    document.addEventListener(type, clear, { capture: true, passive: true });
  window.addEventListener('blur', clear);
  document.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || !gesture) return;
    event.preventDefault();
    if (gesture.menu?.actions.length)
      contextMenu(gesture.x, gesture.y, gesture.menu.actions, gesture.menu.className ?? 'editor-context-menu');
    // The protected gesture is released on the next ordinary input, including
    // an outside click or keyboard action. No timer can overwrite a new selection.
  });
}
export function contextMenu(x: number, y: number, actions: MenuAction[], className = '', keepFocus = true,
                            options: { id?: string; onDismiss?: () => void } = {}): () => void {
  dismissCurrent?.(false);
  const menu = document.createElement('div'), events = new AbortController(), previous = gesture?.focus ?? document.activeElement;
  menu.className = 'table-menu context-menu ' + className; menu.setAttribute('role', 'menu');
  if (options.id) menu.id = options.id;
  const originalControls = previous?.getAttribute('aria-controls'), originalActive = previous?.getAttribute('aria-activedescendant');
  const dismiss = (restore = true) => {
    const focused = menu.contains(document.activeElement); events.abort(); menu.remove();
    if (keepFocus && previous instanceof HTMLElement) for (const [name, value] of [['aria-controls', originalControls], ['aria-activedescendant', originalActive]] as const) {
      if (value === null || value === undefined) previous.removeAttribute(name); else previous.setAttribute(name, value);
    }
    if (restore && focused && previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    if (dismissCurrent === dismiss) dismissCurrent = undefined;
    options.onDismiss?.();
  };
  dismissCurrent = dismiss;
  for (const action of actions) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = action.label;
    button.setAttribute('role', 'menuitem'); button.disabled = !!action.disabled;
    if (action.action) button.dataset.action = action.action;
    if (action.scope) button.dataset.scope = action.scope;
    if (action.separatorBefore) button.classList.add('menu-separator');
    if (action.destructive) button.classList.add('destructive');
    button.onclick = () => { gesture = undefined; dismiss(); action.run(); }; menu.append(button);
  }
  document.body.append(menu);
  menu.style.left = Math.max(6, Math.min(x, innerWidth - menu.offsetWidth - 6)) + 'px';
  menu.style.top = Math.max(6, Math.min(y, innerHeight - menu.offsetHeight - 6)) + 'px';
  document.addEventListener('pointerdown', event => { if (!menu.contains(event.target as Node)) dismiss(false); }, { capture: true, signal: events.signal });
  navigateContextMenu(menu, dismiss, events.signal, keepFocus && previous instanceof HTMLElement && previous !== document.body ? previous : undefined);
  return dismiss;
}

/** Mouse and keyboard update the same item, including menus that leave focus in the editor. */
export function navigateContextMenu(menu: HTMLElement, dismiss: () => void, signal: AbortSignal, focusOwner?: HTMLElement): void {
  const buttons = [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  let active: HTMLButtonElement | undefined;
  const select = (button: HTMLButtonElement | undefined, moveFocus = true) => {
    if (!button) return;
    if (active !== button) {
      active?.classList.remove('selected');
      active = button;
      button.classList.add('selected');
      focusOwner?.setAttribute('aria-activedescendant', button.id);
    }
    if (moveFocus && !focusOwner && document.activeElement !== button) button.focus({ preventScroll: true });
  };
  const buttonFor = (target: EventTarget | null) => buttons.find(button => target instanceof Node && button.contains(target));
  if (focusOwner) {
    // Focus outside a contenteditable clears WebKit's visible DOM selection even
    // when the CM selection is unchanged. Use active-descendant menu navigation.
    if (!menu.id) menu.id = 'context-menu-' + ++menuSequence;
    buttons.forEach((button, index) => { button.id = menu.id + '-' + index; });
    focusOwner.setAttribute('aria-controls', menu.id);
    menu.addEventListener('mousedown', event => event.preventDefault(), { signal });
  }
  menu.addEventListener('focusin', event => select(buttonFor(event.target), false), { signal });
  // A stationary pointer must not override arrow navigation.
  menu.addEventListener('pointermove', event => {
    if (event.pointerType !== 'touch') select(buttonFor(event.target));
  }, { signal });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault(); event.stopPropagation();
      if (!active) return;
      const index = (buttons.indexOf(active) + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      select(buttons[index]);
    } else if (event.key === 'Enter' && (focusOwner || menu.contains(document.activeElement))) {
      event.preventDefault(); event.stopPropagation(); active?.click();
    } else if (focusOwner && !['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) {
      dismiss(); // Ordinary typing returns to the original input instead of editing behind a stale menu.
    }
  }, { capture: true, signal });
  select(buttons[0]);
}
