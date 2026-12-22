import { ALL_BUG_IDS, BUG_CATALOG } from '@cockpit/protocol';
import type { BugId, BugMetadata } from '@cockpit/protocol';

const VALID_IDS = new Set<string>(ALL_BUG_IDS);

export class BugRegistry {
  private active = new Set<BugId>();
  private listeners = new Set<(active: BugId[]) => void>();

  onChange(cb: (active: BugId[]) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private emit(): BugId[] {
    const ids = Array.from(this.active);
    for (const cb of this.listeners) cb(ids);
    return ids;
  }

  isValidId(id: unknown): id is BugId {
    return typeof id === 'string' && VALID_IDS.has(id);
  }

  isEnabled(id: BugId): boolean {
    return this.active.has(id);
  }

  activeIds(): BugId[] {
    return Array.from(this.active);
  }

  headerValue(): string {
    return Array.from(this.active).join(',');
  }

  enable(id: BugId): BugId[] {
    this.active.add(id);
    return this.emit();
  }

  disable(id: BugId): BugId[] {
    this.active.delete(id);
    return this.emit();
  }

  setOnly(ids: BugId[]): BugId[] {
    this.active = new Set(ids.filter((id) => VALID_IDS.has(id)));
    return this.emit();
  }

  clear(): BugId[] {
    this.active.clear();
    return this.emit();
  }

  list(): { active: BugId[]; catalog: BugMetadata[] } {
    return { active: Array.from(this.active), catalog: BUG_CATALOG };
  }
}
