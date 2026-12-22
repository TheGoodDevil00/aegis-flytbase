const API_URL = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/$/, '');

async function fetchJsonOk(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} from ${init?.method ?? 'GET'} ${url}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function main(): Promise<void> {
  const [cmd = 'list', ...args] = process.argv.slice(2);

  try {
    if (cmd === 'list') {
      const res = (await fetchJsonOk(`${API_URL}/api/dev/bugs`)) as {
        active: string[];
        catalog: Array<{ id: string; level: number; title: string }>;
      };
      const active = new Set(res.active ?? []);
      console.log('Active bugs:', res.active.length ? res.active.join(', ') : '(none)');
      for (const b of res.catalog ?? []) {
        console.log(`  [${active.has(b.id) ? 'ON ' : 'OFF'}] L${b.level} ${b.id} — ${b.title}`);
      }
      return;
    }

    if (cmd === 'clear') {
      const res = await fetchJsonOk(`${API_URL}/api/dev/bugs`, { method: 'DELETE' });
      console.log('Cleared all bugs:', JSON.stringify(res));
      return;
    }

    if (cmd === 'enable' || cmd === 'disable') {
      if (args.length === 0) {
        console.error(`Usage: npm run bug -- ${cmd} <BUG_ID> [BUG_ID...]`);
        process.exitCode = 1;
        return;
      }
      for (const id of args) {
        const res = await fetchJsonOk(`${API_URL}/api/dev/bugs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, enabled: cmd === 'enable' }),
        });
        console.log(`${cmd} ${id}:`, JSON.stringify(res));
      }
      return;
    }

    console.error('Unknown command. Use: list | enable <ID...> | disable <ID...> | clear');
    process.exitCode = 1;
  } catch (err) {
    console.error(`bug-cli error: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

void main();
