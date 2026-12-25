import { GitMenu, middleEllipsis, type GitMenuItem } from './git-menu';
import { newID } from './protocol';
import { t } from './localization';

export interface GitFile { id: string; path: string; index: string; worktree: string; conflict: boolean }
interface Reference {
  id: string; name: string; type: 'branch' | 'tag'; commit: string; remote: string; current: boolean;
  upstreamRemote: string; upstreamBranch: string;
}
interface Remote { id: string; name: string; canFetch: boolean; canPush: boolean; refreshed: number; error: string; references: Reference[] }
interface Commit { id: string; commit: string; subject: string }
interface GitContext { contextID: string; current: boolean; state: string; start: string; documents: string; error: string }
interface Repository extends GitContext {
  state: 'ready'; snapshotID: string; root: string; name: string; outside: boolean;
  branch: string; tag: string; commit: string; shortCommit: string; operation: string; changesTruncated: boolean;
  upstreamRemote: string; upstreamBranch: string; changes: GitFile[]; references: Reference[]; remotes: Remote[]; history: Commit[];
}
type Page = 'changes' | 'history' | 'refs' | 'remotes' | 'conflict';
type Direction = 'pull' | 'push';
type RemoteAction = 'fetch' | Direction;
type Group = 'conflict' | 'staged' | 'modified' | 'untracked';
type Result = Record<string, unknown>;
type Post = (kind: string, fields?: Record<string, unknown>) => void;
interface CloneForm { address: string; name: string; parentID: string; parent: string }
interface CloneResult { id: string; path: string }
type Side = 'current' | 'incoming';
type WholeFile = Side | 'savedResult';
type Choice = 'pending' | Side | 'both' | 'edited';
interface ConflictBlock { line: number; current: string; ancestor: string; incoming: string }
interface ConflictChoice { choice: Choice; text: string }
interface Conflict {
  draftID: string; path: string; encoding: string; sections: string[]; blocks: ConflictBlock[];
  currentExists: boolean; incomingExists: boolean;
  choices: ConflictChoice[]; whole?: WholeFile; savedResult?: string; canRebuildBlocks: boolean; dirty: boolean; active: number; showAncestor: boolean; onlyConflicts: boolean;
  undo: { choices: ConflictChoice[]; whole?: WholeFile }[];
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const newClone = (): CloneForm => ({ address: '', name: '', parentID: '', parent: '' });
const staged = (file: GitFile) => !file.conflict && file.index !== '.' && file.index !== '?';
const groups: Group[] = ['conflict', 'staged', 'modified', 'untracked'];
const grouped = (file: GitFile, group: Group) =>
  group === 'conflict' ? file.conflict : !file.conflict &&
  (group === 'staged' ? staged(file) : group === 'untracked' ? file.index === '?' : file.index !== '?' && file.worktree !== '.');
const groupName = (group: Group) => ({
  conflict: t('冲突', 'Conflicts'), staged: t('已暂存', 'Staged'), modified: t('未暂存', 'Unstaged'), untracked: t('未跟踪', 'Untracked')
})[group];
const supportedTextExtensions = new Set(['md', 'markdown', 'txt', 'text', 'log', 'csv', 'tsv', 'toml', 'ini', 'cfg', 'conf', 'config', 'env', 'properties', 'gitignore', 'gitattributes', 'editorconfig', 'applescript', 'pl', 'fish', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'py', 'pyw', 'sh', 'bash', 'zsh', 'command', 'swift', 'go', 'rs', 'java', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'json', 'jsonc', 'ipynb', 'yaml', 'yml', 'html', 'htm', 'xml', 'svg', 'xhtml', 'plist', 'vue', 'svelte', 'css', 'sql', 'rb', 'rake', 'gemspec', 'ps1', 'psm1', 'psd1']);
const supportedTextPath = (path: string): boolean => {
  const name = path.split('/').at(-1)?.toLowerCase() ?? '', ext = name.split('.').at(-1) ?? '';
  return !ext || supportedTextExtensions.has(ext) || ['.bashrc', '.bash_profile', '.zshrc', '.zprofile', 'gemfile', 'rakefile'].includes(name);
};
const operationName = (action: RemoteAction) => ({ fetch: t('获取（Fetch）', 'Fetch'), pull: t('拉取（Pull）', 'Pull'), push: t('推送', 'Push') })[action];
const ready = (scope?: GitContext): scope is Repository => scope?.state === 'ready';

export class GitUI {
  private readonly button = get<HTMLButtonElement>('git-status');
  private readonly dialog = get<HTMLDialogElement>('git-dialog');
  private readonly root = get('git-panel');
  private readonly prompt = get<HTMLDialogElement>('git-action-dialog');
  private readonly menu = new GitMenu(this.button, () => t('返回', 'Back'));
  private current?: GitContext;
  private scope?: GitContext;
  private page: Page = 'changes';
  private request?: { id: string; scope: GitContext; action: string; resolve: (result: Result) => void; cancelling?: boolean };
  private confirming = false;
  private composing = false;
  private commitText = '';
  private selected?: { id: string; group: Group };
  private diff?: { id: string; staged: boolean; text: string; error: string; unsupported?: boolean };
  private history: Commit[] = [];
  private moreHistory = false;
  private conflict?: Conflict;
  private homeClone = newClone();
  private lastClone?: CloneResult;
  private message = '';
  private failed = false;
  private messageTimer?: number;
  private conflictDrafts = new Map<string, Conflict>();
  private probeRequested = false;

