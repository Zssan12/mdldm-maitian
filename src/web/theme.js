// z家深浅色：默认跟系统，点侧栏/顶栏的按钮在 跟系统 → 浅色 → 深色 之间切，选择记在本机浏览器里
(() => {
  const KEY = 'zj-theme', root = document.documentElement, mq = matchMedia('(prefers-color-scheme: dark)');
  const get = () => { try { return localStorage.getItem(KEY) || 'auto'; } catch { return 'auto'; } };
  const apply = () => {
    const m = get(), dark = m === 'dark' || (m === 'auto' && mq.matches);
    root.dataset.theme = dark ? 'dark' : 'light'; root.dataset.themeMode = m;
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#0b0e14' : '#f4f3ef');
  };
  apply();
  mq.addEventListener('change', apply);
  document.addEventListener('DOMContentLoaded', apply);
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-theme-toggle]');
    if (!b) return;
    const next = { auto: 'light', light: 'dark', dark: 'auto' }[get()];
    try { localStorage.setItem(KEY, next); } catch {}
    apply();
    b.title = { auto: '外观：跟随系统', light: '外观：浅色', dark: '外观：深色' }[next];
  });
})();
