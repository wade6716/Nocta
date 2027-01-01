// scripts/helpers/domTestEnv.ts
import { Window } from 'happy-dom';

export interface DomTestContext {
  window: Window;
  teardown: () => void;
}

/**
 * 按需为 L2 Hook / 组件测试挂载 happy-dom 全局环境，绝不影响纯逻辑 Node 单测的秒级启动性能。
 */
export function installHappyDom(url = 'http://localhost:5173/'): DomTestContext {
  const win = new Window({ url });
  const keys = [
    'window',
    'document',
    'navigator',
    'location',
    'history',
    'localStorage',
    'sessionStorage',
    'HTMLElement',
    'HTMLDivElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'SVGElement',
    'Node',
    'Text',
    'Element',
    'DocumentFragment',
    'EventTarget',
    'Event',
    'CustomEvent',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'FocusEvent',
    'MutationObserver',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ] as const;

  // Bridge window timers dynamically to globalThis timers so node:test `t.mock.timers` controls `window.setInterval` / `window.setTimeout` seamlessly
  Object.defineProperty(win, 'setTimeout', {
    value: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(win, 'clearTimeout', {
    value: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(win, 'setInterval', {
    value: (...args: Parameters<typeof setInterval>) => globalThis.setInterval(...args),
    configurable: true,
    writable: true,
  });
  Object.defineProperty(win, 'clearInterval', {
    value: (...args: Parameters<typeof clearInterval>) => globalThis.clearInterval(...args),
    configurable: true,
    writable: true,
  });

  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const val = key === 'window' ? win : (win as unknown as Record<string, unknown>)[key];
    if (val !== undefined) {
      Object.defineProperty(globalThis, key, {
        value: val,
        configurable: true,
        writable: true,
      });
    }
  }

  // React 19 testing act() environment flag
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  // Lightweight ResizeObserver stub if absent
  const hadResizeObserver = 'ResizeObserver' in globalThis;
  if (!hadResizeObserver) {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: MockResizeObserver,
      configurable: true,
      writable: true,
    });
  }

  return {
    window: win,
    teardown: () => {
      try {
        win.happyDOM.cancelAsync();
      } catch {
        // ignore
      }
      if (!hadResizeObserver) {
        delete (globalThis as Record<string, unknown>).ResizeObserver;
      }
      if (prevActEnv === undefined) {
        delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
      } else {
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
          prevActEnv;
      }
      for (const key of keys) {
        const desc = saved.get(key);
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete (globalThis as Record<string, unknown>)[key];
        }
      }
    },
  };
}