  constructor(private readonly post: Post, private readonly chrome: (state: { root?: string; changes: GitFile[] }) => void,
              private readonly redress: () => void) {
    this.button.onclick = () => this.menu.open ? this.menu.close(true) : this.openMenu();
    this.button.onkeydown = event => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); this.openMenu(); }
    };
    get('close-git').onclick = () => { void this.closePanel(); };
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); void this.closePanel(); });
    const watch = (target: HTMLElement) => {
      target.addEventListener('compositionstart', () => { this.composing = true; });
      target.addEventListener('compositionend', () => { this.composing = false; });
    };
    watch(this.root); watch(get('git-home-clone')); watch(this.prompt);
    document.addEventListener('pointerdown', event => {
      const open = this.root.querySelector<HTMLDetailsElement>('.git-repo-actions[open]');
      if (open && event.target instanceof Node && !open.contains(event.target)) open.removeAttribute('open');
    }, true);
    this.renderHome();
  }
  closeMenu(): void { this.menu.close(); }
  localize(): void { this.renderStatus(); this.renderHome(); this.renderPanel(); }
  receive(message: Result): boolean {
    if (message.kind === 'gitState') {
      const incoming = message as unknown as GitContext;
      if (incoming.current) {
        if (this.current?.contextID !== incoming.contextID) this.menu.close();
        this.current = incoming;
        if (this.probeRequested) {
          this.probeRequested = false;
          this.message = t('仓库探测已完成。', 'Repository detection completed.'); this.failed = false;
        }
        this.chrome({ root: ready(incoming) ? incoming.root : undefined, changes: ready(incoming) ? incoming.changes : [] });
        this.renderStatus();
      }
      if (this.scope?.contextID === incoming.contextID) {
        if (ready(this.scope) && ready(incoming) && this.scope.commit !== incoming.commit) { this.history = []; this.moreHistory = false; }
        this.scope = incoming;
      } else if (incoming.current && this.dialog.open && !this.keepScope()) this.setScope(incoming);
      this.renderHome(); this.renderPanel();
      return true;
    }
    if (message.kind === 'gitReceipt' && this.request?.id === message.requestID) {
      const request = this.request!;
      this.request = undefined;
      request.resolve(message);
      return true;
    }
    return message.kind === 'gitProgress' || message.kind === 'gitReceipt';
  }
  private renderStatus(): void {
    const state = this.current, label = get('git-status-label');
    this.button.hidden = false;
    if (ready(state)) {
      const name = state.branch || state.tag || 'HEAD';
      const commit = state.shortCommit || t('暂无提交', 'No commits');
      label.textContent = `${middleEllipsis(name, 20)} · ${commit}`;
      const paths = state.outside ? t('当前文档不在该仓库内。', 'The active document is outside this repository.') : '';
      this.button.title = [name, state.commit || commit, state.root, paths].filter(Boolean).join('\n');
      this.button.toggleAttribute('data-conflict', state.changes.some(file => file.conflict));
    } else {
      label.textContent = state?.state === 'uninitialized' ? t('未初始化', 'Not initialized') :
        state?.state === 'probing' ? t('正在探测', 'Detecting') : state?.state === 'missing' ? t('缺少 Git', 'Git unavailable') :
          state?.state === 'error' ? t('无法读取仓库', 'Repository unavailable') : t('无仓库', 'No repository');
      this.button.title = [label.textContent, state?.start, state?.error].filter(Boolean).join('\n');
      this.button.removeAttribute('data-conflict');
    }
    this.button.toggleAttribute('aria-busy', !!this.request);
    this.button.setAttribute('aria-label', this.button.title.replaceAll('\n', ', '));
  }
  private keepScope(): boolean {
    return !!(this.commitText.trim() || this.conflict?.dirty || [...this.conflictDrafts.values()].some(draft => draft.dirty) || this.confirming || this.request);
  }
  private setScope(state?: GitContext): void {
    if (this.scope?.contextID === state?.contextID) { this.scope = state; return; }
    if (this.scope) this.post('gitRetain', { contextID: this.scope.contextID, retain: false });
    this.scope = state;
    if (state) this.post('gitRetain', { contextID: state.contextID, retain: true });
    this.selected = undefined; this.diff = undefined; this.conflict = undefined; this.conflictDrafts.clear();
    this.commitText = ''; this.history = []; this.moreHistory = false;
  }
  private openPanel(page: Page = 'changes'): void {
    this.menu.close();
    this.redress();
    if (!this.dialog.open) {
      this.setScope(this.current);
      this.message = ''; this.failed = false;
      this.dialog.showModal();
    }
    this.page = page;
    this.renderPanel();
  }
  private async closePanel(): Promise<void> {
    if (this.request || this.confirming || this.composing) return;
    if ((this.commitText.trim() || this.conflict?.dirty || [...this.conflictDrafts.values()].some(draft => draft.dirty)) && !await this.confirm(
      t('放弃 Git 草稿？', 'Discard Git draft?'),
      t('尚未提交的说明或未保存的冲突结果将被放弃。', 'The commit message or unsaved conflict result will be discarded.'),
      t('放弃草稿', 'Discard Draft'))) return;
    this.dialog.close(); this.setScope(); this.button.blur();
  }
  private act(label: string, run: () => void, { primary, disabled, title }: { primary?: boolean; disabled?: boolean; title?: string } = {}): HTMLButtonElement {
    const button = node('button', primary ? 'primary' : '', label);
    button.type = 'button'; button.disabled = !!disabled;
    if (title) button.title = title;
    button.onclick = run; return button;
  }
  private async confirm(title: string, description: string, yes: string,
                        input?: HTMLElement, value?: () => string, cancelLabel = t('取消', 'Cancel')): Promise<string | null> {
    if (this.confirming) return null;
    this.confirming = true;
    this.redress();
    const actions = node('div', 'dialog-actions');
    let finish: (value: string | null) => void;
    const no = this.act(cancelLabel, () => finish(null));
    const accept = this.act(yes, () => { if (!this.composing) finish(value ? value() : ''); }, { primary: true });
    const body = node('p', 'git-confirm-text', description);
    const headline = node('h2', '', title); headline.id = 'git-action-title';
    actions.append(no, accept); this.prompt.replaceChildren(headline, body);
    if (input) this.prompt.append(input);
    this.prompt.append(actions);
    return new Promise(resolve => {
      finish = answer => {
        if (!this.confirming) return;
        this.prompt.close(); this.confirming = false; resolve(answer);
      };
      this.prompt.oncancel = event => { event.preventDefault(); if (!this.composing) finish(null); };
      this.prompt.showModal(); (input?.querySelector('input,select') as HTMLElement | null ?? no).focus({ preventScroll: true });
    });
  }
  private async command(scope: GitContext | undefined, action: string, fields: Result = {}): Promise<Result | undefined> {
    if (!scope || this.request || this.composing || ![this.scope?.contextID, this.current?.contextID].includes(scope.contextID)) return;
    if (typeof fields.name === 'string' && /[\u0000-\u001f\u007f-\u009f]/.test(fields.name) ||
        typeof fields.text === 'string' && fields.text.includes('\0')) {
      this.show(t('请移除名称或说明中的控制字符。', 'Remove control characters from the name or message.'), true);
      return;
    }
    this.message = ''; this.failed = false;
    const id = newID();
    const result = await new Promise<Result>(resolve => {
      this.request = { id, scope, action, resolve };
      this.post('gitCommand', { requestID: id, contextID: scope.contextID, action, ...fields });
      this.renderStatus(); this.renderPanel(); this.renderHome();
    });
    if (result.ok !== true) {
      this.failed = true;
      this.message = String(result.error || t('Git 操作未完成。', 'Git operation did not finish.'));
    }
    this.renderStatus(); this.renderPanel(); this.renderHome();
    return result.ok === true ? result : undefined;
  }
  private show(text: string, failed = false): void {
    if (this.messageTimer) window.clearTimeout(this.messageTimer);
    this.message = text; this.failed = failed; this.renderPanel(); this.renderHome();
    if (text && !failed) {
      this.messageTimer = window.setTimeout(() => {
        this.messageTimer = undefined;
        if (!this.request) { this.message = ''; this.renderPanel(); this.renderHome(); }
      }, 3000);
    }
  }
  private progress(): HTMLElement {
    const row = node('div', 'git-progress'), job = this.request;
    row.setAttribute('role', 'status');
    if (!job) { row.textContent = this.message; row.classList.toggle('git-error', this.failed); return row; }
    row.append(node('span', '', job.cancelling ? t('正在取消克隆…', 'Cancelling clone…') :
      job.action === 'clone' ? t('正在克隆仓库…', 'Cloning repository…') : t('正在处理 Git 请求…', 'Working on Git request…')));
    if (job.action === 'clone') row.append(this.act(t('取消', 'Cancel'), () => {
      job.cancelling = true; this.post('gitCancel', { requestID: job.id }); this.renderPanel(); this.renderHome();
    }, { disabled: job.cancelling }));
    return row;
  }
  private selectionIsCurrent(repo: Repository): boolean {
    return repo.contextID === this.current?.contextID || this.dialog.open && repo.contextID === this.scope?.contextID;
  }
  private openMenu(): void {
    this.redress();
    const context = this.current;
    const repo = ready(context) ? context : undefined, locked = !!this.request;
    const disabled = !repo || locked;
    const label = repo?.name ?? get('git-status-label').textContent ?? 'Git';
    this.menu.show([
      { header: true, label, title: repo?.root ?? context?.start },
      ...(repo?.outside ? [{ header: true, label: t('当前文档在仓库之外；操作此仓库。', 'The active document is outside this repository.') }] : []),
      { label: t('打开面板', 'Open Panel'), icon: '▤', run: () => this.openPanel() },
      { label: t('分支', 'Branches'), icon: '⑂', disabled, children: () => this.referenceItems(repo!, 'branch') },
      { label: 'Tag', icon: '◇', disabled, children: () => this.referenceItems(repo!, 'tag') },
      { label: t('历史', 'History'), icon: '◷', disabled: disabled || !repo?.history.length, children: () => [
        ...repo!.history.map(commit => ({ label: commit.subject || t('无提交说明', 'No commit message'), note: commit.commit.slice(0, 8),
          title: `${commit.commit}\n${commit.subject}`, run: () => { void this.switchTarget(repo!, commit); } })),
        { label: t('查看更多', 'Show More'), pinned: true, run: () => { this.openPanel('history'); void this.loadHistory(true); } }
      ] },
      { label: t('更新', 'Update'), icon: '↻', disabled: disabled || !repo?.remotes.length, title: t('获取或拉取远端更新', 'Fetch or pull remote updates'), children: () => [
        { label: operationName('fetch'), disabled: !repo!.remotes.some(remote => remote.canFetch), children: () => this.remoteItems(repo!, 'fetch') },
        { label: operationName('pull'), disabled: !this.canSync(repo!, 'pull'), title: this.syncHint(repo!, 'pull'), children: () => this.remoteItems(repo!, 'pull') }
      ] },
      { label: t('提交', 'Commit'), icon: '✓', disabled, run: () => { this.openPanel(); this.root.querySelector<HTMLTextAreaElement>('[data-git-focus=commit]')?.focus(); } },
      { label: operationName('push'), icon: '↑', disabled: disabled || !this.canSync(repo!, 'push'),
        title: repo && this.syncHint(repo, 'push'), children: () => this.remoteItems(repo!, 'push') }
    ]);
  }
  private referenceItems(repo: Repository, type: Reference['type']): GitMenuItem[] {
    const items: GitMenuItem[] = [];
    const rows = (refs: Reference[]) => refs.filter(ref => ref.type === type).map(ref => ({
      label: ref.remote ? `${ref.remote}/${ref.name}` : ref.name,
      note: ref.current ? t('当前', 'Current') : ref.commit.slice(0, 8),
      title: ref.commit ? `${ref.name}\n${ref.commit}` : t('此 Tag 未指向提交。', 'This tag does not reference a commit.'),
      disabled: ref.current || !ref.commit || !!repo.operation,
      run: () => { void this.switchTarget(repo, ref); }
    }));
    items.push({ label: type === 'tag' ? t('本地 Tag', 'Local Tags') : t('本地分支', 'Local Branches'), header: true });
    const local = rows(repo.references);
    items.push(...(local.length ? local : [{ label: t('暂无记录', 'No entries'), header: true }]));
    for (const remote of repo.remotes) {
      const remoteRows = rows(remote.references);
      items.push({ label: `${remote.name} · ${this.remoteStatus(remote)}`, title: remote.error || undefined, header: true });
      items.push(...remoteRows);
      if (remote.refreshed && !remoteRows.length) items.push({ label: t('没有匹配的引用', 'No matching references'), header: true });
    }
    items.push({ label: t('刷新远程', 'Refresh Remote References'), pinned: true, icon: '↻',
      disabled: !repo.remotes.some(remote => remote.canFetch), run: () => { void this.fetch(repo, '', true, type); } });
    return items;
  }
  private remoteStatus(remote: Remote): string {
    const time = remote.refreshed ? new Date(remote.refreshed).toLocaleString() : '';
    if (remote.error) return time ? t(`查询失败 · 上次 ${time}`, `Query failed · last refreshed ${time}`) : t('查询失败', 'Query failed');
    return time ? t(`刷新于 ${time}`, `Refreshed ${time}`) : t('尚未查询', 'Not queried yet');
  }
  private canSync(repo: Repository, action: Direction): boolean {
    return !!repo.branch && !!repo.commit && !repo.operation && repo.remotes.some(remote => action === 'push' ? remote.canPush : remote.canFetch);
  }
  private syncHint(repo: Repository, action: Direction): string {
    if (!repo.branch) return t('请先切换到一个分支。', 'Switch to a branch first.');
    if (!repo.commit) return t('当前分支尚无提交。', 'The current branch has no commits.');
    if (repo.operation) return t('请先完成当前合并或变基。', 'Finish the current merge or rebase first.');
    return this.canSync(repo, action) ? operationName(action) : t('没有支持此操作的远端。', 'No remote supports this operation.');
  }
  private remoteItems(repo: Repository, action: RemoteAction): GitMenuItem[] {
    const items: GitMenuItem[] = repo.remotes.map(remote => ({
      label: remote.name,
      note: remote.name === repo.upstreamRemote ? t('当前 upstream', 'Current upstream') : '',
      disabled: action === 'push' ? !remote.canPush : !remote.canFetch,
      run: () => { if (action === 'fetch') void this.fetch(repo, remote.id); else void this.sync(repo, remote, action); }
    }));
    if (action === 'fetch') items.push({ label: t('全部远端', 'All Remotes'), pinned: true,
      disabled: !repo.remotes.some(remote => remote.canFetch), run: () => { void this.fetch(repo, ''); } });
    return items;
  }
  private async fetch(repo: Repository, targetID: string, refs = false, reopen?: Reference['type']): Promise<void> {
    const target = targetID ? repo.remotes.find(remote => remote.id === targetID)?.name || targetID : t('全部远端', 'All Remotes');
    if (await this.confirm(t('确认获取远端？', 'Fetch from remote?'),
      `${target}\n${repo.root}\n${t('只更新远端引用，不修改当前文件。', 'Only remote references will be updated; local files are not changed.')}`,
      t('获取', 'Fetch')) === null) return;
    if (!reopen && !this.dialog.open) this.openPanel('remotes');
    const result = await this.command(repo, refs ? 'refs' : 'fetch', { targetID });
    if (!result) {
      if (!this.dialog.open) {
        const error = this.message; this.openPanel('remotes'); this.show(error, true);
      }
      return;
    }
    const outcomes = Object.entries(result.remotes as Record<string, string>);
    this.show(outcomes.map(([name, error]) => `${name}: ${error || (refs ? t('已刷新', 'Refreshed') : t('已获取', 'Fetched'))}`).join('\n'),
      outcomes.some(([, error]) => !!error));
    if (reopen && !this.dialog.open && this.current?.contextID === repo.contextID && ready(this.current)) {
      this.menu.show([{ label: t('版本控制', 'Version Control'), icon: '‹', run: () => this.openMenu() }, ...this.referenceItems(this.current, reopen)]);
    }
  }
  private async switchTarget(repo: Repository, ref: Reference | Commit): Promise<void> {
    if (!this.selectionIsCurrent(repo)) return;
    let name = '';
    const detached = !('type' in ref) || ref.type === 'tag';
    if (detached) {
      const target = 'name' in ref ? [ref.remote, ref.name].filter(Boolean).join('/') : ref.subject;
      if (await this.confirm(t('切换到分离 HEAD？', 'Switch to detached HEAD?'),
        `${repo.root}\n${target}\n${ref.commit}\n\n${t('此状态下的新提交不会自动附着到原分支。', 'New commits in this state do not automatically belong to the previous branch.')}`,
        t('确认切换', 'Switch')) === null) return;
    } else if (ref.remote) {
      const local = repo.references.filter(candidate => candidate.type === 'branch');
      if (!local.some(candidate => candidate.upstreamRemote === ref.remote && candidate.upstreamBranch === ref.name)
          && local.some(candidate => candidate.name === ref.name)) {
        const base = `${ref.remote}-${ref.name}`;
        let suggestion = base;
        for (let i = 2; local.some(candidate => candidate.name === suggestion); i++) suggestion = `${base}-${i}`;
        const field = node('input'); field.type = 'text'; field.value = suggestion; field.maxLength = 255;
        field.setAttribute('aria-label', t('新本地分支名称', 'New local branch name'));
        const label = node('label', 'git-field'); label.append(node('span', '', t('新本地分支名称', 'New local branch name')), field);
        const answer = await this.confirm(t('另建本地分支？', 'Create a separate local branch?'),
          t(`已有同名本地分支 ${ref.name}。新分支将跟踪 ${ref.remote}/${ref.name}。`, `A local branch named ${ref.name} exists. The new branch will track ${ref.remote}/${ref.name}.`),
          t('另建并切换', 'Create and Switch'), label, () => field.value.trim());
      if (!answer) return;
        name = answer;
      }
    }
    if (!detached) {
      const target = [ref.remote, ref.name].filter(Boolean).join('/') || ref.name;
      if (await this.confirm(t('确认切换引用？', 'Confirm Reference Switch?'),
        `${repo.root}\n${target}\n${ref.commit}\n\n${t('当前文档和未提交修改将按现有保护规则处理。', 'Open documents and uncommitted changes remain protected.')}`,
        t('确认切换', 'Switch')) === null) return;
    }
    if (!this.dialog.open) this.openPanel();
    if (await this.command(repo, 'switch', { targetID: ref.id, name, detached })) {
      this.diff = undefined;
      this.show(t('已切换引用。', 'Reference switched.'));
    }
  }
  private async sync(repo: Repository, remote: Remote, action: Direction): Promise<void> {
    if (!this.dialog.open) this.openPanel('remotes');
    const choice = await this.command(repo, 'remoteChoices', { targetID: remote.id, direction: action });
    if (!choice) return;
    const refs = choice.references as string[], suggestion = String(choice.suggested);
    const selection = node('select'), entry = node('input'); entry.type = 'text'; entry.maxLength = 255;
    entry.placeholder = t('新远程分支名称', 'New remote branch name');
    entry.setAttribute('aria-label', entry.placeholder);
    selection.append(node('option', '', t('选择远程分支', 'Select Remote Branch')));
    selection.options[0].value = '';
    for (const name of refs) { const option = node('option', '', name); option.value = name; selection.append(option); }
    const create = 'refs/heads/';
    if (action === 'push') { const option = node('option', '', t('创建远程分支…', 'Create Remote Branch…')); option.value = create; selection.append(option); }
    selection.value = suggestion || (!refs.length && action === 'push' ? create : '');
    entry.hidden = selection.value !== create;
    const field = node('label', 'git-field'); field.append(node('span', '', t('目标分支', 'Target Branch')), selection, entry);
    selection.onchange = () => { entry.hidden = selection.value !== create; if (!entry.hidden) entry.focus(); };
    const target = await this.confirm(t('选择目标引用', 'Choose Target Reference'), `${repo.root}\n${remote.name}\n${choice.branch}`,
      t('继续', 'Continue'), field, () => selection.value === create ? entry.value.trim() : selection.value);
    if (!target) return;
    const plan = await this.command(repo, 'syncPreview', { targetID: choice.choiceID, name: target });
    if (!plan) return;
    const direction = action === 'pull' ? `${plan.remote}/${plan.remoteBranch} → ${plan.branch}` : `${plan.branch} → ${plan.remote}/${plan.remoteBranch}`;
    if (await this.confirm(action === 'pull' ? t('确认拉取？', 'Pull from this branch?') : t('确认推送？', 'Push to this branch?'),
      `${repo.root}\n${direction}\n${t('本地提交：', 'Local commit: ')}${plan.commit}`, operationName(action)) === null) return;
    const result = await this.command(repo, 'sync', { targetID: plan.planID });
    if (action === 'pull' && ready(this.scope) && this.scope.contextID === repo.contextID) {
      const first = this.scope.changes.find(file => file.conflict);
      if (first) { this.page = 'changes'; this.selected = { id: first.id, group: 'conflict' }; this.renderPanel(); }
    }
    if (result) this.show(action === 'pull' ? t('已拉取。', 'Pull complete.') : t('已推送。', 'Push complete.'));
  }
  private cloneFields(form: CloneForm, home: boolean): HTMLElement {
    const wrapper = node('section', home ? 'git-clone-form git-home-form' : 'git-clone-form');
    const heading = node(home ? 'h2' : 'h3', '', t('克隆仓库', 'Clone Repository'));
    const address = node('input'); address.type = 'text'; address.spellcheck = false; address.autocomplete = 'off';
    address.maxLength = 2048; address.placeholder = 'https://example.org/team/notebook.git'; address.value = form.address;
    address.setAttribute('aria-label', t('仓库地址', 'Repository Address')); address.dataset.gitFocus = 'clone-address';
    const go = this.act(t('克隆', 'Clone'), () => { void this.clone(form, home); }, { primary: true });
    const row = node('div', 'git-clone-address'); row.append(address, go);
    const defaultParent = () => (home ? this.current : this.scope)?.documents || t('文稿', 'Documents');
    const location = node('div', 'git-location-row');
    const locationLabel = node('span', 'git-location-label');
    const reset = this.act(t('恢复文稿', 'Use Documents'), () => { form.parent = ''; form.parentID = ''; this.renderHome(); }, { disabled: !!this.request });
    const choose = this.act(t('更改', 'Change'), () => {
      void (async () => {
        const result = await this.command(home ? this.current : this.scope, 'chooseParent');
        if (result) { form.parent = String(result.path); form.parentID = String(result.parentID); this.renderPanel(); this.renderHome(); }
      })();
    }, { disabled: !!this.request });
    const update = () => {
      const parent = form.parent || defaultParent();
      // This is a text-only preview. Native validation supplies the exact
      // destination before a clone may begin.
      go.disabled = !!this.request || !form.address.trim();
      locationLabel.textContent = parent; locationLabel.title = parent; reset.hidden = !form.parent;
    };
    address.oninput = () => { form.address = address.value; update(); };
    address.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing && !this.composing && !go.disabled) { event.preventDefault(); go.click(); }
    };
    location.append(node('span', '', t('克隆到', 'Clone to')), locationLabel, choose, reset);
    wrapper.append(heading, row, location);
    if (this.lastClone) {
      const completed = node('div', 'git-cloned');
      completed.append(node('span', '', this.lastClone.path), this.act(t('打开已克隆的仓库', 'Open Cloned Repository'), () => {
        if (this.lastClone) void this.openClone(this.lastClone, home);
      }, { disabled: !!this.request }));
      wrapper.append(completed);
    }
    update(); return wrapper;
  }
  private async clone(form: CloneForm, home: boolean): Promise<void> {
    const context = home ? this.current : this.scope;
    const preview = await this.command(context, 'clonePreview', { address: form.address, name: form.name.trim(), parentID: form.parentID });
    if (!preview || await this.confirm(t('克隆仓库？', 'Clone Repository?'),
      t(`将在此位置新建仓库文件夹：\n${preview.path}`, `A new repository folder will be created at:\n${preview.path}`), t('克隆', 'Clone')) === null) return;
    const result = await this.command(context, 'clone', { targetID: preview.planID });
    if (!result) return;
    const done = { id: String(result.cloneID), path: String(result.path) };
    this.lastClone = done;
    const answer = await this.confirm(t('是否切换到新仓库？', 'Switch to the new repository?'),
      t(`已克隆至：${done.path}\n当前打开的标签会保留。`, `Cloned to: ${done.path}\nCurrently open tabs will be kept.`),
      t('切换', 'Switch'), undefined, undefined, t('留在当前页面', 'Stay Here'));
    if (answer !== null) await this.openClone(done, home);
    else this.show(t(`已克隆至：${done.path}`, `Cloned to: ${done.path}`));
  }
  private async openClone(result: CloneResult, home: boolean): Promise<void> {
    if (await this.command(this.current, 'openClone', { targetID: result.id }) && !home) {
      this.dialog.close(); this.setScope();
    }
  }
  private replace(container: HTMLElement, content: HTMLElement): void {
    if (this.composing) return;
    const active = document.activeElement;
    const field = container.contains(active) && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) ? active : undefined;
    const key = field?.dataset.gitFocus, start = field?.selectionStart, end = field?.selectionEnd, scroll = container.scrollTop;
    container.replaceChildren(content); container.scrollTop = scroll;
    if (key) {
      const restored = [...container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-git-focus]')].find(input => input.dataset.gitFocus === key);
      if (restored && !restored.disabled) { restored.focus({ preventScroll: true }); if (start != null && end != null) restored.setSelectionRange(start, end); }
    }
  }
  private renderHome(): void {
    const home = get('git-home-clone');
    if (home.parentElement?.closest('[hidden]')) return;
    const content = this.cloneFields(this.homeClone, true);
    if (!this.dialog.open && (this.message || this.request)) content.append(this.progress());
    this.replace(home, content);
  }
  private renderPanel(): void {
    if (!this.dialog.open || this.composing) return;
    const repo = ready(this.scope) ? this.scope : undefined;
    const wrapper = node('div', 'git-panel-content');
    const toolbar = node('header', 'git-panel-toolbar');
    const name = node('strong', '', repo?.name || (this.scope?.state === 'uninitialized' ? t('非 Git 工作区', 'Non-Git Workspace') : t('Git 仓库', 'Git Repository')));
    name.title = '';
    toolbar.append(name);
    const head = repo?.branch || repo?.tag || 'HEAD';
    if (repo) {
      const local = `${middleEllipsis(head, 30)}${repo.shortCommit ? `(${repo.shortCommit})` : ''}`;
      const reference = repo.upstreamRemote && repo.upstreamBranch ? `${local} → ${repo.upstreamRemote}/${repo.upstreamBranch}` : local;
      const ref = node('small', 'git-head-ref', reference);
      ref.title = repo.upstreamRemote && repo.upstreamBranch
        ? t(`当前引用：${head}\n跟踪上游：${repo.upstreamRemote}/${repo.upstreamBranch}\n本地提交：${repo.shortCommit || '暂无提交'}`,
            `Current reference: ${head}\nUpstream: ${repo.upstreamRemote}/${repo.upstreamBranch}\nLocal commit: ${repo.shortCommit || 'No commits'}`)
        : t(`当前引用：${head}\n未设置 upstream\n本地提交：${repo.shortCommit || '暂无提交'}`,
            `Current reference: ${head}\nNo upstream configured\nLocal commit: ${repo.shortCommit || 'No commits'}`);
      toolbar.append(ref);
      const conflicts = repo.changes.filter(file => file.conflict).length;
      if (conflicts) {
        const indicator = this.act(`⚠${conflicts}`, () => {
          const first = repo.changes.find(file => file.conflict);
          if (first) void this.openConflict(repo, first);
        }, { title: t(`${conflicts} 个文件存在未解决冲突`, `${conflicts} files have unresolved conflicts`) });
        indicator.className = 'git-conflict-indicator';
        toolbar.append(indicator);
      }
    }
    const actions = node('details', 'git-repo-actions');
    const actionList = node('div', 'git-repo-action-menu');
    actionList.append(this.act(t('重新探测仓库', 'Detect Repository Again'), () => {
      this.probeRequested = true; this.message = ''; this.failed = false;
      actions.removeAttribute('open'); this.post('gitProbe');
    }, { disabled: !!this.request || !this.scope?.start || this.scope !== this.current }));
    if (repo) actionList.append(this.act(t('在访达中打开', 'Show in Finder'), () => { void this.command(repo, 'reveal'); }, { disabled: !!this.request }));
    actions.append(node('summary', '', t('仓库操作', 'Repository Actions')), actionList);
    if (!repo && this.scope?.state === 'uninitialized') toolbar.append(this.act(t('初始化仓库', 'Initialize Repository'), () => { void this.initialize(); }, { disabled: !!this.request, primary: true }));
    toolbar.append(actions); wrapper.append(toolbar);
    if (repo?.outside) wrapper.append(node('p', 'git-scope-note', t('当前文档不在这个 Git 仓库内。', 'The active document is outside this Git repository.')));
    if (this.scope && this.current && this.scope.contextID !== this.current.contextID) {
      const notice = node('div', 'git-scope-note');
      notice.append(node('span', '', t('当前面板仍操作另一个 Git 仓库。', 'This panel is still using another Git repository.')),
        this.act(t('切换到当前上下文…', 'Switch to Current Context…'), () => { void this.followCurrent(); }, { disabled: !!this.request }));
      wrapper.append(notice);
    }
    if (!repo) {
      wrapper.append(node('p', 'git-panel-message git-nonrepo-message',
        this.scope?.state === 'uninitialized' ? t('当前工作区不是 Git 仓库', 'The current workspace is not a Git repository') :
          this.scope?.error || get('git-status-label').textContent || 'Git'));
      const controls = node('div', 'git-panel-actions');
      controls.append(this.act(t('选择 Git 客户端…', 'Choose Git Client…'), () => { void this.command(this.scope, 'chooseClient'); },
        { disabled: !!this.request }));
      const disabledNav = node('nav', 'git-panel-nav git-panel-nav-disabled');
      for (const label of [t('变更', 'Changes'), t('提交历史', 'History'), t('分支与 Tag', 'Branches & Tags'), t('远端', 'Remotes')])
        disabledNav.append(this.act(label, () => {}, { disabled: true }));
      wrapper.append(controls, disabledNav, node('p', 'git-panel-message', t('初始化后可以开始跟踪文件变更。', 'Initialize the repository to start tracking file changes.')));
    } else {
      if (this.page === 'conflict') {
        const main = node('section', 'git-panel-main git-conflict-mode');
        this.renderConflict(repo, main);
        wrapper.append(main);
        if (this.message || this.request) wrapper.append(this.progress());
        this.replace(this.root, wrapper);
        get<HTMLButtonElement>('close-git').disabled = !!this.request;
        return;
      }
      const grid = node('div', 'git-panel-grid'), nav = node('nav', 'git-panel-nav'), main = node('section', 'git-panel-main');
      const items: [Page, string, number?][] = [
        ['changes', t('变更', 'Changes'), repo.changes.length], ['history', t('提交历史', 'History')],
        ['refs', t('分支与 Tag', 'Branches & Tags')], ['remotes', t('远端', 'Remotes'), repo.remotes.length]
      ];
      for (const [page, label, count] of items) {
        const button = this.act(label, () => { void this.navigate(page); }, { disabled: !!this.request });
        if (count !== undefined) button.append(node('small', '', String(count)));
         if (this.page === page) { button.className = 'active'; button.setAttribute('aria-current', 'page'); }
        nav.append(button);
      }
      if (this.page === 'changes') this.renderChanges(repo, main);
      if (this.page === 'history') this.renderHistory(repo, main);
      if (this.page === 'refs') this.renderReferences(repo, main);
      if (this.page === 'remotes') this.renderRemotes(repo, main);
      grid.append(nav, main); wrapper.append(grid);
    }
    if (this.message || this.request) wrapper.append(this.progress());
    const previousMainScroll = this.root.querySelector<HTMLElement>('.git-panel-main')?.scrollTop ?? 0;
    this.replace(this.root, wrapper);
    const nextMain = this.root.querySelector<HTMLElement>('.git-panel-main');
    if (nextMain) nextMain.scrollTop = previousMainScroll;
    get<HTMLButtonElement>('close-git').disabled = !!this.request;
  }
  private async followCurrent(): Promise<void> {
    if (!this.current) return;
    if (this.keepScope() && await this.confirm(t('切换仓库并放弃草稿？', 'Switch context and discard draft?'),
      t('当前提交说明或未保存的冲突结果将被放弃。', 'The commit message or unsaved conflict result will be discarded.'), t('切换仓库', 'Switch Context')) === null) return;
    this.setScope(this.current); this.page = 'changes'; this.renderPanel();
  }
  private async initialize(): Promise<void> {
    const scope = this.scope;
    if (!scope?.start || await this.confirm(t('初始化仓库？', 'Initialize Repository?'), scope.start, t('初始化', 'Initialize')) === null) return;
    if (await this.command(scope, 'init')) { this.page = 'changes'; this.show(t('已初始化 Git 仓库。', 'Git repository initialized.')); }
  }
  private async navigate(page: Page): Promise<void> {
    this.page = page; this.message = ''; this.renderPanel();
    if (page === 'history' && !this.history.length) await this.loadHistory(true);
  }
  private renderChanges(repo: Repository, main: HTMLElement): void {
    const columns = node('div', 'git-changes-columns'), list = node('div', 'git-file-list');
    list.append(node('h3', '', t('工作区变更', 'Working Tree Changes')));
    if (!repo.changes.length) list.append(node('p', '', t('工作区没有变更。', 'The working tree is clean.')));
    const locked = !!this.request;
    const selectedGroup = this.selected?.group;
       const selected = repo.changes.find(file => file.id === this.selected?.id && selectedGroup && grouped(file, selectedGroup));
    for (const group of groups) {
      const files = repo.changes.filter(file => grouped(file, group));
      if (!files.length) continue;
      const header = node('div', 'git-group-head');
      header.append(node('strong', '', groupName(group)), node('small', '', String(files.length)));
       if (group === 'modified' || group === 'untracked' || group === 'staged') header.append(this.act(
         group === 'staged' ? t('取消全部暂存', 'Unstage All') : t('暂存此组', 'Stage Group'),
         () => { void this.stage(repo, files, group !== 'staged'); },
         { disabled: locked || files.length > 512 || repo.changesTruncated }));
      list.append(header);
      for (const file of files) {
        const row = node('div', `git-file-row${file === selected && group === selectedGroup ? ' active' : ''}`);
        const path = this.act(file.path, () => { void this.selectFile(repo, file, group); }, { disabled: locked, title: file.path });
        path.prepend(node('i', `git-file-dot ${group}`, group === 'conflict' ? '!' : group === 'untracked' ? '?' : group === 'staged' ? '＋' : file.worktree));
        row.append(path);
        if (group !== 'conflict') row.append(this.act(group === 'staged' ? t('取消暂存', 'Unstage') : t('暂存', 'Stage'),
          () => { void this.stage(repo, [file], group !== 'staged'); }, { disabled: locked }));
        list.append(row);
      }
    }
    if (repo.changesTruncated) list.append(node('p', 'git-error', t('变更过多，只显示部分文件。按文件处理，或在外部 Git 工具查看完整状态。', 'Only some changes are displayed. Work on individual files or view the full status in Git.')));
    const diff = node('div', 'git-diff-pane');
    if (selected && selectedGroup) {
      const head = node('div', 'git-section-head'); head.append(node('strong', '', selected.path), node('small', '', groupName(selectedGroup)));
       if (selected.conflict) head.append(supportedTextPath(selected.path)
         ? this.act(t('处理冲突', 'Resolve Conflict'), () => { void this.openConflict(repo, selected); }, { disabled: locked, primary: true })
         : this.act(t('使用系统默认程序打开', 'Open with System Default'), () => { void this.openSystemFile(repo, selected); }, { disabled: locked, primary: true }));
       diff.append(head);
       if (this.diff?.unsupported) {
         const unsupported = node('div', 'git-unsupported-preview');
         unsupported.append(node('span', 'unsupported-icon', '◇'), node('h2', '', selected.path),
           node('p', '', t('不受支持的文件类型', 'This file type is not supported')));
         unsupported.append(this.act(t('使用系统默认程序打开', 'Open with System Default'), () => { void this.openSystemFile(repo, selected); }, { primary: true }));
         diff.append(unsupported);
       } else if (this.diff?.id === selected.id && this.diff.staged === (selectedGroup === 'staged')) {
        if (this.diff.error) diff.append(node('p', 'git-error', this.diff.error));
        else diff.append(this.diffRows(this.diff.text));
      }
    } else diff.append(node('p', '', t('选择文件以查看差异。', 'Select a file to view its diff.')));
    columns.append(list, diff); main.append(columns);
    const form = node('div', 'git-commit-bar'), count = repo.changes.filter(staged).length;
    const message = node('textarea');
    message.rows = 2; message.maxLength = 16000; message.placeholder = t('填写提交说明…', 'Enter a commit message…');
    message.setAttribute('aria-label', message.placeholder);
    message.value = this.commitText; message.dataset.gitFocus = 'commit'; message.readOnly = locked;
    const button = this.act(t('提交', 'Commit'), () => { void this.commit(repo); }, { primary: true });
    const update = () => {
      button.disabled = locked || !message.value.trim() || repo.changesTruncated || repo.changes.some(file => file.conflict) ||
        !count && repo.operation !== 'merge' || !!repo.operation && repo.operation !== 'merge';
    };
    message.oninput = () => { this.commitText = message.value; update(); }; update();
    form.append(node('span', '', t(`暂存区 · ${count} 个文件`, `Index · ${count} files`)), message, button);
    main.append(form);
    if (repo.operation) main.append(this.abortButton(repo));
  }
  private async selectFile(repo: Repository, file: GitFile, group: Group): Promise<void> {
     if (!supportedTextPath(file.path)) {
       this.selected = { id: file.id, group };
       this.diff = { id: file.id, staged: group === 'staged', text: '', error: '', unsupported: true };
       this.renderPanel();
       return;
     }
     this.selected = { id: file.id, group }; this.diff = undefined;
    const isStaged = group === 'staged';
    const result = await this.command(repo, 'diff', { targetID: file.id, staged: isStaged });
    if (this.selected?.id === file.id && this.selected.group === group) {
      this.diff = { id: file.id, staged: isStaged, text: String(result?.diff ?? ''), error: result ? '' : this.message };
      this.renderPanel();
     }
   }
  private async openSystemFile(repo: Repository, file: GitFile): Promise<void> {
    if (await this.command(repo, 'openFile', { targetID: file.id })) this.show(t('已使用系统默认程序打开。', 'Opened with the system default application.'));
  }
  private diffRows(text: string): HTMLElement {
    const view = node('pre', 'git-diff-body');
    if (!text) { view.textContent = t('没有文本差异。', 'No text changes.'); return view; }
    const lines = text.split('\n'); let previous = 0, next = 0, inHunk = false;
    if (lines.length > 8000) { view.textContent = text; return view; }
    for (const line of lines) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) { previous = Number(match[1]); next = Number(match[2]); inHunk = true; }
      if (line.startsWith('diff --')) inHunk = false;
      const kind = line.startsWith('+') && !line.startsWith('+++') ? 'add' :
        line.startsWith('-') && !line.startsWith('---') ? 'remove' : match || line.startsWith('@@@') ? 'hunk' : '';
      const row = node('span', `git-diff-line ${kind}`);
      const number = inHunk && !match ? kind === 'add' ? next++ : kind === 'remove' ? previous++ : line.startsWith(' ') ? (previous++, next++) : '' : '';
      row.append(node('span', 'git-line-number', String(number)), node('code', '', line || ' ')); view.append(row);
    }
    return view;
  }
  private async stage(repo: Repository, files: GitFile[], stage: boolean): Promise<void> {
    if (await this.command(repo, stage ? 'stage' : 'unstage', { targetIDs: files.map(file => file.id) })) {
      this.diff = undefined; this.show(stage ? t('已暂存。', 'Staged.') : t('已取消暂存。', 'Unstaged.'));
      if (ready(this.scope) && this.scope.contextID === repo.contextID && this.selected) {
        const active = this.scope.changes.find(file => file.path === files.find(old => old.id === this.selected?.id)?.path);
        const group = active && groups.find(key => key !== 'conflict' && grouped(active, key));
        if (active && group) await this.selectFile(this.scope, active, group);
      }
    }
  }
  private async commit(repo: Repository): Promise<void> {
    const text = this.commitText;
    if (await this.confirm(t('提交暂存区？', 'Commit the index?'),
      `${repo.root}\n${repo.branch || 'HEAD'}\n\n${text}`, t('确认提交', 'Commit')) === null) return;
    if (await this.command(repo, 'commit', { snapshotID: repo.snapshotID, text })) {
      this.commitText = ''; this.diff = undefined; this.show(t('已提交暂存的变更。', 'Staged changes committed.'));
    }
  }
  private async loadHistory(reset: boolean): Promise<void> {
    const repo = this.scope;
    if (!ready(repo)) return;
    const result = await this.command(repo, 'history', { offset: reset ? 0 : this.history.length });
    if (result && this.scope?.contextID === repo.contextID && ready(this.scope) && this.scope.commit === repo.commit) {
      const rows = result.rows as Commit[];
      this.history = reset ? rows : [...this.history, ...rows]; this.moreHistory = result.more === true; this.renderPanel();
    }
  }
  private renderHistory(repo: Repository, main: HTMLElement): void {
    const rows = this.history.length ? this.history : repo.history;
    if (!rows.length) main.append(node('p', 'git-reference-empty', t('暂无提交记录。', 'No commits yet.')));
    for (const row of rows) main.append(this.act(`${row.commit.slice(0, 10)} · ${row.subject}`, () => { void this.switchTarget(repo, row); },
      { title: `${row.commit}\n${row.subject}`, disabled: !!this.request || !!repo.operation }));
    if (this.moreHistory || !this.history.length && repo.history.length === 10) main.append(this.act(t('查看更多', 'Show More'), () => {
      void this.loadHistory(!this.history.length);
    }, { disabled: !!this.request }));
  }
  private renderReferences(repo: Repository, main: HTMLElement): void {
    const renderGroup = (title: string, refs: Reference[], remote?: Remote) => {
      const group = node('section', 'git-reference-group');
      const heading = node('div', 'git-reference-group-head');
      heading.append(node('span', '', title));
      if (remote) heading.append(node('small', '', this.remoteStatus(remote)));
      group.append(heading);
      if (!refs.length) {
        if (remote?.error) group.append(node('span', 'git-reference-empty', remote.error));
        return group;
      }
      for (const ref of refs) {
        const label = [ref.remote ? `${ref.remote}/${ref.name}` : ref.name, ref.current ? t('当前', 'Current') : ref.commit.slice(0, 8)].filter(Boolean).join(' · ');
        group.append(this.act(label, () => { void this.switchTarget(repo, ref); },
          { disabled: ref.current || !ref.commit || !!repo.operation || !!this.request, title: `${ref.name}\n${ref.commit}` }));
      }
      return group;
    };
    for (const type of ['branch', 'tag'] as const) {
      const section = node('section', 'git-reference-section');
      const header = node('div', 'git-reference-section-head');
      header.append(node('strong', '', type === 'branch' ? t('分支', 'Branches') : 'Tag'));
      header.append(this.act(t('刷新远端', 'Refresh Remote'), () => { void this.fetch(repo, '', true, type); },
        { disabled: !!this.request || !repo.remotes.some(remote => remote.canFetch) }));
      section.append(header, renderGroup(t('本地', 'Local'), repo.references.filter(ref => ref.type === type)));
      for (const remote of repo.remotes) section.append(renderGroup(`${remote.name} · ${t('远程', 'Remote')}`,
        remote.references.filter(ref => ref.type === type), remote));
      main.append(section);
    }
  }
  private renderRemotes(repo: Repository, main: HTMLElement): void {
    const heading = node('div', 'git-section-head');
    heading.append(node('h3', '', t('远端与同步', 'Remotes & Sync')));
    if (repo.remotes.length) heading.append(this.act(t('获取全部远端', 'Fetch All'), () => { void this.fetch(repo, ''); },
      { disabled: !!this.request || !repo.remotes.some(remote => remote.canFetch) }));
    main.append(heading);
    if (!repo.remotes.length) main.append(node('p', '', t('尚未配置远端。', 'No remotes are configured.')));
    for (const remote of repo.remotes) {
      const row = node('section', 'git-remote-card');
      row.append(node('strong', '', remote.name), node('small', '', `[${remote.name === repo.upstreamRemote ? t('当前 upstream', 'Current upstream') : t('远端', 'Remote')}] ${this.remoteStatus(remote)}`));
      if (remote.error) row.append(node('p', 'git-error', remote.error));
      const actions = node('div', 'git-panel-actions');
      for (const action of ['fetch', 'pull', 'push'] as const) {
        actions.append(this.act(operationName(action), () => {
          if (action === 'fetch') void this.fetch(repo, remote.id);
          else void this.sync(repo, remote, action);
        }, { disabled: !!this.request || (action === 'fetch' ? !remote.canFetch : !this.canSync(repo, action) || !(action === 'push' ? remote.canPush : remote.canFetch)),
          title: action === 'fetch' ? undefined : this.syncHint(repo, action) }));
      }
      row.append(actions); main.append(row);
    }
  }
  private async openConflict(repo: Repository, file: GitFile): Promise<void> {
    if (this.conflict?.path === file.path) { this.page = 'conflict'; this.renderPanel(); return; }
    if (this.conflict) {
      this.conflictDrafts.set(this.conflict.path, this.conflict);
      const cached = this.conflictDrafts.get(file.path);
      if (cached) { this.conflict = cached; this.page = 'conflict'; this.renderPanel(); return; }
      this.clearConflictDraft();
      return this.openConflict(repo, file);
    }
    const result = await this.command(repo, 'conflict', { targetID: file.id });
    if (!result) return;
    const blocks = result.blocks as ConflictBlock[];
    const savedResult = typeof result.savedResult === 'string' ? result.savedResult : undefined;
    this.conflict = { draftID: String(result.draftID), path: String(result.path), encoding: String(result.encoding),
      sections: result.sections as string[], blocks, currentExists: !!result.currentExists, incomingExists: !!result.incomingExists,
      savedResult, whole: savedResult === undefined ? undefined : 'savedResult', canRebuildBlocks: result.canRebuildBlocks === true,
      choices: blocks.map(() => ({ choice: 'pending', text: '' })), dirty: false, active: 0, showAncestor: false, onlyConflicts: true, undo: [] };
    this.conflictDrafts.set(this.conflict.path, this.conflict);
    this.page = 'conflict'; this.renderPanel();
  }
  private clearConflictDraft(): void { this.conflict = undefined; }
  private abortButton(repo: Repository): HTMLButtonElement {
    const rebase = repo.operation === 'rebase';
    const label = rebase ? t('中止变基', 'Abort Rebase') : t('中止合并', 'Abort Merge');
    const button = this.act(`${label}…`, () => {
      void (async () => {
        if (await this.confirm(`${label}？`, t(`${repo.root}\nGit 将尝试恢复操作前的状态，冲突处理结果可能被丢弃。`,
          `${repo.root}\nGit will try to restore the previous state. Conflict resolutions may be discarded.`), label) === null) return;
        if (await this.command(repo, 'abort', { snapshotID: repo.snapshotID })) {
          this.conflict = undefined; this.conflictDrafts.clear(); this.diff = undefined; this.page = 'changes';
          this.show(rebase ? t('已中止变基。', 'Rebase aborted.') : t('已中止合并。', 'Merge aborted.'));
        }
      })();
    }, { disabled: !!this.request });
    button.className = 'git-danger';
    return button;
  }
  private renderConflict(repo: Repository, main: HTMLElement): void {
    const draft = this.conflict;
    if (!draft) return;
    const disabled = !!this.request;
    const toolbar = node('div', 'git-merge-toolbar'), fileActions = node('details', 'git-repo-actions');
    const conflictFiles = repo.changes.filter(file => file.conflict);
    const currentIndex = Math.max(0, conflictFiles.findIndex(file => file.path === draft.path));
    const fileSelect = node('select', 'git-conflict-file-select');
    fileSelect.setAttribute('aria-label', t('冲突文件', 'Conflict file'));
    conflictFiles.forEach((file, index) => {
      const option = node('option', '', `${index + 1}/${conflictFiles.length} · ${file.path}`);
      option.value = file.id; option.selected = file.path === draft.path; fileSelect.append(option);
    });
    fileSelect.onchange = () => {
      const file = conflictFiles.find(item => item.id === fileSelect.value);
      if (file) void this.openConflict(repo, file);
    };
    const moveFile = (delta: number) => {
      const file = conflictFiles[(currentIndex + delta + conflictFiles.length) % conflictFiles.length];
      if (file) void this.openConflict(repo, file);
    };
    fileActions.append(node('summary', '', t('文件操作', 'File Actions')));
    const remember = () => {
      draft.undo.push({ choices: draft.choices.map(choice => ({ ...choice })), whole: draft.whole });
      if (draft.undo.length > 32) draft.undo.shift();
    };
    for (const side of ['current', 'incoming'] as const) {
      const label = side === 'current' ? t('整文件采用当前版本', 'Use Entire Current Version') : t('整文件采用传入版本', 'Use Entire Incoming Version');
      fileActions.append(this.act(label, () => {
        void (async () => {
          const exists = side === 'current' ? draft.currentExists : draft.incomingExists;
          if (await this.confirm(label, exists ?
            t('将替换整份合并结果，包括已处理的冲突和手工编辑。', 'Replace the entire merge result, including resolved blocks and manual edits.') :
            t('所选版本没有此文件。保存结果时会将磁盘上的文件移至回收站。', 'This version has no file. Saving the result will move the on-disk file to the Trash.'), t('确认采用', 'Use This Version')) === null) return;
          remember(); draft.whole = side; draft.dirty = true; this.renderPanel();
        })();
      }, { disabled }));
    }
    if (draft.savedResult !== undefined) fileActions.append(this.act(t('采用打开时的磁盘结果', 'Use Original Disk Result'), () => {
      remember(); draft.whole = 'savedResult'; draft.dirty = true; this.renderPanel();
    }, { disabled }));
    if (draft.canRebuildBlocks && draft.whole) fileActions.append(this.act(t('按三方版本处理…', 'Rebuild Three-Way Result…'), () => {
      void (async () => {
        if (await this.confirm(t('根据 Git 索引重新生成冲突块？', 'Rebuild conflict blocks from the Git index?'),
          t('下次保存时，新合并结果将替换当前磁盘内容。', 'The new merge result will replace the disk content on the next save.'),
          t('重新生成', 'Rebuild')) === null) return;
        remember(); draft.whole = undefined; draft.dirty = true; this.renderPanel();
      })();
    }, { disabled }));
    toolbar.append(this.act(t('‹ 返回变更', '‹ Back to Changes'), () => {
      if (this.conflict) this.conflictDrafts.set(this.conflict.path, this.conflict);
      this.conflict = undefined; this.page = 'changes'; this.renderPanel();
    }, { disabled }),
      this.act('‹', () => moveFile(-1), { disabled: conflictFiles.length < 2, title: t('上一个冲突文件', 'Previous conflict file') }),
      fileSelect,
      this.act('›', () => moveFile(1), { disabled: conflictFiles.length < 2, title: t('下一个冲突文件', 'Next conflict file') }),
      node('strong', '', draft.path), node('small', '', draft.encoding), fileActions);
    main.append(toolbar);
    const scroll = node('div', 'git-merge-scroll'), controls = node('div', 'git-panel-actions');
    const jump = (index: number) => {
      draft.active = index;
      scroll.querySelectorAll<HTMLElement>('.git-conflict-block')[index]?.scrollIntoView({ block: 'nearest' });
      position.textContent = `${index + 1} / ${draft.blocks.length}`;
    };
    const position = node('span', '', draft.blocks.length ? `${draft.active + 1} / ${draft.blocks.length}` : '0 / 0');
    controls.append(position, this.act(t('上一处', 'Previous'), () => jump((draft.active + draft.blocks.length - 1) % draft.blocks.length), { disabled: !draft.blocks.length }),
      this.act(t('下一处', 'Next'), () => jump((draft.active + 1) % draft.blocks.length), { disabled: !draft.blocks.length }),
      this.act(draft.showAncestor ? t('隐藏共同祖先', 'Hide Common Ancestor') : t('显示共同祖先', 'Show Common Ancestor'), () => { draft.showAncestor = !draft.showAncestor; this.renderPanel(); }),
      this.act(draft.onlyConflicts ? t('显示上下文', 'Show Context') : t('仅显示冲突', 'Show Conflicts Only'), () => { draft.onlyConflicts = !draft.onlyConflicts; this.renderPanel(); }));
    main.append(controls);
    if (draft.whole === 'savedResult') scroll.append(node('pre', 'git-merge-context', draft.savedResult));
    else if (draft.whole) scroll.append(node('p', '', draft.whole === 'current' ? t('将采用整个当前版本。', 'The entire current version will be used.') : t('将采用整个传入版本。', 'The entire incoming version will be used.')));
    else if (!draft.blocks.length) scroll.append(node('pre', 'git-merge-context', draft.sections[0] || t('无文本冲突块。可通过文件操作选择保留或删除整份文件。', 'There are no text conflict blocks. Use File Actions to keep or remove the whole file.')));
    const unresolved = () => draft.choices.filter(choice => choice.choice === 'pending').length;
    const footer = node('div', 'git-merge-footer'), summary = node('span', '', '');
    const save = this.act(t('仅保存结果', 'Save Result Only'), () => { void this.writeConflict(repo, draft, false); }, { disabled });
    const resolve = this.act(t('保存并标记已解决', 'Save and Mark Resolved'), () => { void this.writeConflict(repo, draft, true); }, { primary: true });
    const refreshFooter = () => {
      const remaining = draft.whole ? 0 : unresolved();
      summary.textContent = remaining ? t(`还有 ${remaining} 处待处理`, `${remaining} blocks remaining`) : t('当前文件的冲突已处理', 'All conflicts in this file are addressed');
      resolve.disabled = disabled || remaining > 0 || !draft.whole && !draft.blocks.length && (!draft.currentExists || !draft.incomingExists);
    };
    if (!draft.whole) draft.blocks.forEach((block, index) => {
      if (!draft.onlyConflicts && draft.sections[index]) scroll.append(node('pre', 'git-merge-context', draft.sections[index]));
      const row = node('section', 'git-conflict-block'), grid = node('div', 'git-merge-grid');
      row.append(node('h4', '', `${t('冲突', 'Conflict')} ${index + 1} · ${t('第', 'Line ')}${block.line}${t(' 行', '')}`));
      let choice = draft.choices[index];
      const result = node('textarea'); result.rows = 4; result.readOnly = disabled;
      result.dataset.gitFocus = `conflict-${index}`; result.placeholder = t('采用一侧内容，或直接编辑', 'Choose a side or edit the result');
      result.setAttribute('aria-label', `${t('合并结果', 'Merge Result')} ${index + 1}`);
      const text = () => choice.choice === 'both' ? block.current + block.incoming :
        choice.choice === 'current' || choice.choice === 'incoming' ? block[choice.choice] : choice.text;
      result.value = text();
      const label = node('label', 'git-result'); label.append(node('strong', '', t('合并结果 · 可编辑', 'Merge Result · Editable')), result);
      const actions = node('div', 'git-block-actions');
      const choose = (label: string, value: Choice) => {
        const select = this.act(label, () => {
          remember(); choice = { choice: value, text: value === 'edited' ? result.value : '' }; draft.choices[index] = choice;
          draft.dirty = true; result.value = text(); refreshFooter(); row.dataset.resolved = String(choice.choice !== 'pending');
        }, { disabled });
        actions.append(select);
      };
      choose(t('采用当前', 'Use Current'), 'current'); choose(t('采用传入', 'Use Incoming'), 'incoming');
      choose(t('保留双方', 'Keep Both'), 'both'); choose(t('采用编辑结果', 'Use Edited Result'), 'edited');
      result.oninput = () => {
        draft.choices[index] = choice = { choice: 'pending', text: result.value }; draft.dirty = true;
        row.dataset.resolved = 'false'; refreshFooter();
      };
      const source = (title: string, value: string) => {
        const block = node('div', 'git-merge-source'); block.append(node('strong', '', title), node('pre', '', value)); return block;
      };
      grid.append(source(t('当前版本', 'Current Version'), block.current), label, source(t('传入版本', 'Incoming Version'), block.incoming));
      row.dataset.resolved = String(choice.choice !== 'pending');
      row.append(grid, actions);
      if (draft.showAncestor) row.append(source(t('共同祖先', 'Common Ancestor'), block.ancestor));
      scroll.append(row);
    });
    if (!draft.whole && !draft.onlyConflicts && draft.blocks.length && draft.sections.at(-1)) scroll.append(node('pre', 'git-merge-context', draft.sections.at(-1)));
    main.append(scroll);
    footer.append(summary, this.act(t('撤销操作', 'Undo Choice'), () => {
      const undo = draft.undo.pop();
      if (undo) { draft.choices = undo.choices; draft.whole = undo.whole; draft.dirty = true; this.renderPanel(); }
    }, { disabled }), save, resolve);
    if (repo.operation) footer.append(this.abortButton(repo));
    refreshFooter(); main.append(footer);
  }
  private async writeConflict(repo: Repository, draft: Conflict, resolved: boolean): Promise<void> {
    const choices = draft.choices.map(item => ({
      choice: item.choice === 'pending' && item.text && !resolved ? 'edited' : item.choice,
      text: item.choice === 'edited' || item.choice === 'pending' && !resolved ? item.text : ''
    }));
    const encoder = new TextEncoder();
    if (choices.some(item => item.text.includes('\0')) || choices.reduce((size, item) => size + encoder.encode(item.text).length, 0) > 24 * 1024 * 1024) {
      this.show(t('冲突结果超出可保存的文本范围。', 'The conflict result exceeds the supported text range.'), true);
      return;
    }
    const result = await this.command(repo, 'writeConflict', { targetID: draft.draftID, choices, whole: draft.whole ?? '', resolved,
      rebuild: draft.canRebuildBlocks && draft.whole === undefined });
    if (!result) return;
    this.diff = undefined;
    if (result.resolved === true) {
      this.conflictDrafts.delete(draft.path);
      this.conflict = undefined; this.page = 'changes';
      this.show(t('已解决并暂存该文件。', 'File resolved and staged.'));
    } else {
      draft.dirty = false;
      const warning = String(result.warning || '');
      this.show(warning ? t(`已保存，暂存未完成：${warning}`, `Saved; staging did not finish: ${warning}`) :
        t('结果已保存，文件仍在冲突列表。', 'Result saved. The file remains in Conflicts.'), !!warning);
    }
  }
}
