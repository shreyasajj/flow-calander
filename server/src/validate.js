// A small shape checker for request bodies — pure, no dependency. A spec is a function
// (value, path) → { value } or { fields: { path: message } }; `v` builds the common ones. A spec
// that returns { value: undefined } leaves the key out instead of refusing it.
//
// Messages: 'unknown' (a key the shape does not have), 'required', 'invalid' (wrong type or
// format), 'too long', 'out of range', 'off step', 'not allowed' (not one of the listed values).

const join = (path, key) => (path ? `${path}.${key}` : key);
const ok = (value) => ({ value });
const bad = (path, message) => ({ fields: { [path]: message } });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Check `value` against `spec`; `path` names the value in messages. → { value } | { fields } */
export function check(value, spec, path = '') {
  return spec(value, path);
}

export const v = {
  boolean: (value, path) => (typeof value === 'boolean' ? ok(value) : bad(path, 'invalid')),
  string: ({ max = Infinity } = {}) => (value, path) => {
    if (typeof value !== 'string') return bad(path, 'invalid');
    return value.length > max ? bad(path, 'too long') : ok(value);
  },
  integer: ({ min = -Infinity, max = Infinity, step = 1 } = {}) => (value, path) => {
    if (!Number.isInteger(value)) return bad(path, 'invalid');
    if (value < min || value > max) return bad(path, 'out of range');
    return value % step ? bad(path, 'off step') : ok(value);
  },
  oneOf: (list) => (value, path) => (list.includes(value) ? ok(value) : bad(path, 'not allowed')),
  /** A plain object with exactly these keys; with `partial`, any of them, and only those sent are kept. */
  object: (shape, { partial = false } = {}) => (value, path) => {
    if (!isObject(value)) return bad(path, 'invalid');
    const fields = {};
    const out = {};
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(shape, key)) fields[join(path, key)] = 'unknown';
    }
    for (const [key, spec] of Object.entries(shape)) {
      if (!Object.hasOwn(value, key)) {
        if (!partial && !spec.optional) fields[join(path, key)] = 'required';
        continue;
      }
      const result = spec(value[key], join(path, key));
      if (result.fields) Object.assign(fields, result.fields);
      else if (result.value !== undefined) out[key] = result.value;
    }
    return Object.keys(fields).length ? { fields } : ok(out);
  },
  /** May be absent; when present, `spec` applies. */
  optional: (spec) => Object.assign((value, path) => spec(value, path), { optional: true }),
};
