import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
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
  vi.restoreAllMocks();
  delete window.files;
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

  it('sends a file picked into component state as the same file', async () => {
    const file = new File(['hello'], 'a.zip');
    document.body.innerHTML = `
      <div u-data="{ archive: null }">
        <input type="file" @change="archive = $el.files[0] || null">
        <button @click="$ajax.post('route', { archive }).catch(() => {})"></button>
      </div>`;
    Youla.componentInitialize(document.body.firstElementChild);
    await tick();

    const input = document.querySelector('input');
    Object.defineProperty(input, 'files', { value: [file] });
    input.dispatchEvent(new Event('change'));
    await tick();

    // jsdom accepts a proxied File where browsers stringify it, so the appended value itself is checked.
    const append = vi.spyOn(FormData.prototype, 'append');
    document.querySelector('button').click();
    expect(append.mock.calls[0][1]).toBe(file);

    const sent = FakeXHR.last.body.get('archive');
    expect(sent).toBeInstanceOf(File);
    expect(sent.name).toBe('a.zip');
    expect(sent.size).toBe(5);
  });

  it('sends files nested in arrays and objects of component state', async () => {
    const [a, b] = window.files = [new File(['a'], 'a.txt'), new File(['bcd'], 'b.txt')];
    document.body.innerHTML = `
      <div u-data="{ list: [files[0], files[1]], doc: { scan: files[1] } }">
        <button @click="$ajax.post('route', { list, doc }).catch(() => {})"></button>
      </div>`;
    Youla.componentInitialize(document.body.firstElementChild);
    await tick();

    const append = vi.spyOn(FormData.prototype, 'append');
    document.querySelector('button').click();
    append.mock.calls.forEach(([, value], index) => expect(value).toBe([a, b, b][index]));

    const entries = [...FakeXHR.last.body.entries()];
    expect(entries.map(([key, { name, size }]) => [key, name, size])).toEqual([
      ['list[]', 'a.txt', 1],
      ['list[]', 'b.txt', 3],
      ['doc[scan]', 'b.txt', 3],
    ]);
  });

  it('passes nested values to the GET query string', async () => {
    const xhr = await send('get', { ids: [1, 2], item: { tags: ['a'] } });

    expect(decodeURIComponent(xhr.url)).toBe('route?ids[]=1&ids[]=2&item[tags][]=a');
  });
});
