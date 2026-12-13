import hashlib
import io
import json
from pathlib import Path
import re
import tarfile

ROOT = Path(__file__).resolve().parents[1]


def verify():
    source_manifest = (ROOT / "piclist/manifest").read_text(encoding="utf-8")
    version = re.search(r"(?m)^version\s*=\s*(\S+)\s*$", source_manifest).group(1)
    package_path = ROOT / f"dist/piclist-{version}.fpk"
    content = package_path.read_bytes()
    with tarfile.open(fileobj=io.BytesIO(content), mode="r:gz") as package:
        manifest = package.extractfile("manifest").read().decode("utf-8")
        assert re.search(rf"(?m)^version\s*=\s*{re.escape(version)}\s*$", manifest)
        app_content = package.extractfile("app.tgz").read()
        checksum = re.search(r"(?m)^checksum\s*=\s*([a-f0-9]+)\s*$", manifest).group(1)
        assert hashlib.md5(app_content).hexdigest() == checksum
        template = (ROOT / "piclist/wizard/install").read_bytes()
        built_wizard = package.extractfile("wizard/install").read()
        assert b"__PICLIST_RANDOM_KEY__" in template
        assert b"__PICLIST_RANDOM_KEY__" not in built_wizard
        random_key = re.search(rb"[a-f0-9]{48}", built_wizard).group(0)
        assert built_wizard == template.replace(b"__PICLIST_RANDOM_KEY__", random_key)
        for member in package.getmembers():
            if member.isfile() and member.name.startswith("cmd/"):
                assert member.mode & 0o777 == 0o755, member.name
        with tarfile.open(fileobj=io.BytesIO(app_content), mode="r:gz") as app:
            files = [path for path in (ROOT / "piclist/app").rglob("*") if path.is_file()]
            for source in files:
                name = source.relative_to(ROOT / "piclist/app").as_posix()
                assert app.extractfile(name).read() == source.read_bytes(), name
            for member in app.getmembers():
                if member.isfile() and member.name.endswith(".sh"):
                    assert member.mode & 0o777 == 0o755, member.name
            catalog = json.loads(app.extractfile("panel/plugin-catalog.json").read())
            assert len(catalog["items"]) == 100
    report = {
        "version": version,
        "bytes": len(content),
        "sha256": hashlib.sha256(content).hexdigest(),
        "appFilesMatched": len(files),
        "catalogEntries": len(catalog["items"]),
        "manifestChecksum": True,
        "executablePermissions": True,
        "wizardTemplateRestored": True,
    }
    destination = ROOT / f"docs/superpowers/plans/piclist-{version}-package.json"
    destination.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(report, ensure_ascii=False))


if __name__ == "__main__":
    verify()
