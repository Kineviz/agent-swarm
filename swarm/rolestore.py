"""Role settings: an editable layer on top of the built-in roles (roles.py).

- The user can edit a role's description, model, effort and prompt on the board. Description and prompt of a
  built-in role are per language: an edit made in one interface language applies to runs in that language only,
  the other languages keep their own text. Model and effort are shared by all languages.
- Members can propose improvements with propose_role_update; they apply after the user approves (and may edit) them.
- Changes apply to every project from the next time the role is started; running members are not affected.
- Permission fields (write policy, built-in tools, Bash allow list, coordinator flag) cannot be edited, only coded.
  Built-in roles may change any file in the workspace; a custom role is created either read-only or read-write.

Stored in <data dir>/roles.json with the history of every change; built-in settings can be restored in one click.
"""
from __future__ import annotations

import dataclasses
import json
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

import re

from .i18n import LANGS, current, norm, t
from .roles import ALL_TOOLS, KEYS, READONLY_BASH, READ_TOOLS, builtin, common
from .runner import RoleSpec

MODELS = {"claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-haiku-5-5": "Haiku 5.5"}
EFFORTS = ["low", "medium", "high", "xhigh", "max"]
EDITABLE = ("description", "model", "effort", "system")
TEXT_FIELDS = ("description", "system")   # per language for built-in roles
LEGACY_TEXT_LANG = "zh"                   # overrides saved before localization were written in Chinese
CUSTOM_ONLY = ("name", "on_demand")      # only custom roles can change these
KEY_RE = re.compile(r"[a-z][a-z0-9_-]{1,23}")
RESERVED = {"user", "project", "lead", "all", "system", "any", "new"}
MAX_CUSTOM = 8
NAME_MAX, DESC_MAX, SYSTEM_MAX = 20, 400, 20_000
PERMISSIONS = {"readonly": "Read-only: reads code, read-only commands", "open": "Read-write: writes anywhere in the workspace"}
LEGACY_PERMISSIONS = {"scoped": "open"}   # custom roles saved when read-write roles were limited to given paths
CREATE_FIELDS = ("key", "name", "description", "system", "model", "effort", "permission", "on_demand")
HISTORY_LIMIT = 200


def _text(f: str, v: Any) -> str:
    v = str(v or "").strip()
    if f == "name":
        if not v or len(v) > NAME_MAX:
            raise ValueError(t("The name cannot be empty and has at most {n} characters", n=NAME_MAX))
    elif f == "description":
        if not v or len(v) > DESC_MAX:
            raise ValueError(t("The description cannot be empty and has at most {n} characters", n=DESC_MAX))
    else:
        if not v or len(v) > SYSTEM_MAX:
            raise ValueError(t("The prompt cannot be empty and has at most {n} characters", n=SYSTEM_MAX))
    return v


def _model(v: Any) -> str:
    if v not in MODELS:
        raise ValueError(t("The model must be one of {values}", values=", ".join(MODELS)))
    return v


def _effort(v: Any) -> str | None:
    v = v or None
    if v is not None and v not in EFFORTS:
        raise ValueError(t("Effort must be one of {values}, or empty", values=", ".join(EFFORTS)))
    return v


def _build(key: str, c: dict[str, Any], lang: str) -> RoleSpec:
    ro = c["permission"] == "readonly"
    return RoleSpec(
        key=key, name=c["name"], description=c["description"], system=c["system"].rstrip() + "\n" + common(lang),
        model=c["model"], effort=c.get("effort"), on_demand=bool(c.get("on_demand")), custom=True,
        builtin_tools=READ_TOOLS + ["Bash"] if ro else list(ALL_TOOLS), write_policy="readonly" if ro else "any",
        bash_allow=list(READONLY_BASH) if ro else None)


def _migrate(d: dict[str, Any]) -> None:
    """Bring a roles.json written by an older version up to date (in place)."""
    for ov in d["overrides"].values():
        ov.pop("default_write_paths", None)
        legacy = {f: ov.pop(f) for f in TEXT_FIELDS if f in ov}
        if legacy:
            ov.setdefault("text", {}).setdefault(LEGACY_TEXT_LANG, {}).update(legacy)
    for key in [k for k, ov in d["overrides"].items() if not ov]:
        d["overrides"].pop(key)
    for c in d["custom"].values():
        c.pop("default_write_paths", None)
        c["permission"] = LEGACY_PERMISSIONS.get(c.get("permission"), c.get("permission"))
    for p in d["proposals"].values():
        p["changes"].pop("default_write_paths", None)
        p.get("before", {}).pop("default_write_paths", None)
        if not p["changes"] and p.get("status") == "pending":
            p["status"], p["resolved"] = "rejected", time.time()   # it only proposed writable paths, which no longer exist


class RoleStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.RLock()
        self._d: dict[str, Any] = {"overrides": {}, "history": [], "proposals": {}, "custom": {}, "disabled": {}}
        if path.is_file():
            self._d.update(json.loads(path.read_text(encoding="utf-8")))
            _migrate(self._d)
        # set by Platform: the active members of a role across all live runs, [(run_id, member name)]
        self.active: Callable[[str], list[tuple[str, str]]] = lambda key: []

    def _save(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._d, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(self.path)

    def _log(self, key: str, fields: list[str], source: str, before: dict[str, Any] | None = None,
             lang: str | None = None) -> None:
        h = {"ts": time.time(), "role": key, "fields": fields, "source": source, "before": before or {}}
        if lang:
            h["lang"] = lang   # the language whose texts changed
        self._d["history"].append(h)
        self._d["history"] = self._d["history"][-HISTORY_LIMIT:]

    # ---------- read ----------
    # Texts of built-in roles depend on the language: ``lang`` defaults to the current request's language;
    # a run passes its own.
    def has(self, key: str) -> bool:
        return key in KEYS or key in self._d["custom"]

    def keys(self) -> list[str]:
        return list(KEYS) + list(self._d["custom"])

    def is_builtin(self, key: str) -> bool:
        return key in KEYS

    def is_enabled(self, key: str) -> bool:
        return key not in self._d["disabled"]

    def enabled_keys(self) -> list[str]:
        return [k for k in self.keys() if self.is_enabled(k)]

    def _need(self, key: str) -> None:
        if not isinstance(key, str) or not KEY_RE.fullmatch(key) or not self.has(key):
            raise ValueError(t("No role {key}; choose one of: {keys}", key=key, keys=", ".join(self.keys())))

    def spec(self, key: str, lang: str | None = None) -> RoleSpec:
        self._need(key)
        lang = norm(lang or current())
        if key in KEYS:
            return dataclasses.replace(builtin(lang)[key], **self._overrides(key, lang))
        return _build(key, self._d["custom"][key], lang)

    def _overrides(self, key: str, lang: str) -> dict[str, Any]:
        """The overridden fields of a built-in role in one language: shared fields plus that language's texts."""
        ov = self._d["overrides"].get(key, {})
        return {**{f: v for f, v in ov.items() if f != "text"}, **ov.get("text", {}).get(lang, {})}

    def base_spec(self, key: str, lang: str | None = None) -> RoleSpec | None:
        return builtin(lang or current()).get(key)

    def current(self, key: str, lang: str | None = None) -> dict[str, Any]:
        """Current values of the editable fields. A custom role's prompt is the user's own text (without the
        shared "how you work" block the platform appends)."""
        self._need(key)
        if key in KEYS:
            return self._fields(self.spec(key, lang))
        c = self._d["custom"][key]
        return {"description": c["description"], "model": c["model"], "effort": c.get("effort"), "system": c["system"].strip()}

    @staticmethod
    def _fields(r: RoleSpec) -> dict[str, Any]:
        # strip text fields so that "was it changed?" is not fooled by line-break differences
        return {f: getattr(r, f).strip() if isinstance(getattr(r, f), str) else getattr(r, f) for f in EDITABLE}

    def view(self, key: str, lang: str | None = None) -> dict[str, Any]:
        r = self.spec(key, lang)
        is_builtin = key in KEYS
        act = self.active(key)
        cur = self.current(key, lang)
        if not is_builtin:
            cur = {"name": r.name, "on_demand": r.on_demand, **cur}
        return {"key": key, "name": r.name, "on_demand": r.on_demand, "is_lead": r.is_lead,
                "write_policy": r.write_policy, "builtin_tools": r.builtin_tools,
                "current": cur, "builtin": self._fields(self.base_spec(key, lang)) if is_builtin else None,
                "changed": sorted(self._overrides(key, norm(lang or current()))) if is_builtin else [],
                "history": [h for h in self._d["history"] if h["role"] == key][-20:][::-1],
                "proposals": [p for p in self._d["proposals"].values() if p["role"] == key and p["status"] == "pending"],
                "is_builtin": is_builtin, "is_custom": not is_builtin, "enabled": self.is_enabled(key), "internal": r.internal,
                "permission": "readonly" if r.write_policy == "readonly" else "open",
                "deletable": (not is_builtin) and not act, "active_members": len(act),
                "disable_blocked": r.is_lead, "model_label": MODELS.get(r.model, r.model)}

    def limits(self) -> dict[str, Any]:
        return {"max_custom": MAX_CUSTOM, "key_pattern": "^[a-z][a-z0-9_-]{1,23}$", "name_max": NAME_MAX,
                "description_max": DESC_MAX, "system_max": SYSTEM_MAX}

    def pending(self) -> list[dict[str, Any]]:
        return [p for p in self._d["proposals"].values() if p["status"] == "pending"]

    # ---------- validation ----------
    def _check_name(self, name: str, exclude: str | None = None) -> str:
        name = _text("name", name)
        low = name.casefold()
        for k in self.keys():   # every language: a name must not clash with a built-in name in any of them
            if k != exclude and any(self.spec(k, lang).name.strip().casefold() == low for lang in LANGS):
                raise ValueError(t("The name “{name}” is already used by another role", name=name))
        return name

    def _clean(self, key: str, changes: dict[str, Any], source: str = "user") -> dict[str, Any]:
        """Validate and normalize a set of changes; unknown fields and permission fields are refused.
        source=proposal means a member's proposal."""
        self._need(key)
        is_builtin = key in KEYS
        out: dict[str, Any] = {}
        for f, v in changes.items():
            if f == "name":
                if is_builtin:
                    raise ValueError(t("Built-in role names cannot be changed"))
                if source == "proposal":
                    raise ValueError(t("Members cannot propose a new role name"))
                out[f] = self._check_name(v, key)
            elif f == "on_demand":
                if is_builtin:
                    raise ValueError(t("The on-demand setting of built-in roles cannot be changed"))
                if source == "proposal":
                    raise ValueError(t("Members cannot propose changing the on-demand setting"))
                out[f] = bool(v)
            elif f not in EDITABLE:
                raise ValueError(t("Cannot change {field} (editable: description, model, effort, prompt)", field=f))
            elif f in ("description", "system"):
                out[f] = _text(f, v)
            elif f == "model":
                out[f] = _model(v)
            elif f == "effort":
                out[f] = _effort(v)
        return out

    # ---------- change ----------
    def update(self, key: str, changes: dict[str, Any], source: str, proposal: bool = False,
               lang: str | None = None) -> dict[str, Any]:
        """Apply changes. Texts of a built-in role are saved for ``lang`` (default: the request's language) only."""
        lang = norm(lang or current())
        with self._lock:
            changes = self._clean(key, changes, "proposal" if proposal else "user")
            before = self.current(key, lang)
            if key in KEYS:
                base = self._fields(self.base_spec(key, lang))
                ov = self._d["overrides"].setdefault(key, {})
                texts = ov.setdefault("text", {})
                for f, v in changes.items():
                    slot = texts.setdefault(lang, {}) if f in TEXT_FIELDS else ov
                    if v == base[f]:
                        slot.pop(f, None)     # back to the built-in value: no longer an override
                    else:
                        slot[f] = v
                for lg in [lg for lg, tx in texts.items() if not tx]:
                    texts.pop(lg)
                if not texts:
                    ov.pop("text")
                if not ov:
                    self._d["overrides"].pop(key, None)
            else:
                c = self._d["custom"][key]
                before = {**{"name": c["name"], "on_demand": bool(c.get("on_demand"))}, **before}
                for f, v in changes.items():
                    c[f] = v
            after = {**before, **changes}
            diff = {f: v for f, v in changes.items() if before.get(f) != v}
            if diff:
                self._log(key, sorted(diff), source, {f: before[f] for f in diff},
                          lang if key in KEYS and any(f in TEXT_FIELDS for f in diff) else None)
            self._save()
        return {"changed": sorted(diff)}

    def reset(self, key: str, source: str | None = None) -> None:
        self._need(key)
        if key not in KEYS:
            raise ValueError(t("Custom roles have no built-in settings to restore"))
        with self._lock:
            ov = self._d["overrides"].pop(key, {})   # every language
            source = source or t("Restored built-in settings")
            shared = {f: v for f, v in ov.items() if f != "text"}
            if shared:
                self._log(key, sorted(shared), source, shared)
            for lg, texts in ov.get("text", {}).items():   # one entry per language, so no edited text is lost
                if texts:
                    self._log(key, sorted(texts), source, dict(texts), lg)
            self._save()

    # ---------- create / delete / disable ----------
    def create(self, data: dict[str, Any], source: str | None = None) -> dict[str, Any]:
        for f in data:
            if f not in CREATE_FIELDS:
                raise ValueError(t("Cannot set {field}", field=f))
        key = str(data.get("key") or "")
        if not KEY_RE.fullmatch(key):
            raise ValueError(t("The key may only use lowercase letters, digits, hyphens and underscores, starts with a letter, 2-24 characters"))
        if key in RESERVED or re.fullmatch(r"t\d+", key):   # keys like t3 clash with member ids
            raise ValueError(t("The key {key} is reserved", key=key))
        with self._lock:
            if self.has(key):
                raise ValueError(t("The key {key} is already used", key=key))
            name = self._check_name(data.get("name"))
            desc = _text("description", data.get("description"))
            system = _text("system", data.get("system"))
            model = _model(data.get("model"))
            effort = _effort(data.get("effort"))
            perm = LEGACY_PERMISSIONS.get(data.get("permission"), data.get("permission"))
            if perm not in PERMISSIONS:
                raise ValueError(t("The permission must be read-only or read-write"))
            if len(self._d["custom"]) >= MAX_CUSTOM:
                raise ValueError(t("At most {n} custom roles; delete one you no longer use first", n=MAX_CUSTOM))
            self._d["custom"][key] = {"name": name, "description": desc, "system": system, "model": model, "effort": effort,
                                      "permission": perm, "on_demand": bool(data.get("on_demand", False)),
                                      "created": time.time()}
            self._log(key, ["created"], source or t("Created by the user"))
            self._save()
        return self.view(key)

    def delete(self, key: str, source: str | None = None) -> None:
        self._need(key)
        if key in KEYS:
            raise ValueError(t("Built-in roles cannot be deleted, only disabled"))
        act = self.active(key)
        if act:
            raise ValueError(t("{name} still has {n} running member(s) ({run}); stop that run before deleting it",
                               name=self.spec(key).name, n=len(act), run=act[0][0]))
        with self._lock:
            self._log(key, ["deleted"], source or t("Deleted by the user"), {"name": self._d["custom"][key]["name"]})
            self._d["custom"].pop(key, None)
            self._d["overrides"].pop(key, None)
            self._d["disabled"].pop(key, None)
            for p in self._d["proposals"].values():
                if p["role"] == key and p["status"] == "pending":
                    p["status"] = "rejected"
                    p["resolved"] = time.time()
            self._save()

    def set_enabled(self, key: str, enabled: bool) -> bool:
        """Returns whether the state changed."""
        self._need(key)
        if not enabled and self.spec(key).is_lead:
            raise ValueError(t("The architect is the coordinator and cannot be disabled"))
        with self._lock:
            if enabled == self.is_enabled(key):
                return False
            if enabled:
                self._d["disabled"].pop(key, None)
            else:
                self._d["disabled"][key] = {"ts": time.time()}
            self._log(key, ["enabled" if enabled else "disabled"], t("Enabled by the user") if enabled else t("Disabled by the user"))
            self._save()
        return True

    # ---------- proposals ----------
    def propose(self, key: str, changes: dict[str, Any], reason: str, by: str, run_id: str, thread_id: str,
                lang: str | None = None) -> dict[str, Any]:
        """``lang`` is the proposing run's language: the proposal is compared with, and later applied to, its texts."""
        lang = norm(lang or current())
        with self._lock:
            changes = self._clean(key, changes, "proposal")
            cur = self.current(key, lang)
            changes = {f: v for f, v in changes.items() if cur[f] != v}
            if not changes:
                raise ValueError(t("The proposal matches the current settings; nothing to change"))
            if sum(1 for p in self.pending() if p["role"] == key) >= 3:
                raise ValueError(t("This role already has 3 proposals waiting for the user; wait until they are handled"))
            pid = "rp-" + uuid.uuid4().hex[:6]
            self._d["proposals"][pid] = {"id": pid, "role": key, "changes": changes, "before": {f: cur[f] for f in changes},
                                         "reason": reason.strip(), "by": by, "run_id": run_id, "thread_id": thread_id,
                                         "lang": lang,   # the run's language: approved texts apply to it
                                         "status": "pending", "ts": time.time()}
            done = [k for k, v in self._d["proposals"].items() if v["status"] != "pending"]
            for k in done[:-100]:     # keep only the latest 100 handled proposals
                self._d["proposals"].pop(k, None)
            self._save()
            return self._d["proposals"][pid]

    def get_proposal(self, pid: str) -> dict[str, Any]:
        p = self._d["proposals"].get(pid)
        if not p:
            raise ValueError(t("No such proposal"))
        return p

    def resolve(self, pid: str, approved: bool, changes: dict[str, Any] | None = None) -> dict[str, Any]:
        with self._lock:
            p = self.get_proposal(pid)
            if p["status"] != "pending":
                raise ValueError(t("This proposal was already handled"))
            if approved:
                if not self.has(p["role"]):
                    raise ValueError(t("This role was deleted"))
                final = {**p["changes"], **{f: v for f, v in (changes or {}).items() if f in p["changes"]}}
                self.update(p["role"], final, t("Proposed by {who}, approved by the user", who=p["by"]), proposal=True,
                            lang=p.get("lang") or LEGACY_TEXT_LANG)
                p["changes"] = self._clean(p["role"], final, "proposal")
            p["status"] = "approved" if approved else "rejected"
            p["resolved"] = time.time()
            self._save()
            return p
