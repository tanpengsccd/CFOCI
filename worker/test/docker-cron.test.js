import { afterEach, expect, it, vi } from 'vitest';
import { startCron } from '../../docker/cron.mjs';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('提前 1ms 唤醒时等待整分钟，同一分钟不重复派发或告警', async () => {
  vi.useFakeTimers({ now: 59000 });
  const warn = vi.spyOn(console, 'warn');
  const tick = vi.fn(() => new Promise(resolve => setTimeout(resolve, 500)));
  const stop = startCron(tick);
  vi.setSystemTime(58999);
  await vi.advanceTimersByTimeAsync(1000);
  expect(tick).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(109);
  expect(tick.mock.calls).toEqual([[60000]]);
  await vi.advanceTimersByTimeAsync(59892);
  expect(tick.mock.calls).toEqual([[60000], [120000]]);
  expect(warn).not.toHaveBeenCalled();
  const pending = stop();
  await vi.advanceTimersByTimeAsync(60000);
  await pending;
  expect(tick).toHaveBeenCalledTimes(2);
});

it('休眠跨过多个整分钟后只执行当前分钟', async () => {
  vi.useFakeTimers({ now: 59000 });
  const tick = vi.fn(async () => {});
  const stop = startCron(tick);
  vi.setSystemTime(179100);
  await vi.advanceTimersByTimeAsync(60900);
  expect(tick.mock.calls).toEqual([[180000], [240000]]);
  await stop();
});
