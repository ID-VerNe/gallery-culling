import { api } from './api';

/** 与后端 `LumenRuntime.inner` 单锁串行对齐：同一时刻只允许 1 个 `lumen_preview_cmd` 在飞。 */
export const LUMEN_PREVIEW_MAX_CONCURRENT = 1;

/** 快速翻片时的稳定防抖窗口（ms）：缓存未命中时等待短暂停留再入队，`retry()` 跳过。 */
export const LUMEN_PREVIEW_DEBOUNCE_MS = 80;

/** 前端已解码预览 URL 的有界 LRU 上限（与 `useLumenPreview` 有界内存规则对齐）。 */
export const LUMEN_PREVIEW_CACHE_MAX = 128;

export interface LumenPreviewLoadOptions {
  signal?: AbortSignal;
  /** `retry()` 显式重试时跳过 80ms 稳定防抖，立即入队。 */
  immediate?: boolean;
}

export interface LumenPreviewLoader {
  /** 同步命中 LRU 缓存（刷新最近使用顺序）；未命中返回 `undefined`。 */
  getCached: (rawPath: string, width: number, original: boolean) => string | undefined;
  /** 调度一次 LUMEN RAW 预览渲染：支持防抖、单并发 LIFO、去重、AbortSignal 取消与 LRU 缓存。 */
  load: (
    rawPath: string,
    width: number,
    original: boolean,
    opts?: LumenPreviewLoadOptions,
  ) => Promise<string | null>;
  /** 驱逐指定 `(rawPath, width, original)` 缓存条目（供 `retry()` 使用）。 */
  invalidate: (rawPath: string, width: number, original: boolean) => void;
  /** 驱逐该 RAW 路径下全部 `original=false`（edited）缓存条目，保留 `original=true` 原片缓存。 */
  invalidateEdited: (rawPath: string) => void;
}

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Lumen preview request aborted', 'AbortError');
  }
  const err = new Error('Lumen preview request aborted');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  return false;
}

function cacheKey(rawPath: string, width: number, original: boolean): string {
  return `${rawPath}|${width}|${original ? '1' : '0'}`;
}

interface QueueEntry {
  key: string;
  rawPath: string;
  width: number;
  original: boolean;
  generation: number;
  state: 'queued' | 'running' | 'settled';
  subscribers: number;
  promise: Promise<string | null>;
  resolve: (value: string | null) => void;
  reject: (err: unknown) => void;
}

let sharedLoader: LumenPreviewLoader | null = null;

export function getSharedLumenPreviewLoader(): LumenPreviewLoader {
  if (!sharedLoader) sharedLoader = createLumenPreviewLoader();
  return sharedLoader;
}

/**
 * 仅测试用：清空调度器队列与 URL 缓存，保证每个用例从干净状态起测。
 * 生产代码不得调用。
 */
export function resetLumenPreviewLoaderForTest(): void {
  sharedLoader = null;
}

