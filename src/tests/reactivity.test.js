import { describe, it, expect, vi, afterEach } from 'vitest';
import { Youla } from '../scripts/index';
import { makeObservable, toRaw, RAW, reactive, forceRefresh } from '../scripts/reactivity';

describe('makeObservable', () => {
  it('returns a Proxy wrapping the given object', () => {
    const obs = makeObservable({ a: 1 }, () => {});
    expect(obs.a).toBe(1);
  });

  it('calls onChange with the written property name', () => {
    const onChange = vi.fn();
    const obs = makeObservable({ a: 1 }, onChange);
    obs.a = 2;
    expect(onChange).toHaveBeenCalledWith('a');
    expect(obs.a).toBe(2);
  });

  it('does not call onChange for a mere read', () => {
    const onChange = vi.fn();
    const obs = makeObservable({ a: 1 }, onChange);
    // eslint-disable-next-line no-unused-expressions
    obs.a;
    expect(onChange).not.toHaveBeenCalled();
  });

  it('wraps a nested object so writes to it are also observed', () => {
    const onChange = vi.fn();
    const obs = makeObservable({ user: { name: 'a' } }, onChange);
    obs.user.name = 'b';
    expect(onChange).toHaveBeenCalledWith('name');
    expect(obs.user.name).toBe('b');
  });

  it('reports the array mutator method name with force=true on push', () => {
    const onChange = vi.fn();
    const obs = makeObservable({ items: [] }, onChange);
    obs.items.push('x');
    expect(onChange).toHaveBeenCalledWith('push', true);
    expect(obs.items).toEqual(['x']);
  });

  it.each(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin'])(
    'treats "%s" as a mutator that forces a refresh',
    (method) => {
      const onChange = vi.fn();
      const obs = makeObservable({ items: [1, 2, 3] }, onChange);
      obs.items[method]();
      expect(onChange).toHaveBeenCalledWith(method, true);
    }
  );

  it('mutator methods still operate on the real underlying array', () => {
    const obs = makeObservable({ items: [1, 2, 3] }, () => {});
    obs.items.pop();
    expect(obs.items).toEqual([1, 2]);
  });

  it('a value written into an array is wrapped observable too', () => {
    const onChange = vi.fn();
    const obs = makeObservable({ items: [] }, onChange);
    obs.items.push({ nested: 1 });
    obs.items[0].nested = 2;
    expect(onChange).toHaveBeenCalledWith('nested');
  });

  it('leaves a DOM node unwrapped when read off observed data', () => {
    const node = document.createElement('div');
    const obs = makeObservable({ el: node }, () => {});
    expect(obs.el).toBe(node);
  });

  it('does not double-wrap a value that already went through makeObservable (toRaw before rewrap)', () => {
    const inner = makeObservable({ a: 1 }, () => {});
    const outer = makeObservable({ nested: inner }, () => {});
    // Reading it back should not stack a second proxy layer around the raw target.
    expect(toRaw(outer.nested)).toEqual({ a: 1 });
  });

  it('does not treat null as an object to wrap', () => {
    const obs = makeObservable({ a: null }, () => {});
    expect(obs.a).toBeNull();
  });

  it('leaves a primitive value untouched', () => {
    const obs = makeObservable({ n: 5, s: 'x', b: true }, () => {});
    expect(obs.n).toBe(5);
    expect(obs.s).toBe('x');
    expect(obs.b).toBe(true);
  });
});

