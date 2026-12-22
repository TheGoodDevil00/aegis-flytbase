export class RetainedStore {
  private byTopic = new Map<string, unknown>();

  set(topic: string, payload: unknown): void {
    this.byTopic.set(topic, payload);
  }

  get(topic: string): unknown {
    return this.byTopic.get(topic);
  }

  entriesByPrefix(prefix: string): Array<[string, unknown]> {
    const out: Array<[string, unknown]> = [];
    for (const [k, v] of this.byTopic.entries()) {
      if (k.startsWith(prefix)) out.push([k, v]);
    }
    return out;
  }

  clear(): void {
    this.byTopic.clear();
  }
}
