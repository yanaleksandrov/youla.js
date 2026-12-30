import { isNode } from './dom';

// Well-known symbol every proxy in this module (and component.js's tracking proxy) responds to by handing back its raw, unwrapped target.
export const RAW = Symbol('raw');

/**
 * Unwraps "value" down to whatever it was before any tracking proxy was applied — a no-op for a
 * plain or already-raw value, needed since a value that round-trips through a proxy would
 * otherwise pick up another layer each time, eventually overflowing the call stack.
 *
 * @param {*} value
 * @returns {*}
 */
export function toRaw(value) {
  return (value && typeof value === 'object' && value[RAW]) || value;
}

// Built-ins keeping their data in internal slots, which a Proxy lacks, so their native methods throw on a wrapped instance.
const SLOTTED_TAGS = ['Blob', 'File', 'FileList', 'FormData', 'Date', 'Map', 'Set', 'ArrayBuffer', 'Promise'].map(name => `[object ${name}]`);

/**
 * True if "value" must never be wrapped in a Proxy: a DOM node or a built-in with internal slots.
 * Compared by string tag rather than "instanceof", so objects from a same-origin iframe match too.
 *
 * @param {*} value
 * @returns {boolean}
 */
export function isRaw(value) {
  return isNode(value) || SLOTTED_TAGS.includes(Object.prototype.toString.call(value));
}

/**
 * Reads "obj[prop]", running a getter declared on the object itself with "receiver" as "this", so its own reads go through the proxy.
 * Inherited getters keep "obj", since built-ins (e.g. URL) and "#private" fields throw on a Proxy.
 *
 * @param {object} obj
 * @param {string|symbol} prop
 * @param {object} receiver - The proxy the property is read through.
 * @returns {*}
 */
export function readProperty(obj, prop, receiver) {
  return Reflect.getOwnPropertyDescriptor(obj, prop)?.get ? Reflect.get(obj, prop, receiver) : obj[prop];
}

// Array methods that mutate in place; reading one off an observed array (see "wrap()") hands back a wrapper that runs it on the raw array and then reports the change, so `list.push(item)` is reactive like `list = [...list, item]` without the copy.
const ARRAY_MUTATORS = ['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'];

/**
 * Wraps "data" (and any nested object) in a Proxy that intercepts writes: a "set" reports the
 * changed property name; an array mutator reports the method name with "force: true", since a
 * single mutator call can touch several indices plus "length", not one property a binding tracks.
 *
 * @param {object} data - The plain object to make observable.
 * @param {(prop: string, force?: boolean) => void} onChange - Called after each successful write or mutator call.
 * @returns {Proxy} The observable version of "data".
 */
export function makeObservable(data, onChange) {
  const wrap = (target) => {
    if (target === null || typeof target !== 'object' || isRaw(target)) {
      return target;
    }

    // Never wrap something that's already (transitively) one of ours — see toRaw().
    target = toRaw(target);

    return new Proxy(target, {
      set: (obj, prop, value) => {
        value = wrap(value);

        if (Reflect.set(obj, prop, value)) {
          onChange(prop);
        }

        return true;
      },
      get: (obj, prop, receiver) => {
        if (prop === RAW) {
          return obj;
        }

        if (Array.isArray(obj) && ARRAY_MUTATORS.includes(prop)) {
          return (...args) => {
            const result = obj[prop](...args.map(wrap));

            onChange(prop, true);

            return result;
          };
        }

        return wrap(readProperty(obj, prop, receiver));
      },
    });
  };

  return wrap(data);
}

/**
 * Forces "root"'s component to re-run every binding unconditionally (see
 * `Component#refresh(force)`), deferred with a 0ms timeout so several calls in the same tick
 * still collapse into work the debounced `refresh()` already coalesces internally.
 *
 * @param {HTMLElement} root - The component's root element ("u-data"); its `Component` instance is stashed at "root.__x".
 * @returns {void}
 */
export function forceRefresh(root) {
  setTimeout(() => {
    const component = root.__x;
    if (component) {
      component.refresh(true);
    }
  }, 0);
}

/**
 * Makes a plain object reactive for state that lives outside a component's own `u-data` (e.g. a
 * `Youla.variable()`'s instance): every property write force-refreshes "root" (see
 * `forceRefresh`), deduplicated per pending refresh the way `Component#concernedData` is.
 *
 * @param {object} data - The plain object to make reactive.
 * @param {HTMLElement} root - The component's root element to force-refresh on every write.
 * @returns {Proxy} The reactive version of "data".
 */
export function reactive(data, root) {
  let pending = [];

  return makeObservable(data, prop => {
    if (!pending.includes(prop)) {
      pending.push(prop);

      forceRefresh(root);

      setTimeout(() => pending = [], 0);
    }
  });
}
