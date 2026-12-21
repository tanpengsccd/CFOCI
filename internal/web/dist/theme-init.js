(function () {
  var mode = 'system';
  try {
    var stored = localStorage.getItem('cfoci.theme') || localStorage.getItem('oci.theme');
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
