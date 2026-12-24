"""Build the static VescDino frontend for Cloudflare Pages."""

import json
import os
from pathlib import Path
import shutil
import stat
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parent
SOURCE = ROOT / "web" / "static"
OUTPUT = ROOT / "cf_dist"
JS_NAME = "vescdino_app_v8.js"
HTML_NAME = "vescdino_ui_v6.html"
API_MARKER = 'const API_BASE_URL = "";'


def remove_readonly(function, path, _error) -> None:
    os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
    function(path)


def build() -> None:
    api_url = os.getenv(
        "VESCDINO_API_BASE_URL", "https://vescdinoo.onrender.com"
    ).strip().rstrip("/")
    parsed = urlsplit(api_url)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.path
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("VESCDINO_API_BASE_URL must be an HTTPS origin")

    script = (SOURCE / JS_NAME).read_text(encoding="utf-8")
    if script.count(API_MARKER) != 1 or not (SOURCE / HTML_NAME).is_file():
        raise ValueError("Frontend entry files or API marker are missing")
    if OUTPUT.is_symlink():
        raise ValueError("Refusing to replace a symlinked build directory")
    if OUTPUT.exists():
        shutil.rmtree(OUTPUT, onerror=remove_readonly)
    shutil.copytree(SOURCE, OUTPUT)
    (OUTPUT / JS_NAME).write_text(
        script.replace(API_MARKER, f"const API_BASE_URL = {json.dumps(api_url)};"),
        encoding="utf-8",
    )
    shutil.copy2(OUTPUT / HTML_NAME, OUTPUT / "index.html")
    print(f"Pages build ready: {OUTPUT}")


if __name__ == "__main__":
    build()
