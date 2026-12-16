import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { Youla } from '../scripts/index';
import '../youla-ajax';

class FakeXHR {
  static last = null;
  upload = {};
  open(method, url) {
    this.url = url;
  }
  setRequestHeader() {}
  abort() {}
  send(body) {
    this.body = body;
    FakeXHR.last = this;
  }
}

function tick(ms = 20) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function send(method, payload) {
  window.payload = payload;
  document.body.innerHTML = `<div u-data><button @click="$ajax.${method}('route', payload).catch(() => {})"></button></div>`;
  Youla.componentInitialize(document.body.firstElementChild);
  await tick();
  document.querySelector('button').click();
  return FakeXHR.last;
}

beforeAll(() => {
  window.Youla = Youla;
  window.XMLHttpRequest = FakeXHR;
  document.dispatchEvent(new Event('youla:init'));
});

afterEach(() => {
  document.body.innerHTML = '';
  FakeXHR.last = null;
});

describe('$ajax payload serialization', () => {
  it('appends arrays and nested objects in bracket notation', async () => {
    const xhr = await send('post', {
      name: 'a',
      count: 0,
      flag: false,
      ids: [1, 2],
      empty: [],
      skip: null,
      none: undefined,
      item: { title: 't', tags: ['x', 'y'], meta: { id: 5, gone: null } },
      rows: [{ id: 1, name: 'r' }, { id: 2 }],
      matrix: [[1, 2], [3]],
    });

    expect([...xhr.body.entries()]).toEqual([
      ['name', 'a'],
      ['count', '0'],
      ['flag', 'false'],
      ['ids[]', '1'],
      ['ids[]', '2'],
      ['item[title]', 't'],
      ['item[tags][]', 'x'],
      ['item[tags][]', 'y'],
      ['item[meta][id]', '5'],
      ['rows[0][id]', '1'],
      ['rows[0][name]', 'r'],
      ['rows[1][id]', '2'],
      ['matrix[0][]', '1'],
      ['matrix[0][]', '2'],
      ['matrix[1][]', '3'],
    ]);
  });

  it('appends files and blobs as-is, including inside arrays', async () => {
    const a = new File(['a'], 'a.txt');
    const b = new File(['b'], 'b.txt');
    const blob = new Blob(['c']);
    const xhr = await send('post', { files: [a, b], blob });

    const entries = [...xhr.body.entries()];
    expect(entries.map(([key]) => key)).toEqual(['files[]', 'files[]', 'blob']);
    expect(entries[0][1]).toBeInstanceOf(File);
    expect(entries[0][1].name).toBe('a.txt');
    expect(entries[1][1].name).toBe('b.txt');
    expect(entries[2][1]).toBeInstanceOf(Blob);
  });

  it('serializes reactive component data', async () => {
    document.body.innerHTML = `
      <div u-data="{ ids: [3, 7], filters: { tags: ['new'] } }">
        <button @click="$ajax.post('route', { ids, filters }).catch(() => {})"></button>
      </div>`;
    Youla.componentInitialize(document.body.firstElementChild);
    await tick();
    document.querySelector('button').click();

    expect([...FakeXHR.last.body.entries()]).toEqual([
      ['ids[]', '3'],
      ['ids[]', '7'],
      ['filters[tags][]', 'new'],
    ]);
  });

  it('passes nested values to the GET query string', async () => {
    const xhr = await send('get', { ids: [1, 2], item: { tags: ['a'] } });

    expect(decodeURIComponent(xhr.url)).toBe('route?ids[]=1&ids[]=2&item[tags][]=a');
  });
});
