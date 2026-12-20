import { Chart, type Plugin } from 'chart.js';
import { beforeEach, afterEach, vi } from 'vitest';

/** jsdom lacks canvas drawing and layout. Let Chart.js build and update the real chart. */
export function installChartCanvas() {
  const capture = vi.fn();
  const observer: Plugin = {
    id: 'recordChartConfig',
    beforeUpdate(chart) { capture(chart.config); },
  };
  const original = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext')!;
  beforeEach(() => {
    capture.mockClear();
    Chart.register(observer);
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value(this: HTMLCanvasElement) {
        return new Proxy({ canvas: this, measureText: (text: string) => ({ width: String(text).length * 8 }) }, {
          get(target, key) { return Reflect.get(target, key) ?? (() => {}); },
        });
      },
    });
  });
  afterEach(() => {
    Chart.unregister(observer);
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', original);
    vi.unstubAllGlobals();
  });
  return capture;
}