describe('objects with internal slots', () => {
  const fileList = () => Object.assign(document.createElement('input'), { type: 'file' }).files;

  // Each callback calls a native method that throws when "this" is a Proxy.
  const cases = [
    ['File', () => new File(['abc'], 'a.txt'), value => value.slice(0, 2).size, 2],
    ['Blob', () => new Blob(['abc']), value => value.slice(0, 2).size, 2],
    ['FileList', fileList, value => value.item(0), null],
    ['FormData', () => new FormData(), value => value.has('a'), false],
    ['Date', () => new Date(5), value => value.getTime(), 5],
    ['Map', () => new Map([['a', 1]]), value => value.get('a'), 1],
    ['Set', () => new Set(['a']), value => value.has('a'), true],
    ['ArrayBuffer', () => new ArrayBuffer(4), value => value.slice(0, 2).byteLength, 2],
    ['Promise', () => Promise.resolve(), value => typeof value.then(() => {}), 'object'],
  ];

  afterEach(() => {
    document.body.innerHTML = '';
    delete window.raw;
    delete window.use;
  });

  function mount(html) {
    document.body.innerHTML = html;
    Youla.componentInitialize(document.body.firstElementChild);
    return document.body.firstElementChild;
  }

  it.each(cases)('reads %s from observed data as the same working object', (name, create, use, expected) => {
    const value = create();
    const obs = makeObservable({ value: null, list: [value], nested: { value } }, () => {});
    obs.value = value;

    expect(obs.value).toBe(value);
    expect(obs.list[0]).toBe(value);
    expect(obs.nested.value).toBe(value);
    expect(use(obs.value)).toBe(expected);
  });

  it.each(cases)('passes %s to bindings and loop variables unwrapped', (name, create, use) => {
    const value = create();
    window.raw = value;
    window.use = vi.fn(item => item === value && use(item));

    mount(`
      <div u-data="{ value: raw, list: [raw] }">
        <i :title="use(value)"></i>
        <template u-each="item in list"><b :title="use(item)"></b></template>
      </div>`);

    expect(window.use.mock.calls.length).toBeGreaterThanOrEqual(2);
    window.use.mock.calls.forEach(([item]) => expect(item).toBe(value));
  });

  it('keeps the size of a file readable', () => {
    const obs = makeObservable({ file: new File(['abc'], 'a.txt') }, () => {});
    expect(obs.file.size).toBe(3);
  });

  it('updates bindings when a file is assigned and cleared', async () => {
    window.raw = new File(['abc'], 'a.txt');
    const root = mount(`
      <div u-data="{ archive: null }">
        <button :disabled="!archive"></button>
        <i @click="archive = raw"></i>
        <b @click="archive = null"></b>
      </div>`);
    const button = root.querySelector('button');
    expect(button.disabled).toBe(true);

    root.querySelector('i').click();
    await vi.waitFor(() => expect(button.disabled).toBe(false));

    root.querySelector('b').click();
    await vi.waitFor(() => expect(button.disabled).toBe(true));
  });

  it('keeps class instances reactive, even with a custom string tag', () => {
    class User {
      name = 'a';
      get [Symbol.toStringTag]() {
        return 'User';
      }
    }
    const onChange = vi.fn();
    const obs = makeObservable({ user: new User() }, onChange);

    obs.user.name = 'b';
    expect(onChange).toHaveBeenCalledWith('name');
  });
});

describe('toRaw', () => {
  it('unwraps an observable proxy back to its plain target', () => {
    const raw = { a: 1 };
    const obs = makeObservable(raw, () => {});
    expect(toRaw(obs)).toEqual(raw);
  });

  it('is a no-op for an already-plain object', () => {
    const raw = { a: 1 };
    expect(toRaw(raw)).toBe(raw);
  });

  it('is a no-op for a primitive value', () => {
    expect(toRaw(5)).toBe(5);
    expect(toRaw('x')).toBe('x');
    expect(toRaw(null)).toBeNull();
    expect(toRaw(undefined)).toBeUndefined();
  });

  it('responds to the RAW symbol directly', () => {
    const raw = { a: 1 };
    const obs = makeObservable(raw, () => {});
    expect(obs[RAW]).toEqual(raw);
  });
});

describe('reactive', () => {
  it('returns a Proxy wrapping the given object', () => {
    const root = document.createElement('div');
    const obs = reactive({ a: 1 }, root);
    expect(obs.a).toBe(1);
  });

  it('schedules a force-refresh on the root component after a write', async () => {
    const root = document.createElement('div');
    root.__x = { refresh: vi.fn() };
    const obs = reactive({ a: 1 }, root);

    obs.a = 2;
    await new Promise((r) => setTimeout(r, 20));

    expect(root.__x.refresh).toHaveBeenCalledWith(true);
  });

  it('coalesces multiple writes to the same property into one scheduled refresh call', async () => {
    const root = document.createElement('div');
    root.__x = { refresh: vi.fn() };
    const obs = reactive({ a: 1 }, root);

    obs.a = 2;
    obs.a = 3;
    obs.a = 4;
    await new Promise((r) => setTimeout(r, 20));

    expect(root.__x.refresh).toHaveBeenCalledTimes(1);
  });

  it('does nothing (no throw) when the root has no component attached yet', async () => {
    const root = document.createElement('div');
    const obs = reactive({ a: 1 }, root);
    expect(() => { obs.a = 2; }).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
  });
});

describe('forceRefresh', () => {
  it('calls refresh(true) on the root element\'s component after a tick', async () => {
    const root = document.createElement('div');
    root.__x = { refresh: vi.fn() };

    forceRefresh(root);
    await new Promise((r) => setTimeout(r, 20));

    expect(root.__x.refresh).toHaveBeenCalledWith(true);
  });

  it('does nothing when the root has no component', async () => {
    const root = document.createElement('div');
    expect(() => forceRefresh(root)).not.toThrow();
    await new Promise((r) => setTimeout(r, 20));
  });
});
