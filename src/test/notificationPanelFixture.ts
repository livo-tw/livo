type Row = Record<string, unknown>;
export function notificationQuery(rows: Row[], onWrite?: (data: unknown) => void, unavailable = false) {
  let result = [...rows], from = 0, size = 1000, head = false;
  let changes: Row | undefined;
  const sort: string[] = [];
  const query = {
    select: (_: string, options?: { head?: boolean }) => { head = !!options?.head; return query; },
    eq: (col: string, value: unknown) => { result = result.filter(r => r[col] === value); return query; },
    neq: (col: string, value: unknown) => { result = result.filter(r => r[col] !== value); return query; },
    in: (col: string, values: unknown[]) => { result = result.filter(r => values.includes(r[col])); return query; },
    gt: (col: string, value: string) => { result = result.filter(r => String(r[col]) > value); return query; },
    order: (col: string, opts?: { ascending?: boolean }) => { sort.push((opts?.ascending === false ? '-' : '') + col); return query; },
    range: (low: number, high: number) => { from = low; size = high - low + 1; return query; },
    limit: (n: number) => { size = n; return query; },
    update: (data: Row) => { onWrite?.(data); changes = data; return query; },
    then: (resolve: (value: unknown) => void) => {
      if (unavailable) return resolve({ data: null, error: { message: 'offline' } });
      result.sort((a,b) => {
        for (const key of sort) {
          const col = key.replace(/^-/, '');
          const diff = String(a[col]).localeCompare(String(b[col]));
          if (diff) return key.startsWith('-') ? -diff : diff;
        }
        return 0;
      });
      if (changes) for (const row of result) Object.assign(row, changes);
      resolve({ data: head ? null : result.slice(from, from + size), error: null, count: result.length });
    },
  };
  return query;
}