function createLumenPreviewLoader(): LumenPreviewLoader {
  const urlCache = new Map<string, string>();
  const entries = new Map<string, QueueEntry>();
  const pendingQueue: QueueEntry[] = [];
  let inFlightCount = 0;
  let invalidationGen = 0;

  function touchLru(key: string): string | undefined {
    const val = urlCache.get(key);
    if (val === undefined) return undefined;
    urlCache.delete(key);
    urlCache.set(key, val);
    return val;
  }

  function putLru(key: string, url: string): void {
    if (urlCache.has(key)) {
      urlCache.delete(key);
    } else if (urlCache.size >= LUMEN_PREVIEW_CACHE_MAX) {
      const oldest = urlCache.keys().next().value;
      if (oldest !== undefined) urlCache.delete(oldest);
    }
    urlCache.set(key, url);
  }

  function removeFromQueue(entry: QueueEntry): void {
    const idx = pendingQueue.lastIndexOf(entry);
    if (idx !== -1) pendingQueue.splice(idx, 1);
  }

  function promoteInQueue(entry: QueueEntry): void {
    const idx = pendingQueue.lastIndexOf(entry);
    if (idx !== -1 && idx !== pendingQueue.length - 1) {
      pendingQueue.splice(idx, 1);
      pendingQueue.push(entry);
    }
  }

  function drain(): void {
    while (inFlightCount < LUMEN_PREVIEW_MAX_CONCURRENT && pendingQueue.length > 0) {
      const entry = pendingQueue.pop()!;
      if (entry.state !== 'queued' || entry.subscribers <= 0) {
        continue;
      }
      entry.state = 'running';
      inFlightCount += 1;

      api
        .getLumenPreview(entry.rawPath, { width: entry.width, original: entry.original })
        .then(
          (res) => {
            entry.state = 'settled';
            if (entries.get(entry.key) === entry) {
              entries.delete(entry.key);
            }
            inFlightCount -= 1;
            if (res.previewPath) {
              const url = api.toAssetUrl(res.previewPath);
              // 飞行期间若发生过失效（edit / retry），不把陈旧结果写回 LRU 缓存。
              if (entry.generation === invalidationGen) {
                putLru(entry.key, url);
              }
              entry.resolve(url);
            } else {
              // previewPath=null 绝不缓存
              entry.resolve(null);
            }
            drain();
          },
          (err) => {
            // 失败绝不缓存
            entry.state = 'settled';
            if (entries.get(entry.key) === entry) {
              entries.delete(entry.key);
            }
            inFlightCount -= 1;
            entry.reject(err);
            drain();
          },
        );
    }
  }

  function enqueue(
    rawPath: string,
    width: number,
    original: boolean,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const key = cacheKey(rawPath, width, original);
    const cached = touchLru(key);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }

    let entry = entries.get(key);
    if (entry) {
      if (entry.state === 'queued') {
        promoteInQueue(entry);
      }
    } else {
      let resolve!: (value: string | null) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<string | null>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      entry = {
        key,
        rawPath,
        width,
        original,
        generation: invalidationGen,
        state: 'queued',
        subscribers: 0,
        promise,
        resolve,
        reject,
      };
      entries.set(key, entry);
      pendingQueue.push(entry);
    }

    entry.subscribers += 1;

    if (!signal) {
      drain();
      return entry.promise;
    }

    const activeEntry = entry;
    const callerPromise = new Promise<string | null>((res, rej) => {
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        cleanup();
        activeEntry.subscribers -= 1;
        if (activeEntry.subscribers <= 0 && activeEntry.state === 'queued') {
          removeFromQueue(activeEntry);
          if (entries.get(activeEntry.key) === activeEntry) {
            entries.delete(activeEntry.key);
          }
          activeEntry.state = 'settled';
        }
        rej(createAbortError());
      };

      signal.addEventListener('abort', onAbort, { once: true });

      activeEntry.promise.then(
        (url) => {
          cleanup();
          if (!signal.aborted) res(url);
        },
        (err) => {
          cleanup();
          if (!signal.aborted) rej(err);
        },
      );
    });

    drain();
    return callerPromise;
  }

  return {
    getCached: (rawPath, width, original) => touchLru(cacheKey(rawPath, width, original)),

    load: (rawPath, width, original, opts) => {
      const signal = opts?.signal;
      if (signal?.aborted) {
        return Promise.reject(createAbortError());
      }

      const key = cacheKey(rawPath, width, original);
      const cached = touchLru(key);
      if (cached !== undefined) {
        return Promise.resolve(cached);
      }

      if (opts?.immediate) {
        return enqueue(rawPath, width, original, signal);
      }

      return new Promise<string | null>((res, rej) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rej(createAbortError());
        };

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          enqueue(rawPath, width, original, signal).then(res, rej);
        }, LUMEN_PREVIEW_DEBOUNCE_MS);

        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },

    invalidate: (rawPath, width, original) => {
      invalidationGen += 1;
      urlCache.delete(cacheKey(rawPath, width, original));
    },

    invalidateEdited: (rawPath) => {
      invalidationGen += 1;
      const prefix = `${rawPath}|`;
      for (const k of Array.from(urlCache.keys())) {
        if (k.startsWith(prefix) && k.endsWith('|0')) {
          urlCache.delete(k);
        }
      }
    },
  };
}
