#!/usr/bin/env python3
"""补齐 FPK 外层 cmd/ 生命周期脚本的 Linux 执行权限。

只修改 tar 成员权限，不改写 app.tgz、manifest、checksums.json 或签名文件，
因此签名包在权限修复后仍保持签名有效。
"""

import io
import re
import sys
import tarfile
from pathlib import Path


EXEC_MODE = 0o755
LIFECYCLE = re.compile(r"^cmd/[^/]+$")


def fix_permissions(package: Path) -> None:
    with tarfile.open(package, "r:gz") as source:
        members = source.getmembers()
        callbacks = [member for member in members if member.isfile() and LIFECYCLE.match(member.name)]
        if not callbacks:
            raise ValueError("FPK contains no lifecycle scripts")
        if all(member.mode == EXEC_MODE for member in callbacks):
            print(f"权限已是 0755，无需修改: {package}")
            return
        payloads = [source.extractfile(member).read() if member.isfile() else None for member in members]
    for member in callbacks:
        member.mode = EXEC_MODE
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz", format=tarfile.PAX_FORMAT) as target:
        for member, payload in zip(members, payloads):
            target.addfile(member, io.BytesIO(payload) if payload is not None else None)
    package.write_bytes(output.getvalue())
    print(f"已为 {len(callbacks)} 个 fnOS 生命周期脚本设置 0755 权限: {package}")


if __name__ == "__main__":
    fix_permissions(Path(sys.argv[1]))
