"""Pure-stdlib streaming Electron ASAR reader & TyranoScript virtual asset resolver.

Verifies genuine TyranoScript layout (`tyrano/` or `data/scenario/*.ks`) inside
`resources/app.asar` (or unpacked `tyrano/` + `data/scenario/` directories) without
unpacking multi-GB audio/video/CG assets.
"""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import struct
from typing import Dict, List, Optional, Tuple

MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024
SKIP_SCAN_DIRS = frozenset({
    ".git",
    ".hg",
    ".svn",
    ".papercup",
    ".papercup_backup",
    "papercup_backup",
    "__pycache__",
    "node_modules",
    "patch",
    "backup",
    "backups",
    "build",
    "results",
    "work",
    "release",
    "unpacked",
})


def normalize_rel_path(raw: str) -> str:
    cleaned = raw.strip("\x00").replace("\\", "/").lstrip("/")
    parts = [seg for seg in cleaned.split("/") if seg and seg != "."]
    if any(seg == ".." for seg in parts):
        raise ValueError(f"Unsafe traversal path: {raw!r}")
    return "/".join(parts)


@dataclass(frozen=True)
class AsarEntry:
    path: str
    offset: int
    size: int
    unpacked: bool = False


class AsarArchive:
    """Streaming Chromium-Pickle + UTF-8 JSON ASAR reader (zero full-archive unpack)."""

    def __init__(self, asar_path: Path) -> None:
        self.path = Path(asar_path)
        self.data_offset: int = 0
        self.entries: Dict[str, AsarEntry] = {}
        self._by_lower: Dict[str, AsarEntry] = {}
        self._load_header()

    def _load_header(self) -> None:
        file_size = self.path.stat().st_size
        if file_size < 16:
            raise ValueError(f"ASAR file too small ({file_size} B): {self.path}")
        with self.path.open("rb") as fh:
            prefix = fh.read(16)
            if len(prefix) < 16:
                raise ValueError(f"Truncated ASAR header: {self.path}")
            size_pickle, header_pickle_size, header_payload_size, json_len = struct.unpack("<IIII", prefix)
            if size_pickle != 4:
                raise ValueError(f"Invalid ASAR pickle size ({size_pickle}): {self.path}")
            data_offset = 8 + header_pickle_size
            if (
                header_pickle_size < 8
                or header_payload_size < 4
                or data_offset < 16
                or data_offset > MAX_ASAR_HEADER_BYTES
                or data_offset > file_size
                or 16 + json_len > data_offset
            ):
                raise ValueError(f"Invalid ASAR header bounds in {self.path}")
            json_bytes = fh.read(json_len)
            if len(json_bytes) != json_len:
                raise ValueError(f"Truncated ASAR JSON header in {self.path}")

        root = json.loads(json_bytes.decode("utf-8"))
        if not isinstance(root, dict) or not isinstance(root.get("files"), dict):
            raise ValueError(f"ASAR header JSON missing root files dict: {self.path}")

        self.data_offset = data_offset
        self._walk(root, "")

    def _walk(self, node: Dict[str, object], prefix: str) -> None:
        files = node.get("files")
        if not isinstance(files, dict):
            return
        for name, child in files.items():
            if not isinstance(child, dict):
                continue
            rel = f"{prefix}/{name}" if prefix else str(name)
            if isinstance(child.get("files"), dict):
                self._walk(child, rel)
                continue
            if "link" in child:
                continue
            unpacked = bool(child.get("unpacked"))
            size = int(child.get("size", 0))
            offset = int(child.get("offset", "0")) if not unpacked else 0
            entry = AsarEntry(path=rel, offset=offset, size=size, unpacked=unpacked)
            self.entries[rel] = entry
            self._by_lower[rel.lower()] = entry

    def get_entry(self, rel_path: str) -> Optional[AsarEntry]:
        return self._by_lower.get(normalize_rel_path(rel_path).lower())

    def read_entry(self, entry: AsarEntry) -> bytes:
        if entry.unpacked:
            unpacked_file = Path(f"{self.path}.unpacked") / Path(*entry.path.split("/"))
            if unpacked_file.is_file() and not unpacked_file.is_symlink():
                return unpacked_file.read_bytes()
            raise FileNotFoundError(f"Missing unpacked ASAR entry on disk: {unpacked_file}")
        with self.path.open("rb") as fh:
            fh.seek(self.data_offset + entry.offset)
            data = fh.read(entry.size)
        if len(data) != entry.size:
            raise ValueError(f"Short read for ASAR entry {entry.path} in {self.path}")
        return data

    def is_tyranoscript(self) -> bool:
        keys = set(self._by_lower.keys())
        if "tyrano/tyrano.js" in keys or "tyrano/libs.js" in keys:
            return True
        has_tyrano_dir = any(k.startswith("tyrano/") for k in keys)
        has_scenario_ks = any(k.startswith("data/scenario/") and k.endswith(".ks") for k in keys)
        return has_tyrano_dir or has_scenario_ks


@dataclass(frozen=True)
class TyranoSource:
    mode: str  # "asar" | "loose"
    game_dir: Path
    asar_archive: Optional[AsarArchive] = None
    asar_rel: str = ""
    loose_root: Optional[Path] = None
    loose_root_rel: str = ""


