import { Text } from '@codemirror/state';
import { migrateImageReferences } from './migration';
import { newID } from './protocol';
import { t } from './localization';
import { encodedTextBytes } from './text-document';

export interface Context { protocolVersion: 1; sessionID: string; capability: string }
export type Outcome = 'success' | 'failure' | 'cancelled' | 'conflict' | 'unconfirmed';
export type SaveState = 'loaded' | 'saving' | 'saved' | 'failure' | 'cancelled' | 'conflict' | 'unconfirmed';
export type Transport = (body: Record<string, unknown>) => void;
interface Pending { requestID: string; revision: number; text: Text; lineEndings: string; timer: ReturnType<typeof setTimeout> }

export class SaveMachine {
  current: Text;
  baseline: Text;
  revision = 0;
  pending: Pending | null = null;
  queued = false;
  state: SaveState = 'loaded';
  error = '';
  lineSeparator = '\n';
  encoding = 'UTF-8';
  serialize?: (text: Text) => string;
  private currentLineEndings = '';
  private savedLineEndings = '';
  private listeners = new Set<() => void>();

  constructor(readonly context: Context, readonly documentID: string, initial: Text, private readonly send: Transport,
    private readonly timeoutMS = 60_000, private readonly makeID = newID) { this.current = this.baseline = initial; }
  get dirty(): boolean { return this.currentLineEndings !== this.savedLineEndings || !this.current.eq(this.baseline); }
  get lineEndingKey(): string { return this.currentLineEndings; }
  initializeLineEndings(key: string): void { this.currentLineEndings = this.savedLineEndings = key; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private fields() { const { protocolVersion, sessionID, capability } = this.context; return { protocolVersion, sessionID, capability }; }
  private changed(): void {
    this.send({ ...this.fields(), kind: 'state', documentID: this.documentID, revision: this.revision, dirty: this.dirty, pending: this.pending !== null });
    for (const listener of this.listeners) listener();
  }
  edited(text: Text, lineEndings = this.currentLineEndings): void {
    if ((text === this.current || text.eq(this.current)) && lineEndings === this.currentLineEndings) return;
    this.current = text; this.currentLineEndings = lineEndings; this.revision++; this.changed();
  }
  reloaded(text: Text, endings: string, encoding: string, separator: string): void {
    if (this.pending) throw new Error('Cannot reload during a pending save');
    this.current = this.baseline = text;
    this.currentLineEndings = this.savedLineEndings = endings;
    this.encoding = encoding; this.lineSeparator = separator;
    this.queued = false; this.error = ''; this.state = 'loaded';
    this.revision++; this.changed();
  }
  acceptExternalBaseline(text: Text, endings: string, encoding: string, separator: string): void {
    if (this.pending) throw new Error('Cannot update the save baseline during a pending save');
    this.baseline = text; this.savedLineEndings = endings;
    this.encoding = encoding; this.lineSeparator = separator;
    this.error = ''; this.state = 'loaded'; this.queued = false; this.changed();
  }
  requestSave(): void {
    if (this.pending) { this.queued = true; this.changed(); return; }
    const requestID = this.makeID(), text = this.current, revision = this.revision;
    const snapshot = this.serialize ? this.serialize(text) : this.lineSeparator === '\n' ? text.toString() : text.toString().replace(/\n/g, this.lineSeparator);
    if (encodedTextBytes(snapshot, this.encoding) > 16 * 1_048_576) {
      this.state = 'failure'; this.error = t('文本超过 16 MiB 的保存上限，当前编辑已保留。', 'The text exceeds the 16 MiB save limit. Your edits are retained.'); this.changed(); return;
    }
    const timer = setTimeout(() => {
      if (this.pending?.requestID !== requestID) return;
      this.state = 'unconfirmed'; this.error = t('保存结果未确认，请保留文档，不要强制关闭', 'Save unconfirmed. Keep the document open; do not force quit'); this.changed();
    }, this.timeoutMS);
    this.pending = { requestID, revision, text, lineEndings: this.currentLineEndings, timer }; this.state = 'saving'; this.error = ''; this.changed();
    this.send({ ...this.fields(), kind: 'save', documentID: this.documentID, requestID, revision,
      snapshot });
  }
  accepts(value: Record<string, unknown>): boolean {
    const pending = this.pending;
    return !!pending && value.kind === 'saveReceipt' && value.protocolVersion === 1 && value.sessionID === this.context.sessionID &&
      value.documentID === this.documentID && value.requestID === pending.requestID && value.revision === pending.revision &&
      ['success', 'failure', 'cancelled', 'conflict', 'unconfirmed'].includes(String(value.outcome));
  }
  receive(value: Record<string, unknown>): boolean {
    if (!this.accepts(value)) return false;
    const pending = this.pending!;
    this.error = typeof value.error === 'string' ? value.error : '';
    if (value.outcome === 'unconfirmed') { clearTimeout(pending.timer); this.state = 'unconfirmed'; this.changed(); return true; }
    clearTimeout(pending.timer); this.pending = null;
    this.state = value.outcome === 'success' ? 'saved' : value.outcome as SaveState;
    if (value.outcome === 'success') {
      const mapping = (value.migration ?? {}) as Record<string, string>;
      this.baseline = Text.of(migrateImageReferences(pending.text.toString(), mapping).split('\n'));
      this.savedLineEndings = pending.lineEndings;
    }
    const drain = this.queued && value.outcome === 'success' && this.dirty;
    this.queued = false;
    if (drain) this.requestSave(); else this.changed();
    return true;
  }
  async saveForClose(): Promise<boolean> {
    if (this.pending) return false;
    return new Promise(resolve => {
      const unsubscribe = this.subscribe(() => {
        if (this.state === 'unconfirmed' || (!this.pending && this.state !== 'saving')) {
          unsubscribe(); resolve(this.state === 'saved' && !this.dirty && !this.pending);
        }
      });
      this.requestSave();
    });
  }
  dispose(): void { if (this.pending) clearTimeout(this.pending.timer); this.listeners.clear(); }
}
export async function protectClose(machine: SaveMachine, choose: () => Promise<'save' | 'discard' | 'cancel'>): Promise<boolean> {
  if (machine.pending) return false;
  if (!machine.dirty) return true;
  const atDecision = machine.current;
  const endingsAtDecision = machine.lineEndingKey;
  const decision = await choose();
  if (decision === 'cancel' || machine.pending) return false;
  if (decision === 'discard') return machine.current.eq(atDecision) && machine.lineEndingKey === endingsAtDecision;
  return machine.saveForClose();
}
export async function protectCloseAll(machines: SaveMachine[], choose: (machine: SaveMachine) => Promise<'save' | 'discard' | 'cancel'>): Promise<boolean> {
  const approved: { machine: SaveMachine; text: Text; endings: string }[] = [];
  for (const machine of machines) {
    if (!await protectClose(machine, () => choose(machine))) return false;
    approved.push({ machine, text: machine.current, endings: machine.lineEndingKey });
  }
  return approved.every(({ machine, text, endings }) => !machine.pending && machine.current.eq(text) && machine.lineEndingKey === endings);
}
