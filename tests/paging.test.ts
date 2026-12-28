import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// Execute the production module against a stand-in for the database. No network.
const source = fs.readFileSync(new URL('../src/lib/data.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  fileName: 'data.ts',
}).outputText;
type DataModule = typeof import('../src/lib/data.ts');
type Row = Record<string, unknown>;

/** SQL only promises the order that was asked for: rows that tie may come back in any order, and in a different
 *  one for every request. This server uses that freedom, so paging is only safe when no two rows can tie. */
function server(tables: Record<string, Row[]>) {
  const requests = new Map<string, number>();
  const client = {
    from(table: string) {
      const orders: { column: string; up: boolean }[] = [];
      const filters: ((row: Row) => boolean)[] = [];
      let from = 0;
      let to = 999;
      let single = false;
      const query = {
        select() { return query; },
        eq(column: string, value: unknown) { filters.push((row) => row[column] === value); return query; },
        is(column: string, value: unknown) { filters.push((row) => row[column] === value); return query; },
        order(column: string, options?: { ascending?: boolean }) { orders.push({ column, up: options?.ascending ?? true }); return query; },
        limit(count: number) { to = count - 1; return query; },
        range(first: number, last: number) { from = first; to = Math.min(last, first + 999); return query; },
        maybeSingle() { single = true; return query; },
        then(resolve: (response: { data: unknown; error: null }) => unknown) {
          const request = (requests.get(table) ?? 0) + 1;
          requests.set(table, request);
          const rows = (tables[table] ?? []).filter((row) => filters.every((keep) => keep(row)));
          if (request % 2 === 0) rows.reverse();
          rows.sort((a, b) => {
            for (const { column, up } of orders) {
              const [x, y] = [String(a[column]), String(b[column])];
              if (x !== y) return (x < y ? -1 : 1) * (up ? 1 : -1);
            }
            return 0;
          });
          const page = rows.slice(from, to + 1);
          return Promise.resolve({ data: single ? page[0] ?? null : page, error: null }).then(resolve);
        },
      };
      return query;
    },
  };
  const cjs = { exports: {} };
  vm.runInNewContext(compiled, {
    module: cjs,
    exports: cjs.exports,
    require(name: string) {
      if (name === './supabase/client') return { supabaseBrowser: () => client };
      if (name === 'react') return {};
      throw new Error(`Unexpected production import: ${name}`);
    },
  }, { filename: 'data.transpiled.cjs' });
  return { data: cjs.exports as DataModule, requests };
}

const GROUP = 'group-1';
// Three pages of expenses from one day, saved at the same moment, so only the id tells them apart.
const expenses = Array.from({ length: 2500 }, (_, i) => ({
  id: `expense-${String((i * 1009) % 2500).padStart(4, '0')}`, group_id: GROUP, deleted_at: null,
  expense_date: '2026-01-15', created_at: '2026-01-15T12:00:00Z', amount_cents: i + 1,
}));
const tables = { groups: [{ id: GROUP, name: 'Trip' }], expenses };

for (const [screen, load] of [
  ['dashboard, groups, search and money home', async (data: DataModule) => (await data.loadOverview()).expenses],
  ['group page', async (data: DataModule) => (await data.loadGroup(GROUP))!.expenses],
] as const) {
  test(`${screen}: reading the history in pages returns every expense exactly once`, async () => {
    const { data, requests } = server(tables);
    const loaded = await load(data);
    assert.equal(requests.get('expenses'), 3, 'the history takes three pages');
    const missing = expenses.length - new Set(loaded.map((e) => e.id)).size;
    assert.equal(missing, 0, `${missing} expenses never arrived, and as many others arrived twice`);
    assert.equal(loaded.length, expenses.length);
    assert.equal(loaded.reduce((sum, e) => sum + e.amount_cents, 0), expenses.reduce((sum, e) => sum + e.amount_cents, 0));
  });
}
