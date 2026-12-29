import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { Youla } from '../scripts/index';
import '../scripts/directives/u-prop';
import '../scripts/directives/u-show';
import '../scripts/directives/u-each';

// Regression: a native form reset emits no "input"/"change", so u-prop kept the old data and the next refresh wrote it back.

// jsdom has no CSS.escape() — polyfilled so hydrateProps()'s checkbox-array branch is exercised.
if (typeof CSS === 'undefined' || !CSS.escape) {
  globalThis.CSS = globalThis.CSS || {};
  globalThis.CSS.escape = (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => `\\${ch}`);
}

const $  = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

function tick(ms = 20) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function mount(html) {
  document.body.innerHTML = html;
  Youla.componentDiscover(el => Youla.componentInitialize(el));
  await tick();
  return $('[u-data]').__x;
}

async function type(el, value) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

async function select(el, ...values) {
  [...el.options].forEach(option => { option.selected = values.includes(option.value); });
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
}

async function click(el) {
  el.click();
  await tick();
}

async function reset(form = $('form')) {
  form.reset();
  await tick();
}

beforeAll(() => {
  window.Youla = Youla;
  document.dispatchEvent(new Event('youla:init'));
});

afterEach(async () => {
  document.body.innerHTML = '';
  await tick();
  vi.restoreAllMocks();
});

