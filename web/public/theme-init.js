(function () {
  var mode = 'system';
  try {
    // 首屏渲染前仅迁移已知偏好，已有新值优先。
    var keys = ['theme', 'locale', 'accent', 'density', 'privacy', 'motion', 'groupByAccount',
      'accountView', 'cloudAudit.account', 'resources.account', 'cols.instances', 'sort.instances'];
    keys.forEach(function (key) {
      var target = 'cfoci-' + key;
      if (localStorage.getItem(target) !== null) return;
      var aliases = key === 'locale' ? ['locale', 'lang', 'language'] : [key];
      for (var alias of aliases) {
        for (var prefix of ['cfoci.', 'cf-oci-', 'cf_oci_', 'oci.', 'ocicore.']) {
          var value = localStorage.getItem(prefix + alias);
          if (value !== null) {
            localStorage.setItem(target, value);
            return;
          }
        }
      }
    });
    var stored = localStorage.getItem('cfoci-theme');
    if (stored === 'light' || stored === 'dark' || stored === 'system') {
      mode = stored;
    }
  } catch (_e) {
    mode = 'system';
  }
  var sysDark = false;
  try {
    sysDark = !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  } catch (_e) {
    sysDark = false;
  }
  var dark = mode === 'dark' || (mode === 'system' && sysDark);
  var resolved = dark ? 'dark' : 'light';
  var root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
  var head = document.head;
  if (head) {
    var cs = head.querySelector('meta[name="color-scheme"]');
    if (!cs) {
      cs = document.createElement('meta');
      cs.setAttribute('name', 'color-scheme');
      head.appendChild(cs);
    }
    cs.setAttribute('content', resolved);
    var locks = head.querySelectorAll('meta[name="darkreader-lock"]');
    if (dark) {
      for (var i = 1; i < locks.length; i++) locks[i].remove();
      if (locks.length === 0) {
        var lock = document.createElement('meta');
        lock.setAttribute('name', 'darkreader-lock');
        head.appendChild(lock);
      }
    } else {
      for (var j = 0; j < locks.length; j++) locks[j].remove();
    }
  }
})();
