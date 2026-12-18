import { newID } from './protocol';
import { t, formatTimestamp } from './localization';
import { fileIcon, fileKind } from './file-icons';
export interface WorkspaceEntry { id: string; name: string; directory: boolean; markdown: boolean; modified?: number }
interface WorkspaceRoute { entryID: string; branches: { folderID: string; entries: WorkspaceEntry[] }[] }
export class WorkspaceBrowser {
  generation = ''; viewID = ''; root?: WorkspaceEntry;
  private children = new Map<string, WorkspaceEntry[]>();
  private expanded = new Set<string>();
  private pending = new Map<string, string>();
  private showAll = false;
  private timeZone: 'local' | 'UTC' = 'local';
  private hoverTimer = 0;
  private hovering = false;
  private metadataRequests = new Set<string>();
  private documentID = '';
  private documentPath = '';
  private savedAt?: number;
  private selectedID = '';
  private routeRequest?: { requestID: string; reveal: boolean };
  private revealVersion = 0;
  private rows = new Map<string, HTMLElement>();
  constructor(private post: (kind: string, fields: Record<string, unknown>) => void, private open: (entry: WorkspaceEntry, generation: string, pin: boolean) => void,
              private preference: (value: boolean) => void, private revealPanel: () => void,
              private notice: (message: string) => void) {
    document.getElementById('show-all-files')!.onchange = event => this.preference((event.target as HTMLInputElement).checked);
    document.getElementById('refresh-files')!.onclick = () => this.refresh();
    const panel = document.getElementById('files-panel')!;
    panel.addEventListener('pointerenter', () => { this.hovering = true; clearTimeout(this.hoverTimer); panel.classList.add('show-modified'); this.refreshDates(); });
    panel.addEventListener('pointerleave', () => { this.hovering = false; clearTimeout(this.hoverTimer); this.hoverTimer = window.setTimeout(() => panel.classList.remove('show-modified'), 3000); });
    panel.addEventListener('focusin', () => { clearTimeout(this.hoverTimer); panel.classList.add('show-modified'); this.refreshDates(); });
    panel.addEventListener('focusout', () => { if (!this.hovering && !panel.contains(document.activeElement)) this.hoverTimer = window.setTimeout(() => panel.classList.remove('show-modified'), 3000); });
  }
  receive(message: Record<string, unknown>): boolean {
    if (message.kind === 'workspace') {
      const value = message.workspace as { generation: string; viewID?: string; root: WorkspaceEntry };
      this.viewID = value.viewID ?? value.root.id;
      if (value.generation === this.generation) { this.requestRoute(this.routeRequest?.reveal === true); return true; }
      this.generation = value.generation; this.root = value.root; this.children.clear(); this.pending.clear(); this.metadataRequests.clear(); this.expanded = new Set([value.root.id]);
      this.clearRoute(); this.load(value.root.id); this.render(); this.requestRoute(false); return true;
    }
    if (message.kind === 'workspaceRoute') { this.receiveRoute(message); return true; }
    if (message.kind === 'workspaceMetadata') {
      if (message.generation !== this.generation || !this.metadataRequests.delete(String(message.requestID))) return true;
      const dates = message.dates as Record<string, number>;
      for (const entries of this.children.values()) for (const entry of entries) if (Object.hasOwn(dates, entry.id)) entry.modified = dates[entry.id];
      for (const row of document.querySelectorAll<HTMLElement>('#file-tree [data-entry-id]')) {
        const time = row.querySelector('time'); if (time && Object.hasOwn(dates, row.dataset.entryId!)) this.setTime(time, dates[row.dataset.entryId!]);
      }
      return true;
    }
    if (message.kind !== 'workspaceChildren') return false;
    const id = String(message.folderID);
    if (message.generation !== this.generation || this.pending.get(id) !== message.requestID) return true;
    this.pending.delete(id); this.children.set(id, message.entries as WorkspaceEntry[]); this.render();
    if (message.error) document.getElementById('files-message')!.textContent = String(message.error);
    return true;
  }
  setActiveDocument(documentID: string, path: string, savedAt?: number): void {
    if (this.documentID === documentID && this.documentPath === path && this.savedAt === savedAt) return;
    this.documentID = documentID;
    this.documentPath = path;
    this.savedAt = savedAt;
    this.clearRoute();
    this.requestRoute(false);
  }
  revealActiveFile(): boolean {
    return this.requestRoute(true);
  }
  private requestRoute(reveal: boolean): boolean {
    const available = !!this.root && !!this.documentID && !!this.documentPath;
    (document.getElementById('locate-file') as HTMLButtonElement).disabled = !available;
    if (!available) return false;
    const requestID = newID();
    this.routeRequest = { requestID, reveal };
    if (reveal) this.revealVersion++;
    this.post('workspaceRoute', { documentID: this.documentID, generation: this.generation, requestID, reveal, showAll: this.showAll });
    return true;
  }
  private clearRoute(): void {
    this.routeRequest = undefined; this.revealVersion++;
    this.select('');
  }
  private select(id: string): void {
    this.rows.get(this.selectedID)?.setAttribute('aria-selected', 'false');
    this.selectedID = id;
    this.rows.get(id)?.setAttribute('aria-selected', 'true');
  }
  private receiveRoute(message: Record<string, unknown>): void {
    const pending = this.routeRequest;
    if (!pending || pending.requestID !== message.requestID || message.documentID !== this.documentID ||
        message.generation !== this.generation) return;
    this.routeRequest = undefined;
    if (message.outcome !== 'success') {
      this.select('');
      if (pending.reveal) this.notice(message.outcome === 'filtered'
        ? t('当前筛选隐藏了此文件。可在文件树中开启「显示全部文件」。', 'The file is hidden by the filter. Enable “Show all files” in the file tree.')
        : message.outcome === 'outside' ? t('当前文件不在已打开的文件夹内。', 'The current file is outside the open folder.')
          : t('无法定位：文件已移走、更改或不可访问。', 'Cannot reveal the file: it was moved, changed, or is inaccessible.'));
      return;
    }
    const route = message.route as WorkspaceRoute;
    this.select(route.entryID);
    if (!pending.reveal) return;
    for (const branch of route.branches) {
      this.expanded.add(branch.folderID);
      this.pending.delete(branch.folderID);
      this.children.set(branch.folderID, branch.entries);
    }
    this.revealPanel();
    this.render();
    const version = this.revealVersion, tree = document.getElementById('file-tree')!;
    tree.classList.add('file-tree-locating');
    const scroll = () => {
      if (version !== this.revealVersion) return;
      const row = this.rows.get(route.entryID)?.firstElementChild;
      if (!row || !tree.clientHeight) return;
      const bounds = tree.getBoundingClientRect(), target = row.getBoundingClientRect();
      const rows = [...this.rows.values()];
      const first = rows[0] === row, last = rows.at(-1) === row;
      const max = Math.max(0, tree.scrollHeight - tree.clientHeight);
      const current = tree.scrollTop;
      const targetTop = current + target.top - bounds.top;
      const targetBottom = targetTop + target.height;
      const desired = first || last
        ? Math.max(0, Math.min(max, targetTop < current ? targetTop : targetBottom > current + tree.clientHeight ? targetBottom - tree.clientHeight : current))
        : Math.max(0, Math.min(max, targetTop + target.height / 2 - tree.clientHeight / 2));
      if (Math.abs(desired - current) > 1) tree.scrollTo({ top: desired, behavior: 'smooth' });
      row.classList.add('file-tree-row-located');
      window.setTimeout(() => row.classList.remove('file-tree-row-located'), 700);
    };
    scroll();
    // A collapsed panel has a short expansion transition. Recheck after its
    // scrollport has settled, but never move the tree for a superseded document.
    window.setTimeout(() => {
      if (version !== this.revealVersion) return;
      scroll();
      tree.classList.remove('file-tree-locating');
    }, 300);
  }
  setPreferences(showAll: boolean, timeZone: 'local' | 'UTC' = this.timeZone): void {
    this.timeZone = timeZone;
    const change = this.showAll !== showAll; this.showAll = showAll;
    (document.getElementById('show-all-files') as HTMLInputElement).checked = showAll;
    if (change) this.refresh(); else this.render();
  }
  private load(id: string): void {
    const requestID = newID(); this.pending.set(id, requestID);
    this.post('workspaceChildren', { folderID: id, generation: this.generation, showAll: this.showAll, requestID });
  }
  refresh(): void {
    this.clearRoute();
    this.children.clear(); this.pending.clear(); this.metadataRequests.clear(); if (this.root) { this.load(this.root.id); for (const id of this.expanded) if (id !== this.root.id) this.load(id); } this.render();
    this.requestRoute(false);
  }
  private refreshDates(): void {
    if (!this.root || this.metadataRequests.size) return;
    const ids = [...document.querySelectorAll<HTMLElement>('#file-tree [data-entry-id]')].map(row => row.dataset.entryId!);
    for (let start = 0; start < ids.length; start += 4096) { const requestID = newID(); this.metadataRequests.add(requestID); this.post('workspaceMetadata', { entryIDs: ids.slice(start, start + 4096), generation: this.generation, requestID }); }
  }
  private setTime(time: HTMLTimeElement, modified?: number): void {
    if (typeof modified === 'number' && Number.isFinite(modified) && Math.abs(modified) < 8.64e15) { time.dateTime = new Date(modified).toISOString(); time.textContent = formatTimestamp(modified, this.timeZone); time.title = t('最近修改：', 'Modified: ') + time.textContent; }
    else { time.removeAttribute('datetime'); time.textContent = '—'; }
  }
  render(): void {
    const tree = document.getElementById('file-tree')!; tree.replaceChildren(); this.rows.clear(); if (!this.root) return;
    document.getElementById('workspace-name')!.textContent = this.root.name;
    document.getElementById('files-message')!.textContent = '';
    const append = (items: WorkspaceEntry[], parent: HTMLElement, depth: number) => {
      for (const entry of items) {
        const row = document.createElement('div'); row.setAttribute('role', 'treeitem'); row.dataset.entryId = entry.id;
        if (!entry.directory) {
          this.rows.set(entry.id, row);
          row.setAttribute('aria-selected', String(entry.id === this.selectedID));
        }
        const button = document.createElement('button'); button.className = 'file-tree-row'; button.style.paddingLeft = `${12 + depth * 14}px`; button.title = entry.name;
        const disclosure = document.createElement('span'); disclosure.className = 'file-disclosure'; disclosure.textContent = entry.directory ? (this.expanded.has(entry.id) ? '⌄' : '›') : ''; disclosure.setAttribute('aria-hidden', 'true');
        const title = document.createElement('span'); title.className = 'file-label'; const name = document.createElement('span'); name.className = 'file-name'; name.textContent = entry.name;
        const time = document.createElement('time'); time.className = 'file-modified';
        this.setTime(time, entry.modified);
        title.append(name, time); button.append(disclosure, fileIcon(fileKind(entry.name, entry.directory)), title); row.append(button); parent.append(row);
        button.onclick = event => {
          if (entry.directory) { if (this.expanded.has(entry.id)) this.expanded.delete(entry.id); else { this.expanded.add(entry.id); if (!this.children.has(entry.id)) this.load(entry.id); } this.render(); }
          else if (event.detail < 2) this.open(entry, this.generation, false);
        };
        button.ondblclick = event => { if (!entry.directory) { event.preventDefault(); this.open(entry, this.generation, true); } };
        if (entry.directory) {
          row.setAttribute('aria-expanded', String(this.expanded.has(entry.id)));
          if (this.expanded.has(entry.id)) { const group = document.createElement('div'); group.setAttribute('role', 'group'); row.append(group); append(this.children.get(entry.id) ?? [], group, depth + 1); }
        }
      }
    };
    const list = this.children.get(this.root.id); if (list) append(list, tree, 0);
    if (list?.length === 0) document.getElementById('files-message')!.textContent = t('没有可显示的文件', 'No matching files');
  }
}