describe('u-prop on a native form reset', () => {
  it('syncs a checkbox, and a later edit of another field keeps it reset', async () => {
    const { data } = await mount(`
      <form u-data>
        <input type="checkbox" u-prop="enabled">
        <input type="text" u-prop="title">
        <p u-show="enabled"></p>
        <button type="reset"></button>
      </form>`);
    const checkbox = $('[type=checkbox]');

    await click(checkbox);
    expect(data.enabled).toBe(true);
    expect($('p').style.display).not.toBe('none');

    await click($('button'));
    expect(data.enabled).toBe(false);
    expect($('p').style.display).toBe('none');

    await type($('[type=text]'), 'New');
    expect(checkbox.checked).toBe(false);
    expect(data.enabled).toBe(false);
    expect(data.title).toBe('New');
  });

  it('restores a checkbox checked by default', async () => {
    const { data } = await mount(`<form u-data><input type="checkbox" u-prop="enabled" checked></form>`);

    await click($('input'));
    expect(data.enabled).toBe(false);

    await reset();
    expect(data.enabled).toBe(true);
    expect($('input').checked).toBe(true);
  });

  it('syncs a nested path', async () => {
    const { data } = await mount(`
      <form u-data>
        <input type="checkbox" u-prop="oauth.y.enabled">
        <p u-show="oauth.y.enabled"></p>
      </form>`);

    await click($('input'));
    expect($('p').style.display).not.toBe('none');

    await reset();
    expect(data.oauth.y.enabled).toBe(false);
    expect($('p').style.display).toBe('none');
  });

  it('syncs a checkbox group bound to an array, also on repeated resets', async () => {
    const { data } = await mount(`
      <form u-data>
        <input type="checkbox" u-prop="tags" value="a" checked>
        <input type="checkbox" u-prop="tags" value="b">
        <input type="checkbox" u-prop="tags" value="c" checked>
      </form>`);
    const [a, b] = $$('input');
    expect([...data.tags].sort()).toEqual(['a', 'c']);

    await click(a);
    await click(b);
    expect([...data.tags].sort()).toEqual(['b', 'c']);

    for (let i = 0; i < 2; i++) {
      await reset();
      expect([...data.tags].sort()).toEqual(['a', 'c']);
      expect($$('input').map(el => el.checked)).toEqual([true, false, true]);
    }

    $('form').reset();
    await reset();
    expect([...data.tags].sort()).toEqual(['a', 'c']);
  });

  it.each([['a', 'b'], ['b', 'a']])('syncs a radio group with "%s" checked by default', async (initial, other) => {
    const { data } = await mount(`
      <form u-data>
        <input type="radio" u-prop="size" value="a" ${initial === 'a' ? 'checked' : ''}>
        <input type="radio" u-prop="size" value="b" ${initial === 'b' ? 'checked' : ''}>
      </form>`);

    await click($(`[value=${other}]`));
    expect(data.size).toBe(other);

    await reset();
    expect(data.size).toBe(initial);
    expect($(`[value=${initial}]`).checked).toBe(true);
  });

  it('clears a radio group without a default', async () => {
    const { data } = await mount(`
      <form u-data>
        <input type="radio" u-prop="box.size" value="a">
        <input type="radio" u-prop="box.size" value="b">
        <input type="text" u-prop="title">
      </form>`);

    await click($('[value=b]'));
    await reset();
    expect(data.box.size).toBe('');

    await type($('[type=text]'), 'New');
    expect($('[value=b]').checked).toBe(false);
  });

  it('syncs single and multiple selects', async () => {
    const { data } = await mount(`
      <form u-data>
        <select id="one" u-prop="one"><option value="a">A</option><option value="b" selected>B</option></select>
        <select id="many" u-prop="many" multiple>
          <option value="a" selected>A</option><option value="b">B</option><option value="c" selected>C</option>
        </select>
      </form>`);

    await select($('#one'), 'a');
    await select($('#many'), 'b');
    expect(data.one).toBe('a');
    expect([...data.many]).toEqual(['b']);

    await reset();
    expect(data.one).toBe('b');
    expect([...data.many]).toEqual(['a', 'c']);
    expect($('#one').value).toBe('b');
    expect([...$('#many').selectedOptions].map(({ value }) => value)).toEqual(['a', 'c']);
  });

  it('syncs text, textarea and .number fields', async () => {
    const { data } = await mount(`
      <form u-data>
        <input id="title" u-prop="title" value="Old">
        <textarea u-prop="text">Old text</textarea>
        <input id="count" u-prop.number="count" value="5">
        <input id="empty" u-prop.number="empty">
      </form>`);

    await type($('#title'), 'New');
    await type($('textarea'), 'New text');
    await type($('#count'), '7');
    await type($('#empty'), '9');
    expect({ ...data }).toEqual({ title: 'New', text: 'New text', count: 7, empty: 9 });

    await reset();
    expect({ ...data }).toEqual({ title: 'Old', text: 'Old text', count: 5, empty: '' });
    expect($('#title').value).toBe('Old');
  });

  it('syncs again on a second reset', async () => {
    const { data } = await mount(`<form u-data><input u-prop="title" value="Old"></form>`);

    for (const value of ['First', 'Second']) {
      await type($('input'), value);
      expect(data.title).toBe(value);
      await reset();
      expect(data.title).toBe('Old');
    }
  });

  it('follows the owner form rather than the DOM position', async () => {
    const { data } = await mount(`
      <div u-data>
        <form id="own">
          <input id="detached" form="" u-prop="detached">
        </form>
        <input id="attached" form="own" u-prop="attached">
        <form id="other"></form>
      </div>`);

    await type($('#detached'), 'x');
    await type($('#attached'), 'y');

    await reset($('#other'));
    expect({ ...data }).toEqual({ detached: 'x', attached: 'y' });

    await reset($('#own'));
    expect({ ...data }).toEqual({ detached: 'x', attached: '' });
    expect($('#detached').value).toBe('x');
  });

  it('does nothing when the reset is prevented', async () => {
    const { data } = await mount(`<form u-data @reset.prevent><input u-prop="title"></form>`);

    await type($('input'), 'New');
    await reset();

    expect(data.title).toBe('New');
    expect($('input').value).toBe('New');
  });

  it.each([
    ['before the reset', `<form u-data="{ hits: 0 }"><input u-prop="title"><button type="button" @click="hits++; $root.reset()"></button></form>`],
    ['in a @reset handler', `<form u-data="{ hits: 0 }" @reset="hits++"><input u-prop="title"><button type="reset"></button></form>`],
    ['in a parent component', `<div u-data="{ hits: 0, title: '' }"><form u-data><input u-prop="title"><button type="button" @click="hits++; $root.reset()"></button></form></div>`],
  ])('is not undone by a refresh queued %s', async (_, html) => {
    const { data } = await mount(html);

    await type($('input'), 'New');
    await click($('button'));

    expect(data.hits).toBe(1);
    expect(data.title).toBe('');
    expect($('input').value).toBe('');
  });

  it('syncs a path rooted at an explicit "as" alias', async () => {
    const { data } = await mount(`<form u-data="{ title: '' } as page"><input u-prop="page.title"></form>`);

    await type($('input'), 'New');
    expect(data.title).toBe('New');

    await reset();
    expect(data.title).toBe('');
  });

  it('skips fields bound to a u-each variable', async () => {
    const { data } = await mount(`
      <form u-data="{ rows: [{ value: 'a' }, { value: 'b' }] }">
        <div u-each="row in rows"><input u-prop="row.value"></div>
      </form>`);
    const input = $$('input').find(el => el.value === 'a');

    await type(input, 'changed');
    expect(data.rows[0].value).toBe('changed');

    await reset();
    expect(data.rows.map(({ value }) => value)).toEqual(['changed', 'b']);
  });

  it('emits no synthetic input or change', async () => {
    await mount(`<form u-data><input u-prop="title"></form>`);
    await type($('input'), 'New');

    const listener = vi.fn();
    $('form').addEventListener('input', listener);
    $('form').addEventListener('change', listener);
    await reset();

    expect(listener).not.toHaveBeenCalled();
  });

  it('skips a field removed right after the reset', async () => {
    const { data } = await mount(`<form u-data><input u-prop="title"></form>`);
    await type($('input'), 'New');

    $('form').reset();
    $('input').remove();
    await tick();

    expect(data.title).toBe('New');
  });

  it('removes the listener together with the element', async () => {
    const add    = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    await mount(`<form u-data><input u-prop="title"></form>`);

    const added = add.mock.calls.filter(([event]) => event === 'reset');
    expect(added).toHaveLength(1);

    $('input').remove();
    await tick();
    expect(remove.mock.calls.filter(([event]) => event === 'reset')).toEqual(added);
  });
});
