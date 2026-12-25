import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GRID_COLUMNS,
  GRID_COLUMNS_KEY,
  readGridColumns,
  writeGridColumns,
} from './gridColumns';

function makeMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe('gridColumns localStorage helper', () => {
  it('缺失键值时默认回落为 3', () => {
    const storage = makeMemoryStorage();
    expect(readGridColumns(storage)).toBe(DEFAULT_GRID_COLUMNS);
    expect(readGridColumns(storage)).toBe(3);
  });

  it('读写 3 与 4 列均可正常往返', () => {
    const storage = makeMemoryStorage();
    writeGridColumns(4, storage);
    expect(storage.getItem(GRID_COLUMNS_KEY)).toBe('4');
    expect(readGridColumns(storage)).toBe(4);

    writeGridColumns(3, storage);
    expect(storage.getItem(GRID_COLUMNS_KEY)).toBe('3');
    expect(readGridColumns(storage)).toBe(3);
  });

  it('损坏或越界值安全回落为 3', () => {
    for (const bad of ['', '0', '2', '5', 'abc', 'null', '{}', '4.5', ' 4 ']) {
      const storage = makeMemoryStorage({ [GRID_COLUMNS_KEY]: bad });
      expect(readGridColumns(storage)).toBe(3);
    }
  });

  it('storage 为 null 或抛错时不崩溃并回落默认值', () => {
    expect(readGridColumns(null)).toBe(3);
    expect(() => writeGridColumns(4, null)).not.toThrow();

    const broken: Storage = {
      length: 0,
      clear() {},
      key() {
        return null;
      },
      removeItem() {},
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readGridColumns(broken)).toBe(3);
    expect(() => writeGridColumns(4, broken)).not.toThrow();
  });
});
