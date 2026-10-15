#!/usr/bin/env python3
"""fpk 权限修复：fnpack 在 Windows 上打包时不会给脚本加执行权限位，
导致飞牛应用中心可能无法直接执行 cmd/ 下的生命周期脚本。
本脚本在打包后重写 fpk（gzip tar），为 cmd/ 下文件与 *.sh 补上 0755 权限。

用法: python scripts/fix-perms.py <fpk 文件>
"""

import io
import re
import sys
import tarfile

EXEC_MODE = 0o755
SCRIPT_PATTERNS = (
    re.compile(r"^cmd/[^/]+$"),          # 顶层 cmd/ 生命周期脚本
    re.compile(r"\.sh$"),                # 任意 .sh 脚本
)


def need_exec(name: str) -> bool:
    return any(p.search(name) for p in SCRIPT_PATTERNS)


def rewrite_archive(data: bytes) -> bytes:
    """重写 tar 数据（支持 gzip 压缩），给匹配文件补执行位。"""
    src = tarfile.open(fileobj=io.BytesIO(data), mode="r:gz")
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w", format=tarfile.PAX_FORMAT) as dst:
        for m in src.getmembers():
            payload = src.extractfile(m).read() if m.isfile() else None
            if m.isfile() and need_exec(m.name):
                m.mode = EXEC_MODE
            dst.addfile(m, io.BytesIO(payload) if payload is not None else None)
    src.close()
    return out.getvalue()


def main() -> None:
    path = sys.argv[1]
    with open(path, "rb") as f:
        outer = tarfile.open(fileobj=f, mode="r:gz")
        members = []
        for m in outer.getmembers():
            payload = outer.extractfile(m).read() if m.isfile() else None
            # app.tgz 是内嵌 tar.gz，同样做权限修复
            if m.isfile() and m.name == "app.tgz":
                inner_raw = rewrite_archive(payload)
                import gzip
                buf = io.BytesIO()
                with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as gz:
                    gz.write(inner_raw)
                payload = buf.getvalue()
            if m.isfile() and need_exec(m.name):
                m.mode = EXEC_MODE
            if m.isfile():
                m.size = len(payload)
            members.append((m, payload))
        outer.close()

    # fnpack 在 manifest 中记录 checksum = md5(app.tgz)，
    # app.tgz 被重写后必须同步更新，否则安装时校验失败。
    import hashlib
    import re
    app_md5 = None
    for m, payload in members:
        if m.name == "app.tgz":
            app_md5 = hashlib.md5(payload).hexdigest()
    for i, (m, payload) in enumerate(members):
        if m.name == "manifest" and app_md5:
            text = payload.decode("utf-8")
            if re.search(r"(?m)^checksum\s*=.*$", text):
                text = re.sub(r"(?m)^checksum\s*=.*$",
                              f"checksum              = {app_md5}", text)
            else:
                text += f"\nchecksum              = {app_md5}\n"
            payload = text.encode("utf-8")
            m.size = len(payload)
            members[i] = (m, payload)

    out = io.BytesIO()
    with gzip.GzipFile(fileobj=out, mode="wb", mtime=0) as gz, \
            tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as dst:
        for m, payload in members:
            dst.addfile(m, io.BytesIO(payload) if payload is not None else None)

    with open(path, "wb") as f:
        f.write(out.getvalue())
    print(f"权限修复完成: {path}")


if __name__ == "__main__":
    main()
