"""Lossless TyranoScript (.ks) and config.tjs parser and span-preserving writer.

Supports:
  - Quote- & nested-bracket-aware Tyrano tag stripping (handles expressions like
    `[image storage=&tf.arr[tf.i] folder="bgimage"]` and `[cg_image_button x="&tf.cg_posx[0]"]`)
  - Skips `;` comments, `*label`, `@command`, `[iscript]..[endscript]`, `[html]..[endhtml]`,
    and `[macro]..[endmacro]` definition blocks
  - Speaker tags (`#Speaker` / `#` reset / `[chara_ptext name="..."]`) with cross-file
    `[chara_new name="..." jname="..."]` awareness (keeps internal `name` keys intact so
    sprite focus/animation/fuki bindings & runtime JS `charas['X'].jname = ...` never break),
    global dedup + fan-out, while skipping runtime variable expressions (`#&f.first_name`, `name="&..."`)
  - Interactive choices, buttons, & screen text overlays (`[glink ... text="..."]`,
    `[link ...]Text[endlink]`, `[chat_talk ... text="..."]`, `[tb_ptext_show/ptext/mtext ... text="..."]`)
  - Consecutive `[r]`-continued multi-line dialogue merging into whole-sentence `say` rows with
    stable sequential slot IDs and lossless writeback (including tag-only continuation lines)
  - Window title (`;title = ...` / `;System.title = ...` in `config.tjs` & `[title name="..."]` in `.ks`)
    and `PAPERCUP_FONT_FAMILY` `userFace` update preserving active custom `@font-face` families
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Dict, Iterable, List, Optional, Set, Tuple

OPEN_ISCRIPT_RE = re.compile(r"^(?:@\s*iscript\b|\[\s*iscript\b[^\]]*\])", re.IGNORECASE)
CLOSE_ISCRIPT_RE = re.compile(r"^(?:@\s*endscript\b|\[\s*endscript\b[^\]]*\])", re.IGNORECASE)
OPEN_HTML_RE = re.compile(r"^(?:@\s*html\b|\[\s*html\b[^\]]*\])", re.IGNORECASE)
CLOSE_HTML_RE = re.compile(r"^(?:@\s*endhtml\b|\[\s*endhtml\b[^\]]*\])", re.IGNORECASE)
OPEN_MACRO_RE = re.compile(r"^(?:@\s*macro\b|\[\s*macro\b[^\]]*\])", re.IGNORECASE)
CLOSE_MACRO_RE = re.compile(r"^(?:@\s*endmacro\b|\[\s*endmacro\b[^\]]*\])", re.IGNORECASE)
TRAILING_R_TAG_RE = re.compile(r"\[r\]\s*$", re.IGNORECASE)
TRAILING_BLOCK_END_RE = re.compile(r"\[(?:p|cm|er|ct)\]\s*$", re.IGNORECASE)
GLINK_TEXT_ATTR_RE = re.compile(
    r"""(?P<prefix>(?:@\s*glink|\[\s*glink)\b[^\]\r\n]*?\btext\s*=\s*)(?P<quote>["']?)(?P<val>(?:(?<=["'])[^"'\r\n]+(?=["'])|[^\s\]\r\n]+))(?P=quote)""",
    re.IGNORECASE,
)
CHARA_PTEXT_RE = re.compile(
    r"""(?P<prefix>(?:@\s*chara_ptext|\[\s*chara_ptext)\b[^\]\r\n]*?\bname\s*=\s*)(?P<quote>["']?)(?P<val>(?:(?<=["'])[^"'\r\n]+(?=["'])|[^\s\]\r\n]+))(?P=quote)""",
    re.IGNORECASE,
)
TITLE_NAME_ATTR_RE = re.compile(
    r"""(?P<prefix>(?:@\s*title|\[\s*title)\b[^\]\r\n]*?\bname\s*=\s*)(?P<quote>["']?)(?P<val>(?:(?<=["'])[^"'\r\n]+(?=["'])|[^\s\]\r\n]+))(?P=quote)""",
    re.IGNORECASE,
)
CHAT_TALK_TEXT_ATTR_RE = re.compile(
    r"""(?P<prefix>(?:@\s*chat_talk|\[\s*chat_talk)\b[^\]\r\n]*?\btext\s*=\s*)(?P<quote>["']?)(?P<val>(?:(?<=["'])[^"'\r\n]+(?=["'])|[^\s\]\r\n]+))(?P=quote)""",
    re.IGNORECASE,
)
PTEXT_TEXT_ATTR_RE = re.compile(
    r"""(?:@\s*(?:tb_ptext_show|ptext|mtext)|\[\s*(?:tb_ptext_show|ptext|mtext))\b[^\]\r\n]*?\btext\s*=\s*(?:"(?P<dq>[^"\r\n]+)"|'(?P<sq>[^'\r\n]+)'|(?P<uq>[^\s\]"'\r\n]+))""",
    re.IGNORECASE,
)
CHARA_NEW_TAG_RE = re.compile(
    r"""(?:^\s*@\s*chara_new|\[\s*chara_new)\b[^\]\r\n]*\]?""",
    re.IGNORECASE,
)
CHARA_NAME_ATTR_RE = re.compile(
    r"""(?<![A-Za-z0-9_])name\s*=\s*(?:"(?P<dq>[^"\r\n]+)"|'(?P<sq>[^'\r\n]+)'|(?P<uq>[^\s\]"'\r\n]+))""",
    re.IGNORECASE,
)
CHARA_JNAME_ATTR_RE = re.compile(
    r"""(?<![A-Za-z0-9_])jname\s*=\s*(?:"(?P<dq>[^"\r\n]+)"|'(?P<sq>[^'\r\n]+)'|(?P<uq>[^\s\]"'\r\n]+))""",
    re.IGNORECASE,
)
DYNAMIC_CHARA_JNAME_RE = re.compile(
    r"""\bcharas\s*(?:\[\s*(['"])([^'"\r\n]+)\1\s*\]|\.([A-Za-z_][A-Za-z0-9_]*))\s*\.\s*jname\s*=""",
    re.IGNORECASE,
)
LINK_WRAP_RE = re.compile(
    r"^\s*\[link\b[^\]]*\](?P<text>.+?)\[endlink\](?:\s*\[(?:r|l|p)\])*\s*$",
    re.IGNORECASE,
)
TAG_ONLY_LINE_RE = re.compile(r"^(?:\[(?:[^\[\]\r\n]|\[[^\[\]\r\n]*\])+\]\s*)+$")
TAG_ONLY_FLOW_END_RE = re.compile(r"\[(?:r|l|p|pr|er|cm|ct)\]\s*$", re.IGNORECASE)
CONFIG_TITLE_RE = re.compile(
    r"""^(?P<prefix>\s*;?\s*(?:System\.)?title\s*=\s*)(?P<val>[^;\r\n]+?)(?P<suffix>\s*(?:;.*)?)$""",
    re.IGNORECASE,
)
CONFIG_USERFACE_RE = re.compile(
    r"""^(?P<prefix>\s*;?\s*userFace\s*=\s*)(?P<val>[^;\r\n]*)(?P<suffix>\s*(?:;.*)?)$""",
    re.IGNORECASE,
)
HEX_COLOR_RE = re.compile(r"^(?:0x)?[0-9a-fA-F]{6,8}$")


@dataclass(frozen=True)
class TyranoSlot:
    slot_id: str
    file_rel: str
    line: int
    scene: str
    speaker: str
    kind: str  # "say" | "name" | "choice" | "system"
    track: str  # "scenario" | "ui"
    source: str
    slot_type: str  # "dialogue_line" | "hash_speaker" | "chara_ptext" | "chara_new_jname" | "glink_text" | "link_text" | "ptext_text" | "config_title"
    span_start: int = 0
    span_end: int = 0
    line_end: int = 0  # inclusive 1-based end line (equals `line` for single-line slots)


@dataclass(frozen=True)
class CharaRegistry:
    """Cross-file TyranoScript `[chara_new]` & dynamic JS `.jname` metadata."""

    name_to_jname: Dict[str, str]
    jname_to_names: Dict[str, List[str]]
    dynamic_names: Set[str]
    referenced_speakers: Set[str]


def _extract_attr_match(match: Optional[re.Match[str]]) -> Optional[Tuple[str, int, int]]:
    if match is None:
        return None
    for grp in ("dq", "sq", "uq"):
        val = match.group(grp)
        if val is not None:
            return val, match.start(grp), match.end(grp)
    return None


def strip_tyrano_tags(line: str) -> str:
    """Strip TyranoScript `[...]` tags respecting quoted strings and nested `[...]` brackets."""
    out: List[str] = []
    depth = 0
    quote: Optional[str] = None
    i = 0
    n = len(line)
    while i < n:
        ch = line[i]
        if depth == 0:
            if ch == "[":
                depth = 1
            else:
                out.append(ch)
            i += 1
            continue

        if quote is not None:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue

        if ch in ('"', "'"):
            quote = ch
        elif ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
        i += 1
    return "".join(out).strip()


def _is_meaningful_text(text: str) -> bool:
    if not text or not text.strip():
        return False
    stripped = text.strip()
    if all(ch in " \t\u3000-_=+*/\\|()[]{}<>.,;:!?'\"`~@#$%^&" for ch in stripped):
        return False
    return True


def _is_var_expression(value: str) -> bool:
    s = value.strip()
    return s.startswith(("&", "%", "f.", "sf.", "tf.", "mp."))


def build_chara_registry(ks_texts: Iterable[Tuple[str, str]]) -> CharaRegistry:
    """Scan all scenario `.ks` files to map `[chara_new name/jname]`, dynamic JS `.jname` writes, and active speakers."""
    name_to_jname: Dict[str, str] = {}
    jname_to_names: Dict[str, List[str]] = {}
    dynamic_names: Set[str] = set()
    referenced_speakers: Set[str] = set()

    for _rel_path, text in ks_texts:
        for dm in DYNAMIC_CHARA_JNAME_RE.finditer(text):
            dyn_key = (dm.group(2) or dm.group(3) or "").strip()
            if dyn_key:
                dynamic_names.add(dyn_key)

        in_iscript = False
        in_html = False
        in_macro = False
        for body, _eol in _split_lines_keepends(text):
            stripped = body.strip()
            if not stripped:
                continue
            if in_iscript:
                if CLOSE_ISCRIPT_RE.match(stripped):
                    in_iscript = False
                continue
            if in_html:
                if CLOSE_HTML_RE.match(stripped):
                    in_html = False
                continue
            if in_macro:
                if CLOSE_MACRO_RE.match(stripped):
                    in_macro = False
                continue
            if OPEN_ISCRIPT_RE.match(stripped):
                in_iscript = True
                continue
            if OPEN_HTML_RE.match(stripped):
                in_html = True
                continue
            if OPEN_MACRO_RE.match(stripped):
                in_macro = True
                continue
            if stripped.startswith((";", "*")):
                continue

            if stripped.startswith("#"):
                raw_sp = stripped[1:].strip()
                if raw_sp and not HEX_COLOR_RE.match(raw_sp):
                    colon_idx = raw_sp.find(":")
                    sp = raw_sp[:colon_idx].strip() if colon_idx >= 0 else raw_sp
                    if sp and not _is_var_expression(sp) and _is_meaningful_text(sp):
                        referenced_speakers.add(sp)
                continue

            cn_m = CHARA_NEW_TAG_RE.search(body)
            if cn_m:
                tag_slice = cn_m.group(0)
                nm_res = _extract_attr_match(CHARA_NAME_ATTR_RE.search(tag_slice))
                jn_res = _extract_attr_match(CHARA_JNAME_ATTR_RE.search(tag_slice))
                if nm_res and jn_res:
                    nm = nm_res[0].strip()
                    jn = jn_res[0].strip()
                    if nm and jn and not _is_var_expression(nm) and not _is_var_expression(jn) and _is_meaningful_text(jn):
                        name_to_jname[nm] = jn
                        names_list = jname_to_names.setdefault(jn, [])
                        if nm not in names_list:
                            names_list.append(nm)
                continue

            cpt_m = CHARA_PTEXT_RE.search(body)
            if cpt_m:
                val = cpt_m.group("val").strip()
                if val and not _is_var_expression(val) and _is_meaningful_text(val):
                    referenced_speakers.add(val)

    return CharaRegistry(
        name_to_jname=name_to_jname,
        jname_to_names=jname_to_names,
        dynamic_names=dynamic_names,
        referenced_speakers=referenced_speakers,
    )


def _split_lines_keepends(text: str) -> List[Tuple[str, str]]:
    out: List[Tuple[str, str]] = []
    for raw in text.splitlines(keepends=True):
        if raw.endswith("\r\n"):
            out.append((raw[:-2], "\r\n"))
        elif raw.endswith("\n"):
            out.append((raw[:-1], "\n"))
        elif raw.endswith("\r"):
            out.append((raw[:-1], "\r"))
        else:
            out.append((raw, ""))
    return out


def _is_dialogue_candidate(body: str) -> bool:
    stripped = body.strip()
    if not stripped:
        return False
    if stripped.startswith((";", "*", "#", "@")):
        return False
    if (
        OPEN_ISCRIPT_RE.match(stripped)
        or CLOSE_ISCRIPT_RE.match(stripped)
        or OPEN_HTML_RE.match(stripped)
        or CLOSE_HTML_RE.match(stripped)
        or OPEN_MACRO_RE.match(stripped)
        or CLOSE_MACRO_RE.match(stripped)
    ):
        return False
    if (
        GLINK_TEXT_ATTR_RE.search(body)
        or CHARA_PTEXT_RE.search(body)
        or CHARA_NEW_TAG_RE.search(body)
        or TITLE_NAME_ATTR_RE.search(body)
        or CHAT_TALK_TEXT_ATTR_RE.search(body)
        or PTEXT_TEXT_ATTR_RE.search(body)
        or LINK_WRAP_RE.match(body)
    ):
        return False
    visible = strip_tyrano_tags(body)
    return _is_meaningful_text(visible)


def _is_tag_only_dialogue_continuation(body: str) -> bool:
    """Return True for a tag-only physical continuation line ending with a dialogue flow/terminator tag.

    Tyrano/KAG text accumulates across physical lines until a block terminator, so a
    tag-only line after `[r]` (such as `[r]` or `[playse ...][chara_mod ...][pr]`) belongs to the
    preceding utterance. Accepting it keeps multi-line writeback/re-extract roundtrips symmetric.
    """
    stripped = body.strip()
    if not stripped or stripped.startswith((";", "*", "#", "@")):
        return False
    if (
        OPEN_ISCRIPT_RE.match(stripped)
        or CLOSE_ISCRIPT_RE.match(stripped)
        or OPEN_HTML_RE.match(stripped)
        or CLOSE_HTML_RE.match(stripped)
        or OPEN_MACRO_RE.match(stripped)
        or CLOSE_MACRO_RE.match(stripped)
    ):
        return False
    if (
        GLINK_TEXT_ATTR_RE.search(body)
        or CHARA_PTEXT_RE.search(body)
        or CHARA_NEW_TAG_RE.search(body)
        or TITLE_NAME_ATTR_RE.search(body)
        or CHAT_TALK_TEXT_ATTR_RE.search(body)
        or PTEXT_TEXT_ATTR_RE.search(body)
        or LINK_WRAP_RE.match(body)
    ):
        return False
    if _is_meaningful_text(strip_tyrano_tags(body)):
        return False
    return bool(TAG_ONLY_LINE_RE.match(stripped) and TAG_ONLY_FLOW_END_RE.search(stripped))


def _line_ends_with_soft_r(content: str) -> bool:
    return bool(TRAILING_R_TAG_RE.search(content)) and not bool(TRAILING_BLOCK_END_RE.search(content))


def extract_ks_slots(
    rel_path: str,
    text: str,
    chara_registry: Optional[CharaRegistry] = None,
) -> List[TyranoSlot]:
    if chara_registry is None:
        chara_registry = build_chara_registry([(rel_path, text)])
    slots: List[TyranoSlot] = []
    scene = Path(rel_path).stem
    in_iscript = False
    in_html = False
    in_macro = False
    active_speaker = ""
    seq = 0

    lines = _split_lines_keepends(text)
    total_lines = len(lines)
    idx = 0

    while idx < total_lines:
        line_no = idx + 1
        body, _eol = lines[idx]
        stripped = body.strip()
        if not stripped:
            idx += 1
            continue

        if in_iscript:
            if CLOSE_ISCRIPT_RE.match(stripped):
                in_iscript = False
            idx += 1
            continue
        if in_html:
            if CLOSE_HTML_RE.match(stripped):
                in_html = False
            idx += 1
            continue
        if in_macro:
            if CLOSE_MACRO_RE.match(stripped):
                in_macro = False
            idx += 1
            continue

        if OPEN_ISCRIPT_RE.match(stripped):
            in_iscript = True
            idx += 1
            continue
        if OPEN_HTML_RE.match(stripped):
            in_html = True
            idx += 1
            continue
        if OPEN_MACRO_RE.match(stripped):
            in_macro = True
            idx += 1
            continue

        if stripped.startswith(";") or stripped.startswith("*"):
            idx += 1
            continue

        # Speaker line `#Name`, `#` reset, or `#&f.var` runtime expression
        if stripped.startswith("#"):
            raw_speaker = stripped[1:].strip()
            if not raw_speaker:
                active_speaker = ""
                idx += 1
                continue
            if HEX_COLOR_RE.match(raw_speaker):
                idx += 1
                continue
            colon_idx = raw_speaker.find(":")
            speaker_name = raw_speaker[:colon_idx].strip() if colon_idx >= 0 else raw_speaker
            if _is_var_expression(speaker_name):
                active_speaker = ""
                idx += 1
                continue
            if _is_meaningful_text(speaker_name):
                if speaker_name in chara_registry.name_to_jname:
                    # Registered internal character key (`[chara_new name="..." jname="..."]`):
                    # Keep `#<name>` intact so sprite focus/animation/fuki & dynamic JS `.jname` bindings stay unbroken.
                    active_speaker = (
                        ""
                        if speaker_name in chara_registry.dynamic_names
                        else chara_registry.name_to_jname[speaker_name]
                    )
                    idx += 1
                    continue
                linked_names = chara_registry.jname_to_names.get(speaker_name)
                if linked_names and all(n in chara_registry.dynamic_names for n in linked_names):
                    active_speaker = ""
                    idx += 1
                    continue
                active_speaker = speaker_name
                hash_idx = body.find("#")
                start_idx = body.find(speaker_name, hash_idx + 1)
                end_idx = start_idx + len(speaker_name)
                seq += 1
                slots.append(
                    TyranoSlot(
                        slot_id=f"{rel_path}:s{seq}:name",
                        file_rel=rel_path,
                        line=line_no,
                        scene=scene,
                        speaker="",
                        kind="name",
                        track="ui",
                        source=speaker_name,
                        slot_type="hash_speaker",
                        span_start=start_idx,
                        span_end=end_idx,
                        line_end=line_no,
                    )
                )
            idx += 1
            continue

        # `[chara_new name="..." jname="..."]` or `@chara_new ...`
        cn_m = CHARA_NEW_TAG_RE.search(body)
        if cn_m:
            tag_start = cn_m.start()
            tag_slice = cn_m.group(0)
            nm_res = _extract_attr_match(CHARA_NAME_ATTR_RE.search(tag_slice))
            jn_res = _extract_attr_match(CHARA_JNAME_ATTR_RE.search(tag_slice))
            if nm_res and jn_res:
                nm = nm_res[0].strip()
                jn_val, jn_start, jn_end = jn_res
                jn = jn_val.strip()
                if (
                    nm
                    and jn
                    and not _is_var_expression(nm)
                    and not _is_var_expression(jn)
                    and _is_meaningful_text(jn)
                    and nm not in chara_registry.dynamic_names
                    and (nm in chara_registry.referenced_speakers or jn in chara_registry.referenced_speakers)
                ):
                    seq += 1
                    slots.append(
                        TyranoSlot(
                            slot_id=f"{rel_path}:s{seq}:name",
                            file_rel=rel_path,
                            line=line_no,
                            scene=scene,
                            speaker="",
                            kind="name",
                            track="ui",
                            source=jn,
                            slot_type="chara_new_jname",
                            span_start=tag_start + jn_start,
                            span_end=tag_start + jn_end,
                            line_end=line_no,
                        )
                    )
            idx += 1
            continue

        # `[glink ... text="..."]` or `@glink ... text="..."`
        glink_m = GLINK_TEXT_ATTR_RE.search(body)
        if glink_m:
            val = glink_m.group("val").strip()
            if _is_meaningful_text(val) and not _is_var_expression(val):
                seq += 1
                slots.append(
                    TyranoSlot(
                        slot_id=f"{rel_path}:s{seq}:choice",
                        file_rel=rel_path,
                        line=line_no,
                        scene=scene,
                        speaker="",
                        kind="choice",
                        track="scenario",
                        source=val,
                        slot_type="glink_text",
                        span_start=glink_m.start("val"),
                        span_end=glink_m.end("val"),
                        line_end=line_no,
                    )
                )
            idx += 1
            continue

        # `[chara_ptext name="..."]` or `@chara_ptext name="..."`
        cpt_m = CHARA_PTEXT_RE.search(body)
        if cpt_m:
            val = cpt_m.group("val").strip()
            if not val or _is_var_expression(val):
                active_speaker = ""
            elif _is_meaningful_text(val):
                if val in chara_registry.name_to_jname:
                    active_speaker = (
                        ""
                        if val in chara_registry.dynamic_names
                        else chara_registry.name_to_jname[val]
                    )
                else:
                    linked_names = chara_registry.jname_to_names.get(val)
                    if linked_names and all(n in chara_registry.dynamic_names for n in linked_names):
                        active_speaker = ""
                    else:
                        active_speaker = val
                        seq += 1
                        slots.append(
                            TyranoSlot(
                                slot_id=f"{rel_path}:s{seq}:name",
                                file_rel=rel_path,
                                line=line_no,
                                scene=scene,
                                speaker="",
                                kind="name",
                                track="ui",
                                source=val,
                                slot_type="chara_ptext",
                                span_start=cpt_m.start("val"),
                                span_end=cpt_m.end("val"),
                                line_end=line_no,
                            )
                        )
            idx += 1
            continue

        # `[title name="..."]` or `@title name="..."`
        title_m = TITLE_NAME_ATTR_RE.search(body)
        if title_m:
            val = title_m.group("val").strip()
            if _is_meaningful_text(val) and not _is_var_expression(val):
                seq += 1
                slots.append(
                    TyranoSlot(
                        slot_id=f"{rel_path}:s{seq}:title",
                        file_rel=rel_path,
                        line=line_no,
                        scene=scene,
                        speaker="",
                        kind="system",
                        track="ui",
                        source=val,
                        slot_type="title_tag",
                        span_start=title_m.start("val"),
                        span_end=title_m.end("val"),
                        line_end=line_no,
                    )
                )
            idx += 1
            continue

        # `[chat_talk ... text="..."]` or `@chat_talk ... text="..."`
        chat_m = CHAT_TALK_TEXT_ATTR_RE.search(body)
        if chat_m:
            val = chat_m.group("val").strip()
            if _is_meaningful_text(val) and not _is_var_expression(val):
                seq += 1
                slots.append(
                    TyranoSlot(
                        slot_id=f"{rel_path}:s{seq}:say",
                        file_rel=rel_path,
                        line=line_no,
                        scene=scene,
                        speaker=active_speaker,
                        kind="say",
                        track="scenario",
                        source=val,
                        slot_type="chat_talk",
                        span_start=chat_m.start("val"),
                        span_end=chat_m.end("val"),
                        line_end=line_no,
                    )
                )
            idx += 1
            continue

        # `[tb_ptext_show ... text="..."]`, `[ptext ... text="..."]`, or `[mtext ... text="..."]`
        ptext_res = _extract_attr_match(PTEXT_TEXT_ATTR_RE.search(body))
        if ptext_res:
            pt_val, pt_start, pt_end = ptext_res
            val = pt_val.strip()
            if _is_meaningful_text(val) and not _is_var_expression(val):
                seq += 1
                slots.append(
                    TyranoSlot(
                        slot_id=f"{rel_path}:s{seq}:ptext",
                        file_rel=rel_path,
                        line=line_no,
                        scene=scene,
                        speaker="",
                        kind="system",
                        track="ui",
                        source=val,
                        slot_type="ptext_text",
                        span_start=pt_start,
                        span_end=pt_end,
                        line_end=line_no,
                    )
                )
            idx += 1
            continue

        if stripped.startswith("@"):
            idx += 1
            continue

        # `[link ...]Choice Text[endlink]`
        link_m = LINK_WRAP_RE.match(body)
        if link_m:
            val = link_m.group("text").strip()
            if _is_meaningful_text(val):
                seq += 1
                slots.append(
                    TyranoSlot(
                        slot_id=f"{rel_path}:s{seq}:choice",
                        file_rel=rel_path,
                        line=line_no,
                        scene=scene,
                        speaker="",
                        kind="choice",
                        track="scenario",
                        source=val,
                        slot_type="link_text",
                        span_start=link_m.start("text"),
                        span_end=link_m.end("text"),
                        line_end=line_no,
                    )
                )
            idx += 1
            continue

        # Pure tag / control line (balanced nested-bracket & quote aware)
        visible = strip_tyrano_tags(body)
        if not _is_meaningful_text(visible):
            idx += 1
            continue

        # Dialogue / narration block: merge consecutive `[r]`-continued dialogue lines into one whole utterance
        lead_ws_len = len(body) - len(body.lstrip(" \t"))
        trail_ws_len = len(body) - len(body.rstrip(" \t"))
        content_end = len(body) - trail_ws_len
        first_content = body[lead_ws_len:content_end]

        block_end_idx = idx
        block_parts: List[str] = [first_content]
        while _line_ends_with_soft_r(block_parts[-1]) and (block_end_idx + 1) < total_lines:
            next_body, _next_eol = lines[block_end_idx + 1]
            if not _is_dialogue_candidate(next_body) and not _is_tag_only_dialogue_continuation(next_body):
                break
            block_parts[-1] = TRAILING_R_TAG_RE.sub("", block_parts[-1])
            next_content = next_body.strip(" \t")
            block_parts.append(next_content)
            block_end_idx += 1

        merged_source = "\\n".join(block_parts)
        seq += 1
        slots.append(
            TyranoSlot(
                slot_id=f"{rel_path}:s{seq}:say",
                file_rel=rel_path,
                line=line_no,
                scene=scene,
                speaker=active_speaker,
                kind="say",
                track="scenario",
                source=merged_source,
                slot_type="dialogue_line",
                span_start=lead_ws_len,
                span_end=content_end,
                line_end=block_end_idx + 1,
            )
        )
        idx = block_end_idx + 1

    return slots


def extract_config_tjs_slots(rel_path: str, text: str) -> List[TyranoSlot]:
    slots: List[TyranoSlot] = []
    seq = 0
    for line_no, (body, _eol) in enumerate(_split_lines_keepends(text), start=1):
        stripped = body.strip()
        if not stripped or stripped.startswith("//") or stripped.startswith("/*"):
            continue
        m = CONFIG_TITLE_RE.match(body)
        if m:
            val = m.group("val").strip()
            if _is_meaningful_text(val):
                seq += 1
                slots.append(
                    TyranoSlot(
                        slot_id=f"{rel_path}:s{seq}:title",
                        file_rel=rel_path,
                        line=line_no,
                        scene="config",
                        speaker="",
                        kind="system",
                        track="ui",
                        source=val,
                        slot_type="config_title",
                        span_start=m.start("val"),
                        span_end=m.end("val"),
                        line_end=line_no,
                    )
                )
    return slots


def _sanitize_single_line(target: str) -> str:
    return target.replace("\r\n", "[r]").replace("\n", "[r]").replace("\r", "[r]")


def _render_dialogue_block(target: str, lead_ws: str, eol: str) -> str:
    normalized = target.replace("\r\n", "\n").replace("\r", "\n").replace("\\n", "\n")
    segments = normalized.split("\n")
    if len(segments) == 1:
        return f"{lead_ws}{segments[0]}{eol}"
    rendered: List[str] = []
    for i, seg in enumerate(segments):
        prefix = lead_ws if i == 0 else ""
        if i < len(segments) - 1:
            suffix = "" if TRAILING_R_TAG_RE.search(seg) else "[r]"
            rendered.append(f"{prefix}{seg}{suffix}{eol}")
        else:
            rendered.append(f"{prefix}{seg}{eol}")
    return "".join(rendered)


def apply_ks_translations(
    rel_path: str,
    text: str,
    translations_by_id: Dict[str, str],
    name_map: Optional[Dict[str, str]] = None,
    chara_registry: Optional[CharaRegistry] = None,
) -> Tuple[str, int]:
    slots = extract_ks_slots(rel_path, text, chara_registry=chara_registry)
    if not slots:
        return text, 0

    by_start_line: Dict[int, List[TyranoSlot]] = {}
    for slot in slots:
        by_start_line.setdefault(slot.line, []).append(slot)

    lines = _split_lines_keepends(text)
    total_lines = len(lines)
    changed = 0
    out_parts: List[str] = []
    idx = 0

    while idx < total_lines:
        line_no = idx + 1
        body, eol = lines[idx]
        line_slots = by_start_line.get(line_no)
        if not line_slots:
            out_parts.append(body + eol)
            idx += 1
            continue

        # Multi-line or single-line dialogue block slot
        if len(line_slots) == 1 and line_slots[0].slot_type == "dialogue_line":
            slot = line_slots[0]
            end_line = slot.line_end if slot.line_end >= slot.line else slot.line
            replacement = translations_by_id.get(slot.slot_id)
            if replacement is None or replacement == slot.source:
                for k in range(idx, end_line):
                    out_parts.append(lines[k][0] + lines[k][1])
            else:
                lead_ws = body[: slot.span_start]
                block_eol = lines[end_line - 1][1] or eol or "\n"
                out_parts.append(_render_dialogue_block(replacement, lead_ws, block_eol))
                changed += 1
            idx = end_line
            continue

        updated = body
        for slot in sorted(line_slots, key=lambda s: s.span_start, reverse=True):
            replacement = None
            if slot.slot_id in translations_by_id:
                replacement = translations_by_id[slot.slot_id]
            elif slot.kind == "name" and name_map and slot.source in name_map:
                replacement = name_map[slot.source]
            if replacement is None or replacement == slot.source:
                continue

            safe_rep = _sanitize_single_line(replacement)
            if slot.slot_type in ("glink_text", "chara_ptext", "chara_new_jname", "title_tag", "chat_talk", "ptext_text"):
                prefix_char = updated[slot.span_start - 1] if slot.span_start > 0 else ""
                if prefix_char == "'":
                    safe_rep = safe_rep.replace("'", '"')
                else:
                    safe_rep = safe_rep.replace('"', "'")
                if prefix_char not in ('"', "'") and any(ch.isspace() or ch in ("'", '"', "]") for ch in safe_rep):
                    safe_rep = f'"{safe_rep}"'
            updated = updated[: slot.span_start] + safe_rep + updated[slot.span_end :]
            changed += 1

        out_parts.append(updated + eol)
        idx += 1

    return "".join(out_parts), changed


def _insert_font_family_into_userface(
    cur_val: str,
    font_family: str,
    protected_families: Optional[Set[str]] = None,
) -> str:
    if not cur_val:
        return font_family
    parts = [p.strip() for p in cur_val.split(",") if p.strip()]
    norm_target = font_family.strip().strip("'\"").lower()
    if any(p.strip("'\"").lower() == norm_target for p in parts):
        return cur_val
    protected_lower = {f.strip().strip("'\"").lower() for f in (protected_families or set()) if f.strip()}
    insert_idx = 0
    if protected_lower:
        while insert_idx < len(parts) and parts[insert_idx].strip("'\"").lower() in protected_lower:
            insert_idx += 1
    if insert_idx == 0:
        return f"{font_family},{cur_val}"
    parts.insert(insert_idx, font_family)
    return ", ".join(parts)


def apply_config_tjs_translations(
    rel_path: str,
    text: str,
    translations_by_id: Dict[str, str],
    font_family: Optional[str] = None,
    protected_families: Optional[Set[str]] = None,
) -> Tuple[str, int]:
    slots = extract_config_tjs_slots(rel_path, text)
    by_line = {slot.line: slot for slot in slots}
    lines = _split_lines_keepends(text)
    changed = 0
    out_parts: List[str] = []

    for line_no, (body, eol) in enumerate(lines, start=1):
        updated = body
        slot = by_line.get(line_no)
        if slot and slot.slot_id in translations_by_id:
            rep = translations_by_id[slot.slot_id].replace("\r", "").replace("\n", " ").strip()
            if rep and rep != slot.source:
                updated = updated[: slot.span_start] + rep + updated[slot.span_end :]
                changed += 1
        elif font_family:
            fm = CONFIG_USERFACE_RE.match(updated)
            if fm:
                cur_val = fm.group("val").strip()
                next_val = _insert_font_family_into_userface(cur_val, font_family, protected_families)
                if next_val != cur_val:
                    updated = updated[: fm.start("val")] + next_val + updated[fm.end("val") :]
                    changed += 1
        out_parts.append(updated + eol)

    return "".join(out_parts), changed