@dataclass(frozen=True)
class TyranoScriptAsset:
    rel_path: str  # POSIX path relative to Tyrano app root (e.g. data/scenario/scene1.ks)
    kind: str  # "ks" | "config"
    unpacked_on_disk: bool
    source: TyranoSource
    asar_entry: Optional[AsarEntry] = None
    disk_path: Optional[Path] = None

    def read_bytes(self) -> bytes:
        if self.disk_path is not None:
            return self.disk_path.read_bytes()
        if self.source.asar_archive is not None and self.asar_entry is not None:
            return self.source.asar_archive.read_entry(self.asar_entry)
        raise ValueError(f"Unreadable TyranoScript asset: {self.rel_path}")


def _is_asar_magic(path: Path) -> bool:
    try:
        if not path.is_file() or path.is_symlink() or path.stat().st_size < 16:
            return False
        with path.open("rb") as fh:
            return fh.read(4) == b"\x04\x00\x00\x00"
    except OSError:
        return False


def resolve_tyrano_source(game_dir: Path) -> TyranoSource:
    """Resolve Electron app.asar (preferred by Electron runtime) or loose TyranoScript directory."""
    root = Path(game_dir).resolve()
    asar_candidates: List[Path] = []
    loose_candidates: List[Path] = []

    def scan(cur: Path, depth: int) -> None:
        if depth > 3:
            return
        try:
            items = sorted(cur.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return
        if (cur / "data" / "scenario").is_dir() and (
            (cur / "tyrano").is_dir() or any((cur / "data" / "scenario").glob("*.ks"))
        ):
            loose_candidates.append(cur)
        for item in items:
            if item.is_symlink():
                continue
            low = item.name.lower()
            if item.is_dir():
                if low.startswith(".") or low in SKIP_SCAN_DIRS:
                    continue
                scan(item, depth + 1)
            elif item.is_file() and low == "app.asar" and _is_asar_magic(item):
                asar_candidates.append(item)

    scan(root, 0)

    valid_asars: List[Tuple[Path, AsarArchive]] = []
    for cand in asar_candidates:
        try:
            arc = AsarArchive(cand)
        except (OSError, ValueError):
            continue
        if arc.is_tyranoscript():
            valid_asars.append((cand, arc))

    if valid_asars:
        # Electron always prioritizes resources/app.asar over sibling loose app/ folders.
        valid_asars.sort(key=lambda pair: (len(pair[0].relative_to(root).parts), pair[0].as_posix().lower()))
        chosen_path, chosen_arc = valid_asars[0]
        return TyranoSource(
            mode="asar",
            game_dir=root,
            asar_archive=chosen_arc,
            asar_rel=chosen_path.relative_to(root).as_posix(),
        )

    if loose_candidates:
        loose_candidates.sort(key=lambda d: (len(d.relative_to(root).parts), d.as_posix().lower()))
        chosen_dir = loose_candidates[0]
        rel = "" if chosen_dir == root else chosen_dir.relative_to(root).as_posix()
        return TyranoSource(
            mode="loose",
            game_dir=root,
            loose_root=chosen_dir,
            loose_root_rel=rel,
        )

    if asar_candidates:
        raise RuntimeError(
            f"Found Electron app.asar in {root}, but it does not contain a TyranoScript layout "
            "(missing tyrano/ or data/scenario/*.ks). This adapter only supports TyranoScript."
        )
    raise RuntimeError(f"No TyranoScript app.asar or loose data/scenario/*.ks directory found in {root}")


def collect_tyrano_assets(source: TyranoSource) -> List[TyranoScriptAsset]:
    assets: List[TyranoScriptAsset] = []

    if source.mode == "asar" and source.asar_archive is not None:
        arc = source.asar_archive
        for rel in sorted(arc.entries.keys(), key=lambda s: s.lower()):
            low = rel.lower()
            entry = arc.entries[rel]
            if low.startswith("data/scenario/") and low.endswith(".ks"):
                if low == "data/scenario/_preview.ks" or low.endswith("/_preview.ks"):
                    continue
                assets.append(
                    TyranoScriptAsset(
                        rel_path=rel,
                        kind="ks",
                        unpacked_on_disk=entry.unpacked,
                        source=source,
                        asar_entry=entry,
                    )
                )
            elif low == "data/system/config.tjs":
                assets.append(
                    TyranoScriptAsset(
                        rel_path=rel,
                        kind="config",
                        unpacked_on_disk=entry.unpacked,
                        source=source,
                        asar_entry=entry,
                    )
                )
        return assets

    if source.mode == "loose" and source.loose_root is not None:
        base = source.loose_root
        scen_dir = base / "data" / "scenario"
        if scen_dir.is_dir():
            for ks_path in sorted(scen_dir.rglob("*.ks"), key=lambda p: p.as_posix().lower()):
                if ks_path.is_symlink() or not ks_path.is_file():
                    continue
                if ks_path.name.lower() == "_preview.ks":
                    continue
                rel = ks_path.relative_to(base).as_posix()
                assets.append(
                    TyranoScriptAsset(
                        rel_path=rel,
                        kind="ks",
                        unpacked_on_disk=True,
                        source=source,
                        disk_path=ks_path,
                    )
                )
        cfg_path = base / "data" / "system" / "config.tjs"
        if cfg_path.is_file() and not cfg_path.is_symlink():
            assets.append(
                TyranoScriptAsset(
                    rel_path="data/system/config.tjs",
                    kind="config",
                    unpacked_on_disk=True,
                    source=source,
                    disk_path=cfg_path,
                )
            )
    return assets
