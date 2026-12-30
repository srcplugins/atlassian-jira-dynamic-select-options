// In-memory substitute for the @forge/kvs calls the app makes (from Board History): key order,
// prefix queries, pages, cursors, a set that returns the value it replaced and one that
// refuses an existing key. `failing` makes every call throw, as an outage does;
// `failNext(call, key)` makes the next such call (on a key starting with `key`) fail once.
export function memoryKvs({ failing = false } = {}) {
  const data = new Map();
  // Every set's options (keyPolicy, ttl), in order.
  const options = [];
  const calls = [];
  const planned = [];
  const guard = (name, keys = []) => {
    calls.push(name);
    if (failing) throw Error('private storage failure');
    const index = planned.findIndex(
      (plan) => plan.name === name && keys.some((key) => key.startsWith(plan.key)),
    );
    if (index >= 0) {
      planned.splice(index, 1);
      throw Error('private storage failure');
    }
  };
  const clone = (value) => (value === undefined ? undefined : structuredClone(value));
  const kvs = {
    async get(key) {
      guard('get', [key]);
      return clone(data.get(key));
    },
    async set(key, value, options_) {
      guard('set', [key]);
      options.push({ key, ...structuredClone(options_ ?? {}) });
      // KVS refuses a FAIL_IF_EXISTS write to a key that has a value; expiry (`ttl`) isn't modelled.
      if (options_?.keyPolicy === 'FAIL_IF_EXISTS' && data.has(key)) throw Error('key exists');
      const previous = clone(data.get(key));
      data.set(key, clone(value));
      if (options_?.returnValue === 'PREVIOUS' && previous !== undefined)
        return { key, value: previous };
    },
    async delete(key) {
      guard('delete', [key]);
      data.delete(key);
    },
    query() {
      let prefix = '';
      let limit = 10;
      let after;
      const builder = {
        where(property, condition) {
          if (property !== 'key' || condition.condition !== 'BEGINS_WITH') throw Error('bad where');
          prefix = condition.values[0];
          return builder;
        },
        limit(value) {
          if (value < 1 || value > 100) throw Error('bad limit');
          limit = value;
          return builder;
        },
        cursor(value) {
          after = value;
          return builder;
        },
        async getMany() {
          guard('query', [prefix]);
          const keys = [...data.keys()]
            .filter((key) => key.startsWith(prefix) && (after === undefined || key > after))
            .sort();
          const page = keys.slice(0, limit);
          return {
            results: page.map((key) => ({ key, value: clone(data.get(key)) })),
            ...(keys.length > limit ? { nextCursor: page.at(-1) } : {}),
          };
        },
      };
      return builder;
    },
  };
  const WhereConditions = {
    beginsWith: (value) => ({ condition: 'BEGINS_WITH', values: [value] }),
  };
  const failNext = (name, key = '') => planned.push({ name, key });
  return { kvs, WhereConditions, data, calls, options, failNext };
}
