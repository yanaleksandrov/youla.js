import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Youla } from '../scripts/index';
import '../scripts/directives/u-each';
import '../scripts/directives/u-text';

function initAll() {
  Youla.componentDiscover(el => Youla.componentInitialize(el));
}

function tick(ms = 20) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function texts() {
  return [...document.querySelectorAll('#root li:not([u-each])')].map(el => el.textContent);
}

beforeEach(() => {
  window.Youla = Youla;
  document.dispatchEvent(new Event('youla:init'));
});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('u-each deps', () => {
  it('re-renders "n in range(count)" when count changes', async () => {
    document.body.innerHTML = `
      <ul id="root" u-data="{ count: 2, range(n) { return Array.from({ length: n }, (_, i) => i) } }">
        <li u-each="n in range(count)" u-text="n"></li>
      </ul>
    `;
    initAll();
    await tick();

    expect(texts()).toEqual(['0', '1']);

    document.querySelector('#root').__x.scope.count = 4;
    await tick();

    expect(texts()).toEqual(['0', '1', '2', '3']);
  });

  it('re-renders "x in items.filter(...)" when the filter value changes', async () => {
    document.body.innerHTML = `
      <ul id="root" u-data="{ min: 2, items: [1, 2, 3, 4] }">
        <li u-each="x in items.filter(i => i >= min)" u-text="x"></li>
      </ul>
    `;
    initAll();
    await tick();

    expect(texts()).toEqual(['2', '3', '4']);

    document.querySelector('#root').__x.scope.min = 4;
    await tick();

    expect(texts()).toEqual(['4']);
  });
});
