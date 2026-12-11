"""Backend localization.

English is the source language: code calls ``t("English text {x}", lang, x=...)`` and the English
text doubles as the message id. Translations live in ``swarm/locales/<lang>/*.toml`` as flat
``"English text {x}" = "translated {x}"`` tables, one file per area; missing entries fall back to
English. Longer texts such as the built-in role prompts are resources: ``swarm/locales/<lang>/roles.toml``,
read with ``resource()``.

A run keeps the language its UI had when it started (``run.created.lang``), so agent prompts,
status lines and tool replies of one run stay in one language. Outside a run, the language of the
current HTTP request (header ``X-Swarm-Lang``) is held in a context variable.
"""
from __future__ import annotations

import re
import tomllib
from contextvars import ContextVar
from functools import lru_cache
from pathlib import Path
from typing import Any

LOCALES = Path(__file__).resolve().parent / "locales"
LANGS = ("en", "zh")
DEFAULT = "en"
RESOURCES = {"roles"}          # files under locales/<lang>/ that are resources, not message catalogs

_current: ContextVar[str] = ContextVar("swarm_lang", default=DEFAULT)


def norm(lang: Any) -> str:
    """Map anything (``zh-CN``, ``EN``, None) to a supported language code."""
    s = str(lang or "").strip().lower()
    for code in LANGS:
        if s == code or s.startswith(code + "-") or s.startswith(code + "_"):
            return code
    return DEFAULT


def current() -> str:
    return _current.get()


def use(lang: Any):
    """Set the language of the current context; returns a token for ``reset``."""
    return _current.set(norm(lang))


def reset(token) -> None:
    _current.reset(token)


@lru_cache(maxsize=None)
def catalog(lang: str) -> dict[str, str]:
    out: dict[str, str] = {}
    d = LOCALES / lang
    if lang == "en" or not d.is_dir():
        return out
    for f in sorted(d.glob("*.toml")):
        if f.stem in RESOURCES:
            continue
        for k, v in tomllib.loads(f.read_text(encoding="utf-8")).items():
            if isinstance(v, str):
                out[k] = v
    return out


def t(msg: str, lang: str | None = None, **kw: Any) -> str:
    """Translate ``msg`` into ``lang`` (default: the current context) and fill its ``{placeholders}``."""
    code = norm(lang) if lang else current()
    s = catalog(code).get(msg, msg) if code != "en" else msg
    return s.format(**kw) if kw else s


@lru_cache(maxsize=None)
def resource(name: str, lang: str) -> dict[str, Any]:
    """A resource file for ``lang``, with English filling whatever it leaves out."""
    def load(code: str) -> dict[str, Any]:
        f = LOCALES / code / f"{name}.toml"
        return tomllib.loads(f.read_text(encoding="utf-8")) if f.is_file() else {}
    base = load("en")
    if norm(lang) == "en":
        return base
    return _merge(base, load(norm(lang)))


def _merge(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    out = dict(a)
    for k, v in b.items():
        out[k] = _merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def pattern(msg: str, lang: str | None = None, **groups: str) -> str:
    """A regex that matches ``t(msg, lang)`` with every placeholder captured as a named group.

    ``groups`` can give a placeholder its own sub-pattern (default: lazy ``.*?``). Used by the demo
    runner to read the platform's messages in any language.
    """
    code = norm(lang) if lang else current()
    s = catalog(code).get(msg, msg) if code != "en" else msg
    out, pos, seen = [], 0, set()
    for m in re.finditer(r"\{(\w+)\}", s):
        out.append(re.escape(s[pos:m.start()]))
        name = m.group(1)
        out.append(f"(?P={name})" if name in seen else f"(?P<{name}>{groups.get(name, '.*?')})")
        seen.add(name)
        pos = m.end()
    out.append(re.escape(s[pos:]))
    return "".join(out)


def langs() -> dict[str, str]:
    return {"en": "English", "zh": "Chinese"}
