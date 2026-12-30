import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Youla } from '../scripts/index';
import '../scripts/directives/u-each';
import '../scripts/directives/u-text';
import { makeObservable } from '../scripts/reactivity';

function mount(html) {
  document.body.innerHTML = html;
  Youla.componentDiscover(el => Youla.componentInitialize(el));
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));
const $    = selector => document.querySelector(selector);
const text = selector => $(selector).textContent;

beforeEach(() => {
  window.Youla = Youla;
  document.dispatchEvent(new Event('youla:init'));
});

afterEach(() => {
  document.body.innerHTML = '';
  delete window.source;
});

describe('getters in component data', () => {
  it('updates a binding when a property read by the getter changes', async () => {
    mount(`<div id="root" u-data="{ task: null, get run() { return Boolean(this.task?.isPending) } }"><b u-text="run"></b></div>`);
    expect(text('b')).toBe('false');

    $('#root').__x.data.task = { isPending: true };
    await tick();
    expect(text('b')).toBe('true');

    $('#root').__x.data.task.isPending = false;
    await tick();
    expect(text('b')).toBe('false');
  });

  it('tracks a getter that reads another getter, and a getter of a nested object', async () => {
    mount(`
      <div id="root" u-data="{ n: 1, get double() { return this.n * 2 }, get quad() { return this.double * 2 }, user: { name: 'a', get label() { return this.name + '!' } } }">
        <b u-text="quad"></b><i u-text="user.label"></i>
      </div>`);
    expect([text('b'), text('i')]).toEqual(['4', 'a!']);

    $('#root').__x.data.n = 2;
    $('#root').__x.data.user.name = 'b';
    await tick();
    expect([text('b'), text('i')]).toEqual(['8', 'b!']);
  });

  it('tracks a getter of a loop item', async () => {
    mount(`
      <div id="root" u-data="{ items: [{ n: 1, get double() { return this.n * 2 } }] }">
        <template u-each="item in items"><b u-text="item.double"></b></template>
      </div>`);
    expect(text('b')).toBe('2');

    $('#root').__x.data.items[0].n = 5;
    await tick();
    expect(text('b')).toBe('10');
  });

  it('skips a binding whose getter reads nothing that changed', async () => {
    window.source = vi.fn(value => value);
    mount(`<div id="root" u-data="{ a: 1, b: 1, get own() { return source(this.a) } }"><b u-text="own"></b></div>`);
    const calls = window.source.mock.calls.length;

    $('#root').__x.data.b = 2;
    await tick();
    expect(window.source).toHaveBeenCalledTimes(calls);
  });

  it('runs a parent getter used in a child against the parent data', async () => {
    mount(`
      <div id="root" u-data="{ task: 'parent', get run() { return this.task } }">
        <div id="child" u-data="{ task: 'child', get own() { return this.task } }"><b u-text="run"></b><i u-text="own"></i></div>
      </div>`);
    expect([text('b'), text('i')]).toEqual(['parent', 'child']);

    $('#root').__x.data.task = 'parent 2';
    await tick();
    expect([text('b'), text('i')]).toEqual(['parent 2', 'child']);

    $('#child').__x.data.task = 'child 2';
    await tick();
    expect([text('b'), text('i')]).toEqual(['parent 2', 'child 2']);
  });

  it('keeps inherited getters working on objects a Proxy would break', () => {
    class Secret {
      #value = 'private';
      get value() { return this.#value; }
    }
    window.source = { secret: new Secret(), url: new URL('https://example.com/a') };
    mount(`<div u-data="{ secret: source.secret, url: source.url }"><b u-text="secret.value"></b><i u-text="url.pathname"></i></div>`);

    expect([text('b'), text('i')]).toEqual(['private', '/a']);
  });
});

describe('getters read through makeObservable', () => {
  it('reports a write made by the getter', () => {
    const onChange = vi.fn();
    const obs = makeObservable({ hits: 0, get hit() { return ++this.hits; } }, onChange);

    expect(obs.hit).toBe(1);
    expect(onChange).toHaveBeenCalledWith('hits');
  });
});
