"""仓库与暂存区脱敏门禁脚本：仅报告违规路径与规则名，避免将疑似凭据写入日志。"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

def resolve_repo_root(explicit: str | None = None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    script_parent_root = Path(__file__).resolve().parents[1]
    if (script_parent_root / ".git").exists():
        return script_parent_root
    try:
        top = subprocess.check_output(
            ["git", "rev-parse", "--show-toplevel"],
            cwd=Path.cwd(),
            stderr=subprocess.DEVNULL,
        ).decode("utf-8").strip()
        if top:
            return Path(top).resolve()
    except (subprocess.CalledProcessError, FileNotFoundError):
        pass
    return Path.cwd().resolve()


REPO_ROOT = resolve_repo_root()

FORBIDDEN_SUFFIXES = {".key", ".pem", ".sqlite", ".db", ".sqlite3", ".p12", ".pfx"}
ALLOWED_ENV_NAMES = {".env.example", ".env.demo", ".env.sample", ".dev.vars.example"}

# 内容扫描规则（对 scripts/sanitize.py 自身跳过内容正则，仅检查路径）
CONTENT_RULES: list[tuple[str, re.Pattern[bytes]]] = [
    (
        "private_key",
        re.compile(rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{24,}"),
    ),
    (
        "github_token",
        re.compile(rb"(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{30,}"),
    ),
    (
        "oci_ocid",
        re.compile(rb"ocid1\.[a-z0-9]+\.oc1\.[a-z0-9-]*\.[a-z0-9]{48,}"),
    ),
    (
        "cfoci_token",
        re.compile(
            rb"\bcfoci_(?:oat|ort)\.[A-Za-z0-9_-]{20,}"
            rb"|\bcfoci_(?![a-z_]+\b)[A-Za-z0-9_-]{20,}"
        ),
    ),
    (
        "telegram_bot_token",
        re.compile(rb"\b\d{8,10}:[A-Za-z0-9_-]{35}\b"),
    ),
    (
        "secret_assignment",
        re.compile(
            rb"""(?:["']?(?:ENCRYPTION_SECRET|SETUP_TOKEN|(?:CFOCI|CF_OCI)_(?:MASTER_KEY|(?:API_)?TOKEN)|CLOUDFLARE_API_TOKEN|CF_API_TOKEN|TELEGRAM_BOT_TOKEN|TG_BOT_TOKEN)["']?\s*[:=]\s*['"]?(?!(?:demo|test|stage\d+|placeholder|example|changeme|your|mock|fake|dummy)[_-]?)[A-Za-z0-9_./+=-]{24,})""",
            re.IGNORECASE,
        ),
    ),
    (
        "local_home_path",
        re.compile(
            rb"(?<![A-Za-z0-9_}$])/(?:Users|home)/(?!(?:opc|ubuntu|debian|centos|user|demo|example|runner|root|node)\b)[A-Za-z0-9_.-]+/"
        ),
    ),
    (
        "private_domain",
        re.compile(rb"\b[a-z0-9.-]+\.h6\.work\b", re.IGNORECASE),
    ),
]

STITCH_METADATA_PRIVATE_NAME = re.compile(rb"\bCFSMX\b", re.IGNORECASE)


def is_forbidden_path(rel_path: Path) -> str | None:
    if rel_path.suffix.lower() in FORBIDDEN_SUFFIXES:
        return f"forbidden_suffix({rel_path.suffix})"
    name = rel_path.name
    if (name == ".env" or name.startswith(".env.") or name == ".dev.vars" or name.startswith(".dev.vars.")) and name not in ALLOWED_ENV_NAMES:
        return f"forbidden_env_file({name})"
    for part in rel_path.parts:
        if part == "dist" or part.startswith("dist-") or part.startswith("dist_"):
            return f"forbidden_build_artifact({part})"
    return None


def list_target_files(staged: bool, repo_root: Path = REPO_ROOT) -> list[str]:
    cmd = (
        ["git", "diff", "--cached", "--name-only", "--diff-filter=ACM", "-z"]
        if staged
        else ["git", "ls-files", "-z"]
    )
    out = subprocess.check_output(cmd, cwd=repo_root)
    return [raw.decode("utf-8", errors="surrogateescape") for raw in out.split(b"\0") if raw]


def read_target_bytes(rel_str: str, staged: bool, repo_root: Path = REPO_ROOT) -> bytes | None:
    if staged:
        try:
            return subprocess.check_output(["git", "show", f":{rel_str}"], cwd=repo_root)
        except subprocess.CalledProcessError:
            return None
    full_path = repo_root / rel_str
    if not full_path.is_file():
        return None
    return full_path.read_bytes()


def scan(staged: bool, repo_root: Path = REPO_ROOT) -> list[str]:
    violations: list[str] = []
    for rel_str in list_target_files(staged, repo_root=repo_root):
        rel_path = Path(rel_str)
        path_reason = is_forbidden_path(rel_path)
        if path_reason:
            violations.append(f"{rel_str} [{path_reason}]")
            continue
        if rel_str == "scripts/sanitize.py":
            continue
        data = read_target_bytes(rel_str, staged, repo_root=repo_root)
        if data is None:
            continue
        matched_rules = [rule_name for rule_name, pattern in CONTENT_RULES if pattern.search(data)]
        if rel_path.parts and rel_path.parts[0] == ".stitch" and STITCH_METADATA_PRIVATE_NAME.search(data):
            matched_rules.append("stitch_cross_repo_name")
        if matched_rules:
            violations.append(f"{rel_str} [{', '.join(matched_rules)}]")
    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="CFOCI 敏感信息与构建产物脱敏门禁")
    parser.add_argument(
        "--staged",
        action="store_true",
        help="仅扫描 git 暂存区（staged）文件与 blob 内容",
    )
    parser.add_argument(
        "--repo-root",
        default=None,
        help="显式指定待扫描的 git 仓库根目录（默认按脚本位置或当前工作目录自动推断）",
    )
    args = parser.parse_args(argv)
    repo_root = resolve_repo_root(args.repo_root)
    violations = scan(staged=args.staged, repo_root=repo_root)
    if violations:
        print("请检查疑似凭据、私域信息或构建产物：", file=sys.stderr)
        for item in violations:
            print(f"  - {item}", file=sys.stderr)
        return 1
    scope = "暂存区" if args.staged else "仓库"
    print(f"脱敏扫描通过（{scope}）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
