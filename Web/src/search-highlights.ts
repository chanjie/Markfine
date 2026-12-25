import { literalPattern } from './commands';

// Highlight ranges are presentation only. They never rewrite the editor's DOM or selection.
interface HighlightRegistry { set(name: string, value: unknown): void; delete(name: string): void }
interface HighlightValue { priority: number }
const registry = () => (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
const blocks = '.cm-line,.text-preview-line,p,h1,h2,h3,h4,h5,h6,li,th,td,pre';
const chrome = 'button,svg,small,.diagram-tools,.syntax-marker,.link-syntax:not(.expanded),.list-bullet';
const paintedRangeLimit = 20_000;

function* textGroups(root: HTMLElement, include: (block: HTMLElement) => boolean = () => true): Iterable<Text[]> {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let owner: HTMLElement | null = null, nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest(chrome)) continue;
    const block = node.parentElement?.closest<HTMLElement>(blocks) ?? null;
    if (block !== owner) {
      if (nodes.length) yield nodes;
      nodes = []; owner = block;
    }
    if (block && root.contains(block) && include(block)) nodes.push(node as Text);
  }
  if (nodes.length) yield nodes;
}

function rangeLocator(nodes: Text[]): (from: number, to: number) => Range {
  const ends: number[] = [];
  let length = 0;
  for (const node of nodes) ends.push(length += node.length);
  const locate = (offset: number) => {
    let low = 0, high = ends.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (ends[mid] < offset) low = mid + 1; else high = mid;
    }
    return { node: nodes[low], offset: offset - (low ? ends[low - 1] : 0) };
  };
  return (from, to) => {
    const start = locate(from), end = locate(to);
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  };
}
function* textRanges(nodes: Text[], query: string): Iterable<Range> {
  const range = rangeLocator(nodes);
  for (const match of nodes.map(node => node.data).join('').matchAll(literalPattern(query)))
    yield range(match.index, match.index + match[0].length);
}

/** A verified projection of rendered text avoids guessing between identical words. */
export function projectedRange(block: HTMLElement, text: string, from: number, to: number): Range | undefined {
  for (const group of textGroups(block)) {
    const displayed = group.map(node => node.data).join('');
    // Tight list items and code blocks may add a trailing structural newline.
    if (displayed.trimEnd() !== text.trimEnd() || from < 0 || to > displayed.length) continue;
    return rangeLocator(group)(from, to);
  }
}

export class SearchHighlights {
  private query = '';
  private frame = 0;
  private blinkTimer = 0;
  private current?: () => Range | undefined;
  private timer = 0;

  constructor(private scope: () => HTMLElement, private multilineRanges?: (query: string) => Iterable<Range>) {
    const main = document.getElementById('main')!;
    new MutationObserver(() => this.schedule()).observe(main, { childList: true, subtree: true, characterData: true });
    main.addEventListener('scroll', () => this.schedule(), { capture: true, passive: true });
  }
  set(query: string): void {
    if (!query) { this.clear(); return; }
    this.query = query;
    this.current = undefined;
    this.stopBlink();
    registry()?.delete('markfine-current');
    this.schedule();
  }
  clear(): void {
    this.query = ''; this.current = undefined;
    clearTimeout(this.timer); cancelAnimationFrame(this.frame); this.timer = 0; this.frame = 0;
    this.stopBlink();
    registry()?.delete('markfine-matches'); registry()?.delete('markfine-current');
  }
  locate(resolve: () => Range | undefined): void {
    this.current = resolve;
    this.schedule();
  }
  schedule(): void {
    if (!this.query || this.frame || this.timer) return;
    const refresh = () => {
      clearTimeout(this.timer); cancelAnimationFrame(this.frame); this.timer = 0; this.frame = 0;
      this.refresh();
    };
    this.frame = requestAnimationFrame(refresh);
    this.timer = window.setTimeout(refresh, 80);
  }
  refresh(): void {
    const api = registry(), Constructor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => HighlightValue }).Highlight;
    if (!api || !Constructor || !this.query) return;
    const scope = this.scope();
    const reader = scope.closest('.reader');
    const scanWindow = reader?.getBoundingClientRect();
    const visibility = new Map<HTMLElement, boolean>();
    const include = (block: HTMLElement) => {
      if (!scanWindow) return true;
      const cached = visibility.get(block);
      if (cached !== undefined) return cached;
      const box = block.getBoundingClientRect();
      const visible = box.bottom >= scanWindow.top - 60 && box.top <= scanWindow.bottom + 60;
      visibility.set(block, visible);
      return visible;
    };
    const current = this.current?.();
    const ranges: Range[] = [];
    if (reader && this.query.includes('\n') && this.multilineRanges) {
      for (const range of this.multilineRanges(this.query)) {
        if (ranges.length >= paintedRangeLimit) break;
        ranges.push(range);
      }
    } else {
      for (const group of textGroups(scope, include)) {
        for (const range of textRanges(group, this.query)) {
          if (ranges.length >= paintedRangeLimit) break;
          ranges.push(range);
        }
        if (ranges.length >= paintedRangeLimit) break;
      }
    }
    api.set('markfine-matches', new Constructor(...ranges));
    const emphasized = new Constructor(...(current ? [current] : []));
    emphasized.priority = 1;
    api.set('markfine-current', emphasized);
  }
  matchRange(block: HTMLElement, ordinal: number): Range | undefined {
    if (!this.query || ordinal < 0) return;
    for (const group of textGroups(block)) {
      for (const range of textRanges(group, this.query)) if (ordinal-- === 0) return range;
    }
  }
  flash(): void {
    this.stopBlink();
    this.refresh();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let count = 0;
    const pulse = () => {
      document.documentElement.classList.toggle('search-flash-on', count++ % 2 === 0);
      if (count < 6) this.blinkTimer = window.setTimeout(pulse, 180); else this.stopBlink();
    };
    pulse();
  }
  private stopBlink(): void {
    clearTimeout(this.blinkTimer);
    document.documentElement.classList.remove('search-flash-on');
  }
}
