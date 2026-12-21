// 提前唤醒时继续等待目标分钟，休眠跨过多分钟时只派发当前分钟。
export function startCron(tick) {
  let timer;
  let running;
  let lastDispatchedMinute = -1;

  function schedule(targetMinute) {
    const target = targetMinute * 60000;
    timer = setTimeout(() => {
      const now = Date.now();
      if (now < target) return schedule(targetMinute);
      const minute = Math.floor(now / 60000);
      schedule(minute + 1);
      if (minute <= lastDispatchedMinute) return;
      lastDispatchedMinute = minute;
      if (running) {
        console.warn('上一轮 Cron 尚未完成，跳过本轮');
        return;
      }
      running = tick(minute * 60000)
        .catch(() => console.error('Cron 执行失败'))
        .finally(() => { running = undefined; });
    }, Math.max(0, target - Date.now()));
  }

  schedule(Math.floor(Date.now() / 60000) + 1);
  return () => {
    clearTimeout(timer);
    return running;
  };
}
