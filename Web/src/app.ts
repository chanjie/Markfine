import './offline-policy';
import { Annotation, Compartment, EditorSelection, EditorState, Text, Transaction, type TransactionSpec } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { markdownSourceHighlighting } from './markdown-source-highlighting';
import { defaultKeymap, history, historyKeymap, isolateHistory, redo, undo } from '@codemirror/commands';
import { editorMarkdown } from './editor-language';
import { activateImageSource, blockPreview, composition, navigateImageVertically, externalConflictRanges } from './preview';
import { SaveMachine, protectClose, protectCloseAll, type Context } from './save-machine';
import { formatTransaction, findMatch, replacementChanges, literalPattern, physicalFormatShortcut } from './commands';
import { deletionTransaction } from './deletion';
import { imageMigrationChanges, migrateImageReferences, stagedReferences } from './migration';
import { newID } from './protocol';
import { documentOutline, type OutlineHeading } from './outline';
import { bodyLineHeight, editingLineHeight, defaultApplicationPreferences, normalizePreferences, preferencesEffect, sourceModeEffect } from './editor-preferences';
import { formatContext } from './format-context';
import { tableComposing, tableHasFocus, focusTableSelection, navigateTable, deleteTableCell,tableCopySelection,tableHasRange,tableCellSelection,tableOwnsSelection,formatTableSelection,tableRows,tableTextViews, tableDropPosition } from './table-editor';
import { tableConstruction } from './markdown-input-state';
import { sourceTableTab, sourceTableContextMenu } from './table-construction';
import { renderDocument, configureImagePolicy, configureImageSources, clearImagePolicy, rememberImageFailure,
  interactiveImage, imagePlaceholder, imageRenderStamp } from './renderer';
import { t, setLanguage, localizePage, formatTimestamp } from './localization';
import { safeLink } from './links';
import { installOutlineResize, installScrollIndicators } from './ui-tools';
import { animateScroll, centerCaret, scrollReading, stopScroll, scrollToPosition } from './motion';
import { showHelp } from './help';
import { renderEmptyState } from './empty-state';
import { WorkspaceBrowser, type WorkspaceEntry } from './workspace-browser';
import { renameMarkdownDialog } from './file-operations';
import { ImageContextSelection } from './image-context-selection';
import { DiagramViewer } from './diagram-viewer';
import { diagramPNG } from './diagram-png';
import { replaceablePreview } from './preview-state';
import { tabLabel, closeTargets, showTabMenu, installReadingTabs, installTabLabelMotion, pathTooltip, type TabCloseScope } from './tab-navigation';
import { SearchHighlights, projectedRange } from './search-highlights';
import { readingMatchRange, readingCrossBlockRange } from './reading-search';
import { CopyHighlight } from './copy-highlight';
import { exportHTML } from './document-output';
import { fileIcon, fileKind } from './file-icons';
import { decodeFragment, headingTargets } from './heading-navigation';
import { DocumentTransition } from './document-transition';
import { sourceLinkTarget } from './inline-presentation';
import { referenceIndex } from './reference-context';
import { chapterRange,paragraphRange,copyMarkdown,imageSources,inlinePlainText,type SourceRange } from './content-fragment';
import { replaceImageDestinations } from './image-syntax';
import { ImageControls, isPreviewImage } from './image-controls';
import { contextMenu, contextSelectionFilter, dismissContextMenu, preserveContextSelection, isContextGesture } from './context-menu';
import { slashMenu } from './slash-menu';
import { pairedPunctuation } from './paired-punctuation';
import { continuedStart, listNumberingTransaction, orderedListEditing, orderedMarkerAt } from './ordered-lists';
import { preserveLineEndings, replaceLineEndings, sourceLineEndings, lineEndings, serializeText, textPresentation, textParagraphRange, renderText, textSnapshot, selectedRawText } from './text-document';
import { markdownInput, markdownTab, listIndentTransaction } from './markdown-input';
import { GitUI } from './git-ui';

interface RecentItem { id: string; name: string; path: string; directory: boolean }

declare global {
  var __markfineBootstrap: Context;
  var markfine: { receive(message: Record<string, unknown>): boolean; prepareSnapshot(source: string, mapping: Record<string, string>): string; stagedReferences(source: string): string[]; imageSources(source:string):string[];replaceImageDestinations(source:string,mapping:Record<string,string>):string;exportSnapshot(id: string): Promise<{ html: string; resources: string[] }> };
  var __markfineRenderDiagram: ((source: string, documentID: string) => Promise<SVGElement>) | undefined;
}
export interface EditorDocument {
  id: string; title: string; path: string; state: EditorState; saves: SaveMachine; locks: Compartment;
  imageLocked: boolean; closeLocked: boolean; copyLocked:boolean;numbers: Compartment; sourceStyles: Compartment; preview: boolean; unsupported: boolean; readerScroll?: number; savedAt?: number;
  scroll?: ReturnType<typeof EditorView.scrollIntoView>; scrollLeft?: number; unsubscribe: () => void;
  resume?: { mode: string; line: number; fraction: number }; resumeShown?: boolean;
  textFile: boolean; language: string; encoding: string;
  historySlot: Compartment; externalStatus?: string; keepExternal?: boolean; fileLocked?: string;
}
interface PasteJob { id: string; documentID: string; revision: number; selection: EditorSelection; cancelRequested: boolean; failure?:string;tableTarget:boolean }
const context = globalThis.__markfineBootstrap;
const transport = (body: Record<string, unknown>): void => {
  const host = globalThis as unknown as { webkit: { messageHandlers: { markfine: { postMessage(body: unknown): void } } } };
  host.webkit.messageHandlers.markfine.postMessage(body);
};
const byID = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const externalReload = Annotation.define<boolean>();

interface MergeEdit { from: number; to: number; lines: string[] }
interface MergeCluster { from: number; to: number; local: MergeEdit[]; disk: MergeEdit[] }

function lineEdits(base: string[], variant: string[]): MergeEdit[] {
  if (base.join('\n') === variant.join('\n')) return [];
  const cells = (base.length + 1) * (variant.length + 1);
  if (cells > 1_500_000) {
    let prefix = 0;
    while (prefix < base.length && prefix < variant.length && base[prefix] === variant[prefix]) prefix++;
    let suffix = 0;
    while (suffix < base.length - prefix && suffix < variant.length - prefix &&
      base[base.length - suffix - 1] === variant[variant.length - suffix - 1]) suffix++;
    return [{ from: prefix, to: base.length - suffix, lines: variant.slice(prefix, variant.length - suffix) }];
  }
  const width = variant.length + 1, table = new Uint32Array(cells);
  for (let i = 1; i <= base.length; i++) {
    for (let j = 1; j <= variant.length; j++) {
      table[i * width + j] = base[i - 1] === variant[j - 1]
        ? table[(i - 1) * width + j - 1] + 1
        : Math.max(table[(i - 1) * width + j], table[i * width + j - 1]);
    }
  }
  const matches: [number, number][] = [];
  let i = base.length, j = variant.length;
  while (i > 0 && j > 0) {
    if (base[i - 1] === variant[j - 1]) { matches.push([i - 1, j - 1]); i--; j--; }
    else if (table[(i - 1) * width + j] >= table[i * width + j - 1]) i--;
    else j--;
  }
  matches.reverse();
  const edits: MergeEdit[] = []; let from = 0, variantFrom = 0;
  for (const [baseAt, variantAt] of matches) {
    if (from < baseAt || variantFrom < variantAt) edits.push({ from, to: baseAt, lines: variant.slice(variantFrom, variantAt) });
    from = baseAt + 1; variantFrom = variantAt + 1;
  }
  if (from < base.length || variantFrom < variant.length) edits.push({ from, to: base.length, lines: variant.slice(variantFrom) });
  return edits;
}

function mergeExternalText(baseText: string, localText: string, diskText: string): string {
  if (localText === baseText) return diskText;
  if (diskText === baseText) return localText;
  const base = baseText.split('\n'), local = localText.split('\n'), disk = diskText.split('\n');
  const localEdits = lineEdits(base, local), diskEdits = lineEdits(base, disk);
  const clusters: MergeCluster[] = [];
  const all = [...localEdits.map(edit => ({ edit, side: 'local' as const })), ...diskEdits.map(edit => ({ edit, side: 'disk' as const }))]
    .sort((a, b) => a.edit.from - b.edit.from || a.edit.to - b.edit.to);
  for (const entry of all) {
    const current = clusters.at(-1);
    if (!current || entry.edit.from > current.to) {
      clusters.push({ from: entry.edit.from, to: entry.edit.to, local: entry.side === 'local' ? [entry.edit] : [], disk: entry.side === 'disk' ? [entry.edit] : [] });
    } else {
      current.to = Math.max(current.to, entry.edit.to);
      current[entry.side].push(entry.edit);
    }
  }
  const apply = (edits: MergeEdit[], from: number, to: number): string[] => {
    const result: string[] = []; let cursor = from;
    for (const edit of edits) {
      result.push(...base.slice(cursor, edit.from), ...edit.lines); cursor = edit.to;
    }
    result.push(...base.slice(cursor, to)); return result;
  };
  const output: string[] = []; let cursor = 0;
  for (const cluster of clusters) {
    output.push(...base.slice(cursor, cluster.from));
    const local = apply(cluster.local, cluster.from, cluster.to), incoming = apply(cluster.disk, cluster.from, cluster.to);
    if (!cluster.local.length) output.push(...incoming);
    else if (!cluster.disk.length) output.push(...local);
    else if (local.join('\n') === incoming.join('\n')) output.push(...local);
    else output.push('<<<<<<< 当前编辑', ...local, '=======', ...incoming, '>>>>>>> 磁盘版本');
    cursor = cluster.to;
  }
  output.push(...base.slice(cursor));
  return output.join('\n');
}

export class EditorApplication {
  readonly documents = new Map<string, EditorDocument>();
  readonly errors: string[] = [];
  activeID = '';
  view: EditorView | null = null;
  pasteJob: PasteJob | null = null;
  closing = false;
  private notice = '';
  private noticeTimer = 0;
  private noticeGeneration = 0;
  private copyFeedbackID = 0;
  private copyFeedbackTimer = 0;
  private initialized = false;
  private renderedTabsKey = '';
  private mermaidPromise?: Promise<void>;
  private mermaidResolve?: () => void;
  private mermaidReject?: (error: Error) => void;
  private requests = new Map<string, (value: Record<string, unknown>) => void>();
  private preferences = { ...defaultApplicationPreferences };
  reading = false;
  private outlineHidden = false;
  private filesHidden = false;
  private homeVisible = true;
  private readonly documentPanels = new Map<string, { filesHidden: boolean; outlineHidden: boolean }>();
  private readonly folderPanels = new Map<string, boolean>();
  private leftToolsVisible = false;
  private rightToolsVisible = false;
  private leftToolsTimer = 0;
  private rightToolsTimer = 0;
  private centerFrame = 0;
  private pointerSelecting = false;
  private pointerSelection?: { documentID: string; selection: EditorSelection };
  private preferenceTimers = new Map<string, number>();
  private readingDocument?: EditorState['doc'];
  private readingID = '';
  private readingLocale = '';
  private readingPosition = 0;
  private wasEmpty = true;
  private recentItems: RecentItem[] = [];
  private missingRecentID = '';
  private recentNoticeTimer = 0;
  private managingRecents = false;
  private selectedRecents = new Set<string>();
  private collapsed = new Map<string, Set<number>>();
  private hintTimer = 0;
  sourceEditing = false;
  private latestOpenRequest = '';
  private openRequests = new Map<string, { replaceID?: string; pin: boolean; link?: boolean; created?: boolean }>();
  private stalePreviewIDs = new Set<string>();
  private readonly diagramViewer = new DiagramViewer(async (svg, documentID) => {
    const png = await diagramPNG(svg, async resources => {
      const result = await this.request('diagramResources', { documentID, resources });
      if (result.outcome !== 'success') throw new Error();
      return result.resources as Record<string, string>;
    });
    if (!this.diagramViewer.open || this.activeID !== documentID) return 'cancelled';
    return String((await this.request('saveDiagramPNG', { documentID, png })).outcome);
  });
  private diagramTimers = new WeakMap<HTMLElement, number>();
  private diagramPromises = new WeakMap<HTMLElement, Promise<void>>();
  private positionJump = 0;
  private resumeTimer = 0;
  private findGeneration = 0;
  private pendingMatch?: { view: EditorView; position: number; run: () => void };
  private readingMatch?: { from: number; to: number };
  private findInputComposing = false;
  private findInputCommitKey = false;
  private findInputJustCommitted = false;
  private searchRoom = 0;
  private readonly highlights = new SearchHighlights(() => byID(this.reading ? 'reader-content' : 'editor'), query => this.multilineReadingRanges(query));
  private readonly copyHighlight = new CopyHighlight();
  private diagnostics = new Map<string, number>();
  private readonly dismissedImageNotices = new Set<string>();
  private readonly imageReferences = new WeakMap<Text, string[]>();
  private imageReferenceTimer = 0;
  private blockedImageReferences?: { id: string; doc: Text; stamp: string; local: string[]; remote: string[] };
  private readonly documentTransition = new DocumentTransition(byID('main'));
  private readonly imageControls=new ImageControls({
    source:id=>this.documents.get(id)?.state.doc.toString(),
    canEdit:id=>!this.reading&&this.canCopyImage(id),
    canCopy:id=>this.canCopyImage(id),
    copy:(id,source,asset)=>{if(this.canCopyImage(id))void this.copyContent(undefined,false,source,true,asset);},
    zoom:()=>this.zoom,
    change:(id,change)=>{this.edit(id,{changes:change,annotations:isolateHistory.of('full'),userEvent:'input.imageSize'});},
    measure:()=>this.view?.requestMeasure()
  });
  private readonly imageContextSelection = new ImageContextSelection(() => this.view);
  private readonly workspaceBrowser = new WorkspaceBrowser((kind, fields) => this.post(kind, fields), (entry, generation, pin, created) => this.openWorkspaceFile(entry, generation, pin, created),
    value => { this.applyPreferences({ showAllFiles: value }); this.persistPreference('showAllFiles', value); },
    () => this.setFilesHidden(false), message => this.setNotice(message));
  private readonly git = new GitUI((kind, fields) => this.post(kind, fields),
    ({ root, changes }) => this.workspaceBrowser.setGitChanges(root, changes), () => {
      dismissContextMenu(); this.hideEditOptions();
      byID('zoom-menu').hidden = true; byID('zoom-button').setAttribute('aria-expanded', 'false');
    });

