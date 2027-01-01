/**
 * A tiny in-memory stand-in for the Supabase client.
 *
 * WHY: chained vi.fn() mocks only prove that methods were called. This applies
 * filters to real rows, so a test can check what happened to the data, such as
 * whether another user's rows were left alone.
 *
 * It supports only what the tested routes use. select() ignores its column
 * list, so put any joined data directly on the row.
 */
type Row = Record<string, any>;
type Result = { data: any; error: { message: string } | null };
type Operation = "select" | "insert" | "update" | "delete";

export function createFakeSupabase(tables: Record<string, Row[]> = {}) {
  const failures = new Set<string>();
  const uploads: { path: string; contentType?: string }[] = [];
  const removed: string[] = [];
  let nextId = 1;

  class Query implements PromiseLike<Result> {
    private op: Operation = "select";
    private payload: Row | Row[] | null = null;
    private filters: ((row: Row) => boolean)[] = [];
    private sort: { column: string; ascending: boolean } | null = null;
    private window: [number, number] | null = null;
    private one = false;
    private optional = false;

    constructor(private table: string) {}

    select(_columns?: string) {
      return this;
    }
    insert(payload: Row | Row[]) {
      this.op = "insert";
      this.payload = payload;

      return this;
    }
    update(payload: Row) {
      this.op = "update";
      this.payload = payload;

      return this;
    }
    delete() {
      this.op = "delete";

      return this;
    }
    eq(column: string, value: unknown) {
      this.filters.push((row) => row[column] === value);

      return this;
    }
    in(column: string, values: unknown[]) {
      this.filters.push((row) => values.includes(row[column]));

      return this;
    }
    /** Supports only simple "column.eq.value,column.eq.value" expressions. */
    or(expression: string) {
      const options = expression.split(",").map((part) => part.split(".eq."));

      this.filters.push((row) =>
        options.some(([column, value]) => String(row[column]) === value),
      );

      return this;
    }
    /** Case-insensitive match; supports the "_" and "%" wildcards. */
    ilike(column: string, pattern: string) {
      const source = pattern.replace(
        /\\(.)|([_%])|([^\w\s])/g,
        (_m, escaped, wildcard, symbol) =>
          wildcard
            ? wildcard === "%"
              ? ".*"
              : "."
            : (escaped ?? `\\${symbol}`),
      );
      const regex = new RegExp(`^${source}$`, "i");

      this.filters.push((row) => regex.test(String(row[column] ?? "")));

      return this;
    }
    order(column: string, options: { ascending?: boolean } = {}) {
      this.sort = { column, ascending: options.ascending ?? true };

      return this;
    }
    range(from: number, to: number) {
      this.window = [from, to];

      return this;
    }
    limit(count: number) {
      return this.range(0, count - 1);
    }
    single() {
      this.one = true;

      return this;
    }
    maybeSingle() {
      this.one = true;
      this.optional = true;

      return this;
    }

    then<A = Result, B = never>(
      onFulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
      onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
    ): PromiseLike<A | B> {
      return Promise.resolve()
        .then(() => this.run())
        .then(onFulfilled, onRejected);
    }

    private run(): Result {
      if (failures.has(`${this.table}.${this.op}`)) {
        return { data: null, error: { message: "Simulated database error" } };
      }

      const rows = (tables[this.table] ??= []);
      let result: Row[];

      if (this.op === "insert") {
        const incoming = Array.isArray(this.payload)
          ? this.payload
          : [this.payload ?? {}];

        result = incoming.map((row) => ({ id: `new-${nextId++}`, ...row }));
        rows.push(...result);
      } else {
        result = rows.filter((row) => this.filters.every((f) => f(row)));

        if (this.op === "update") {
          result.forEach((row) => Object.assign(row, this.payload));
        }
        if (this.op === "delete") {
          tables[this.table] = rows.filter((row) => !result.includes(row));
        }
      }

      if (this.sort) {
        const { column, ascending } = this.sort;

        result = [...result].sort(
          (a, b) => (a[column] < b[column] ? -1 : 1) * (ascending ? 1 : -1),
        );
      }
      if (this.window) {
        result = result.slice(this.window[0], this.window[1] + 1);
      }
      if (this.optional && result.length === 0) {
        return { data: null, error: null };
      }
      if (this.one) {
        return result.length === 1
          ? { data: { ...result[0] }, error: null }
          : { data: null, error: { message: "Expected exactly one row" } };
      }

      return { data: result.map((row) => ({ ...row })), error: null };
    }
  }

  return {
    client: {
      from: (table: string) => new Query(table),
      storage: {
        from: (_bucket: string) => ({
          upload: async (
            path: string,
            _body: unknown,
            options?: { contentType?: string },
          ) => {
            if (failures.has("storage.upload")) {
              return { data: null, error: { message: "Simulated error" } };
            }
            uploads.push({ path, contentType: options?.contentType });

            return { data: { path }, error: null };
          },
          remove: async (paths: string[]) => {
            if (failures.has("storage.remove")) {
              return { data: null, error: { message: "Simulated error" } };
            }
            removed.push(...paths);

            return { data: [], error: null };
          },
          getPublicUrl: (path: string) => ({
            data: { publicUrl: `https://cdn.test/${path}` },
          }),
        }),
      },
    },
    rows: (table: string) => tables[table] ?? [],
    /** Make one operation fail, for example fail("Outfit", "insert"). */
    fail: (table: string, op: Operation | "upload" | "remove") =>
      failures.add(`${table}.${op}`),
    uploads,
    removed,
  };
}

export type FakeSupabase = ReturnType<typeof createFakeSupabase>;
