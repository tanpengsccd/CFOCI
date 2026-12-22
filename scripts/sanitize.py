"""仅报告路径，避免将疑似凭据写入 CI 日志。"""
import re
import subprocess
from pathlib import Path

forbidden = re.compile(
    rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{24,}"
    rb"|(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}"
    rb"|ocid1\.(?:user|tenancy|instance)\.oc1\.[a-z0-9-]*\.[a-z0-9]{48,}"
    rb"|/(?:Users|home)/[A-Za-z0-9_.-]+/\.(?:oci|ssh|config)/"
    rb"|\b(?:ENCRYPTION_SECRET|SETUP_TOKEN|(?:CFOCI|CF_OCI)_(?:MASTER_KEY|(?:API_)?TOKEN))\s*=\s*['\"]?[\w-]{32,}"
)
violations = []
for raw in subprocess.check_output(["git", "ls-files", "-z"]).split(b"\0"):
    if not raw:
        continue
    path = Path(raw.decode())
    if (path.suffix in {".key", ".pem", ".sqlite", ".db"} or
            path.name in {".env", ".env.local", ".dev.vars"} or
            "dist" in path.parts or forbidden.search(path.read_bytes())):
        violations.append(str(path))
if violations:
    raise SystemExit("请检查疑似凭据或构建产物\n" + "\n".join(violations))
print("脱敏扫描通过")