  constructor() {
    byID('editor').addEventListener('editor-toggle-source', () => this.command('toggleSource'));
    preserveContextSelection((target, x, y) => {
      const item = this.active, view = this.view;
      if (!item || item.unsupported || !view) return;
      if (target.closest('#reader') && !target.closest('.image-frame,img,.image-placeholder,button')) {
        const selected = this.readerSelection();
        return { actions: [{ label: t('复制', 'Copy'), disabled: !selected,
          run: () => { if (this.active === item && this.reading && this.readerSelection() === selected) document.execCommand('copy'); } },
          this.refreshAction(item)] };
      }
      if (this.reading || !view.contentDOM.contains(target) || target.closest('.live-table,.image-frame,.image-preview-block,button')) return;
      const state = view.state, before = state.selection.main, editable = !this.closing && !item.imageLocked && !item.copyLocked && !item.closeLocked && !item.fileLocked && !item.saves.pending && !this.composing();
      const source = item.state.doc;
      const current = () => this.active === item && item.state.doc === source && !this.reading && !this.composing() &&
        !this.closing && !item.imageLocked && !item.copyLocked && !item.closeLocked && !item.fileLocked && !item.saves.pending;
      const position = view.posAtCoords({ x, y }, false);
      const list = !item.textFile && position !== null ? orderedMarkerAt(state, position) : null;
      if (list) {
        const apply = (action: 'restart' | 'continue') => {
          if (!current()) return;
          const spec = listNumberingTransaction(item.state, position!, action); if (spec) this.edit(item.id, spec);
        };
        return { className: 'ordered-list-menu', actions: [
          { label: t('重新编号', 'Restart numbering'), disabled: !editable, run: () => apply('restart') },
          { label: t('继续编号', 'Continue numbering'), disabled: !editable || continuedStart(state, list) === null, run: () => apply('continue') }
        ] };
      }
      const paragraph = position === null ? undefined : item.textFile ? textParagraphRange(state, position) : paragraphRange(state, position);
      const selection = before.empty ? undefined : { from: before.from, to: before.to };
      return { actions: [
        { label: t('复制段落', 'Copy Paragraph'), disabled: !editable || !paragraph || paragraph.from === paragraph.to,
          run: () => { if (current() && paragraph) void this.copyContent(paragraph, false, undefined, false, undefined, 'paragraph'); } },
        { label: t('复制选中文字', 'Copy Selected Text'), disabled: !editable || !selection,
          run: () => { if (current() && selection) void this.copyContent(selection, false, undefined, false, undefined, 'selection'); } },
        { label: t('剪切', 'Cut'), disabled: !editable || !selection,
          run: () => { if (current() && selection) void this.copyContent(selection, true); } },
        { label: t('粘贴', 'Paste'), disabled: !editable, run: () => { if (current()) this.requestPaste(); } },
        this.refreshAction(item)
      ] };
    });
    byID<HTMLInputElement>('show-workspace-recents').onchange = event => { const value = (event.target as HTMLInputElement).checked; this.applyPreferences({ showWorkspaceRecents: value }); this.persistPreference('showWorkspaceRecents', value); };
    byID('show-home').onclick = () => this.showHome();
    byID('home-open-button').onclick = () => this.post('openLocal');
    byID('manage-recents').onclick = () => { this.managingRecents = !this.managingRecents; this.selectedRecents.clear(); this.renderRecent(this.recentItems); };
    byID('select-recents').onclick = () => {
      this.selectedRecents = this.selectedRecents.size === this.recentItems.length ? new Set() : new Set(this.recentItems.map(item => item.id));
      for (const box of document.querySelectorAll<HTMLInputElement>('#recent-list input[data-recent-id]')) box.checked = this.selectedRecents.has(box.dataset.recentId!);
      this.updateRecentSelectionControls();
    };
    byID('remove-recents').onclick = () => { if (this.selectedRecents.size) this.post('removeRecent', { entryIDs: [...this.selectedRecents] }); };
    byID('clear-recents').onclick = () => byID<HTMLDialogElement>('clear-recents-dialog').showModal();
    byID('cancel-clear-recents').onclick = () => byID<HTMLDialogElement>('clear-recents-dialog').close();
    byID('confirm-clear-recents').onclick = () => { byID<HTMLDialogElement>('clear-recents-dialog').close(); this.post('clearRecent'); };
    byID('hide-outline').onclick = () => this.setOutlineHidden(true);
    byID('hide-files').onclick = () => this.setFilesHidden(true);
    for (const side of ['left', 'right'] as const) {
      byID(`${side}-collapsed-tools`).onclick = event => this.collapsedToolClick(side, event);
    }
    const workspace = document.querySelector<HTMLElement>('.workspace')!;
    let lastEdge: 'left' | 'right' | undefined;
    workspace.addEventListener('pointermove', event => {
      if (event.pointerType === 'touch' || event.buttons) return;
      const { left, right } = workspace.getBoundingClientRect();
      const edge = event.clientX - left <= 10 ? 'left' : right - event.clientX <= 10 ? 'right' : undefined;
      if (edge && edge !== lastEdge) this.revealTools(edge);
      lastEdge = edge;
    });
    workspace.addEventListener('pointerleave', () => { lastEdge = undefined; });
    byID('toggle-reading').onclick = () => this.command('toggleReading');
    byID('edit-options-button').onclick = () => {
      if (byID('edit-options-control').hidden) return;
      dismissContextMenu();
      byID('edit-tools').hidden = !byID('edit-tools').hidden;
      byID('edit-options-button').setAttribute('aria-expanded', String(!byID('edit-tools').hidden));
    };
    byID<HTMLSelectElement>('toggle-source').onchange = event => {
      this.setSourceEditing((event.target as HTMLSelectElement).value === 'source', false);
      this.renderModeControls(this.active);
    };
    byID<HTMLInputElement>('toggle-focus').onchange = () => { this.command('toggleFocus'); this.renderModeControls(this.active); };
    byID<HTMLSelectElement>('focus-effect').onchange = event => {
      const focusEffect = (event.target as HTMLSelectElement).value;
      this.applyPreferences({ focusEffect }); this.persistPreference('focusEffect', this.preferences.focusEffect);
    };
    byID<HTMLInputElement>('focus-strength').oninput = event => {
      const focusStrength = Number((event.target as HTMLInputElement).value);
      this.applyPreferences({ focusStrength }); this.persistPreference('focusStrength', this.preferences.focusStrength);
    };
    document.addEventListener('pointerdown', event => {
      if (!(event.target instanceof Element && event.target.closest('#edit-options-control'))) this.hideEditOptions();
    });
    byID('locate-file').onmousedown = event => { if (event.button === 0) event.preventDefault(); };
    byID('locate-file').onclick = () => this.command('locateWorkspaceFile');
    byID('move-outline').onclick = () => { const side = this.preferences.outlineSide === 'left' ? 'right' : 'left'; this.applyPreferences({ outlineSide: side }); this.persistPreference('outlineSide', side); };
    byID('move-files').onclick = () => { const side = this.preferences.filesSide === 'left' ? 'right' : 'left'; this.applyPreferences({ filesSide: side }); this.persistPreference('filesSide', side); };
    installReadingTabs(byID('tab-strip'), byID('tabs-trigger'));
    installTabLabelMotion(byID('tabs'));
    byID('resume-position').onclick = () => this.resumePosition();
    byID('open-unsupported').onclick = () => { if (this.active?.unsupported) this.post('openUnsupported', { documentID: this.activeID }); };
    byID('zoom-button').onclick = () => { const menu = byID('zoom-menu'); menu.hidden = !menu.hidden; byID('zoom-button').setAttribute('aria-expanded', String(!menu.hidden)); };
    for (const percent of [50, 75, 90, 100, 110, 125, 150, 175, 200]) {
      const button = document.createElement('button'); button.textContent = percent + '%'; button.setAttribute('role', 'menuitem'); button.dataset.percent = String(percent);
      button.onclick = () => { this.zoomBy(percent / 100 / this.zoom); byID('zoom-menu').hidden = true; byID('zoom-button').setAttribute('aria-expanded', 'false'); }; byID('zoom-menu').append(button);
    }
    document.addEventListener('pointerdown', event => { if (!(event.target instanceof Element && event.target.closest('.zoom-control'))) { byID('zoom-menu').hidden = true; byID('zoom-button').setAttribute('aria-expanded', 'false'); } });
    installScrollIndicators();
    const resize = (side: 'left' | 'right', width: number, persist: boolean) => {
      const key = side === 'left' ? 'leftWidth' : 'rightWidth'; this.preferences[key] = Math.max(180, Math.min(360, width)); this.applyLayout();
      if (persist) this.persistPreference(key, this.preferences[key]);
    };
    for (const side of ['left', 'right'] as const) installOutlineResize(byID(side + '-resize'), (width, persist) => resize(side, width, persist), () => side);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.applyLayout());
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => this.documentTransition.cancel());
    document.addEventListener('keydown', () => this.documentTransition.cancel(), true);
    new ResizeObserver(() => this.applyLayout()).observe(byID('main'));
    byID('main').addEventListener('wheel', event => {
      this.documentTransition.cancel();
      if (event.metaKey || event.ctrlKey) { event.preventDefault(); this.zoomBy(Math.exp(-event.deltaY * .003)); }
      else { this.positionJump++; this.findGeneration++; cancelAnimationFrame(this.centerFrame); this.centerFrame = 0; for (const element of byID('main').querySelectorAll<HTMLElement>('.cm-scroller,.reader,pre,table,.diagram')) stopScroll(element); }
    }, { passive: false });
    byID('main').addEventListener('scroll-indicator-start', () => {
      this.documentTransition.cancel(); this.positionJump++; this.findGeneration++;
      cancelAnimationFrame(this.centerFrame); this.centerFrame = 0;
      for (const element of byID('main').querySelectorAll<HTMLElement>('.cm-scroller,.reader,pre,table,.diagram')) stopScroll(element);
    });
    // A rendered image is not editable text. Cancel before CodeMirror's
    // mousedown positions its caret at either edge of the replacement widget.
    byID('editor').addEventListener('mousedown', event => {
      if (!isPreviewImage(event.target) || (event.target instanceof Element && event.target.closest('.live-html-preview,.live-html-inline-widget'))) return;
      if (isContextGesture(event)) this.imageContextSelection.begin();
      event.preventDefault();
    }, true);
    byID('editor').addEventListener('pointerdown', event => {
      if (!isPreviewImage(event.target) || (event.target instanceof Element && event.target.closest('.live-html-preview,.live-html-inline-widget'))) return;
      if (isContextGesture(event)) this.imageContextSelection.begin();
      event.preventDefault();
      this.pointerSelecting = false; this.pointerSelection = undefined;
      this.documentTransition.cancel(); this.positionJump++; this.findGeneration++;
      cancelAnimationFrame(this.centerFrame); this.centerFrame = 0;
      if (this.view) stopScroll(this.view.scrollDOM);
    }, true);
    byID('editor').addEventListener('contextmenu', event => {
      if (isPreviewImage(event.target) && !(event.target instanceof Element && event.target.closest('.live-html-preview,.live-html-inline-widget'))) this.imageContextSelection.protectMenu();
    }, true);
    byID('editor').addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
          this.composing() || this.closing || !this.view || !(event.target instanceof Element) ||
          !event.target.closest('img[data-image-source],.image-placeholder[data-image-source]')) return;
      this.imageControls.select(event.target);
      if (activateImageSource(this.view, event.target)) { event.preventDefault(); event.stopPropagation(); }
    }, true);
    byID('editor').addEventListener('pointerdown', event => {
      if (event.defaultPrevented || event.button !== 0 || isContextGesture(event)) return;
      this.documentTransition.cancel(); this.findGeneration++;
      const view = this.view; if (!view) return;
      stopScroll(view.scrollDOM);
      // Scrollbar/gutter gestures do not select text and must not recenter the
      // old caret when the pointer is released.
      if (!(event.target instanceof Node) || !view.contentDOM.contains(event.target)) { this.positionJump++; return; }
      this.pointerSelecting = true; this.pointerSelection = { documentID: this.activeID, selection: view.state.selection };
    });
    byID('reader').addEventListener('pointerdown', () => { this.documentTransition.cancel(); this.positionJump++; this.findGeneration++; stopScroll(byID('reader')); });
    const showImageLink = (event: Event) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('.image-placeholder[data-image-source]') : null;
      if (!target) return;
      if (event instanceof MouseEvent && (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)) return;
      if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault(); event.stopPropagation();
      if (!this.reading && this.view && activateImageSource(this.view, target)) return;
      target.setAttribute('aria-expanded', String(target.classList.toggle('reference-visible')));
    };
    byID('main').addEventListener('click', showImageLink);
    byID('main').addEventListener('keydown', showImageLink);
    document.addEventListener('pointerup', () => {
      if (!this.pointerSelecting) return;
      this.pointerSelecting = false;
      const previous = this.pointerSelection, view = this.view; this.pointerSelection = undefined;
      if (view && previous?.documentID === this.activeID && !previous.selection.eq(view.state.selection) && !tableHasRange(view)) this.scheduleCenter();
    });
    document.addEventListener('pointercancel', () => { this.pointerSelecting = false; this.pointerSelection = undefined; });
    byID('editor').addEventListener('compositionend', () => queueMicrotask(() => this.scheduleCenter()));
    byID('editor').addEventListener('transitionend', event => { if (event.target instanceof Element && event.target.classList.contains('link-syntax')) this.scheduleCenter(); });
    document.addEventListener('click', event => {
      if (!(event.target instanceof Element) || !byID('main').contains(event.target)) return;
      if (this.active?.textFile) return;
      const link = event.target.closest<HTMLElement>('[data-link-href],a[href]');
      if (link?.tagName === 'A') event.preventDefault();
       if (event.button !== 0 || !event.metaKey) return;
      const position = !link && this.sourceEditing && this.view?.contentDOM.contains(event.target) ? this.view.posAtCoords({ x: event.clientX, y: event.clientY }) : null;
      const href = link?.dataset.linkHref ?? link?.getAttribute('href') ??
        (position !== null && this.view ? sourceLinkTarget(this.view.state, position, this.view.state.field(referenceIndex).context) : null);
      if (!this.active || !href || !safeLink(href)) return;
      event.preventDefault(); event.stopPropagation();
      if (href.startsWith('#')) void this.navigateFragment(href.slice(1));
      else if (event.isTrusted) {
        const requestID = newID(); this.latestOpenRequest = requestID; this.openRequests.clear(); this.openRequests.set(requestID, { pin: true, link: true });
        this.post('openLink', { documentID: this.activeID, href, requestID });
      }
     }, true);
    let readerLinkHover: HTMLElement | undefined;
    const updateReaderLinkCursor = (event: KeyboardEvent | PointerEvent) => {
      if (!this.reading) return;
      const target = event instanceof PointerEvent
        ? event.target instanceof Element ? event.target.closest<HTMLElement>('#reader a[href]') ?? undefined : undefined
        : readerLinkHover;
      if (event instanceof PointerEvent) readerLinkHover = target;
      document.querySelectorAll<HTMLElement>('#reader a[data-command-hover]').forEach(link => {
        if (link !== target) { link.removeAttribute('data-command-hover'); link.style.cursor = ''; }
      });
      if (target && event.metaKey) {
        target.setAttribute('data-command-hover', 'true'); target.style.cursor = 'pointer';
      }
    };
    byID('reader').addEventListener('pointermove', updateReaderLinkCursor);
    document.addEventListener('keydown', event => { if (event.metaKey) updateReaderLinkCursor(event); });
    document.addEventListener('keyup', event => { if (!event.metaKey) document.querySelectorAll<HTMLElement>('#reader a[data-command-hover]').forEach(link => { link.removeAttribute('data-command-hover'); link.style.cursor = ''; }); });
    byID('reader').addEventListener('scroll', () => this.updateReadingOutline());
    byID('reader').addEventListener('copy', event => { if (!this.active?.textFile) return; const text = this.readerSelection(); if (text) { event.preventDefault(); void this.copyContent(undefined, false, text, true); } });
    byID('tab-strip').ondblclick = event => { if (!this.reading && event.target instanceof Element && !event.target.closest('button,.tab')) this.command('new'); };
    byID('editor').addEventListener('table-paste', () => this.requestPaste());
    byID('editor').addEventListener('table-copy',event=>{const detail=(event as CustomEvent<{markdown:string;raw:boolean}>).detail;void this.copyContent(undefined,false,detail.markdown,detail.raw);});
    byID('editor').addEventListener('table-copy-request',event=>{void this.copyContent(undefined,!!(event as CustomEvent<{cut:boolean}>).detail.cut);});
    byID('dismiss-notice').onclick = () => this.setNotice('');
    byID('reload-external').onclick = () => { if (this.active) this.refreshFromDisk(this.active); };
    byID('keep-external').onclick = () => this.requestExternalResolution('overwrite');
    byID('merge-external').onclick = () => this.requestExternalResolution('merge');
    byID('dismiss-image-policy').onclick = () => { this.dismissedImageNotices.add(this.activeID); this.updateImagePolicyNotice(); };
    byID('load-local-images').onclick = event => { if (event.isTrusted) this.requestImageAccess('local'); };
    byID('load-remote-images').onclick = event => { if (event.isTrusted) this.requestImageAccess('remote'); };
    byID('load-all-images').onclick = event => { if (event.isTrusted) this.requestImageAccess('all'); };
    byID('open-image-settings').onclick = event => { if (event.isTrusted) this.post('openImageSettings'); };
    byID('dismiss-recent-notice').onclick = () => this.showRecentOpenNotice('');
    byID('remove-missing-recent').onclick = () => {
      const id = this.missingRecentID;
      this.showRecentOpenNotice('');
      if (id && this.recentItems.some(item => item.id === id)) this.post('removeRecent', { entryIDs: [id] });
    };
    byID('cancel-paste').onclick = () => this.cancelPaste();
    byID('retry-paste').onclick=()=>this.resolvePaste('retry');byID('local-paste').onclick=()=>this.resolvePaste('local');
    for (const id of ['query', 'replacement']) {
      const input = byID<HTMLInputElement>(id);
      input.addEventListener('compositionstart', () => { this.findInputComposing = true; this.findInputCommitKey = false; this.findInputJustCommitted = false; });
      input.addEventListener('compositionend', () => {
        this.findInputComposing = false;
        this.findInputJustCommitted = !this.findInputCommitKey;
        this.findInputCommitKey = false;
      });
    }
    byID<HTMLInputElement>('query').oninput = () => this.find(false, true);
    byID('find-next').onclick = () => this.find(false); byID('find-previous').onclick = () => this.find(true);
    byID('replace-one').onclick = () => this.replace(false); byID('replace-all').onclick = () => this.replace(true);
    byID('find-mode').onclick = () => this.setFindMode(byID('replace-row').hidden === true);
    byID('close-find').onclick = () => this.hideFind();
    byID('find-panel').addEventListener('keydown', event => {
      const compositionKey = event.isComposing || this.findInputComposing || event.keyCode === 229 ||
        event.key === 'Enter' && this.findInputJustCommitted;
      if (compositionKey) {
        if (event.key === 'Enter' && (event.isComposing || this.findInputComposing || event.keyCode === 229)) this.findInputCommitKey = true;
        if (event.key === 'Enter' && this.findInputJustCommitted) this.findInputJustCommitted = false;
        return;
      }
      if (this.findInputJustCommitted) this.findInputJustCommitted = false;
      if (event.key === 'Escape') { event.preventDefault(); this.hideFind(); }
      else if (event.key === 'Enter' && (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault(); if (event.target.id === 'replacement') this.replace(false); else this.find(event.shiftKey);
      }
    });
    document.addEventListener('keydown', event => {
      const action = physicalFormatShortcut(event);
      if (action && event.target instanceof Element && event.target.closest('#editor') && !this.composing() && this.command(action)) {
        event.preventDefault(); event.stopPropagation();
      }
    }, true);
    document.addEventListener('keydown', event => {
      if (event.defaultPrevented || event.isComposing || this.composing()) return;
      if (document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape' && !byID('edit-tools').hidden) {
        this.hideEditOptions(); byID('edit-options-button').focus({ preventScroll: true }); event.preventDefault(); return;
      }
      if (event.key === 'Escape' && !byID('find-panel').hidden) { event.preventDefault(); this.hideFind(); return; }
      if (event.key === 'Escape' && !byID('zoom-menu').hidden) { byID('zoom-menu').hidden = true; byID('zoom-button').setAttribute('aria-expanded', 'false'); event.preventDefault(); return; }
      if (this.reading && !document.querySelector('dialog[open]') && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        if (event.key === 'Escape') { event.preventDefault(); this.command('toggleReading'); return; }
        if (scrollReading(byID('reader'), event.key)) { this.positionJump++; this.findGeneration++; event.preventDefault(); return; }
      }
      if (event.ctrlKey && !event.metaKey && event.key === 'Tab') { event.preventDefault(); this.switchTab(event.shiftKey ? -1 : 1); }
    });
    window.addEventListener('error', event => { this.errors.push(String(event.message)); this.diagnostic('globalError'); });
    window.addEventListener('unhandledrejection', event => { this.errors.push(String(event.reason)); this.diagnostic('unhandledRejection'); });
    window.addEventListener('markfine-offline-blocked', () => this.diagnostic('blockedNetwork'));
    renderEmptyState();
  }
  private requestExternalResolution(action: 'overwrite' | 'merge'): void {
    const item = this.active; if (!item?.externalStatus) return;
    const dialog = byID<HTMLDialogElement>('external-resolution-dialog');
    const title = byID('external-resolution-title'), text = byID('external-resolution-text');
    const confirm = byID<HTMLButtonElement>('confirm-external-resolution');
    title.textContent = action === 'merge' ? t('合并两个版本？', 'Merge both versions?') : t('覆盖磁盘版本？', 'Overwrite the disk version?');
    text.textContent = action === 'merge'
      ? t('不重叠的修改会自动合并；重叠部分会保留双方并插入冲突标记。', 'Non-overlapping edits will be merged. Overlapping edits will keep both sides with conflict markers.')
      : t('将用当前编辑覆盖磁盘上的新版本，不合并两边内容。', 'Your current edits will overwrite the newer disk version without merging.');
    confirm.textContent = action === 'merge' ? t('合并并继续', 'Merge and Continue') : t('采用当前编辑', 'Use Current Edits');
    const finish = (accept: boolean) => {
      dialog.close(); dialog.onclick = null; dialog.oncancel = null;
      if (accept && this.active === item) this.post('externalResolution', { documentID: item.id, requestID: newID(), action });
    };
    dialog.onclick = event => {
      if (event.target === confirm) finish(true);
      else if ((event.target as Element).id === 'cancel-external-resolution') finish(false);
    };
    dialog.oncancel = event => { event.preventDefault(); finish(false); };
    dialog.showModal(); confirm.focus({ preventScroll: true });
  }
  post(kind: string, fields: Record<string, unknown> = {}): void {
    const { protocolVersion, sessionID, capability } = context;
    transport({ ...fields, protocolVersion, sessionID, capability, kind });
  }
  private diagnostic(event: string): void {
    const now = Date.now(); if (now - (this.diagnostics.get(event) ?? 0) < 5000) return;
    this.diagnostics.set(event, now); this.post('diagnostic', { event });
  }
  get active(): EditorDocument | undefined { return this.documents.get(this.activeID); }
  private rememberPanelState(): void {
    if (this.activeID) this.documentPanels.set(this.activeID, { filesHidden: this.filesHidden, outlineHidden: this.outlineHidden });
    else if (!this.homeVisible && this.workspaceBrowser.viewID) this.folderPanels.set(this.workspaceBrowser.viewID, this.filesHidden);
  }
  private restoreDocumentPanelState(id: string): void {
    const saved = this.documentPanels.get(id);
    this.filesHidden = saved?.filesHidden ?? false; this.outlineHidden = saved?.outlineHidden ?? false;
  }
  private restoreFolderPanelState(): void {
    this.filesHidden = this.folderPanels.get(this.workspaceBrowser.viewID) ?? false;
    this.outlineHidden = false;
  }
  private resetToolReveals(): void {
    clearTimeout(this.leftToolsTimer); clearTimeout(this.rightToolsTimer);
    this.leftToolsVisible = this.rightToolsVisible = false;
  }
  private revealTools(side: 'left' | 'right'): void {
    if (byID(`${side}-collapsed-tools`).hidden) return;
    if (side === 'left') {
      this.leftToolsVisible = true; clearTimeout(this.leftToolsTimer);
      this.leftToolsTimer = window.setTimeout(() => { this.leftToolsVisible = false; this.renderCollapsedTools(); }, 2_000);
    } else {
      this.rightToolsVisible = true; clearTimeout(this.rightToolsTimer);
      this.rightToolsTimer = window.setTimeout(() => { this.rightToolsVisible = false; this.renderCollapsedTools(); }, 2_000);
    }
    this.renderCollapsedTools();
  }
  private renderCollapsedTools(): void {
    const workspace = document.querySelector<HTMLElement>('.workspace')!;
    const render = (side: 'left' | 'right', element: HTMLElement) => {
      const items: { label: string; action: string; panel: 'files' | 'outline'; path: string }[] = [];
      if (!byID('files-panel').hidden && this.filesHidden && this.preferences.filesSide === side) items.push({ label: t('文件', 'Files'), action: t('展开文件树', 'Expand file tree'), panel: 'files', path: 'M2 5h6l2 2h8v10H2zM2 7V3h6l2 2h6v2' });
      if (!byID('outline-panel').hidden && this.outlineHidden && this.preferences.outlineSide === side) items.push({ label: t('目录', 'Outline'), action: t('展开文档目录', 'Expand document outline'), panel: 'outline', path: 'M3 4h14M3 8h14M3 12h10M3 16h8' });
      const pinned = this.preferences[side === 'left' ? 'leftToolsPinned' : 'rightToolsPinned'];
      element.hidden = items.length === 0;
      workspace.classList.toggle(`${side}-tools-pinned`, !element.hidden && pinned);
      element.classList.toggle('visible', !element.hidden && (pinned || (side === 'left' ? this.leftToolsVisible : this.rightToolsVisible)));
      const key = `${this.preferences.locale}:${items.map(item => item.panel).join(',')}`;
      if (element.dataset.items === key) {
        const pin = element.querySelector<HTMLButtonElement>('.pin-tool');
        if (pin) this.labelPin(pin, pinned);
        return;
      }
      element.dataset.items = key; element.replaceChildren();
      for (const item of items) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'collapsed-tool'; button.dataset.panel = item.panel;
        button.setAttribute('aria-label', item.action); button.title = item.action;
        button.setAttribute('aria-controls', `${item.panel}-panel`); button.setAttribute('aria-expanded', 'false');
        button.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${item.path}"/></svg>`;
        const label = document.createElement('span'); label.textContent = item.label; button.append(label);
        element.append(button);
      }
      if (items.length) {
        const pin = document.createElement('button'); pin.type = 'button'; pin.className = 'pin-tool'; pin.dataset.pinSide = side;
        this.labelPin(pin, pinned);
        pin.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 3 8 0-1 5 3 3-4 1-2 6-2-6-4-1 3-3z"/></svg>'; element.append(pin);
      }
    };
    render('left', byID('left-collapsed-tools')); render('right', byID('right-collapsed-tools'));
  }
  private labelPin(pin: HTMLButtonElement, pinned: boolean): void {
    pin.title = pinned ? t('取消固定工具栏', 'Unpin sidebar tools') : t('固定工具栏', 'Pin sidebar tools');
    pin.setAttribute('aria-label', pin.title); pin.setAttribute('aria-pressed', String(pinned));
  }
  private collapsedToolClick(side: 'left' | 'right', event: Event): void {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-panel],[data-pin-side]') : null;
    if (!target) return;
    if (target.dataset.pinSide) {
      const key = target.dataset.pinSide === 'left' ? 'leftToolsPinned' : 'rightToolsPinned';
      const value = !this.preferences[key];
      this.preferences[key] = value;
      this.persistPreference(key, value);
      this.revealTools(side);
      if (event instanceof MouseEvent && event.detail > 0) target.blur();
      this.applyLayout();
      return;
    }
    if (target.dataset.panel === 'files') { this.setFilesHidden(false); byID('hide-files').focus({ preventScroll: true }); }
    else if (target.dataset.panel === 'outline') { this.setOutlineHidden(false); byID('hide-outline').focus({ preventScroll: true }); }
  }
  composing(): boolean { return !!this.view && (this.view.composing || this.view.state.field(composition) || tableComposing(this.view)); }
  setNotice(text: string, autoDismiss = false): void {
    clearTimeout(this.noticeTimer); const generation = ++this.noticeGeneration;
    this.notice = text; this.renderChrome();
    if (text && autoDismiss) this.noticeTimer = window.setTimeout(() => {
      if (generation === this.noticeGeneration) this.setNotice('');
    }, 5_000);
  }
  private requestImageAccess(scope: 'local' | 'remote' | 'all'): void {
    const document = this.active;
    if (!document || document.unsupported || document.textFile || this.composing()) return;
    const references = this.blockedImages(document, true);
    const sources = scope === 'local' ? references.local : scope === 'remote' ? references.remote : [...references.local, ...references.remote];
    const enc = new TextEncoder();
    let bytes = 0;
    const batch = sources.slice(0, 2048).filter(source => { bytes += enc.encode(source).length; return bytes <= 1_048_576; });
    if (batch.length) this.post('loadImages', { documentID: document.id, scope, sources: batch });
  }
  private scheduleImageReferences(): void {
    clearTimeout(this.imageReferenceTimer);
    const item = this.active;
    if (!item || item.unsupported || item.textFile) return;
    if (this.imageReferences.has(item.state.doc)) { this.updateImagePolicyNotice(); return; }
    this.imageReferenceTimer = window.setTimeout(() => {
      if (this.active !== item) return;
      this.blockedImages(item, true); this.updateImagePolicyNotice();
    }, 240);
  }
  private blockedImages(item: EditorDocument, index = false): { local: string[]; remote: string[] } {
    const doc = item.state.doc, stamp = imageRenderStamp(item.id);
    let sources = this.imageReferences.get(doc);
    if (!sources && index) {
      const content = doc.toString();
      sources = content.includes('![') || /<img[\s/>]/i.test(content) ? imageSources(content) : [];
      this.imageReferences.set(doc, sources);
    }
    const cached = this.blockedImageReferences;
    if (sources && cached?.id === item.id && cached.doc === doc && cached.stamp === stamp) return cached;
    const local: string[] = [], remote: string[] = [];
    for (const source of sources ?? []) {
      const result = interactiveImage(item.id, source);
      if (result.url) continue;
      if (result.reason === 'local-policy') local.push(source);
      else if (result.reason === 'remote-policy') remote.push(source);
    }
    if (sources) this.blockedImageReferences = { id: item.id, doc, stamp, local, remote };
    return { local, remote };
  }
  private updateImagePolicyNotice(): void {
    const panel = byID('image-policy-notice'), item = this.active;
    if (!item || item.unsupported || item.textFile || (this.sourceEditing && !this.reading) || this.dismissedImageNotices.has(item.id)) { panel.hidden = true; return; }
    const blocked = this.blockedImages(item);
    const local = blocked.local.length > 0, remote = blocked.remote.length > 0;
    if (!local && !remote) { panel.hidden = true; return; }
    panel.hidden = false;
    byID('image-policy-text').textContent = local && remote
      ? t('部分本地图片超出读取范围；为保护隐私，远程图片默认不加载。', 'Some local images are outside the allowed folders. Remote images are blocked by default for privacy.')
      : local ? t('为保护本机文件，未加载当前读取范围外的图片。', 'Images outside the allowed folders are blocked to protect your local files.')
      : t('为保护隐私，未请求此文档中的远程图片。', 'Remote images in this document have not been requested, to protect your privacy.');
    byID<HTMLButtonElement>('load-local-images').hidden = !local;
    byID<HTMLButtonElement>('load-remote-images').hidden = !remote;
    byID<HTMLButtonElement>('load-all-images').hidden = !(local && remote);
  }
  private refreshDocumentImages(id: string): void {
    this.edit(id, { effects: preferencesEffect.of(this.preferences) });
    if (this.activeID !== id) return;
    if (this.reading) {
      const reader = byID('reader'), scroll = reader.scrollTop;
      this.readingDocument = undefined; this.renderReading(); reader.scrollTop = scroll;
    }
    this.updateImagePolicyNotice();
  }
  private copyFeedback(text: string, id: number, duration = 0): void {
    if (id !== this.copyFeedbackID) return;
    clearTimeout(this.copyFeedbackTimer); const element = byID('copy-feedback'); element.textContent = text; element.hidden = !text;
    if (duration) this.copyFeedbackTimer = window.setTimeout(() => { if (id === this.copyFeedbackID) { element.hidden = true; element.textContent = ''; } }, duration);
  }
  private readerSelection(): string {
    const selection = getSelection();
    if (!selection?.rangeCount || !selection.anchorNode || !selection.focusNode ||
        !byID('reader').contains(selection.anchorNode) || !byID('reader').contains(selection.focusNode)) return '';
    return this.active?.textFile ? selectedRawText(this.active.state.doc, byID('reader-content'), selection.getRangeAt(0)) ?? '' : selection.toString();
  }

  private viewportSnapshot(): ReturnType<typeof EditorView.scrollIntoView> {
    const view = this.view!, port = view.scrollDOM.getBoundingClientRect(), column = view.contentDOM.getBoundingClientRect();
    const point = { x: Math.max(port.left + 16, Math.min(port.right - 16, column.left + 16)), y: port.top + 6 };
    const doc = view.contentDOM.ownerDocument as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
    // Capture the actual displayed text before a pending height-map measure can move it.
    // posAtDOM does not flush layout; posAtCoords does, so it is only the control/widget fallback.
    const hit = doc.caretRangeFromPoint?.(point.x, point.y);
    if (hit && view.contentDOM.contains(hit.startContainer) && !hit.startContainer.parentElement?.closest('.markdown-block,.live-table')) {
      try {
        const position = view.posAtDOM(hit.startContainer, hit.startOffset), probe = hit.cloneRange();
        if (hit.startContainer.nodeType === Node.TEXT_NODE && hit.startOffset < hit.startContainer.textContent!.length) probe.setEnd(hit.startContainer, hit.startOffset + 1);
        const caret = [...probe.getClientRects()].find(rect => rect.height > 0);
        if (caret && Math.abs(caret.top - port.top) <= view.scrollDOM.clientHeight) return EditorView.scrollIntoView(position, { y: 'start', yMargin: caret.top - port.top, x: 'nearest' });
      } catch { /* Generated widgets may have no direct parent-view text coordinate. */ }
    }
    const position = view.posAtCoords(point, false);
    const caret = position === null ? null : view.coordsAtPos(position);
    if (position === null || !caret || Math.abs(caret.top - port.top) > view.scrollDOM.clientHeight) return view.scrollSnapshot();
    // A real visible text coordinate remains stable across re-created height maps and wrapped
    // lines. Let CodeMirror restore that coordinate; do not infer it from an estimated line top.
    return EditorView.scrollIntoView(position, { y: 'start', yMargin: caret.top - port.top, x: 'nearest' });
  }

  private load(message: Record<string, unknown>): void {
    const id = String(message.documentID);
    const openRequest = String(message.openRequestID ?? '');
    const stale = !!openRequest && openRequest !== this.latestOpenRequest;
    if (this.documents.has(id)) {
      if (!stale) { this.stalePreviewIDs.delete(id); this.activateOpenedDocument(id, message.fragment, openRequest); this.finishWorkspaceOpen(openRequest, id); }
      return;
    }
    configureImagePolicy(id, message.imagePolicy);
    const locks = new Compartment(), numbers = new Compartment(), sourceStyles = new Compartment(), historySlot = new Compartment();
    const source = String(message.markdown), separator = source.includes('\r\n') ? '\r\n' : source.includes('\r') ? '\r' : '\n';
    const textFile = message.textFile === true, language = typeof message.language === 'string' ? message.language : '';
    const state = EditorState.create({ doc: source, extensions: [
      historySlot.of(history()), preserveLineEndings(source), EditorView.lineWrapping, pairedPunctuation(),
      contextSelectionFilter,
      textFile ? textPresentation(language) : [editorMarkdown(), markdownInput(state => state.field(composition, false) === true), orderedListEditing(state => state.field(composition, false) === true), slashMenu(), blockPreview(id, element => this.hydrate(element, id)), documentOutline],
      EditorView.scrollHandler.of((view, range, options) => {
        const pending = this.pendingMatch;
        if (options.y !== 'center' || pending?.view !== view || pending.position !== range.head) return false;
        this.pendingMatch = undefined;
        // Let CodeMirror finish measuring the requested source range before our smooth scroll.
        // The new request replaces any pending tab snapshot; no old restoration can run after it.
        queueMicrotask(pending.run); return true;
      }),
      locks.of(EditorState.readOnly.of(this.reading || message.unsupported === true)), numbers.of([]),
      sourceStyles.of(this.sourceEditing && !textFile ? markdownSourceHighlighting : []),
      keymap.of([
        { key: 'Tab', run: view => !this.sourceEditing && (sourceTableTab(view) || tableOwnsSelection(view) && focusTableSelection(view)) || markdownTab(view) },
        { key: 'Shift-Tab', run: view => !this.sourceEditing && (sourceTableTab(view, true) || tableOwnsSelection(view) && focusTableSelection(view)) || markdownTab(view, true) },
        { key: 'Mod-s', run: () => { this.saveActive(); return true; } },
        {key:'Mod-c',run:()=>this.command('copy')},{key:'Mod-x',run:()=>this.command('cut')},
        // Consume this before CodeMirror's default Mod-/ comment command. The app owns
        // source/live presentation; a mode shortcut must never rewrite the Markdown.
        { key: 'Mod-/', run: () => { this.command('toggleSource'); return true; } },
        ...(['left', 'right', 'up', 'down'] as const).map(direction => ({ key: 'Arrow' + direction[0].toUpperCase() + direction.slice(1), run: (view: EditorView) =>
          !this.sourceEditing && ((direction === 'up' || direction === 'down') && navigateImageVertically(view, direction === 'down') || navigateTable(view, direction)) })),
        ...Object.entries({ 'Mod-b': 'bold', 'Mod-i': 'italic', 'Mod-k': 'link', 'Mod-Alt-k': 'inlineCode', 'Mod-Alt-c': 'codeBlock',
          'Mod-Alt-q': 'quote', 'Mod-Alt-o': 'ordered', 'Mod-Alt-u': 'unordered', 'Mod-Alt-x': 'task', 'Mod-Alt-t': 'table',
          'Ctrl-Shift-`': 'strike', 'Ctrl-Mod-i': 'image', 'Mod-]': 'indent', 'Mod-[': 'outdent',
          'Mod-Shift-k': 'deleteLine', 'Mod-Alt-Shift-k': 'deleteParagraph',
          'Mod-0': 'heading0', 'Mod-1': 'heading1', 'Mod-2': 'heading2', 'Mod-3': 'heading3', 'Mod-4': 'heading4', 'Mod-5': 'heading5', 'Mod-6': 'heading6'
        }).map(([key, action]) => ({ key, run: () => this.command(action) })),
        ...historyKeymap, ...defaultKeymap
      ]),
      EditorView.contentAttributes.of(() => ({ 'aria-label': textFile ? t('纯文本正文', 'Plain text document') : t('Markdown 正文', 'Markdown document'), spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off' })),
      EditorView.exceptionSink.of(error => { this.errors.push(String(error)); this.diagnostic('editorException'); this.setNotice(t('编辑器发生异常，请保留当前内容：', 'Editor error. Keep your current content: ') + String(error)); }),
      EditorView.domEventHandlers({ contextmenu: (event, view) => !this.sourceEditing && !this.composing() && sourceTableContextMenu(view, event), copy:(event)=>{if(!this.reading&&!this.composing()){event.preventDefault();void this.copyContent();return true;}return false;},cut:(event)=>{if(!this.reading&&!this.composing()){event.preventDefault();void this.copyContent(undefined,true);return true;}return false;},paste: (event, view) => {
        if (view.composing || view.state.field(composition)) return false;
        event.preventDefault(); this.requestPaste(); return true;
      } }),
      EditorView.updateListener.of(update => {
        const item = this.documents.get(id); if (!item) return;
        const reloading = update.transactions.some(transaction => transaction.annotation(externalReload));
        item.state = update.state;
        if (update.docChanged || update.selectionSet) this.copyHighlight.clear();
        if (update.docChanged && this.collapsed.has(id)) this.collapsed.set(id, new Set([...this.collapsed.get(id)!].map(from => update.changes.mapPos(from))));
        if (update.docChanged) {
          this.findGeneration++; if (this.view) stopScroll(this.view.scrollDOM);
          if (!byID('find-panel').hidden) this.highlights.set(byID<HTMLInputElement>('query').value);
          if (!reloading) {
            if (!item.unsupported) item.preview = false;
            item.saves.edited(update.state.doc, update.state.field(lineEndings).key);
          }
          this.updateCount();
          if (id === this.activeID) this.scheduleImageReferences();
        }
        // A focus-only blur must not replace a TOC button between mousedown and click.
        if (update.docChanged || update.selectionSet) this.renderOutline();
        if (update.docChanged || update.selectionSet || update.focusChanged) this.scheduleHint();
        if (update.docChanged && this.reading) this.renderReading();
        if (!reloading && (update.docChanged || update.selectionSet && !update.startState.selection.eq(update.state.selection) &&
            !update.transactions.some(tr => tr.isUserEvent('select.imageSource')))) this.scheduleCenter();
      })
    ] });
    const saves = new SaveMachine(context, id, state.doc, transport);
    saves.encoding = typeof message.encoding === 'string' ? message.encoding : 'UTF-8';
    saves.lineSeparator = separator;
    const item: EditorDocument = { id, title: String(message.title), path: String(message.path), state, saves, locks,
      imageLocked: false, closeLocked: false,copyLocked:false, numbers, sourceStyles, preview: message.preview === true, unsupported: message.unsupported === true, unsubscribe: () => {}, resume: message.resume as EditorDocument['resume'],
      textFile, language, encoding: typeof message.encoding === 'string' ? message.encoding : 'UTF-8', historySlot };
    saves.serialize = text => serializeText(text, item.state.field(lineEndings));
    saves.initializeLineEndings(state.field(lineEndings).key);
    this.documents.set(id, item); item.unsubscribe = saves.subscribe(() => this.renderChrome());
    if (stale) {
      // A cancelled explicit link open may already have registered its document.
      // Keep a fixed tab visible in the background; never strand a hidden one.
      if (item.preview) this.stalePreviewIDs.add(id); else this.renderChrome();
      return;
    }
    if (!this.composing()) this.activateOpenedDocument(id, message.fragment, openRequest); else this.renderChrome();
    this.finishWorkspaceOpen(openRequest, id);
  }

  private activateOpenedDocument(id: string, fragment: unknown, request: string): void {
    const changed = !!this.active && this.activeID !== id;
    const linked = typeof fragment === 'string' || this.openRequests.get(request)?.link === true;
    if (!this.activate(id, true)) return;
    const reveal = changed && linked ? this.documentTransition.begin() : () => {};
    if (typeof fragment === 'string') void this.navigateFragment(fragment, changed, reveal);
    else reveal();
  }

  activate(id: string, fromOpen = false): boolean {
    if (this.composing()) { this.setNotice(t('请先完成当前中文组词', 'Finish the current input composition first')); return false; }
    const next = this.documents.get(id); if (!next) return false;
    if (next.closeLocked) return false;
    this.documentTransition.cancel();
    if (id === this.activeID) return true;
    this.hideEditOptions(); dismissContextMenu();
    if (!fromOpen && this.openRequests.get(this.latestOpenRequest)?.link) {
      this.latestOpenRequest = ''; this.openRequests.clear();
    }
    this.imageControls.select();
    this.resetToolReveals();
    this.copyHighlight.clear();
    this.copyFeedback('', this.copyFeedbackID); this.copyFeedbackID++;
    this.rememberPosition(); this.resetSearchRoom(); this.dismissResume(); this.findGeneration++; this.positionJump++; this.pendingMatch = undefined;
    if (next.unsupported && this.reading) this.setReading(false);
    const previous = this.active;
    if (previous && this.view) {
      const scroll = !this.reading ? this.viewportSnapshot() : undefined;
      previous.state = this.view.state;
      if (this.reading) previous.readerScroll = byID('reader').scrollTop;
      else { previous.scroll = scroll; previous.scrollLeft = this.view.scrollDOM.scrollLeft; }
    }
    this.git.closeMenu(); this.activeID = id; this.homeVisible = false; this.restoreDocumentPanelState(id);
    this.readingMatch = undefined;
    if (this.view) this.view.setState(next.state);
    else this.view = new EditorView({ state: next.state, parent: byID('editor') });
    this.view.scrollDOM.scrollLeft = next.scrollLeft ?? 0;
    this.view.dispatch({ effects: [preferencesEffect.of(this.preferences), sourceModeEffect.of(this.sourceEditing), next.scroll ?? EditorView.scrollIntoView(next.state.selection.main.head, { y: 'nearest' })] });
    if (!next.scroll && this.view.state.selection.main.head === 0) {
      // A reused EditorView keeps its DOM scroller across setState. A newly opened document
      // must not inherit another tab's offset, including a later layout/height correction.
      const initialDoc = this.view.state.doc, jump = this.positionJump, find = this.findGeneration;
      this.view.scrollDOM.scrollTop = 0; this.view.scrollDOM.scrollLeft = 0;
      this.view.requestMeasure({ key: next, read: () => null, write: (_, view) => {
        if (this.activeID === id && !this.reading && view.state.doc === initialDoc && view.state.selection.main.head === 0 &&
            this.positionJump === jump && this.findGeneration === find && !this.pointerSelecting && !this.composing()) view.scrollDOM.scrollTop = 0;
      } });
    }
    if (this.reading) { this.pin(next); this.renderReading(); byID('reader').scrollTop = next.readerScroll ?? 0; }
    this.setNotice(''); this.applyLayout(); this.post('activeDocument', { documentID: id });
    if (this.reading) byID('reader').focus({ preventScroll: true });
    else if (next.unsupported) byID('unsupported').focus();
    else this.view.focus();
    this.scheduleImageReferences();
    // Finish the tab's pending built-in scroll snapshot before subsequent wheel/find actions.
    // A public geometry read flushes CodeMirror's scheduled measure without changing selection.
    if (!this.reading && !next.unsupported) { this.view.coordsAtPos(this.view.state.selection.main.head); this.view.scrollDOM.scrollLeft = next.scrollLeft ?? 0; }
    if (!byID('find-panel').hidden) this.highlights.set(byID<HTMLInputElement>('query').value);
    this.offerResume(next);
    return true;
  }
  private showHome(): void {
    if (this.composing() || this.closing || document.querySelector('dialog[open]')) return;
    this.leaveDocument(true);
    this.post('home'); this.applyLayout(); this.renderChrome(); byID('show-home').focus({ preventScroll: true });
  }
  private leaveDocument(home: boolean): void {
    this.git.closeMenu();
    this.hideEditOptions(); dismissContextMenu();
    if (this.reading) this.setReading(false);
    const item = this.active;
    if (item && this.view) {
      this.rememberPosition(); item.state = this.view.state;
      item.scroll = this.viewportSnapshot(); item.scrollLeft = this.view.scrollDOM.scrollLeft;
      stopScroll(this.view.scrollDOM);
    }
    this.hideFind(); this.documentTransition.cancel(); this.copyHighlight.clear(); this.dismissResume();
    this.positionJump++; this.findGeneration++; cancelAnimationFrame(this.centerFrame); this.centerFrame = 0;
    this.latestOpenRequest = ''; this.openRequests.clear(); this.activeID = ''; this.homeVisible = home; this.resetToolReveals();
  }
  private switchTab(direction: number): void {
    const ids = [...this.documents.keys()]; if (!ids.length) return;
    this.activate(ids[(ids.indexOf(this.activeID) + direction + ids.length) % ids.length]);
  }
  edit(id: string, spec: TransactionSpec): boolean {
    const item = this.documents.get(id); if (!item) return false;
    if ((item.unsupported || item.fileLocked) && spec.changes) return false;
    if (this.activeID === id && this.view) this.view.dispatch(spec);
    else { const transaction = item.state.update(spec); item.state = transaction.state; if (transaction.docChanged) { item.scroll = item.scroll?.map(transaction.changes); item.preview = false; item.saves.edited(item.state.doc, item.state.field(lineEndings).key); } }
    return true;
  }
  private lock(item: EditorDocument): void {
    this.edit(item.id, { effects: item.locks.reconfigure(EditorState.readOnly.of(this.reading || item.unsupported || item.imageLocked || item.closeLocked || item.copyLocked || !!item.fileLocked)) });
  }
  private canRefresh(item: EditorDocument): boolean {
    return !!item.path && !item.unsupported && !item.saves.pending && !item.imageLocked && !item.copyLocked && !item.closeLocked && !item.fileLocked && !this.closing && !this.composing();
  }
  private refreshAction(item: EditorDocument) {
    return { label: t('从磁盘刷新文档', 'Refresh Document from Disk'), disabled: !this.canRefresh(item), separatorBefore: true,
      run: () => { if (this.active === item) this.refreshFromDisk(item); } };
  }
  private refreshFromDisk(item: EditorDocument): void {
    if (!this.canRefresh(item) || this.active !== item) return;
    const revision = item.saves.revision;
    const send = (discard: boolean) => {
      if (this.active === item && this.canRefresh(item) && item.saves.revision === revision)
        this.post('refreshDocument', { documentID: item.id, requestID: newID(), revision, discard });
    };
    if (!item.saves.dirty) { send(false); return; }
    const dialog = byID<HTMLDialogElement>('reload-dialog');
    const finish = (discard: boolean) => { dialog.onclick = null; dialog.oncancel = null; dialog.close(); if (discard) send(true); };
    dialog.onclick = event => { if ((event.target as Element).id === 'confirm-reload') finish(true); else if ((event.target as Element).id === 'cancel-reload') finish(false); };
    dialog.oncancel = event => { event.preventDefault(); finish(false); };
    dialog.showModal();
  }
  private reloadDocument(message: Record<string, unknown>): boolean {
    const item = this.documents.get(String(message.documentID)), manual = message.manual === true;
    if (!item || !this.canRefresh(item) || item.path !== message.path || item.saves.revision !== message.revision ||
        typeof message.markdown !== 'string' || typeof message.encoding !== 'string' || typeof message.baselineID !== 'string' ||
        item.saves.dirty && (!manual || message.discard !== true) || item.keepExternal && !manual) return false;
    const source = message.markdown, normalized = source.replace(/\r\n?/g, '\n'), endings = sourceLineEndings(source);
    const current = item.state.doc.toString();
    const changed = normalized !== current || endings.key !== item.state.field(lineEndings).key || item.encoding !== message.encoding;
    if (changed || item.saves.dirty) {
      const active = this.active === item && this.view, focused = active && this.view!.dom.contains(document.activeElement);
      const previousScroll = active && !this.reading ? this.viewportSnapshot() : item.scroll;
      const reader = active && this.reading ? byID('reader') : undefined;
      const readerBlock = reader && this.matchBlock(this.readingPosition);
      const readerOffset = readerBlock?.getBoundingClientRect().top;
      let prefix = 0, suffix = 0;
      while (prefix < Math.min(current.length, normalized.length) && current[prefix] === normalized[prefix]) prefix++;
      while (suffix < Math.min(current.length, normalized.length) - prefix && current[current.length - suffix - 1] === normalized[normalized.length - suffix - 1]) suffix++;
      const changes = item.state.changes({ from: prefix, to: current.length - suffix, insert: normalized.slice(prefix, normalized.length - suffix) });
      const scroll = previousScroll?.map(changes);
      if (reader) this.readingPosition = changes.mapPos(this.readingPosition);
      const replace: TransactionSpec = { changes, selection: item.state.selection.map(changes),
        effects: [replaceLineEndings(source), item.historySlot.reconfigure([]), ...(active && !this.reading && scroll ? [scroll] : [])],
        annotations: [Transaction.addToHistory.of(false), externalReload.of(true)], filter: false };
      const clearHistory: TransactionSpec = { effects: item.historySlot.reconfigure(history()), annotations: externalReload.of(true), filter: false };
      if (active) {
        cancelAnimationFrame(this.centerFrame); this.centerFrame = 0; this.pendingMatch = undefined;
        this.view!.dispatch(replace); this.view!.dispatch(clearHistory);
        if (focused && !this.reading && !focusTableSelection(this.view!)) this.view!.focus();
      } else {
        item.state = item.state.update(replace).state.update(clearHistory).state;
        item.scroll = scroll;
      }
      if (reader && readerOffset !== undefined) {
        const next = this.matchBlock(this.readingPosition);
        if (next) reader.scrollTop += next.getBoundingClientRect().top - readerOffset;
      }
    }
    item.encoding = message.encoding; item.externalStatus = undefined; item.keepExternal = false;
    if (changed || item.saves.dirty) item.saves.reloaded(item.state.doc, item.state.field(lineEndings).key, item.encoding, endings.preferred);
    if (this.active === item && manual) this.setNotice(t('已从磁盘刷新文档', 'Document refreshed from disk'), true);
    this.renderChrome();
    return true;
  }
  saveActive(): boolean {
    const item = this.active;
    if (!item || item.unsupported || this.composing() || item.imageLocked || item.closeLocked ||item.copyLocked || item.fileLocked) return false;
    this.setNotice(''); item.saves.requestSave(); return true;
  }
  command(action: string): boolean {
    if (this.composing()) return false;
    // A modal confirmation/help/diagram must not leave menu commands operating on the document behind it.
    if (document.querySelector('dialog[open]') && action !== 'close') return false;
    if (action === 'toggleSource') return this.setSourceEditing(!this.sourceEditing);
    if (action === 'toggleReading') {
      if (this.closing) return false;
      this.setReading(!this.reading); return true;
    }
    if (action === 'toggleLineNumbers') { this.applyPreferences({ lineNumbers: !this.preferences.lineNumbers }); this.persistPreference('lineNumbers', this.preferences.lineNumbers); return true; }
    if (action === 'toggleFocus') {
      if (this.reading || this.closing || !this.active || this.active.textFile || this.active.unsupported) return false;
      this.applyPreferences({ focusMode: !this.preferences.focusMode });
      this.persistPreference('focusMode', this.preferences.focusMode);
      return true;
    }
    if (action === 'help') { showHelp(byID<HTMLDialogElement>('help-dialog')); return true; }
    if (action === 'userGuide') { showHelp(byID<HTMLDialogElement>('help-dialog'), true); return true; }
    if (action === 'imageLoadingHelp') { showHelp(byID<HTMLDialogElement>('help-dialog'), true, 'Image loading'); return true; }
    if (action === 'zoomIn' || action === 'zoomOut' || action === 'zoomReset') { this.zoomBy(action === 'zoomReset' ? 1 / this.zoom : action === 'zoomIn' ? 1.1 : 1 / 1.1); return true; }
    if (action === 'toggleOutline') { this.toggleOutline(); return true; }
    if (action === 'toggleFiles') { this.toggleFiles(); return true; }
    if (action === 'locateWorkspaceFile') return !this.reading && !this.closing && this.workspaceBrowser.revealActiveFile();
    if (action === 'new' || action === 'open') {
      if (this.closing) return false; this.post(action); return true;
    }
    if (action === 'save') return this.saveActive();
    if (action === 'export' || action === 'print') { if (!this.active || this.active.unsupported || this.closing || this.active.imageLocked) return false; this.post('exportDocument', { documentID: this.activeID, printing: action === 'print', mode: this.reading ? 'read' : this.sourceEditing || this.active.textFile ? 'source' : 'edit' }); return true; }
    if (action === 'close') {
      const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
      if (dialog) { if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close(); return true; }
      if (this.active) void this.closeTab(this.active.id); else if (!this.closing) this.post('closeEmptyWindow'); return true;
    }
    if (action === 'nextTab' || action === 'previousTab') { this.switchTab(action === 'nextTab' ? 1 : -1); return true; }
    if (this.active?.unsupported) return false;
    if (action === 'replace' && this.reading) return false;
    if (action === 'find' || action === 'replace') { this.showFind(action === 'replace'); return true; }
    if (action === 'findNext' || action === 'findPrevious') { this.find(action === 'findPrevious'); return true; }
    if(action==='copy'||action==='cut'){
      if (this.reading) { const text = action === 'copy' && this.active?.textFile ? this.readerSelection() : ''; if (!text) return false; void this.copyContent(undefined, false, text, true); return true; }
      if(this.reading||!this.view||!(this.view.hasFocus||tableHasFocus(this.view)||tableHasRange(this.view))||this.active?.imageLocked||this.active?.copyLocked)return false;
      void this.copyContent(undefined,action==='cut');return true;
    }
    if (this.reading) return false;
    if (action === 'paste') { if (!this.view || !(this.view.hasFocus || tableHasFocus(this.view))) return false; this.requestPaste(); return true; }
    if (!this.view || !(this.view.hasFocus || tableHasFocus(this.view))) {
      if (['undo', 'redo'].includes(action) && (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement)) return document.execCommand(action);
      return false;
    }
    const item = this.active;
    if (!item || item.imageLocked || item.closeLocked ||item.copyLocked || item.fileLocked) return false;
    if (action === 'undo' || action === 'redo') {
      const cell = tableHasFocus(this.view);
      if (action === 'undo') undo(this.view); else redo(this.view);
      if (cell && !focusTableSelection(this.view)) this.view.focus();
      // This editor owns the command even when its history is empty. Falling
      // through to WebKit's DOM undo would create a second document history.
      return true;
    }
    if (action === 'deleteLine' || action === 'deleteParagraph') {
      const table=tableCopySelection(this.view);if(table){this.view.dispatch({changes:table.clear,userEvent:'delete.cells',annotations:isolateHistory.of('full')});return true;}
      if (tableHasFocus(this.view)) return deleteTableCell(this.view);
      const state = this.view.state, line = state.doc.lineAt(state.selection.main.head);
      const range = action === 'deleteParagraph' ? textParagraphRange(state) : { from: line.from, to: line.to };
      const spec = item.textFile ? { changes: { ...range, to: range.to < state.doc.length ? range.to + 1 : range.to, insert: '' }, selection: EditorSelection.cursor(range.from), userEvent: 'delete.line' } : deletionTransaction(state, action); if (!spec) return false;
      this.view.dispatch({ ...spec, annotations: isolateHistory.of('full') }); return true;
    }
    if (item.textFile && !['indent', 'outdent'].includes(action)) return false;
    if (!this.sourceEditing && tableOwnsSelection(this.view)) return formatTableSelection(this.view, action);
    const transaction = (['indent', 'outdent'].includes(action) ? listIndentTransaction(this.view.state, action === 'outdent') : null) ?? formatTransaction(this.view.state, action);
    if (!transaction) return false;
    this.view.dispatch({ ...transaction, annotations: isolateHistory.of('full') });
    if (this.sourceEditing || action !== 'table' || !focusTableSelection(this.view)) this.view.focus();
    return true;
  }

  showFind(replace: boolean): void {
    if (!this.active || this.composing()) return;
    const readingSelection = this.reading ? this.readerSelection() : '';
    if (byID('find-panel').hidden) this.readingMatch = undefined;
    byID('find-panel').hidden = false; document.body.classList.add('finding'); this.applyLayout(); this.setFindMode(replace);
    const selected = this.active.state.sliceDoc(this.active.state.selection.main.from, this.active.state.selection.main.to);
    if (readingSelection) byID<HTMLTextAreaElement>('query').value = readingSelection.replace(/\r\n?/g, '\n');
    else if (selected && !selected.includes('\n')) byID<HTMLTextAreaElement>('query').value = selected;
    byID<HTMLInputElement>('query').focus(); byID<HTMLInputElement>('query').select();
    this.updateFindCount();
    this.highlights.set(byID<HTMLInputElement>('query').value);
  }
  private setFindMode(replace: boolean): void {
    replace &&= !this.reading; byID('replace-row').hidden = !replace;
    byID('find-mode').textContent = (replace ? t('替换', 'Replace') : t('查找', 'Find')) + ' ⇄';
    byID('find-mode').setAttribute('aria-expanded', String(replace)); byID<HTMLButtonElement>('find-mode').disabled = this.reading;
  }
  hideFind(): void {
    if (this.composing()) return;
    this.readingMatch = undefined;
    const focused = document.activeElement, fromFind = byID('find-panel').contains(focused);
    this.resetSearchRoom(); byID('find-panel').hidden = true; document.body.classList.remove('finding'); this.highlights.clear();
    if (!this.reading) {
      const view = this.view;
      if (!view) return;
      const selection = view.state.selection, state = view.state;
      let node = (state.field(referenceIndex, false)?.tree ?? syntaxTree(state)).resolveInner(selection.main.from, 1);
      while (node.parent && node.name !== 'Table') node = node.parent;
      const construction = state.field(tableConstruction, false);
      const sourceCell = node.name === 'Table' && !(construction && node.from <= construction.to && node.to >= construction.from) &&
        tableRows(state.sliceDoc(node.from, node.to), node.from).some(row => row.cells.some(cell => selection.main.from >= cell.from && selection.main.to <= cell.to));
      if (this.sourceEditing || !sourceCell) { view.focus(); return; }
      if (!fromFind && focused && view.dom.contains(focused)) return;
      // A distant table can be only temporarily rendered during a smooth Find.
      // Let CodeMirror materialize the actual range before focusing its cell;
      // focusing the outer replacement DOM (or a soon-removed cell) loses input.
      const generation = ++this.findGeneration, id = this.activeID, doc = state.doc;
      this.pendingMatch = undefined; stopScroll(view.scrollDOM);
      cancelAnimationFrame(this.centerFrame); this.centerFrame = 0;
      view.dispatch({ effects: EditorView.scrollIntoView(selection.main, { y: 'nearest' }) });
      view.requestMeasure({ read: () => view.coordsAtPos(selection.main.head), write: () => queueMicrotask(() => {
        const active = document.activeElement;
        if (this.view !== view || this.activeID !== id || this.findGeneration !== generation || this.reading || this.sourceEditing ||
            view.state.doc !== doc || !view.state.selection.eq(selection) || !document.hasFocus() ||
            active !== focused && active !== document.body && active !== view.contentDOM) return;
        if (focusTableSelection(view)) this.centerMatch(selection.main.from, () => {});
      }) });
    } else byID('reader').focus({ preventScroll: true });
  }
  find(backwards: boolean, fromStart = false): boolean {
    const item = this.active; if (!item || this.composing()) return false;
    const query = byID<HTMLInputElement>('query').value;
    const anchor = this.reading ? this.readingMatch : item.state.selection.main;
    const match = findMatch(item.state.doc.toString(), query, fromStart ? 0 : (backwards ? anchor?.from : anchor?.to) ?? 0, backwards);
    const shown = !byID('find-panel').hidden;
    if (shown) this.highlights.set(query);
    const generation = ++this.findGeneration;
    if (match) {
      if (this.reading) this.readingMatch = match;
      if (!this.reading) {
        this.edit(item.id, { selection: EditorSelection.single(match.from, match.to) });
        // Find owns this destination; a pending typing-centering frame must not
        // replace its scroll while the virtualized match is being materialized.
        cancelAnimationFrame(this.centerFrame); this.centerFrame = 0;
      }
      if (shown) {
        const doc = item.state.doc, reading = this.reading;
        this.highlights.locate(() => {
          if (this.active !== item || item.state.doc !== doc || reading !== this.reading) return;
          const block = this.matchBlock(match.from);
          return block ? this.matchRange(block, match.from, match.to) : undefined;
        });
      }
      this.centerMatch(match.from, () => {
        if (generation !== this.findGeneration) return;
        if (!byID('find-panel').hidden) this.highlights.flash();
        else {
          const view = this.view;
          // The target cell may only have materialized during this Find's
          // positioning pass. Transfer within an already focused editor only;
          // a newer selection, control, window or navigation keeps ownership.
          if (!this.reading && !this.sourceEditing && view?.hasFocus && document.activeElement === view.contentDOM &&
              view.state.selection.main.from === match.from && view.state.selection.main.to === match.to) focusTableSelection(view);
        }
      }, false, match.to);
    }
    this.updateFindCount(); return !!match;
  }
  replace(all: boolean): boolean {
    const item = this.active;
    if (!item || this.reading || item.imageLocked || item.closeLocked || item.copyLocked || item.fileLocked || this.composing()) return false;
    const query = byID<HTMLInputElement>('query').value, replacement = byID<HTMLInputElement>('replacement').value;
    if (!query) return false;
    let changes;
    if (all) changes = replacementChanges(item.state.doc.toString(), query, replacement);
    else {
      let selection = item.state.selection.main;
      if (item.state.sliceDoc(selection.from, selection.to).toLowerCase() !== query.toLowerCase()) {
        if (!this.find(false)) return false; selection = item.state.selection.main;
      }
      changes = [{ from: selection.from, to: selection.to, insert: replacement }];
    }
    if (!changes.length) return false;
    if (all) {
      this.edit(item.id, { changes, userEvent: 'input.replace', annotations: isolateHistory.of('full') });
      this.updateFindCount(); return true;
    }
    const replaced = changes[0], nextStart = replaced.from + replacement.length;
    this.edit(item.id, { changes, selection: EditorSelection.cursor(nextStart), userEvent: 'input.replace', annotations: isolateHistory.of('full') });
    const next = findMatch(item.state.doc.toString(), query, nextStart);
    if (next) {
      const generation = ++this.findGeneration;
      this.edit(item.id, { selection: EditorSelection.single(next.from, next.to) });
      this.highlights.set(query);
      this.highlights.locate(() => {
        if (this.active !== item || item.state.selection.main.from !== next.from || item.state.selection.main.to !== next.to) return;
        const block = this.matchBlock(next.from);
        return block ? this.matchRange(block, next.from, next.to) : undefined;
      });
      this.centerMatch(next.from, () => {
        if (generation === this.findGeneration && !byID('find-panel').hidden) this.highlights.flash();
      }, false, next.to, true);
    }
    this.updateFindCount(); return true;
  }
  private updateFindCount(): void {
    if (byID('find-panel').hidden) return;
    const query = byID<HTMLInputElement>('query').value;
    byID('matches').textContent = query && this.active ? `${replacementChanges(this.active.state.doc.toString(), query, '').length} ${t('处匹配', 'matches')}` : t('输入查找内容', 'Enter search text');
    this.highlights.schedule();
  }

  private readerBlock(position: number): HTMLElement | undefined {
    if (!this.active) return;
    const line = this.active.state.doc.lineAt(position).number - 1;
    let target: HTMLElement | undefined;
    for (const block of byID('reader-content').querySelectorAll<HTMLElement>(':scope > [data-source-line]')) { if (Number(block.dataset.sourceLine) > line) continue; if (!target || Number(block.dataset.sourceLine) >= Number(target.dataset.sourceLine)) target = block; }
    return target;
  }
  private matchBlock(position: number): HTMLElement | undefined {
    if (this.reading) {
      const line = this.active!.state.doc.lineAt(position).number - 1;
      return [...byID('reader-content').querySelectorAll<HTMLElement>('[data-source-line]')].filter(node => Number(node.dataset.sourceLine) <= line).sort((a,b) => Number(b.dataset.sourceLine) - Number(a.dataset.sourceLine) || (a.contains(b) ? 1 : -1))[0];
    }
    if (!this.view) return;
    let node = syntaxTree(this.view.state).resolveInner(position);
    while (node.parent && node.name !== 'Table') node = node.parent;
    if (node.name === 'Table') {
      const first = this.view.state.doc.lineAt(node.from).number, row = this.view.state.doc.lineAt(position).number - first;
      return [...byID('editor').querySelectorAll<HTMLElement>(`.live-table[data-line="${first}"] tr`)][Math.max(0,row - 1)];
    }
    try { const at = this.view.domAtPos(position); return (at.node.nodeType === Node.ELEMENT_NODE ? at.node as Element : at.node.parentElement)?.closest<HTMLElement>('.cm-line,.live-table,.markdown-block') ?? undefined; } catch { return; }
  }
  private centerMatch(position: number, complete: () => void, immediate = false, matchEnd?: number, avoidEdgeCenter = false): void {
    if (this.reading) {
      const block = this.matchBlock(position), reader = byID('reader'); if (!block) return;
      const target = () => { const rect = this.matchRange(block, position, matchEnd)?.getBoundingClientRect() ?? block.getBoundingClientRect(); return reader.scrollTop + (rect.top+rect.bottom)/2 - reader.getBoundingClientRect().top - reader.clientHeight/2; };
      this.ensureSearchRoom(target()); animateScroll(reader, target(), undefined, immediate ? 0 : undefined, complete);
    } else if (this.view) {
       const view = this.view, scroller = view.scrollDOM, id = this.activeID, generation = this.findGeneration, selection = view.state.selection;
       const current = () => this.activeID === id && !this.reading && generation === this.findGeneration && view.state.selection.main.head === selection.main.head;
       const line = view.state.doc.lineAt(position).number;
       if (avoidEdgeCenter && (line === 1 || line === view.state.doc.lines)) {
         view.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'nearest' }) });
         view.requestMeasure({ read: () => view.coordsAtPos(position), write: () => { if (current()) complete(); } });
         return;
       }
       const target = () => { if (!current() || position > view.state.doc.length) return scroller.scrollTop; const row = this.matchBlock(position), caret = row?.tagName === 'TR' ? row.getBoundingClientRect() : view.coordsAtPos(position), block = view.lineBlockAt(position); return caret ? scroller.scrollTop + (caret.top + caret.bottom) / 2 - scroller.getBoundingClientRect().top - scroller.clientHeight / 2 : view.documentTop + block.top + block.height / 2 - scroller.getBoundingClientRect().top + scroller.scrollTop - scroller.clientHeight / 2; };
      this.pendingMatch = { view, position, run: () => {
        if (!current()) return;
        this.ensureSearchRoom(target()); animateScroll(scroller, target(), undefined, immediate ? 0 : undefined, () => {
          if (!current()) return;
          let finished = false; const finish = (top: number) => { if (finished || !current()) return; finished = true; animateScroll(scroller, top, undefined, immediate ? 0 : 140, complete, target); };
          view.requestMeasure({ read: target, write: finish }); window.setTimeout(() => { if (!finished) finish(target()); }, 80);
        }, target);
      } };
      view.dispatch({ effects: EditorView.scrollIntoView(position, { y: 'center' }) });
      view.coordsAtPos(position);
    }
  }
  private matchRange(block: HTMLElement, position: number, end?: number): Range | undefined {
    const query = byID<HTMLInputElement>('query').value; if (!this.active || !query) return;
    if (this.reading && !this.active.textFile && end !== undefined) {
      const last = this.matchBlock(Math.max(position, end - 1));
      const projected = readingMatchRange(this.active.state, block, position, end) ??
        (last && last !== block ? readingCrossBlockRange(this.active.state, block, last, position, end) : undefined);
      if (projected) return projected;
      // Some Markdown structures have no literal rendered counterpart (a link
      // destination, for example). Do not highlight a different occurrence.
      const line = this.active.state.doc.lineAt(position);
      if (line.text.includes('[') || line.text.includes('<!--')) return;
    }
    if (this.reading && this.active.textFile && end !== undefined) {
      const doc = this.active.state.doc, startLine = doc.lineAt(position), endLine = doc.lineAt(end);
      const last = this.matchBlock(end);
      const start = projectedRange(block, startLine.text, position - startLine.from, position - startLine.from);
      const finish = last && projectedRange(last, endLine.text, end - endLine.from, end - endLine.from);
      if (start && finish) {
        const range = document.createRange(); range.setStart(start.startContainer, start.startOffset); range.setEnd(finish.endContainer, finish.endOffset);
        return range;
      }
    }
    if (!this.reading && end !== undefined && this.view) {
      const cells = block.tagName === 'TR' ? tableTextViews(this.view, position, end) : [];
      const target = cells.length === 1 ? cells[0] : { view: this.view, from: position, to: end };
      const directSourceRange = block.tagName !== 'TR' || cells.length === 1;
      try {
        const first = target.view.domAtPos(target.from), last = target.view.domAtPos(target.to);
        // A code block may span several visual `.cm-line` elements. The
        // current-match highlight must be allowed to cross those lines; the
        // previous block containment check rejected the range and fell back
        // to a single-line ordinal lookup.
        if (directSourceRange && target.view.contentDOM.contains(first.node) && target.view.contentDOM.contains(last.node)) {
          const range = document.createRange();
          range.setStart(first.node, first.offset); range.setEnd(last.node, last.offset);
          const matched = range.toString().match(literalPattern(query));
          if (matched?.length === 1 && matched[0] === range.toString()) return range;
        }
        if (block.contains(first.node) && block.contains(last.node)) {
          const range = document.createRange();
          range.setStart(first.node, first.offset); range.setEnd(last.node, last.offset);
          const matched = range.toString().match(literalPattern(query));
          if (matched?.length === 1 && matched[0] === range.toString()) return range;
        }
      } catch { /* Offscreen positions may not yet have materialized. */ }
    }
    const line = this.reading ? Number(block.dataset.sourceLine ?? 0) + 1 : this.active.state.doc.lineAt(position).number;
    const from = this.active.state.doc.line(Math.max(1,Math.min(line,this.active.state.doc.lines))).from;
    const ordinal = [...this.active.state.doc.sliceString(from,position).matchAll(literalPattern(query))].length;
    return this.highlights.matchRange(block, ordinal);
  }
  private *multilineReadingRanges(query: string): Iterable<Range> {
    const item = this.active;
    if (!item || !this.reading) return;
    const port = byID('reader').getBoundingClientRect();
    const visible = [...byID('reader-content').querySelectorAll<HTMLElement>('[data-source-line]')].filter(block => {
      const bounds = block.getBoundingClientRect(); return bounds.bottom >= port.top - 60 && bounds.top <= port.bottom + 60;
    });
    if (!visible.length) return;
    const lines = visible.map(block => Number(block.dataset.sourceLine) + 1);
    const from = item.state.doc.line(Math.max(1, Math.min(...lines))).from;
    const to = item.state.doc.line(Math.min(item.state.doc.lines, Math.max(...lines) + 1)).to;
    for (const match of item.state.doc.toString().matchAll(literalPattern(query))) {
      const end = match.index + match[0].length;
      if (end <= from) continue;
      if (match.index > to) break;
      const block = this.matchBlock(match.index), range = block && this.matchRange(block, match.index, end);
      if (range) yield range;
    }
  }
  private ensureSearchRoom(top: number): void {
    if (top >= 0 || byID('find-panel').hidden) return;
    this.searchRoom += -top; document.documentElement.style.setProperty('--search-top-room',this.searchRoom+'px'); byID('main').getBoundingClientRect(); this.view?.requestMeasure();
  }
  private resetSearchRoom(): void {
    if (!this.searchRoom) return;
    const scroller = this.reading ? byID('reader') : this.view?.scrollDOM, anchor = this.reading ? byID('reader-content').firstElementChild : this.view?.contentDOM.firstElementChild;
    const before = anchor?.getBoundingClientRect().top;
    this.searchRoom=0; document.documentElement.style.setProperty('--search-top-room','0px');
    if (scroller && anchor && before !== undefined) scroller.scrollTop += anchor.getBoundingClientRect().top-before;
    this.view?.requestMeasure();
  }

  requestPaste(drop?: { requestID: string; x: number; y: number }): boolean {
    const item = this.active;
    if (!item || item.unsupported || this.reading || this.composing() || item.closeLocked || item.imageLocked ||item.copyLocked || item.fileLocked || drop && item.textFile) return false;
    if (this.pasteJob || item.saves.pending) { this.setNotice(t('请先等待当前图片任务或该文档保存完成', 'Wait for the current image task or document save to finish')); return false; }
    let selection = item.state.selection, tableTarget = !!this.view && (tableHasFocus(this.view) || tableHasRange(this.view));
    if (drop && this.view) {
      const point = { x: drop.x, y: drop.y }, target = document.elementFromPoint(point.x, point.y);
      if (!target || !byID('editor').contains(target)) return false;
      const cell = !this.sourceEditing ? tableDropPosition(this.view, target, point) : undefined;
      const position = cell ?? this.view.posAtCoords(point);
      if (position != null) { selection = EditorSelection.single(position); tableTarget = cell !== undefined; }
    }
    const job: PasteJob = { id: drop?.requestID ?? newID(), documentID: item.id, revision: item.saves.revision, selection, cancelRequested: false, tableTarget };
    this.pasteJob = job; item.imageLocked = true; this.lock(item); this.renderChrome();
    this.post(drop ? 'dropImages' : 'paste', { documentID: item.id, requestID: job.id, revision: job.revision, anchor: job.selection.main.anchor, head: job.selection.main.head });
    return true;
  }
  cancelPaste(): void {
    const job = this.pasteJob; if (!job) return;
    job.cancelRequested = true; this.post('cancelPaste', { documentID: job.documentID, requestID: job.id }); this.renderChrome();
  }
  private resolvePaste(action:'retry'|'local'):void{const job=this.pasteJob;if(!job||!job.failure)return;job.failure=undefined;this.renderChrome();this.post('resolvePaste',{documentID:job.documentID,requestID:job.id,action});}
  private pasteReceipt(message: Record<string, unknown>): void {
    const job = this.pasteJob;
    if (!job || message.requestID !== job.id || message.documentID !== job.documentID) return;
    const item = this.documents.get(job.documentID);
    if(message.canRetry===true&&!job.cancelRequested&&message.outcome==='failure'){job.failure=String(message.error);this.renderChrome();return;}
    this.pasteJob = null;
    if (!item) return;
    item.imageLocked = false; this.lock(item);
    if (message.outcome === 'success' && !job.cancelRequested && item.saves.revision === job.revision) {
      const references = Array.isArray(message.references) ? message.references.filter((reference): reference is string => typeof reference === 'string') : [];
      let insert = references.length ? references.map(reference => `![${t('图片', 'Image')}](${reference})`).join('\n')
        : typeof message.reference === 'string' ? `![${t('图片', 'Image')}](${message.reference})` : typeof message.text === 'string' ? message.text : '';
      if (references.length > 1 && !job.tableTarget) {
        const first = item.state.doc.lineAt(job.selection.main.from), last = item.state.doc.lineAt(job.selection.main.to);
        if (job.selection.main.from > first.from) insert = '\n' + insert;
        if (job.selection.main.to < last.to) insert += '\n';
      }
      if(job.tableTarget)insert=insert.replace(/\r\n?|\n/g,' ').replace(/(?<!\\)\|/g,'\\|');
      if (insert) this.edit(item.id, { changes: { from: job.selection.main.from, to: job.selection.main.to, insert },
        selection: EditorSelection.single(job.selection.main.from + insert.length), userEvent: 'input.paste', annotations: isolateHistory.of('full') });
    } else if (message.outcome === 'failure') this.setNotice(String(message.error || t('粘贴失败，正文未改变', 'Paste failed. The document is unchanged')));
    this.renderChrome();
  }

  private canCopyImage(id:string):boolean {
    const item=this.active;
    return !!item&&item.id===id&&!item.imageLocked&&!item.copyLocked&&!item.closeLocked&&!item.fileLocked&&!this.closing&&!this.composing();
  }
  private async copyContent(range?:SourceRange,cut=false,provided?:string,raw=false,asset?:{resource:string;path?:boolean},scope?:'paragraph'|'selection'):Promise<void>{
    const item=this.active;if(!item||item.unsupported||item.imageLocked||item.copyLocked||item.closeLocked||item.fileLocked||this.composing()||cut&&this.reading)return;
    const state=item.state,before=state.doc,table=!range&&this.view?tableCopySelection(this.view):undefined;
    const implicitRange=range===undefined&&provided===undefined;
    const cell=!range&&provided===undefined&&!table&&this.view&&!this.sourceEditing&&!item.textFile?tableCellSelection(this.view):undefined;
    if(cut&&!range&&provided===undefined&&!table&&state.selection.main.empty&&!cell?.selected)return;
    if(cell)range={from:cell.from,to:cell.to};
    if(!range&&provided===undefined&&!table){const selected=state.selection.main;range=selected.empty?(item.textFile?textParagraphRange(state):paragraphRange(state)):{from:selected.from,to:selected.to};}
    const flashRange=scope==='paragraph'||implicitRange&&!cut&&!table&&provided===undefined&&(cell?!cell.selected:state.selection.main.empty)?range:undefined;
    raw ||= item.textFile || !!cell;
    const markdown=provided??table?.markdown??(range?(item.textFile?state.sliceDoc(range.from,range.to):cell?inlinePlainText(state.sliceDoc(range.from,range.to),state.field(referenceIndex).context):copyMarkdown(state,range)):'');
    if(!markdown)return;
    if(new TextEncoder().encode(markdown).length>8*1_048_576){this.setNotice(t('复制内容超过 8 MiB，请缩小选区后重试。','The copied text exceeds 8 MiB. Select a smaller range and try again.'));return;}
    this.copyHighlight.clear();item.copyLocked=true;this.lock(item);const feedback=++this.copyFeedbackID;this.copyFeedback(t('正在复制…','Copying…'),feedback);
    let ticket:string|undefined,timer=0;
    try{
      const reservation=await this.request('beginCopy',{documentID:item.id});if(reservation.outcome!=='success'||typeof reservation.ticket!=='string')throw new Error(t('复制未开始，请稍后重试。','Copy could not start. Please try again.'));ticket=reservation.ticket;
      let removed=false;
      const snapshot=raw?{html:'',resources:[],imageBindings:[]}:await Promise.race([exportHTML(markdown,item.id,()=>this.ensureMermaid()),new Promise<never>((_,reject)=>{timer=window.setTimeout(()=>reject(new Error(t('复制准备超时，请重试。','Copy preparation timed out. Please try again.'))),45000);})]);clearTimeout(timer);
      if(!raw&&table?.syntheticHeader){const template=document.createElement('template');template.innerHTML=snapshot.html;template.content.querySelector('thead')?.remove();snapshot.html=template.innerHTML;}
      const bytes=(text:string)=>new TextEncoder().encode(text).length;
      if(bytes(snapshot.html)>32*1_048_576||snapshot.resources.length>512||snapshot.imageBindings.length>512||snapshot.resources.some(value=>bytes(value)>12_000)||snapshot.imageBindings.some(value=>bytes(value.source)>12_000||bytes(value.resource)>12_000))throw new Error(t('复制内容超过格式或资源上限，请缩小选区后重试。','The copied formatting or resources exceed the limit. Select a smaller range and try again.'));
      const result=asset
        ? await this.request(asset.path?'copyImageLink':'copyImage',{documentID:item.id,ticket,resource:asset.resource})
        : await this.request('copyFragment',{documentID:item.id,ticket,revision:item.saves.revision,markdown,snapshot,raw});
      if(result.outcome!=='success')throw new Error(String(result.error||t('复制未完成','Copy did not finish')));
      if(cut&&this.documents.has(item.id)&&item.state.doc===before){
        const changes=table?table.clear:range?[{from:range.from,to:range.to,insert:''}]:[];
        if(changes.length){item.copyLocked=false;this.lock(item);this.edit(item.id,{changes,selection:EditorSelection.cursor(Math.min(changes[0].from,before.length-(range?range.to-range.from:0))),userEvent:'delete.cut',annotations:isolateHistory.of('full')});removed=true;}
      }
      if (this.activeID === item.id) {
        if(cut&&!removed){this.copyFeedback('',feedback);this.setNotice(t('已复制，剪切未执行。请重新选择后再试。','Copied. Cut was not applied; select the content and try again.'));}
        else {
          this.copyFeedback(cut?t('已剪切','Cut'):scope==='paragraph'?t('已复制段落','Paragraph copied'):
            scope==='selection'?t('已复制选中文字','Selected text copied'):t('已复制','Copied'),feedback,1200);
          if(flashRange&&this.view&&!this.reading&&item.state.doc===before)this.copyHighlight.show(this.view,flashRange);
        }
      }
    }catch(error){this.copyFeedback('',feedback);if(this.activeID===item.id)this.setNotice(String((error as Error).message||t('复制未完成','Copy did not finish')));}
    finally{clearTimeout(timer);if(ticket)this.post('abortCopy',{documentID:item.id,ticket});if(this.documents.has(item.id)){item.copyLocked=false;this.lock(item);}this.renderChrome();}
  }

  private chooseClose(item: EditorDocument): Promise<'save' | 'discard' | 'cancel'> {
    const dialog = byID<HTMLDialogElement>('close-dialog');
    byID('close-title').textContent = t(`保存对“${this.displayTitle(item)}”的更改？`, `Save changes to “${this.displayTitle(item)}”?`);
    return new Promise(resolve => {
      const finish = (choice: 'save' | 'discard' | 'cancel') => { dialog.onclick = null; dialog.oncancel = null; dialog.close(); resolve(choice); };
      dialog.onclick = event => {
        const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-choice]') : null;
        if (button) finish(button.dataset.choice as 'save' | 'discard' | 'cancel');
      };
      dialog.oncancel = event => { event.preventDefault(); finish('cancel'); }; dialog.showModal();
    });
  }
  async closeTab(id: string): Promise<boolean> {
    const item = this.documents.get(id);
    if (!item || this.closing || item.imageLocked ||item.copyLocked||item.fileLocked|| this.composing()) return false;
    this.closing = true;
    try {
      if (id === this.activeID) this.rememberPosition();
      if (!await protectClose(item.saves, () => this.chooseClose(item))) { this.setNotice(t('关闭已取消或保存未完成，编辑内容已保留', 'Close cancelled or save incomplete. Your edits are retained')); return false; }
      item.closeLocked = true; this.lock(item);
      const result = await this.request('closeDocument', { documentID: id, revision: item.saves.revision });
      if (result.permitted !== true) { item.closeLocked = false; this.lock(item); this.setNotice(t('关闭未获确认，文档已保留', 'Close was not confirmed. The document remains open')); return false; }
      this.remove(item); this.renderChrome(); return true;
    } finally { this.closing = false; }
  }
  private remove(item: EditorDocument): void {
    this.stalePreviewIDs.delete(item.id);
    clearImagePolicy(item.id);
    this.dismissedImageNotices.delete(item.id);
    this.documentPanels.delete(item.id); this.collapsed.delete(item.id);
    item.unsubscribe(); item.saves.dispose(); this.documents.delete(item.id);
    if (this.activeID === item.id) {
      this.dismissResume();
      this.activeID = ''; const next = [...this.documents.keys()].find(id => !this.stalePreviewIDs.has(id));
      if (next) this.activate(next);
      else {
        this.hideFind(); this.view?.destroy(); this.view = null; byID('editor').replaceChildren();
        if (this.reading) this.setReading(false);
        this.homeVisible = !this.workspaceBrowser.root; this.restoreFolderPanelState(); this.resetToolReveals();
        this.post(this.homeVisible ? 'home' : 'folderPage');
      }
    }
  }
  private async closeAll(requestID: string): Promise<void> {
    this.rememberPosition();
    let permitted = false;
    if (!this.closing && !this.pasteJob && ![...this.documents.values()].some(item=>item.copyLocked || item.fileLocked) && !this.composing()) {
      this.closing = true;
      const ids = [...this.documents.keys()];
      permitted = await protectCloseAll([...this.documents.values()].map(item => item.saves), machine => this.chooseClose(this.documents.get(machine.documentID)!));
      permitted &&= ids.length === this.documents.size && ids.every(id => this.documents.has(id));
      if (permitted) for (const item of this.documents.values()) { item.closeLocked = true; this.lock(item); }
    }
    this.post('closeAllResult', { requestID, permitted, documents: [...this.documents.values()].map(item => ({ documentID: item.id, revision: item.saves.revision })) });
  }
  request(kind: string, fields: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const requestID = newID();
    return new Promise(resolve => { this.requests.set(requestID, resolve); this.post(kind, { ...fields, requestID }); });
  }
  async ensureMermaid(): Promise<void> {
    if (!this.mermaidPromise) {
      this.mermaidPromise = new Promise<void>((resolve, reject) => { this.mermaidResolve = resolve; this.mermaidReject = reject; });
      this.post('loadMermaid');
    }
    return this.mermaidPromise;
  }
  private hydrate(element: HTMLElement, documentID: string): void {
    for (const placeholder of element.querySelectorAll<HTMLElement>('.image-placeholder[data-image-source]')) this.imageControls.bindCopyMenu(placeholder, documentID);
    for (const image of element.querySelectorAll<HTMLImageElement>('img')) {
      // Reading is a complete local render; do not leave document images waiting on editor viewport activity.
      const source = image.dataset.imageSource;
      const ordinaryRemote = source && /^https:/i.test(source) && image.getAttribute('src')?.startsWith('markfine://app/image-preview/');
      image.loading = this.reading && !ordinaryRemote ? 'eager' : 'lazy';
      image.onerror = () => {
        if (!image.isConnected || !source) return;
        this.diagnostic('imageFailure');
        const template = document.createElement('template');
        template.innerHTML = imagePlaceholder(source, image.alt, interactiveImage(documentID, source).reason ?? 'unavailable');
        const placeholder = template.content.firstElementChild as HTMLElement;
        this.imageControls.bindCopyMenu(placeholder, documentID);
        (image.closest('.image-frame') ?? image).replaceWith(placeholder);
        this.view?.requestMeasure();
      };
      const size = () => {
        this.imageControls.fit(image);
        this.view?.requestMeasure();
      };
      image.onload = size; if (image.complete) size();
      this.imageControls.bind(image,documentID);
    }
    for (const diagram of element.querySelectorAll<HTMLElement>('[data-diagram]')) {
      const source = diagram.dataset.diagram!, token = newID(); diagram.dataset.renderToken = token;
      const retained = !!diagram.querySelector('svg'); clearTimeout(this.diagramTimers.get(diagram));
      const render = () => { const promise = this.ensureMermaid().then(async () => {
        if (!diagram.isConnected) return;
        const svg = await globalThis.__markfineRenderDiagram!(source, documentID);
        const width = Number(svg.getAttribute('viewBox')?.split(/[ ,]+/)[2]);
        if (Number.isFinite(width) && width > 0) { svg.style.removeProperty('max-width'); svg.style.width = `calc(${width}px * var(--content-zoom))`; svg.style.minWidth = `calc(${width * .8}px * var(--content-zoom))`; svg.style.height = 'auto'; }
        if (diagram.isConnected && diagram.dataset.renderToken === token) {
          const tools = document.createElement('div'); tools.className = 'diagram-tools';
          const expand = document.createElement('button'); expand.type = 'button'; expand.textContent = t('放大查看 ↗', 'Enlarge ↗'); expand.onmousedown = event => event.preventDefault();
          expand.onclick = event => { event.preventDefault(); event.stopPropagation(); this.diagramViewer.show(svg, documentID); }; tools.append(expand);
          const canvas = document.createElement('div'); canvas.className = 'diagram-inline'; canvas.append(svg); diagram.replaceChildren(tools, canvas); this.view?.requestMeasure();
        }
      }).catch(error => {
        this.diagnostic('diagramFailure');
        if (!diagram.isConnected || diagram.dataset.renderToken !== token) return;
        const hint = diagram.querySelector('small') ?? document.createElement('small');
        hint.textContent = t('图表保留源码：', 'Diagram source retained: ') + String(error); if (!hint.isConnected) diagram.append(hint);
      }); this.diagramPromises.set(diagram, promise); return promise; };
      if (retained) this.diagramTimers.set(diagram, window.setTimeout(render, 160)); else render();
    }
    this.updateImagePolicyNotice();
  }
  private updateCount(): void {
    const item = this.active;
    const available = !!item && !item.unsupported;
    const count = available ? `${item.state.doc.length.toLocaleString()} ${t('字符', 'characters')}${this.reading ? '' : ` · ${item.state.doc.lines} ${t('行', 'lines')}`} · ${item.encoding}` : '';
    byID('statistics').hidden = !available;
    byID('statistics').title = count;
    byID('statistics').setAttribute('aria-label', count);
    byID('count').textContent = count;
    const zoom = byID('zoom-button'), percentage = `${Math.round(this.zoom * 100)}%`;
    zoom.textContent = percentage;
    zoom.title = `${t('内容缩放', 'Content zoom')} · ${percentage}`;
    zoom.setAttribute('aria-label', zoom.title);
    this.updateFindCount();
  }
  private toggleOutline(): void {
    this.setOutlineHidden(!this.outlineHidden);
  }
  private setOutlineHidden(hidden: boolean): void {
    if (byID('outline-panel').hidden || this.outlineHidden === hidden) return;
    this.outlineHidden = hidden; this.rememberPanelState(); this.renderNavigation();
    if (hidden) this.revealTools(this.preferences.outlineSide);
    this.applyLayout();
  }
  private toggleFiles(): void {
    if (this.reading || !this.workspaceBrowser.root) return;
    this.setFilesHidden(!this.filesHidden);
  }
  private setFilesHidden(hidden: boolean): void {
    if (byID('files-panel').hidden || this.filesHidden === hidden) return;
    this.filesHidden = hidden; this.rememberPanelState(); this.renderNavigation();
    if (hidden) this.revealTools(this.preferences.filesSide);
    this.applyLayout();
  }
  private renderNavigation(): void {
    const item = this.active, files = byID('files-panel'), outline = byID('outline-panel');
    files.hidden = this.homeVisible || this.reading || !this.workspaceBrowser.root;
    outline.hidden = !item || item.unsupported || item.textFile || externalConflictRanges(item.state).length > 0 ||
      !item.state.field(documentOutline, false)?.length;
    files.classList.toggle('collapsed', this.filesHidden); byID('files-content').inert = this.filesHidden;
    outline.classList.toggle('collapsed', this.outlineHidden); byID('outline').inert = this.outlineHidden;
    byID('hide-files').textContent = this.preferences.filesSide === 'left' ? '‹' : '›';
    byID('hide-outline').textContent = this.preferences.outlineSide === 'left' ? '‹' : '›';
    this.renderCollapsedTools();
  }
  private scheduleHint(): void {
    clearTimeout(this.hintTimer); byID('format-hint').textContent = '';
    if (this.reading || this.active?.textFile || !this.preferences.shortcutHints || !this.view || this.composing()) return;
    this.hintTimer = window.setTimeout(() => {
      if (this.view && !this.composing() && (this.view.hasFocus || tableHasFocus(this.view))) byID('format-hint').textContent = formatContext(this.view.state);
    }, 450);
  }
  private renderOutline(): void {
    const tree = byID('outline-tree'); tree.replaceChildren();
    const item = this.active;
    this.renderNavigation();
    if (!item || item.textFile || item.unsupported) { byID('outline-empty').hidden = false; return; }
    const conflicts = externalConflictRanges(item.state);
    const hidden = (heading: OutlineHeading) => conflicts.some(range => heading.from < range.to && heading.to > range.from);
    const prune = (items: OutlineHeading[]): OutlineHeading[] => items.filter(heading => !hidden(heading))
      .map(heading => ({ ...heading, children: prune(heading.children) }));
    const headings = prune(item.state.field(documentOutline)), collapsed = this.collapsed.get(item.id) ?? new Set<number>();
    this.collapsed.set(item.id, collapsed);
    byID('outline-empty').hidden = headings.length > 0;
    const position = this.reading ? this.readingPosition : item.state.selection.main.head;
    let current = -1;
    const flatten = (items: OutlineHeading[]) => { for (const heading of items) { if (heading.from <= position) current = heading.from; flatten(heading.children); } }; flatten(headings);
    const append = (items: OutlineHeading[], parent: HTMLElement, depth: number) => {
      for (const heading of items) {
        const row = document.createElement('div'); row.className = 'outline-item'; row.setAttribute('role', 'treeitem'); row.setAttribute('aria-level', String(depth + 1));
        const line = document.createElement('div'); line.className = 'outline-row' + (heading.from === current ? ' current' : ''); line.style.paddingLeft = `${depth * 14}px`;
        const toggle = document.createElement('button'); toggle.className = 'outline-disclosure' + (collapsed.has(heading.from) ? ' folded' : ''); toggle.innerHTML = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="m3 1 4 4-4 4"/></svg>';
        toggle.onmousedown = event => { if (event.button === 0) event.preventDefault(); };
        toggle.disabled = !heading.children.length; toggle.setAttribute('aria-label', `${collapsed.has(heading.from) ? t('展开', 'Expand') : t('折叠', 'Collapse')} ${heading.title}`);
        if (heading.children.length) row.setAttribute('aria-expanded', String(!collapsed.has(heading.from)));
        toggle.onclick = () => { if (collapsed.has(heading.from)) collapsed.delete(heading.from); else collapsed.add(heading.from); this.renderOutline(); };
        const link = document.createElement('button'); link.className = 'outline-link'; link.textContent = heading.title; link.title = heading.title;
        line.oncontextmenu=event=>{
          event.preventDefault();if(this.composing())return;const original=item.state.doc;
          const current=()=>this.activeID===item.id&&item.state.doc===original&&!item.imageLocked&&!item.copyLocked&&!item.closeLocked;
          const range=chapterRange(item.state,headings,heading.from);if(!range)return;
          const actions=[{label:t('复制','Copy'),disabled:!current(),run:()=>{if(current())void this.copyContent(range);}}];
          if(!this.reading)actions.push({label:t('剪切','Cut'),disabled:!current(),run:()=>{if(current())void this.copyContent(range,true);}}, {label:t('删除','Delete'),disabled:!current(),run:()=>{if(current())this.edit(item.id,{changes:{...range,insert:''},selection:EditorSelection.cursor(range.from),userEvent:'delete.chapter',annotations:isolateHistory.of('full')});}});
          contextMenu(event.clientX,event.clientY,actions,'outline-menu');
        };
        link.onmousedown = event => { if (event.button === 0) event.preventDefault(); };
        link.onclick = () => {
          if (this.composing() || !this.view) return;
          this.documentTransition.cancel();
          this.positionJump++; this.findGeneration++;
          if (this.reading) {
            const line = item.state.doc.lineAt(heading.from).number - 1;
            const target = byID('reader-content').querySelector<HTMLElement>(`h${heading.level}[data-source-line="${line}"]`);
            if (target) this.scrollReaderTo(target);
          } else { this.view.dispatch({ selection: EditorSelection.cursor(heading.from) }); this.view.focus(); scrollToPosition(this.view, heading.from); }
        };
        line.append(toggle, link); row.append(line); parent.append(row);
        if (!collapsed.has(heading.from) && heading.children.length) { const group = document.createElement('div'); group.setAttribute('role', 'group'); row.append(group); append(heading.children, group, depth + 1); }
      }
    };
    append(headings, tree, 0);
  }
  renderChrome(): void {
    const tabs = byID('tabs'), peers = [...this.documents.values()].filter(item => !this.stalePreviewIDs.has(item.id));
    const key = JSON.stringify([this.activeID, this.preferences.locale, peers.map(item => [item.id, item.title, item.path, item.saves.dirty, item.preview, item.unsupported, item.imageLocked, item.closeLocked, item.copyLocked, item.fileLocked])]);
    if (key !== this.renderedTabsKey) {
      this.renderedTabsKey = key; document.getElementById('path-tooltip')?.remove(); tabs.replaceChildren();
      for (const item of peers) {
      const row = document.createElement('div'); row.className = 'tab' + (item.id === this.activeID ? ' active' : '') + (item.preview || item.unsupported ? ' preview-tab' : ''); row.setAttribute('role', 'presentation');
      const select = document.createElement('button'); select.type = 'button'; select.setAttribute('role', 'tab'); select.setAttribute('aria-selected', String(item.id === this.activeID));
      pathTooltip(select, item.path);
      if (item.saves.dirty) { const dot = document.createElement('span'); dot.className = 'dirty'; dot.setAttribute('aria-label', t('未保存', 'Unsaved')); select.append(dot); }
      const clip = document.createElement('span'), label = document.createElement('span');
      clip.className = 'tab-label-viewport'; label.className = 'tab-label-text'; label.textContent = tabLabel(item, peers); clip.append(label); select.append(clip);
      row.oncontextmenu = event => {
        event.preventDefault(); if (this.composing() || this.closing) return;
        const path = item.path;
        const operation = (action: string, name = '') => {
          if (this.documents.get(item.id) !== item || !path || item.path !== path) return;
          this.post('tabOperation', { documentID: item.id, requestID: newID(), action, name });
        };
        showTabMenu(event, [...this.documents.keys()].filter(id => !this.stalePreviewIDs.has(id)), item.id, scope => void this.closeTabs(item.id, scope), [
          { label: t('在访达中打开', 'Reveal in Finder'), disabled: !path, run: () => operation('reveal') },
          { label: t('复制文件', 'Copy File'), disabled: !path, run: () => operation('copyFile') },
          { label: t('重命名', 'Rename'), disabled: !path || item.textFile || item.unsupported, run: () => renameMarkdownDialog(item.title, name => operation('rename', name)) },
          { label: t('复制相对路径', 'Copy Relative Path'), disabled: !path, run: () => operation('relative') },
          { label: t('复制绝对路径', 'Copy Absolute Path'), disabled: !path, run: () => operation('absolute') },
          { label: t('移至回收站', 'Move to Trash'), disabled: !path, destructive: true, run: () => operation('trash') }
        ]);
      };
      select.onclick = () => this.activate(item.id);
      select.ondblclick = () => this.pin(item);
      const close = document.createElement('button'); close.type = 'button'; close.className = 'close-tab'; close.textContent = '×'; close.setAttribute('aria-label', `${t('关闭', 'Close')} ${this.displayTitle(item)}`);
      close.onclick = () => { void this.closeTab(item.id); }; close.disabled = item.imageLocked || item.closeLocked ||item.copyLocked || !!item.fileLocked;
      row.append(select, close); tabs.append(row);
      }
    }
    const item = this.active;
    this.workspaceBrowser.setActiveDocument(this.reading ? '' : item?.id ?? '', item?.path ?? '', item?.savedAt);
    document.body.classList.toggle('text-file', !!item?.textFile);
    document.body.classList.toggle('no-document', !item || item.unsupported);
    const home = !item && (this.homeVisible || !this.workspaceBrowser.root);
    const recentPanel = byID('recent-panel'), showHome = home && recentPanel.hidden;
    recentPanel.hidden = !home;
    if (showHome) this.git.localize();
    byID('empty').hidden = !!item || home;
    byID('show-home').setAttribute('aria-pressed', String(home));
    if (!item && !home && !this.wasEmpty) renderEmptyState(true); this.wasEmpty = !item;
    this.renderModeControls(item);
    byID<HTMLButtonElement>('zoom-button').disabled = !item || item.unsupported;
    byID('unsupported').hidden = !item?.unsupported; byID('unsupported-name').textContent = item?.unsupported ? item.title : '';
    byID('editor').hidden = !item || this.reading || !!item.unsupported;
    byID('notice').hidden = !this.notice; byID('notice-text').textContent = this.notice;
    byID('external-change-notice').hidden = !item?.externalStatus;
    byID('external-change-text').textContent = item?.externalStatus ?? '';
    byID<HTMLButtonElement>('reload-external').disabled = !item || !this.canRefresh(item);
    byID('keep-external').hidden = !item?.saves.dirty || !!item.keepExternal;
    byID('paste-progress').hidden = !this.pasteJob;
    if (this.pasteJob) byID('paste-label').textContent = this.pasteJob.failure??`${this.pasteJob.cancelRequested ? t('正在取消', 'Cancelling') : t('正在粘贴图片', 'Pasting image')}… · ${this.documents.get(this.pasteJob.documentID)?.title ?? ''}`;
    byID('retry-paste').hidden=byID('local-paste').hidden=!this.pasteJob?.failure;
    const labels = { loaded: '', saving: '正在保存 · 可以继续输入', saved: '已保存', failure: '保存失败 · 编辑已保留', cancelled: '保存已取消', conflict: '检测到外部变更 · 未覆盖', unconfirmed: '保存结果未确认 · 请保留文档' };
    const english = { loaded: '', saving: 'Saving · You can keep typing', saved: 'Saved', failure: 'Save failed · Edits retained', cancelled: 'Save cancelled', conflict: 'External changes detected · Not overwritten', unconfirmed: 'Save unconfirmed · Keep this document open' };
    const status = item ? item.saves.error || t(labels[item.saves.state], english[item.saves.state]) : t('创建或打开 Markdown 文档', 'Create or open a Markdown document');
    byID('status').textContent = [status, item?.saves.dirty ? t('有未保存修改', 'Unsaved changes') : '', item?.savedAt ? formatTimestamp(item.savedAt, this.preferences.timeZone) : ''].filter(Boolean).join(' · ');
    this.updateCount(); this.renderOutline(); this.scheduleHint(); this.updateImagePolicyNotice();
  }
  private renderModeControls(item: EditorDocument | undefined): void {
    const available = !!item && !item.unsupported, mode = byID<HTMLButtonElement>('toggle-reading');
    mode.hidden = !available;
    mode.disabled = !available || !this.reading && !!this.pasteJob;
    mode.title = this.reading ? t('切换到编辑模式 · ⇧⌘R', 'Switch to editing · ⇧⌘R') : t('切换到阅读模式 · ⇧⌘R', 'Switch to reading · ⇧⌘R');
    byID('mode-name').textContent = this.reading ? t('阅读模式', 'Reading mode') : t('编辑模式', 'Editing mode');
    const editingMarkdown = available && !item?.textFile && !this.reading;
    byID('edit-options-control').hidden = !editingMarkdown;
    if (!editingMarkdown) this.hideEditOptions();
    const source = byID<HTMLSelectElement>('toggle-source'), focus = byID<HTMLInputElement>('toggle-focus');
    const effect = byID<HTMLSelectElement>('focus-effect'), strength = byID<HTMLInputElement>('focus-strength');
    source.disabled = focus.disabled = !editingMarkdown;
    source.value = this.sourceEditing ? 'source' : 'live';
    focus.checked = this.preferences.focusMode;
    focus.setAttribute('aria-checked', String(focus.checked));
    effect.value = this.preferences.focusEffect;
    effect.disabled = !editingMarkdown || !focus.checked;
    strength.value = String(this.preferences.focusStrength);
    strength.disabled = effect.disabled || effect.value !== 'frosted';
    byID('focus-strength-value').textContent = strength.value;
    byID('focus-options-note').textContent = !focus.checked
      ? t('已关闭专注，保留上次的效果和强度。', 'Focus is off. Your effect and strength are retained.')
      : effect.value === 'classic' ? t('经典置灰不使用柔焦强度。', 'Classic dimming does not use blur strength.')
      : t('当前段落保持清晰，其余内容按距离柔焦。', 'The current paragraph stays clear; other content softens by distance.');
  }
  private hideEditOptions(): void {
    byID('edit-tools').hidden = true;
    byID('edit-options-button').setAttribute('aria-expanded', 'false');
  }
  receive(message: Record<string, unknown>): boolean {
    if (message.protocolVersion !== 1 || message.sessionID !== context.sessionID) return false;
    const kind = message.kind;
    if (this.git.receive(message)) return true;
    if(kind==='imageStorage'){
      const value=message.value as {prefixes?:unknown}|undefined;configureImageSources(value?.prefixes);
      for(const item of this.documents.values())this.edit(item.id,{effects:preferencesEffect.of(this.preferences)});
      this.readingDocument=undefined;if(this.reading)this.renderReading();return true;
    }
    if (kind === 'imagePolicies') {
      for (const [id, value] of Object.entries(message.policies as Record<string, unknown> ?? {})) {
        if (!this.documents.has(id) || !configureImagePolicy(id, value)) continue;
        this.dismissedImageNotices.delete(id); this.refreshDocumentImages(id);
      }
      return true;
    }
    if (kind === 'imagePreviewFailure') {
      const id = String(message.documentID);
      if (this.documents.has(id) && rememberImageFailure(id, String(message.revision), String(message.source), message.reason)) this.refreshDocumentImages(id);
      return true;
    }
    if (kind === 'recentLocations') { this.renderRecent((message.items ?? []) as RecentItem[]); return true; }
    if (kind === 'recentOpenFailure') {
      this.showRecentOpenNotice(String(message.text), typeof message.entryID === 'string' ? message.entryID : '');
      return true;
    }
    if (kind === 'clearPositions') { for (const item of this.documents.values()) item.resume = undefined; this.dismissResume(); return true; }
    if (this.workspaceBrowser.receive(message)) {
      if (kind === 'workspace') {
        this.git.closeMenu();
        if (message.focusFolder === true) this.leaveDocument(false);
        this.latestOpenRequest = ''; this.openRequests.clear(); this.cleanupStalePreviews('');
        if (!this.active && message.showFolder !== false) { this.homeVisible = false; this.restoreFolderPanelState(); this.resetToolReveals(); }
        this.renderChrome(); this.applyLayout();
      }
      return true;
    }
    if (kind === 'openFailed') { if (message.openRequestID === this.latestOpenRequest) this.finishWorkspaceOpen(String(message.openRequestID), ''); return true; }
    if (kind === 'initialize' && !this.initialized) {
      this.initialized = true;
      this.applyPreferences(message.preferences); this.renderChrome();
    } else if (kind === 'load') this.load(message);
    else if (kind === 'activate') {
      const request = String(message.openRequestID ?? ''); if (request && request !== this.latestOpenRequest) return true;
      this.stalePreviewIDs.delete(String(message.documentID));
      const item = this.documents.get(String(message.documentID)); if (item && message.pin === true) this.pin(item);
      this.activateOpenedDocument(String(message.documentID), message.fragment, request); this.finishWorkspaceOpen(request, String(message.documentID));
    }
    else if (kind === 'initialReady') {
      if (!this.reading) this.view?.focus();
    } else if (kind === 'preferences') this.applyPreferences(message.preferences);
    else if (kind === 'reloadDocument') return this.reloadDocument(message);
    else if (kind === 'externalStatus') {
      const item = this.documents.get(String(message.documentID));
      if (item) { item.externalStatus = typeof message.text === 'string' && message.text ? message.text : undefined; this.renderChrome(); }
    }
    else if (kind === 'externalResolution') {
      const item = this.documents.get(String(message.documentID));
      if (!item || message.outcome !== 'success' || typeof message.markdown !== 'string' || typeof message.encoding !== 'string') return false;
      const disk = message.markdown.replace(/\r\n?/g, '\n'), base = item.saves.baseline.toString(), local = item.state.doc.toString();
      const endings = sourceLineEndings(message.markdown);
      item.saves.acceptExternalBaseline(Text.of(disk.split('\n')), endings.key, message.encoding, endings.preferred);
      if (message.action === 'merge') {
        const merged = mergeExternalText(base, local, disk);
        const changes = item.state.changes({ from: 0, to: item.state.doc.length, insert: merged });
        this.edit(item.id, { changes, selection: item.state.selection.map(changes) });
      } else {
        item.saves.requestSave();
      }
      item.externalStatus = undefined; item.keepExternal = false; this.renderChrome();
    }
    else if (kind === 'fileOperationLock') {
      const id = String(message.operationID), targets = message.documents as { documentID: string; revision: number }[];
      if (!id || !Array.isArray(targets) || this.closing || this.composing()) return false;
      const items = targets.map(target => this.documents.get(target.documentID));
      if (!items.every((item, index) => item && item.saves.revision === targets[index].revision && !item.saves.dirty &&
          !item.saves.pending && !item.imageLocked && !item.copyLocked && !item.closeLocked && !item.fileLocked)) return false;
      for (const item of items) { item!.fileLocked = id; this.lock(item!); }
      this.renderChrome();
    } else if (kind === 'fileOperationUnlock') {
      for (const item of this.documents.values()) if (item.fileLocked === message.operationID) { item.fileLocked = undefined; this.lock(item); }
      this.renderChrome();
    } else if (kind === 'fileTabsClosed') {
      const ids = message.documentIDs as string[];
      if (!Array.isArray(ids) || !ids.every(id => this.documents.get(id)?.fileLocked === message.operationID)) return false;
      for (const id of ids.filter(id => id !== this.activeID)) this.remove(this.documents.get(id)!);
      if (ids.includes(this.activeID)) this.remove(this.documents.get(this.activeID)!);
      this.renderChrome();
    } else if (kind === 'fileRenamed') {
      const item = this.documents.get(String(message.documentID));
      if (!item || item.fileLocked !== message.operationID || typeof message.title !== 'string' || typeof message.path !== 'string') return false;
      item.title = message.title; item.path = message.path; this.renderChrome();
    }
    else if (kind === 'saveReceipt') {
      const item = this.documents.get(String(message.documentID));
      if (!item || !item.saves.accepts(message)) return false;
      if (message.outcome === 'success') {
        const changes = imageMigrationChanges(item.state.doc.toString(), (message.migration ?? {}) as Record<string, string>);
        if (changes.length) this.edit(item.id, { changes, annotations: Transaction.addToHistory.of(false) });
        item.title = String(message.title); item.path = String(message.path);
        item.savedAt = typeof message.savedAt === 'number' ? message.savedAt : Date.now();
      }
      item.saves.receive(message); this.renderChrome();
    } else if (kind === 'prepareDrop') {
      if (this.activeID !== message.documentID || typeof message.requestID !== 'string' || typeof message.x !== 'number' || typeof message.y !== 'number') return false;
      return this.requestPaste({ requestID: message.requestID, x: message.x, y: message.y });
    } else if (kind === 'pasteReceipt') this.pasteReceipt(message);
    else if (kind === 'closeReceipt'||kind==='copyReceipt'||kind==='beginCopyReceipt'||kind==='diagramReceipt') {
      const id = String(message.requestID), resolve = this.requests.get(id); this.requests.delete(id); resolve?.(message);
    } else if (kind === 'closeAllReceipt') {
      const permitted = message.permitted === true;
      if (permitted) {
        this.documentTransition.cancel();
        for (const item of this.documents.values()) { item.unsubscribe(); item.saves.dispose(); }
        this.documents.clear(); this.documentPanels.clear(); this.stalePreviewIDs.clear(); this.activeID = ''; this.homeVisible = true;
        this.view?.destroy(); this.view = null; byID('editor').replaceChildren();
      }
      else { for (const item of this.documents.values()) { item.closeLocked = false; this.lock(item); } this.setNotice(t('关闭/退出已取消，所有编辑保持打开', 'Close / Quit cancelled. All documents remain open')); }
      this.closing = false; this.renderChrome();
    } else if (kind === 'mermaidReady') this.mermaidResolve?.();
    else if (kind === 'mermaidFailed') this.mermaidReject?.(new Error(String(message.error || t('离线图表加载失败', 'Offline diagram failed to load'))));
    else if (kind === 'notice') this.setNotice(String(message.text), message.autoDismiss === true);
    else if (kind === 'hostCommand') {
      if (message.action === 'zoom' && typeof message.factor === 'number') {
        if (this.diagramViewer.open) this.diagramViewer.zoom(message.factor);
        else if (!document.querySelector('dialog[open]')) this.zoomBy(message.factor);
        return true;
      }
      if (message.action === 'closeAll') { void this.closeAll(String(message.requestID)); return true; }
      return this.command(String(message.action));
    }
    return true;
  }
  private applyPreferences(value: unknown): void {
    this.copyHighlight.clear();
    const before = this.preferences;
    this.preferences = normalizePreferences(value, this.preferences);
    byID<HTMLInputElement>('show-workspace-recents').checked = this.preferences.showWorkspaceRecents;
    setLanguage(this.preferences.locale); localizePage(); renderEmptyState();
    if (before.locale !== this.preferences.locale) this.git.localize();
    if (before.focusMode !== this.preferences.focusMode || before.focusEffect !== this.preferences.focusEffect || before.lineNumbers !== this.preferences.lineNumbers || before.shortcutHints !== this.preferences.shortcutHints || before.locale !== this.preferences.locale)
      for (const item of this.documents.values()) this.edit(item.id, { effects: preferencesEffect.of(this.preferences) });
    let fonts = document.getElementById('user-fonts'); if (!fonts) { fonts = document.createElement('style'); fonts.id = 'user-fonts'; document.head.append(fonts); }
    const rules = `@font-face{font-family:"Markfine Latin";src:local(${JSON.stringify(this.preferences.fontEnglish)});unicode-range:U+0000-024F,U+1E00-1EFF}@font-face{font-family:"Markfine CJK";src:local(${JSON.stringify(this.preferences.fontChinese)});unicode-range:U+0250-1DFF,U+2000-10FFFF}`;
    if (fonts.textContent !== rules) fonts.textContent = rules;
    this.workspaceBrowser.setPreferences(this.preferences.showAllFiles, this.preferences.timeZone); this.moveOutline(this.preferences.outlineSide, before.outlineSide !== this.preferences.outlineSide);
    this.moveNavigation(byID('files-panel'), this.preferences.filesSide, before.filesSide !== this.preferences.filesSide);
    this.applyLayout(); this.renderChrome(); if (this.reading) this.renderReading(); else if (Object.entries(this.preferences).some(([key, value]) => !['showWorkspaceRecents', 'focusMode', 'focusEffect', 'focusStrength'].includes(key) && value !== before[key as keyof typeof before])) this.scheduleCenter();
  }
  private displayTitle(item: EditorDocument): string { return item.path ? item.title : t('未命名', 'Untitled'); }
  private persistPreference(key: string, value: unknown, delay = 0): void {
    clearTimeout(this.preferenceTimers.get(key));
    if (delay) this.preferenceTimers.set(key, window.setTimeout(() => { this.preferenceTimers.delete(key); this.post('setPreference', { key, value }); }, delay));
    else this.post('setPreference', { key, value });
  }
  private get zoom(): number { return this.preferences[this.reading ? 'readZoom' : 'editZoom']; }
  private zoomBy(factor: number): void {
    if (!Number.isFinite(factor) || factor <= 0) return;
    const key = this.reading ? 'readZoom' : 'editZoom'; this.preferences[key] = Math.max(.5, Math.min(2, this.zoom * factor));
    this.applyLayout(); this.updateCount(); this.persistPreference(key, this.preferences[key], 200);
    // Commit CSS geometry in this input turn. Persistence must never be the repaint trigger.
    byID('main').getBoundingClientRect();
  }
  private applyLayout(): void {
    const root = document.documentElement;
    for (const side of ['left', 'right'] as const) {
      const width = this.preferences[side === 'left' ? 'leftWidth' : 'rightWidth'];
      const navigation = byID(side + '-navigation'); navigation.style.setProperty('--outline-width', `${width}px`);
      byID(side + '-resize').setAttribute('aria-valuenow', String(navigation.getBoundingClientRect().width || width));
    }
    root.style.setProperty('--outline-width', `${this.preferences[this.preferences.outlineSide === 'left' ? 'leftWidth' : 'rightWidth']}px`);
    root.style.setProperty('--content-zoom', String(this.zoom)); root.style.setProperty('--editor-height', `${byID('main').clientHeight}px`);
    root.style.setProperty('--focus-frost-strength', String(this.preferences.focusStrength / 100));
    root.style.setProperty('--line-spacing', String(this.preferences[this.reading ? 'readLineSpacing' : 'editLineSpacing']));
    root.style.setProperty('--body-line-height', String((this.reading || this.sourceEditing || this.active?.textFile ? bodyLineHeight : editingLineHeight) * this.preferences[this.reading ? 'readLineSpacing' : 'editLineSpacing']));
    root.dataset.appearance = this.preferences.appearance === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : this.preferences.appearance;
    root.dataset.theme = this.preferences[this.reading ? 'readTheme' : 'editTheme'];
    root.dataset.outlineSide = this.preferences.outlineSide;
    document.body.classList.toggle('line-numbers-on', this.preferences.lineNumbers); document.body.classList.toggle('source-mode', this.sourceEditing);
    byID('reader').classList.toggle('reader-line-numbers', this.preferences.lineNumbers); this.view?.requestMeasure();
    this.imageControls.refresh();
  }
  private scheduleCenter(): void {
    if (!this.active || this.reading || this.pointerSelecting || this.composing() || this.centerFrame ||this.view&&tableHasRange(this.view)) return;
    this.centerFrame = requestAnimationFrame(() => { this.centerFrame = 0; if (this.active && this.view && !this.reading && !this.pointerSelecting && !this.composing()) centerCaret(this.view); });
  }
  setReading(enabled: boolean): void {
    if (enabled === this.reading || this.composing() || enabled && (this.closing || !this.active || this.active.unsupported || this.pasteJob)) return;
    this.hideEditOptions(); dismissContextMenu();
    cancelAnimationFrame(this.centerFrame); this.centerFrame = 0;
    this.copyHighlight.clear();
    this.imageControls.select();
    this.documentTransition.cancel();
    this.rememberPosition(); this.resetSearchRoom(); this.positionJump++; this.findGeneration++; this.highlights.clear();
    if (enabled) {
      this.pin(this.active!);
      this.readingPosition = this.active!.state.selection.main.head;
      if (this.view) { this.active!.scroll = this.viewportSnapshot(); this.active!.scrollLeft = this.view.scrollDOM.scrollLeft; stopScroll(this.view.scrollDOM); }
      byID('find-panel').hidden = true;
      document.body.classList.remove('finding');
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); getSelection()?.removeAllRanges();
    } else if (this.active) this.active.readerScroll = byID('reader').scrollTop;
    this.reading = enabled;
    this.readingMatch = undefined;
    if (!byID('find-panel').hidden) { this.setFindMode(false); this.highlights.set(byID<HTMLInputElement>('query').value); }
    for (const item of this.documents.values()) this.lock(item);
    document.body.classList.toggle('reading', enabled);
    byID('editor').hidden = enabled; byID('reader').hidden = !enabled;
    this.applyLayout();
    if (enabled) { this.renderReading(); byID('reader').scrollTop = this.active!.readerScroll ?? 0; byID('reader').focus({ preventScroll: true }); }
    else {
      const item = this.active, view = this.view;
      if (view && item) {
        if (item.scroll) view.dispatch({ effects: item.scroll });
        view.focus();
        view.coordsAtPos(view.state.selection.main.head);
        view.scrollDOM.scrollLeft = item.scrollLeft ?? 0;
      }
    }
    this.renderChrome();
    if (!enabled && this.view) this.view.coordsAtPos(this.view.state.selection.main.head);
    this.post('readingMode', { enabled });
  }
  private renderReading(): void {
    const item = this.active; if (!item || !this.reading) return;
    if (this.readingDocument === item.state.doc && this.readingID === item.id && this.readingLocale === this.preferences.locale) return;
    this.readingDocument = item.state.doc; this.readingID = item.id; this.readingLocale = this.preferences.locale;
    const content = byID('reader-content');
    content.classList.toggle('text-preview', item.textFile);
    if (item.textFile) { content.replaceChildren(renderText(item.state.doc.toString(), item.language)); return; }
    content.innerHTML = renderDocument(item.state.doc.toString(), item.id, undefined, true);
    for (const node of content.querySelectorAll<HTMLElement>('[data-source-line]')) node.dataset.line = String(Number(node.dataset.sourceLine) + 1);
    for (const heading of headingTargets(item.state.doc.toString())) {
      const element = content.querySelector<HTMLElement>(`h${heading.level}[data-source-line="${heading.line}"]`);
      if (element) element.id = heading.id;
    }
    this.hydrate(content, item.id);
  }
  private async navigateFragment(fragment: string, immediate = false, reveal: () => void = () => {}): Promise<void> {
    if (!immediate) this.documentTransition.cancel();
    const item = this.active; if (!item || item.unsupported || !this.view || this.composing()) { reveal(); return; }
    const id = decodeFragment(fragment);
    const heading = id === null || id === '' ? undefined : headingTargets(item.state.doc.toString()).find(heading => heading.id === id);
    if (id === null || id !== '' && !heading) { this.setNotice(t('未找到链接指向的章节。', 'The linked section was not found.')); reveal(); return; }
    this.dismissResume(); this.pin(item); this.positionJump++; this.findGeneration++;
    if (!this.reading) {
      const position = heading ? item.state.doc.line(heading.line + 1).from : 0;
      this.view.dispatch({ selection: EditorSelection.cursor(position) });
      cancelAnimationFrame(this.centerFrame); this.centerFrame = 0;
      this.view.focus(); this.centerMatch(position, reveal, immediate); return;
    }
    this.renderReading();
    const reader = byID('reader'), content = byID('reader-content'), jump = this.positionJump, source = item.state.doc;
    const target = heading ? content.querySelector<HTMLElement>(`h${heading.level}[data-source-line="${heading.line}"]`) : content;
    if (!target) { reveal(); return; }
    const scroll = () => animateScroll(reader, heading ? reader.scrollTop + target.getBoundingClientRect().top - reader.getBoundingClientRect().top - 40 : 0, undefined, immediate ? 0 : undefined);
    scroll(); reveal();
    // Correct for local images/fonts/diagrams above the chapter, but never override a
    // subsequent wheel, tab, mode, find or TOC action while those resources finish.
    let timer = 0;
    const resources = Promise.all([document.fonts.ready, ...[...content.querySelectorAll('img')].map(image => image.decode().catch(() => {})), ...[...content.querySelectorAll<HTMLElement>('[data-diagram]')].map(diagram => this.diagramPromises.get(diagram))]);
    const ready = await Promise.race([resources.then(() => true), new Promise<boolean>(resolve => { timer = window.setTimeout(() => resolve(false), 5000); })]); clearTimeout(timer);
    if (ready && this.activeID === item.id && this.reading && item.state.doc === source && this.positionJump === jump) scroll();
  }
  private scrollReaderTo(element: HTMLElement): void {
    this.documentTransition.cancel();
    this.positionJump++; this.findGeneration++;
    const reader = byID('reader'); animateScroll(reader, reader.scrollTop + element.getBoundingClientRect().top - reader.getBoundingClientRect().top - 40);
  }
  private updateReadingOutline(): void {
    if (!this.reading || !this.active) return;
    const reader = byID('reader'), boundary = reader.getBoundingClientRect().top + reader.clientHeight * .25;
    let line = 1;
    for (const heading of byID('reader-content').querySelectorAll<HTMLElement>('[data-source-line]')) { if (heading.getBoundingClientRect().top > boundary) continue; line = Math.max(line, Number(heading.dataset.sourceLine) + 1); }
    const position = this.active.state.doc.line(Math.max(1, Math.min(line, this.active.state.doc.lines))).from;
    if (position !== this.readingPosition) { this.readingPosition = position; this.renderOutline(); }
  }
  private pin(item: EditorDocument): void { if (!item.unsupported && !item.closeLocked && item.preview) { item.preview = false; this.renderChrome(); } }
  private openWorkspaceFile(entry: WorkspaceEntry, generation: string, pin: boolean, created = false): void {
    if (this.closing || this.composing()) return;
    const requestID = newID(), current = this.active;
    this.latestOpenRequest = requestID; this.openRequests.clear();
    this.openRequests.set(requestID, { replaceID: !created && replaceablePreview(current, this.composing()) ? current!.id : undefined, pin, created });
    this.post('openWorkspaceEntry', { entryID: entry.id, generation, requestID });
  }
  private finishWorkspaceOpen(request: string, id: string): void {
    if (!request) return;
    const plan = this.openRequests.get(request); this.openRequests.delete(request);
    if (!id && plan?.created) this.setNotice(t('文件已创建，但未能打开。请从文件树重新打开。', 'The file was created but could not be opened. Open it from the file tree.'));
    const next = this.documents.get(id); if (next && plan?.pin) this.pin(next);
    const old = plan?.replaceID && this.documents.get(plan.replaceID);
    if (id && old && old.id !== id && replaceablePreview(old, this.composing())) this.retirePreview(old);
    this.cleanupStalePreviews(id);
  }
  private cleanupStalePreviews(retain: string): void {
    for (const id of this.stalePreviewIDs) {
      this.stalePreviewIDs.delete(id); const item = this.documents.get(id);
      if (item && id !== retain && replaceablePreview(item)) this.retirePreview(item);
    }
  }
  private retirePreview(item: EditorDocument): void {
    item.closeLocked = true; this.lock(item);
    void this.request('closeDocument', { documentID: item.id, revision: item.saves.revision }).then(result => {
      if (result.permitted === true) this.remove(item); else { item.closeLocked = false; this.lock(item); } this.renderChrome();
    });
  }
  private setSourceEditing(enabled: boolean, restoreFocus = true): boolean {
    if (this.reading || !this.active || this.active.unsupported || this.active.textFile || this.composing() || this.closing) return false;
    if (enabled === this.sourceEditing) return true;
    this.copyHighlight.clear();
    this.imageControls.select();
    this.documentTransition.cancel();
    this.findGeneration++; this.pendingMatch = undefined;
    if (this.view) stopScroll(this.view.scrollDOM);
    this.sourceEditing = enabled;
    for (const item of this.documents.values()) this.edit(item.id, { effects: [sourceModeEffect.of(enabled), item.sourceStyles.reconfigure(enabled && !item.textFile ? markdownSourceHighlighting : [])] });
    this.applyLayout(); this.renderChrome();
    if (restoreFocus && this.view && (enabled || !focusTableSelection(this.view))) this.view.focus();
    return true;
  }
  private moveOutline(side: 'left' | 'right', animate: boolean): void {
    this.moveNavigation(byID('outline-panel'), side, animate);
  }
  private moveNavigation(panel: HTMLElement, side: 'left' | 'right', animate: boolean): void {
    const target = byID(side === 'left' ? 'left-navigation' : 'right-navigation'); if (panel.parentElement === target) return;
    const before = panel.getBoundingClientRect(); target.append(panel); document.documentElement.dataset.outlineSide = side;
    const after = panel.getBoundingClientRect();
    if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const motion = panel.animate([{ transform: `translate(${before.left - after.left}px,${before.top - after.top}px)`, opacity: .65 }, { transform: 'translate(0,0)', opacity: 1 }], { duration: 420, easing: 'cubic-bezier(.18,.75,.2,1)' });
      window.setTimeout(() => motion.finish(), 430);
    }
  }

  private async closeTabs(id: string, scope: TabCloseScope): Promise<void> {
    for (const target of closeTargets([...this.documents.keys()].filter(id => !this.stalePreviewIDs.has(id)), id, scope)) if (!await this.closeTab(target)) break;
  }
  private rememberPosition(): void {
    const item = this.active; if (!item || item.unsupported) return;
    let line = item.state.doc.lineAt(item.state.selection.main.head).number, fraction = 0;
    if (this.reading) {
      const boundary = byID('reader').getBoundingClientRect().top;
      const blocks = [...byID('reader-content').querySelectorAll<HTMLElement>(':scope > [data-source-line]')];
      const block = blocks.find(block => block.getBoundingClientRect().bottom > boundary + 1);
      if (block) { line = Number(block.dataset.sourceLine) + 1; const rect = block.getBoundingClientRect(); fraction = Math.max(0, Math.min(1, (boundary - rect.top) / Math.max(1, rect.height))); }
    }
    this.post('rememberPosition', { documentID: item.id, mode: this.reading ? 'read' : 'edit', line, fraction });
  }
  private dismissResume(): void { clearTimeout(this.resumeTimer); byID('resume-position').hidden = true; }
  private offerResume(item: EditorDocument): void {
    if (!item.resume || item.resumeShown || item.unsupported) return;
    item.resumeShown = true;
    byID('resume-position').textContent = item.resume.mode === 'read' ? t('继续上次阅读 →', 'Resume reading →') : t(`返回上次编辑的第 ${item.resume.line} 行 →`, `Return to line ${item.resume.line} →`);
    byID('resume-position').hidden = false; this.resumeTimer = window.setTimeout(() => this.dismissResume(), 5000);
  }
  private async resumePosition(): Promise<void> {
    const item = this.active, saved = item?.resume; if (!item || !saved || this.composing()) return;
    this.dismissResume(); const line = item.state.doc.line(Math.max(1, Math.min(saved.line, item.state.doc.lines)));
    if (saved.mode === 'read') {
      this.setReading(true); const jump = ++this.positionJump, id = item.id;
      const content = byID('reader-content'); let timer = 0;
      const resources = Promise.all([document.fonts.ready, ...[...content.querySelectorAll('img')].map(image => image.decode().catch(() => {})), ...[...content.querySelectorAll<HTMLElement>('[data-diagram]')].map(diagram => this.diagramPromises.get(diagram))]);
      const ready = await Promise.race([resources.then(() => true), new Promise<boolean>(resolve => { timer = window.setTimeout(() => resolve(false), 3000); })]); clearTimeout(timer);
      if (this.activeID !== id || !this.reading || jump !== this.positionJump) return;
      if (!ready) { this.setNotice(t('内容仍在加载，未执行位置跳转。', 'Content is still loading. The position jump was not performed.')); return; }
      const block = this.readerBlock(line.from), reader = byID('reader');
      if (block) animateScroll(reader, reader.scrollTop + block.getBoundingClientRect().top - reader.getBoundingClientRect().top + block.offsetHeight * saved.fraction);
    } else {
      this.setReading(false); this.edit(item.id, { selection: EditorSelection.cursor(line.from) }); this.view?.focus(); this.centerMatch(line.from, () => {});
    }
  }
  private showRecentOpenNotice(text: string, id = ''): void {
    clearTimeout(this.recentNoticeTimer);
    this.missingRecentID = this.recentItems.some(item => item.id === id) ? id : '';
    byID('remove-missing-recent').hidden = !this.missingRecentID;
    byID('recent-open-notice-text').textContent = text;
    byID('recent-open-notice').hidden = !text;
    if (text) this.recentNoticeTimer = window.setTimeout(() => this.showRecentOpenNotice(''), 5000);
  }
  private renderRecent(items: RecentItem[]): void {
    this.recentItems = items;
    const ids = new Set(items.map(item => item.id));
    if (this.missingRecentID && !ids.has(this.missingRecentID)) {
      this.missingRecentID = '';
      byID('remove-missing-recent').hidden = true;
    }
    this.selectedRecents = new Set([...this.selectedRecents].filter(id => ids.has(id)));
    byID('recent-list').replaceChildren(); byID('recent-empty').hidden = items.length > 0;
    byID('recent-actions').hidden = !this.managingRecents;
    byID('manage-recents').textContent = this.managingRecents ? t('完成', 'Done') : t('整理', 'Manage');
    this.updateRecentSelectionControls();
    for (const item of items) {
      const row = document.createElement('div'); row.className = 'recent-row';
      if (this.managingRecents) {
        const check = document.createElement('input'); check.type = 'checkbox'; check.dataset.recentId = item.id; check.checked = this.selectedRecents.has(item.id);
        check.setAttribute('aria-label', `${t('选择', 'Select')} ${item.name}`);
        check.onchange = () => { if (check.checked) this.selectedRecents.add(item.id); else this.selectedRecents.delete(item.id); this.updateRecentSelectionControls(); };
        row.append(check);
      }
      const button = document.createElement('button'); button.className = 'recent-item'; button.title = item.path;
      const directory = item.directory === true;
      button.setAttribute('aria-label', `${item.name} — ${directory ? t('文件夹', 'Folder') : t('文件', 'File')}`);
      const label = document.createElement('span'); label.className = 'recent-label';
      const name = document.createElement('span'), path = document.createElement('small'); name.textContent = item.name; path.textContent = item.path;
      label.append(name, path); button.append(fileIcon(fileKind(item.name, directory)), label);
      button.onclick = event => { if (event.detail <= 1) this.post('openRecent', { entryID: item.id }); }; row.append(button);
      const remove = document.createElement('button'); remove.className = 'recent-remove'; remove.textContent = '×'; remove.setAttribute('aria-label', `${t('移除记录', 'Remove record')} ${item.name}`);
      remove.onclick = () => this.post('removeRecent', { entryIDs: [item.id] }); row.append(remove); byID('recent-list').append(row);
    }
  }
  private updateRecentSelectionControls(): void {
    byID<HTMLButtonElement>('remove-recents').disabled = !this.selectedRecents.size;
    byID<HTMLButtonElement>('select-recents').disabled = !this.recentItems.length;
    byID('select-recents').textContent = this.recentItems.length && this.selectedRecents.size === this.recentItems.length ? t('取消全选', 'Deselect all') : t('全选', 'Select all');
  }
  async exportSnapshot(id: string): Promise<{ html: string; resources: string[] }> {
    const item = this.documents.get(id); if (!item || item.unsupported || item.imageLocked || this.composing()) throw new Error(t('当前文档暂时无法导出', 'The document cannot be exported right now'));
    return item.textFile ? textSnapshot(item.state.doc.toString()) : exportHTML(item.state.doc.toString(), id, () => this.ensureMermaid(), undefined, true);
  }
}
const application = new EditorApplication();
globalThis.markfine = { receive: message => application.receive(message), prepareSnapshot: migrateImageReferences, stagedReferences,imageSources,replaceImageDestinations, exportSnapshot: id => application.exportSnapshot(id) };
application.post('ready');
