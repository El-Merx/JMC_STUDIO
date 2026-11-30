/**
 * JMC SIGNAL EDIT II — 100-Step Undo/Redo History Stack with labels and optional coalescing.
 */

export interface HistoryEntry<T> {
  label: string;
  timestamp: number;
  state: T;
  coalesceKey?: string;
}

export class UndoHistory<T> {
  private readonly maxSteps: number;
  private past: HistoryEntry<T>[] = [];
  private future: HistoryEntry<T>[] = [];

  constructor(maxSteps = 100) {
    this.maxSteps = Math.max(10, Math.min(500, maxSteps));
  }

  push(prevState: T, label: string, coalesceKey?: string, coalesceWindowMs = 600): void {
    const now = Date.now();
    const top = this.past[this.past.length - 1];
    if (coalesceKey && top && top.coalesceKey === coalesceKey && now - top.timestamp <= coalesceWindowMs) {
      top.timestamp = now;
      top.label = label;
      this.future.length = 0;
      return;
    }
    this.past.push({ label, timestamp: now, state: prevState, coalesceKey });
    if (this.past.length > this.maxSteps) {
      this.past.shift();
    }
    this.future.length = 0;
  }

  undo(currentState: T): { state: T; label: string } | null {
    const entry = this.past.pop();
    if (!entry) return null;
    this.future.push({ label: entry.label, timestamp: Date.now(), state: currentState });
    return { state: entry.state, label: entry.label };
  }

  redo(currentState: T): { state: T; label: string } | null {
    const entry = this.future.pop();
    if (!entry) return null;
    this.past.push({ label: entry.label, timestamp: Date.now(), state: currentState });
    return { state: entry.state, label: entry.label };
  }

  canUndo(): boolean { return this.past.length > 0; }
  canRedo(): boolean { return this.future.length > 0; }
  undoLabel(): string | null { return this.past[this.past.length - 1]?.label ?? null; }
  redoLabel(): string | null { return this.future[this.future.length - 1]?.label ?? null; }
  get depth(): number { return this.past.length; }
  clear(): void { this.past.length = 0; this.future.length = 0; }
}
