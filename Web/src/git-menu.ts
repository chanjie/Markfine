export interface GitMenuItem {
  label: string;
  note?: string;
  title?: string;
  icon?: string;
  header?: boolean;
  pinned?: boolean;
  disabled?: boolean;
  run?: () => void;
  children?: () => GitMenuItem[];
}

interface MenuLevel {
  element: HTMLElement;
  items: GitMenuItem[];
  trigger: HTMLButtonElement;
  buttons: HTMLButtonElement[];
  stacked: boolean;
}

export function middleEllipsis(value: string, limit: number): string {
  const characters = Array.from(value);
  if (characters.length <= limit) return value;
  const ends = Math.floor((limit - 1) / 2);
  return `${characters.slice(0, ends).join('')}…${characters.slice(-ends).join('')}`;
}

export class GitMenu {
  private levels: MenuLevel[] = [];
  private timer = 0;
  constructor(private readonly anchor: HTMLButtonElement, private readonly backLabel: () => string) {
    document.addEventListener('pointerdown', event => {
      const target = event.target;
      if (target instanceof Node && !this.anchor.contains(target) && !this.levels.some(level => level.element.contains(target))) this.close();
    }, true);
    window.addEventListener('resize', () => this.close());
    window.addEventListener('blur', () => this.close());
  }
  get open(): boolean { return this.levels.length > 0; }
  show(items: GitMenuItem[]): void {
    this.close();
    const root = this.add(items, this.anchor);
    this.anchor.setAttribute('aria-expanded', 'true');
    root.buttons.find(button => !button.disabled)?.focus({ preventScroll: true });
  }
  close(restoreFocus = false): void {
    this.trim(0);
    this.anchor.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.anchor.focus({ preventScroll: true });
  }
  private trim(size: number): void {
    clearTimeout(this.timer);
    while (this.levels.length > size) {
      const level = this.levels.pop()!;
      level.element.remove();
      level.trigger.setAttribute('aria-expanded', 'false');
      if (level.stacked) this.levels.at(-1)?.element.removeAttribute('hidden');
    }
  }
  private add(items: GitMenuItem[], trigger: HTMLButtonElement): MenuLevel {
    const parent = this.levels.at(-1), depth = this.levels.length;
    const element = document.createElement('div');
    element.className = 'git-quick-menu'; element.setAttribute('role', 'menu');
    element.setAttribute('aria-label', trigger.title || trigger.textContent || 'Git');
    const level: MenuLevel = { element, items, trigger, buttons: [], stacked: false };
    const body = document.createElement('div'), pinned = document.createElement('div');
    body.className = 'git-menu-scroll'; pinned.className = 'git-menu-pinned';
    for (const item of items) {
      if (item.header) {
        const text = document.createElement('div');
        text.className = 'git-menu-group'; text.textContent = item.label; text.title = item.title ?? item.label;
        body.append(text); continue;
      }
      const button = document.createElement('button');
      button.type = 'button'; button.tabIndex = -1; button.setAttribute('role', 'menuitem');
      button.disabled = !!item.disabled; button.title = item.title ?? item.label;
      const icon = document.createElement('span'); icon.className = 'git-menu-icon'; icon.textContent = item.icon ?? ''; icon.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span'); name.className = 'git-menu-name'; name.textContent = middleEllipsis(item.label, 32);
      const note = document.createElement('small'); note.textContent = item.children ? '›' : item.note ?? '';
      button.append(icon, name, note); button.dataset.row = String(level.buttons.length); level.buttons.push(button);
      if (item.children) {
        button.setAttribute('aria-haspopup', 'menu'); button.setAttribute('aria-expanded', 'false');
        button.onclick = () => this.submenu(depth, button, item, true);
      } else button.onclick = () => { this.close(true); item.run?.(); };
      button.addEventListener('pointerenter', () => {
        clearTimeout(this.timer);
        if (button.disabled || this.levels[depth + 1]?.trigger === button) return;
        // Keep the previously opened submenu available during a diagonal move.
        this.timer = window.setTimeout(() => {
          if (item.children) this.submenu(depth, button, item, false);
          else this.trim(depth + 1);
        }, this.levels.length > depth + 1 ? 220 : 100);
      });
      (item.pinned ? pinned : body).append(button);
    }
    element.append(body, pinned);
    element.addEventListener('pointerenter', () => clearTimeout(this.timer));
    element.addEventListener('keydown', event => this.keydown(event, depth));
    document.body.append(element); this.levels.push(level);
    const edge = 8, width = document.documentElement.clientWidth, height = document.documentElement.clientHeight;
    const bounds = element.getBoundingClientRect(), anchor = trigger.getBoundingClientRect();
    let left = anchor.right - bounds.width, top = anchor.top - bounds.height - 5;
    if (parent) {
      const rect = parent.element.getBoundingClientRect(), right = rect.right - 2, leftSide = rect.left - bounds.width + 2;
      top = anchor.top - 4;
      if (right + bounds.width <= width - edge) left = right;
      else if (leftSide >= edge) left = leftSide;
      else {
        level.stacked = true; left = rect.left; top = rect.top;
        const back = document.createElement('button');
        back.type = 'button'; back.className = 'git-menu-back'; back.textContent = `‹  ${this.backLabel()}`; back.setAttribute('role', 'menuitem');
        back.onclick = () => this.back(depth);
        body.prepend(back); level.buttons.unshift(back); parent.element.hidden = true;
      }
    }
    element.style.left = `${Math.max(edge, Math.min(left, width - bounds.width - edge))}px`;
    element.style.top = `${Math.max(edge, Math.min(top, height - element.getBoundingClientRect().height - edge))}px`;
    trigger.setAttribute('aria-expanded', 'true');
    return level;
  }
  private submenu(depth: number, button: HTMLButtonElement, item: GitMenuItem, focus: boolean): void {
    if (this.levels[depth + 1]?.trigger === button) {
      if (focus) this.levels[depth + 1].buttons.find(next => !next.disabled)?.focus({ preventScroll: true });
      return;
    }
    this.trim(depth + 1);
    const level = this.add(item.children!(), button);
    if (focus || level.stacked) level.buttons.find(next => !next.disabled)?.focus({ preventScroll: true });
  }
  private back(depth: number): void {
    const trigger = this.levels[depth]?.trigger;
    this.trim(depth); trigger?.focus({ preventScroll: true });
  }
  private keydown(event: KeyboardEvent, depth: number): void {
    const level = this.levels[depth];
    const buttons = level.buttons.filter(button => !button.disabled);
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      const next = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) :
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length];
      next?.focus(); if (next !== this.levels[depth + 1]?.trigger) this.trim(depth + 1);
    } else if (event.key === 'ArrowRight') {
      const button = buttons[index], row = button?.dataset.row;
      const item = row === undefined ? undefined : level.items.filter(item => !item.header)[Number(row)];
      if (button && item?.children) this.submenu(depth, button, item, true);
    } else if (event.key === 'ArrowLeft' || event.key === 'Escape') {
      if (depth) this.back(depth); else this.close(true);
    } else if (event.key === 'Tab') { this.close(true); return; }
    else return;
    event.preventDefault(); event.stopPropagation();
  }
}
