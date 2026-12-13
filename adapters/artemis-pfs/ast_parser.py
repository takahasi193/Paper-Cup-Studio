"""Pure-stdlib lossless Lua-table parser and span-based rewriter for Artemis Engine .ast scripts.

Supports both Artemis .ast v2.0 (`astver = 2.0`, `ast = { block_00000 = { ... } }`)
and legacy .ast v1 (`ast = { text = { ... } }`), aligned with Artemis Engine's Lua runtime:
  - Dialogue (`text.ja[i]` / v1 message table): mid-dialogue `{"rt2"}` serialized as literal `\\n`,
    while structural trailing `{"rt2"}` terminators at the end of a message table are omitted from
    extracted `source` and restored verbatim on writeback; inline command tables like
    `{"ruby", text="..."}` / `{"/ruby"}` / `{"exfont", size="..."}` / `{"txruby", text="..."}`
    are serialized as `[cmd attr="val"]` and deterministically deserialized on writeback.
  - Speaker names: only the runtime display name is extracted (`name[2]` when `name = {"ID", "Display"}`
    has 2+ elements, else `name[1]`; in v1 `name.ja` > `name.text` > `name.name`), set identically
    on `say.speaker` and deduplicated across the corpus as `kind="name"`. Writeback preserves
    internal character IDs intact (`{"ID"}` -> `{"ID", "译名"}`; `{"ID", "Display"}` -> `{"ID", "译名"}`;
    multilingual v1 `{name="ID"}` -> `{name="ID", ja="译名"}`) so sprite/voice/color lookups stay unbroken.
  - Choices (`select.ja` / `select`): extracted as `kind="choice"`.
  - Save titles (`{"savetitle", text="..."}`): extracted as `kind="system", track="ui"`.
  - Writeback splices ONLY modified character spans back into the original UTF-8 text,
    leaving all comments, indentation, voice/CG/BGM commands, and untouched blocks intact.
"""

from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Dict, List, Optional, Sequence, Tuple, Union

LUA_ESCAPES = {
    "a": "\a",
    "b": "\b",
    "f": "\f",
    "n": "\n",
    "r": "\r",
    "t": "\t",
    "v": "\v",
    "\\": "\\",
    '"': '"',
    "'": "'",
}

COMMAND_TAG_RE = re.compile(
    r'\[(?P<cmd>/?[A-Za-z_][A-Za-z0-9_]*)(?P<attrs>(?:\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"(?:\\.|[^"])*"|[-+.\d]+))*)\]'
)
COMMAND_ATTR_RE = re.compile(
    r'(?P<name>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?P<val>"(?:\\.|[^"])*"|[-+.\d]+)'
)
MESSAGE_SPLIT_RE = re.compile(
    r'\\n|\[/?[A-Za-z_][A-Za-z0-9_]*(?:\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"(?:\\.|[^"])*"|[-+.\d]+))*\]'
)


@dataclass(frozen=True)
class Token:
    kind: str  # IDENT, STRING, NUMBER, SYMBOL, EOF
    value: str
    start: int
    end: int
    raw: str


@dataclass(frozen=True)
class LuaString:
    value: str
    start: int
    end: int
    raw: str


@dataclass(frozen=True)
class LuaNumber:
    raw: str
    start: int
    end: int


@dataclass(frozen=True)
class LuaIdent:
    name: str
    start: int
    end: int


@dataclass(frozen=True)
class LuaAttr:
    key: str
    value: "LuaNode"
    start: int
    end: int


@dataclass
class LuaTable:
    items: List[Union["LuaNode", LuaAttr]]
    start: int
    end: int

    def get_attr(self, key: str) -> Optional["LuaNode"]:
        for item in self.items:
            if isinstance(item, LuaAttr) and item.key == key:
                return item.value
        return None

    def attr_items(self) -> List[LuaAttr]:
        return [item for item in self.items if isinstance(item, LuaAttr)]

    def positional_items(self) -> List["LuaNode"]:
        return [item for item in self.items if not isinstance(item, LuaAttr)]


LuaNode = Union[LuaString, LuaNumber, LuaIdent, LuaTable]


def _unescape_lua_quoted(raw_inner: str) -> str:
    out: List[str] = []
    i = 0
    n = len(raw_inner)
    while i < n:
        ch = raw_inner[i]
        if ch != "\\" or i + 1 >= n:
            out.append(ch)
            i += 1
            continue
        nxt = raw_inner[i + 1]
        if nxt in LUA_ESCAPES:
            out.append(LUA_ESCAPES[nxt])
            i += 2
        elif nxt == "\n":
            out.append("\n")
            i += 2
        elif nxt == "\r":
            out.append("\n")
            i += 3 if (i + 2 < n and raw_inner[i + 2] == "\n") else 2
        elif nxt == "x" and i + 3 < n:
            hex_part = raw_inner[i + 2 : i + 4]
            try:
                out.append(chr(int(hex_part, 16)))
                i += 4
            except ValueError:
                out.append(nxt)
                i += 2
        elif nxt == "u" and i + 3 < n and raw_inner[i + 2] == "{":
            close = raw_inner.find("}", i + 3)
            if close != -1:
                try:
                    out.append(chr(int(raw_inner[i + 3 : close], 16)))
                    i = close + 1
                    continue
                except ValueError:
                    pass
            out.append(nxt)
            i += 2
        elif nxt.isdigit():
            j = i + 1
            while j < n and j < i + 4 and raw_inner[j].isdigit():
                j += 1
            out.append(chr(int(raw_inner[i + 1 : j]) & 0xFF))
            i = j
        else:
            out.append(nxt)
            i += 2
    return "".join(out)


def escape_lua_string(text: str) -> str:
    """Format a Python string as a valid double-quoted Lua string literal."""
    buf: List[str] = ['"']
    for ch in text:
        if ch == "\\":
            buf.append("\\\\")
        elif ch == '"':
            buf.append('\\"')
        elif ch == "\n":
            buf.append("\\n")
        elif ch == "\r":
            buf.append("\\r")
        elif ch == "\t":
            buf.append("\\t")
        elif ch == "\0":
            buf.append("\\000")
        else:
            buf.append(ch)
    buf.append('"')
    return "".join(buf)


def escape_lua_long_string(text: str) -> str:
    """Format a Python string as a valid Lua long-bracket string literal (`[[...]]` / `[=[...]=]`)."""
    # Normalize raw line endings to literal `\n` (scenario/*.lua runtimes split on two-char `\n`).
    norm = text.replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n")
    eq_count = 0
    while True:
        close_delim = "]" + ("=" * eq_count) + "]"
        trailing_collision = norm.endswith("]") if eq_count == 0 else norm.endswith("]" + ("=" * eq_count))
        if close_delim not in norm and not trailing_collision:
            break
        eq_count += 1
    open_delim = "[" + ("=" * eq_count) + "["
    close_delim = "]" + ("=" * eq_count) + "]"
    return f"{open_delim}{norm}{close_delim}"


def _match_long_bracket(src: str, pos: int) -> Optional[Tuple[int, str]]:
    if pos >= len(src) or src[pos] != "[":
        return None
    j = pos + 1
    while j < len(src) and src[j] == "=":
        j += 1
    if j < len(src) and src[j] == "[":
        eq_count = j - (pos + 1)
        close_delim = "]" + ("=" * eq_count) + "]"
        content_start = j + 1
        if content_start < len(src) and src[content_start] == "\n":
            content_start += 1
        elif content_start + 1 < len(src) and src[content_start : content_start + 2] == "\r\n":
            content_start += 2
        close_idx = src.find(close_delim, content_start)
        if close_idx == -1:
            raise ValueError(f"Unterminated Lua long string at offset {pos}")
        return close_idx + len(close_delim), src[content_start:close_idx]
    return None


def tokenize_lua(src: str) -> List[Token]:
    tokens: List[Token] = []
    n = len(src)
    i = 0
    if src.startswith("\ufeff"):
        i = 1
    while i < n:
        ch = src[i]
        if ch in " \t\r\n":
            i += 1
            continue
        # Line or long comment
        if ch == "-" and i + 1 < n and src[i + 1] == "-":
            if i + 2 < n and src[i + 2] == "[":
                lb = _match_long_bracket(src, i + 2)
                if lb is not None:
                    i = lb[0]
                    continue
            nl = src.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue
        # Quoted string
        if ch in ('"', "'"):
            quote = ch
            start = i
            i += 1
            while i < n:
                c = src[i]
                if c == "\\":
                    i += 2
                    continue
                if c == quote:
                    i += 1
                    break
                i += 1
            else:
                raise ValueError(f"Unterminated Lua string at offset {start}")
            raw = src[start:i]
            val = _unescape_lua_quoted(raw[1:-1])
            tokens.append(Token("STRING", val, start, i, raw))
            continue
        # Long bracket string [[ ... ]]
        if ch == "[":
            lb = _match_long_bracket(src, i)
            if lb is not None:
                end_pos, val = lb
                tokens.append(Token("STRING", val, i, end_pos, src[i:end_pos]))
                i = end_pos
                continue
        # Numbers (including signed numeric literals like -1, +0.5, 0x10)
        if ch.isdigit() or (ch in "+-" and i + 1 < n and (src[i + 1].isdigit() or src[i + 1] == ".")):
            start = i
            if ch in "+-":
                i += 1
            if i + 1 < n and src[i] == "0" and src[i + 1] in "xX":
                i += 2
                while i < n and src[i] in "0123456789abcdefABCDEF":
                    i += 1
            else:
                while i < n and src[i].isdigit():
                    i += 1
                if i < n and src[i] == ".":
                    i += 1
                    while i < n and src[i].isdigit():
                        i += 1
                if i < n and src[i] in "eE":
                    i += 1
                    if i < n and src[i] in "+-":
                        i += 1
                    while i < n and src[i].isdigit():
                        i += 1
            raw = src[start:i]
            tokens.append(Token("NUMBER", raw, start, i, raw))
            continue
        # Identifiers
        if ch.isalpha() or ch == "_":
            start = i
            i += 1
            while i < n and (src[i].isalnum() or src[i] == "_"):
                i += 1
            raw = src[start:i]
            tokens.append(Token("IDENT", raw, start, i, raw))
            continue
        # Single-char symbols
        if ch in "{}=,;[]":
            tokens.append(Token("SYMBOL", ch, i, i + 1, ch))
            i += 1
            continue
        raise ValueError(f"Unexpected character {ch!r} at offset {i}")

    tokens.append(Token("EOF", "", n, n, ""))
    return tokens


class _LuaParser:
    def __init__(self, tokens: List[Token]) -> None:
        self.tokens = tokens
        self.pos = 0

    def peek(self, offset: int = 0) -> Token:
        idx = self.pos + offset
        if idx < len(self.tokens):
            return self.tokens[idx]
        return self.tokens[-1]

    def next(self) -> Token:
        tok = self.peek(0)
        if self.pos < len(self.tokens) - 1:
            self.pos += 1
        return tok

    def expect_symbol(self, sym: str) -> Token:
        tok = self.next()
        if tok.kind != "SYMBOL" or tok.value != sym:
            raise ValueError(f"Expected symbol {sym!r}, got {tok.kind}:{tok.value!r} at {tok.start}")
        return tok

    def parse_root(self) -> List[LuaAttr]:
        attrs: List[LuaAttr] = []
        while self.peek().kind != "EOF":
            if self.peek().kind == "SYMBOL" and self.peek().value in (";", ","):
                self.next()
                continue
            if self.peek().kind == "IDENT" and self.peek(1).kind == "SYMBOL" and self.peek(1).value == "=":
                key_tok = self.next()
                self.next()  # '='
                val = self.parse_value()
                attrs.append(LuaAttr(key=key_tok.value, value=val, start=key_tok.start, end=val.end))
            elif (
                self.peek().kind == "IDENT"
                and self.peek(1).kind == "SYMBOL"
                and self.peek(1).value == "["
            ):
                ident_tok = self.next()
                self.next()  # '['
                sub_node = self.parse_value()
                if self.peek().kind == "SYMBOL" and self.peek().value == "]":
                    self.next()
                    if self.peek().kind == "SYMBOL" and self.peek().value == "=":
                        self.next()
                        val = self.parse_value()
                        sub_key = (
                            sub_node.value
                            if isinstance(sub_node, LuaString)
                            else sub_node.raw
                            if isinstance(sub_node, LuaNumber)
                            else sub_node.name
                            if isinstance(sub_node, LuaIdent)
                            else ""
                        )
                        attrs.append(
                            LuaAttr(
                                key=f"{ident_tok.value}[{sub_key}]",
                                value=val,
                                start=ident_tok.start,
                                end=val.end,
                            )
                        )
            else:
                # Skip unexpected top-level token safely
                self.next()
        return attrs

    def parse_value(self) -> LuaNode:
        tok = self.peek()
        if tok.kind == "STRING":
            self.next()
            return LuaString(value=tok.value, start=tok.start, end=tok.end, raw=tok.raw)
        if tok.kind == "NUMBER":
            self.next()
            return LuaNumber(raw=tok.value, start=tok.start, end=tok.end)
        if tok.kind == "IDENT":
            self.next()
            return LuaIdent(name=tok.value, start=tok.start, end=tok.end)
        if tok.kind == "SYMBOL" and tok.value == "{":
            return self.parse_table()
        raise ValueError(f"Unexpected token {tok.kind}:{tok.value!r} at {tok.start}")

    def parse_table(self) -> LuaTable:
        open_tok = self.expect_symbol("{")
        items: List[Union[LuaNode, LuaAttr]] = []
        while True:
            tok = self.peek()
            if tok.kind == "SYMBOL" and tok.value == "}":
                close_tok = self.next()
                return LuaTable(items=items, start=open_tok.start, end=close_tok.end)
            if tok.kind == "EOF":
                raise ValueError(f"Unterminated Lua table starting at {open_tok.start}")
            if tok.kind == "IDENT" and self.peek(1).kind == "SYMBOL" and self.peek(1).value == "=":
                key_tok = self.next()
                self.next()  # '='
                val = self.parse_value()
                items.append(LuaAttr(key=key_tok.value, value=val, start=key_tok.start, end=val.end))
            elif tok.kind == "SYMBOL" and tok.value == "[":
                lb_tok = self.next()
                key_node = self.parse_value()
                self.expect_symbol("]")
                self.expect_symbol("=")
                val = self.parse_value()
                key_str = (
                    key_node.value
                    if isinstance(key_node, LuaString)
                    else key_node.raw
                    if isinstance(key_node, LuaNumber)
                    else key_node.name
                    if isinstance(key_node, LuaIdent)
                    else ""
                )
                items.append(LuaAttr(key=key_str, value=val, start=lb_tok.start, end=val.end))
            else:
                items.append(self.parse_value())

            if self.peek().kind == "SYMBOL" and self.peek().value in (",", ";"):
                self.next()


def parse_ast_document(src: str) -> Tuple[Optional[str], Optional[LuaTable]]:
    tokens = tokenize_lua(src)
    attrs = _LuaParser(tokens).parse_root()
    astver: Optional[str] = None
    ast_table: Optional[LuaTable] = None
    for attr in attrs:
        if attr.key == "astver":
            if isinstance(attr.value, LuaNumber):
                astver = attr.value.raw
            elif isinstance(attr.value, LuaString):
                astver = attr.value.value
        elif attr.key == "ast" and isinstance(attr.value, LuaTable):
            ast_table = attr.value
    return astver, ast_table


def parse_scenario_lua_document(src: str) -> List[Tuple[str, LuaTable]]:
    """Parse legacy/custom Artemis `scenario["<name>"] = { [N] = { ["text"] = {...}, ["tag"] = {...} } }` files."""
    tokens = tokenize_lua(src)
    attrs = _LuaParser(tokens).parse_root()
    scenarios: List[Tuple[str, LuaTable]] = []
    for attr in attrs:
        if attr.key.startswith("scenario[") and attr.key.endswith("]") and isinstance(attr.value, LuaTable):
            scene_name = attr.key[len("scenario[") : -1]
            scenarios.append((scene_name, attr.value))
    return scenarios


def _serialize_command_table(table: LuaTable) -> Optional[str]:
    pos_items = table.positional_items()
    if not pos_items or not isinstance(pos_items[0], LuaString):
        return None
    cmd_name = pos_items[0].value
    parts = [cmd_name]
    for attr in table.attr_items():
        if isinstance(attr.value, LuaString):
            parts.append(f"{attr.key}={escape_lua_string(attr.value.value)}")
        elif isinstance(attr.value, LuaNumber):
            parts.append(f"{attr.key}={attr.value.raw}")
        elif isinstance(attr.value, LuaIdent):
            parts.append(f"{attr.key}={attr.value.name}")
        else:
            return None
    return "[" + " ".join(parts) + "]"


def _deserialize_command_tag(tag_str: str) -> str:
    m = COMMAND_TAG_RE.fullmatch(tag_str)
    if not m:
        return escape_lua_string(tag_str)
    cmd = m.group("cmd")
    attrs_raw = m.group("attrs") or ""
    parts = [escape_lua_string(cmd)]
    for am in COMMAND_ATTR_RE.finditer(attrs_raw):
        aname = am.group("name")
        aval = am.group("val")
        if aval.startswith('"'):
            parts.append(f"{aname}={escape_lua_string(_unescape_lua_quoted(aval[1:-1]))}")
        else:
            parts.append(f"{aname}={aval}")
    return "{" + ", ".join(parts) + "}"


def _is_rt2_node(item: LuaNode) -> bool:
    if not isinstance(item, LuaTable) or item.attr_items():
        return False
    pos = item.positional_items()
    return len(pos) == 1 and isinstance(pos[0], LuaString) and pos[0].value == "rt2"


def _split_trailing_rt2(table: LuaTable) -> Tuple[List[LuaNode], int]:
    """Split a message table's positional items into (body_items, trailing_rt2_count)."""
    pos_items = table.positional_items()
    end = len(pos_items)
    while end > 0 and _is_rt2_node(pos_items[end - 1]):
        end -= 1
    return pos_items[:end], len(pos_items) - end


def _clean_single_line(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n").strip()


def serialize_message_table(table: LuaTable) -> str:
    """Serialize an Artemis message LuaTable into a single-line corpus string.

    Mid-dialogue `{"rt2"}` items are serialized as literal `\\n`, while structural trailing
    `{"rt2"}` terminators at the end of a message table are omitted from extracted text and
    restored automatically on writeback.
    """
    body_items, _ = _split_trailing_rt2(table)
    chunks: List[str] = []
    for item in body_items:
        if isinstance(item, LuaString):
            val = item.value.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")
            chunks.append(val)
        elif isinstance(item, LuaTable):
            if _is_rt2_node(item):
                chunks.append("\\n")
            else:
                cmd = _serialize_command_table(item)
                if cmd is not None:
                    chunks.append(cmd)
    return "".join(chunks).strip()


def _detect_newline(src: str) -> str:
    return "\r\n" if "\r\n" in src else "\n"


def rebuild_message_table_lua(original_src: str, table: LuaTable, new_text: str) -> str:
    """Rebuild a message LuaTable preserving all existing named attributes and trailing `{"rt2"}`."""
    # Preserve every named attribute slice from the original source verbatim (name={...}, vo={...}, etc.)
    attr_slices = [original_src[a.start : a.end] for a in table.attr_items()]
    _, trailing_rt2_count = _split_trailing_rt2(table)
    return _rebuild_message_with_attr_slices(
        attr_slices,
        new_text,
        newline=_detect_newline(original_src),
        trailing_rt2_count=trailing_rt2_count,
    )


def _line_number_at(src: str, offset: int) -> int:
    return src.count("\n", 0, max(0, offset)) + 1


@dataclass(frozen=True)
class AstSlot:
    slot_id: str
    file_rel: str
    line: int
    scene: str
    speaker: str
    kind: str  # "say" | "choice" | "name" | "system"
    track: str  # "scenario" | "ui"
    source: str
    node: Union[LuaString, LuaTable]
    write_mode: str = "replace"  # "replace" | "append_v2_name" | "insert_v1_ja"


def _resolve_v2_name_node(name_node: Optional[LuaNode]) -> Tuple[Optional[LuaString], str]:
    """Return (display_name_node, write_mode) for an Artemis v2 `name` attribute.

    Per Artemis runtime (`system/msg/message.lua` `getNameChar`):
      - `name = {"InternalID", "Display"}`: `name[1]` is the internal character key
        (used by `image_fg`/`e-mote`/`line`/`favo`/`voice`), `name[2]` is displayed.
      - `name = {"CharName"}`: `name[1]` is both internal key and default display (`z[2] or z[1]`);
        on writeback we preserve `name[1]` and append the translated display name as `name[2]`.
    """
    if isinstance(name_node, LuaTable):
        name_strings = [n for n in name_node.positional_items() if isinstance(n, LuaString)]
        if len(name_strings) >= 2:
            # In Lua even empty string `""` is truthy, so `z[2] or z[1]` always selects `z[2]`.
            return name_strings[1], "replace"
        if len(name_strings) == 1:
            return name_strings[0], "append_v2_name"
        n_ja = name_node.get_attr("ja")
        if isinstance(n_ja, LuaString):
            return n_ja, "replace"
        n_text = name_node.get_attr("text")
        if isinstance(n_text, LuaString):
            return n_text, "replace"
        n_name = name_node.get_attr("name")
        if isinstance(n_name, LuaString):
            return n_name, "replace"
        return None, "replace"
    if isinstance(name_node, LuaString):
        return name_node, "replace"
    return None, "replace"


def _resolve_v1_name_node(
    name_node: Optional[LuaNode],
    *,
    has_ja_body: bool,
) -> Tuple[Optional[LuaString], str]:
    """Return (display_name_node, write_mode) for an Artemis v1 `name` attribute.

    - Multilingual v1 (`ast.text[N]` has `ja = { ... }`): `getNameChar` reads `name.name`
      while `getNameText` reads `name.ja or name.name`. Updating `name.ja` (or inserting it
      when absent) keeps internal `name.name` intact for sprite/color/voice lookups.
    - Legacy single-language v1 (`name = {"name", name="..."}` / `{name="..."}`): prefer
      explicit `text` override (`nm.text or nm.name`) if present, otherwise replace `name`.
    """
    if isinstance(name_node, LuaTable):
        n_ja = name_node.get_attr("ja")
        if isinstance(n_ja, LuaString):
            return n_ja, "replace"
        n_text = name_node.get_attr("text")
        if isinstance(n_text, LuaString):
            return n_text, "replace"
        n_name = name_node.get_attr("name")
        if isinstance(n_name, LuaString):
            return n_name, ("insert_v1_ja" if has_ja_body else "replace")
        pos_names = [n for n in name_node.positional_items() if isinstance(n, LuaString)]
        if len(pos_names) >= 2:
            return pos_names[1], "replace"
        if len(pos_names) == 1:
            return pos_names[0], "append_v2_name"
        return None, "replace"
    if isinstance(name_node, LuaString):
        return name_node, "replace"
    return None, "replace"


def _pick_lang_table(container: LuaTable) -> Optional[LuaTable]:
    ja = container.get_attr("ja")
    if isinstance(ja, LuaTable):
        return ja
    # Fallback for single-language or non-ja tables
    for attr in container.attr_items():
        if isinstance(attr.value, LuaTable):
            return attr.value
    return container


def _extract_v2_slots(file_rel: str, src: str, ast_table: LuaTable) -> List[AstSlot]:
    slots: List[AstSlot] = []
    for block_attr in ast_table.attr_items():
        if not isinstance(block_attr.value, LuaTable):
            continue
        block_name = block_attr.key
        block = block_attr.value

        # 1) Inline command items such as {"savetitle", text = "..."}
        for cmd_idx, item in enumerate(block.positional_items()):
            if not isinstance(item, LuaTable):
                continue
            pos = item.positional_items()
            if not pos or not isinstance(pos[0], LuaString):
                continue
            cmd_name = pos[0].value.lower()
            if cmd_name == "savetitle":
                txt_node = item.get_attr("text")
                if isinstance(txt_node, LuaString):
                    cleaned = txt_node.value.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n").strip()
                    if cleaned:
                        slots.append(
                            AstSlot(
                                slot_id=f"{file_rel}::{block_name}::savetitle:{cmd_idx}",
                                file_rel=file_rel,
                                line=_line_number_at(src, txt_node.start),
                                scene=block_name,
                                speaker="",
                                kind="system",
                                track="ui",
                                source=cleaned,
                                node=txt_node,
                            )
                        )

        # 2) Choices: select = { ja = { "Choice 1", "Choice 2" } }
        sel_node = block.get_attr("select")
        if isinstance(sel_node, LuaTable):
            sel_lang = _pick_lang_table(sel_node)
            if isinstance(sel_lang, LuaTable):
                for c_idx, c_item in enumerate(sel_lang.positional_items()):
                    if isinstance(c_item, LuaString):
                        cleaned = c_item.value.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n").strip()
                        if cleaned:
                            slots.append(
                                AstSlot(
                                    slot_id=f"{file_rel}::{block_name}::select:{c_idx}",
                                    file_rel=file_rel,
                                    line=_line_number_at(src, c_item.start),
                                    scene=block_name,
                                    speaker="",
                                    kind="choice",
                                    track="ui",
                                    source=cleaned,
                                    node=c_item,
                                )
                            )

        # 3) Dialogue: text = { ja = { { name = { "Speaker" }, "Line 1", {"rt2"}, ... } } }
        text_node = block.get_attr("text")
        if isinstance(text_node, LuaTable):
            text_lang = _pick_lang_table(text_node)
            if isinstance(text_lang, LuaTable):
                for m_idx, msg_item in enumerate(text_lang.positional_items()):
                    if not isinstance(msg_item, LuaTable):
                        continue
                    speaker = ""
                    display_node, name_write_mode = _resolve_v2_name_node(msg_item.get_attr("name"))
                    if isinstance(display_node, LuaString):
                        n_clean = _clean_single_line(display_node.value)
                        if n_clean:
                            speaker = n_clean
                            slots.append(
                                AstSlot(
                                    slot_id=f"{file_rel}::{block_name}::text:{m_idx}::name:0",
                                    file_rel=file_rel,
                                    line=_line_number_at(src, display_node.start),
                                    scene=block_name,
                                    speaker="",
                                    kind="name",
                                    track="ui",
                                    source=n_clean,
                                    node=display_node,
                                    write_mode=name_write_mode,
                                )
                            )

                    msg_text = serialize_message_table(msg_item)
                    if msg_text:
                        slots.append(
                            AstSlot(
                                slot_id=f"{file_rel}::{block_name}::text:{m_idx}",
                                file_rel=file_rel,
                                line=_line_number_at(src, msg_item.start),
                                scene=block_name,
                                speaker=speaker,
                                kind="say",
                                track="scenario",
                                source=msg_text,
                                node=msg_item,
                            )
                        )
    return slots


def _extract_v1_slots(file_rel: str, src: str, ast_table: LuaTable) -> List[AstSlot]:
    slots: List[AstSlot] = []

    # 1) Positional command blocks at top level (e.g. multilingual ast = { { {"savetitle", text="..."}, ... }, text = { ... } })
    for b_idx, block in enumerate(ast_table.positional_items()):
        if not isinstance(block, LuaTable):
            continue
        for cmd_idx, item in enumerate(block.positional_items()):
            if not isinstance(item, LuaTable):
                continue
            pos = item.positional_items()
            if not pos or not isinstance(pos[0], LuaString):
                continue
            if pos[0].value.lower() == "savetitle":
                txt_node = item.get_attr("text")
                if isinstance(txt_node, LuaString):
                    cleaned = txt_node.value.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n").strip()
                    if cleaned:
                        slots.append(
                            AstSlot(
                                slot_id=f"{file_rel}::v1::block_{b_idx}::savetitle:{cmd_idx}",
                                file_rel=file_rel,
                                line=_line_number_at(src, txt_node.start),
                                scene=f"block_{b_idx}",
                                speaker="",
                                kind="system",
                                track="ui",
                                source=cleaned,
                                node=txt_node,
                            )
                        )

    texts = ast_table.get_attr("text")
    if not isinstance(texts, LuaTable):
        return slots
    for t_attr in texts.attr_items():
        if not isinstance(t_attr.value, LuaTable):
            continue
        t_key = t_attr.key
        t_tbl = t_attr.value
        speaker = ""

        ja_tbl = t_tbl.get_attr("ja")
        has_ja_body = isinstance(ja_tbl, LuaTable)

        # Speaker name: extract only the displayed speaker name and preserve internal `name.name`
        # on multilingual v1 writeback via `ja = "..."`.
        display_node, name_write_mode = _resolve_v1_name_node(
            t_tbl.get_attr("name"),
            has_ja_body=has_ja_body,
        )
        if isinstance(display_node, LuaString):
            n_clean = _clean_single_line(display_node.value)
            if n_clean:
                speaker = n_clean
                slots.append(
                    AstSlot(
                        slot_id=f"{file_rel}::v1::{t_key}::name:0",
                        file_rel=file_rel,
                        line=_line_number_at(src, display_node.start),
                        scene=t_key,
                        speaker="",
                        kind="name",
                        track="ui",
                        source=n_clean,
                        node=display_node,
                        write_mode=name_write_mode,
                    )
                )

        # Choices: supports both `select = { "A", "B" }` and multilingual `select = { ja = { "A", "B" } }`.
        sel_tbl = t_tbl.get_attr("select")
        if isinstance(sel_tbl, LuaTable):
            sel_lang = _pick_lang_table(sel_tbl)
            if isinstance(sel_lang, LuaTable):
                for c_idx, c_item in enumerate(sel_lang.positional_items()):
                    if isinstance(c_item, LuaString):
                        c_clean = _clean_single_line(c_item.value)
                        if c_clean:
                            slots.append(
                                AstSlot(
                                    slot_id=f"{file_rel}::v1::{t_key}::select:{c_idx}",
                                    file_rel=file_rel,
                                    line=_line_number_at(src, c_item.start),
                                    scene=t_key,
                                    speaker="",
                                    kind="choice",
                                    track="ui",
                                    source=c_clean,
                                    node=c_item,
                                )
                            )

        # Dialogue: supports both multilingual `ja = { { "Line 1", {"rt2"} } }` and legacy positional `{ "Line 1" }`.
        if isinstance(ja_tbl, LuaTable):
            for m_idx, msg_item in enumerate(ja_tbl.positional_items()):
                if not isinstance(msg_item, LuaTable):
                    continue
                msg_text = serialize_message_table(msg_item)
                if msg_text:
                    slots.append(
                        AstSlot(
                            slot_id=f"{file_rel}::v1::{t_key}::ja:{m_idx}",
                            file_rel=file_rel,
                            line=_line_number_at(src, msg_item.start),
                            scene=t_key,
                            speaker=speaker,
                            kind="say",
                            track="scenario",
                            source=msg_text,
                            node=msg_item,
                        )
                    )
        else:
            for m_idx, pos_item in enumerate(t_tbl.positional_items()):
                if isinstance(pos_item, LuaTable):
                    msg_text = serialize_message_table(pos_item)
                    if msg_text:
                        slots.append(
                            AstSlot(
                                slot_id=f"{file_rel}::v1::{t_key}::text:{m_idx}",
                                file_rel=file_rel,
                                line=_line_number_at(src, pos_item.start),
                                scene=t_key,
                                speaker=speaker,
                                kind="say",
                                track="scenario",
                                source=msg_text,
                                node=pos_item,
                            )
                        )
                    break
    return slots


def _extract_scenario_lua_slots(
    file_rel: str,
    src: str,
    scenarios: Sequence[Tuple[str, LuaTable]],
) -> List[AstSlot]:
    """Extract dialogue, choices, and titles from Artemis `scenario["..."] = { ... }` Lua dialect.

    Note: `name` tags (`{[1] = "name", ["0"] = [[...]]}`) are read ONLY as speaker context metadata
    and NEVER mutated, because this runtime resolves `param["0"]` as an image asset path & portrait key.
    """
    slots: List[AstSlot] = []
    for scene_name, scene_tbl in scenarios:
        block_entries: List[Tuple[str, LuaNode]] = []
        for idx, item in enumerate(scene_tbl.items):
            if isinstance(item, LuaAttr):
                block_entries.append((item.key or str(idx + 1), item.value))
            else:
                block_entries.append((str(idx + 1), item))

        for block_key, block_node in block_entries:
            if not isinstance(block_node, LuaTable):
                continue

            speaker = ""
            tag_tbl = block_node.get_attr("tag")
            if isinstance(tag_tbl, LuaTable):
                tag_nodes = [
                    it.value if isinstance(it, LuaAttr) else it
                    for it in tag_tbl.items
                ]
                for t_idx, tag_node in enumerate(tag_nodes):
                    if not isinstance(tag_node, LuaTable):
                        continue
                    cmd_node = tag_node.get_attr("1")
                    if cmd_node is None:
                        pos = tag_node.positional_items()
                        cmd_node = pos[0] if pos else None
                    if not isinstance(cmd_node, LuaString):
                        continue
                    cmd = cmd_node.value.strip().lower()
                    if cmd == "name":
                        sp_node = tag_node.get_attr("0")
                        if isinstance(sp_node, LuaString):
                            sp_clean = sp_node.value.replace("\u3000", " ").strip()
                            if sp_clean:
                                speaker = sp_clean
                    elif cmd == "title":
                        title_node = tag_node.get_attr("text")
                        if isinstance(title_node, LuaString):
                            title_clean = title_node.value.replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n").strip()
                            if title_clean.replace("\u3000", "").strip():
                                slots.append(
                                    AstSlot(
                                        slot_id=f"{file_rel}::{scene_name}::{block_key}::title:{t_idx}",
                                        file_rel=file_rel,
                                        line=_line_number_at(src, title_node.start),
                                        scene=scene_name,
                                        speaker="",
                                        kind="system",
                                        track="ui",
                                        source=title_clean,
                                        node=title_node,
                                        write_mode="long_string" if title_node.raw.startswith("[") else "replace",
                                    )
                                )
                    elif cmd == "sel_text":
                        sel_node = tag_node.get_attr("text")
                        if isinstance(sel_node, LuaString):
                            sel_clean = sel_node.value.replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n").strip()
                            if sel_clean.replace("\u3000", "").strip():
                                slots.append(
                                    AstSlot(
                                        slot_id=f"{file_rel}::{scene_name}::{block_key}::sel_text:{t_idx}",
                                        file_rel=file_rel,
                                        line=_line_number_at(src, sel_node.start),
                                        scene=scene_name,
                                        speaker="",
                                        kind="choice",
                                        track="ui",
                                        source=sel_clean,
                                        node=sel_node,
                                        write_mode="long_string" if sel_node.raw.startswith("[") else "replace",
                                    )
                                )

            text_tbl = block_node.get_attr("text")
            if isinstance(text_tbl, LuaTable):
                for m_idx, m_node in enumerate(text_tbl.positional_items()):
                    if not isinstance(m_node, LuaString):
                        continue
                    msg_clean = m_node.value.replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n").strip()
                    if not msg_clean.replace("\u3000", "").strip():
                        continue
                    slots.append(
                        AstSlot(
                            slot_id=f"{file_rel}::{scene_name}::{block_key}::text:{m_idx}",
                            file_rel=file_rel,
                            line=_line_number_at(src, m_node.start),
                            scene=scene_name,
                            speaker=speaker,
                            kind="say",
                            track="scenario",
                            source=msg_clean,
                            node=m_node,
                            write_mode="long_string" if m_node.raw.startswith("[") else "replace",
                        )
                    )
    return slots


def extract_ast_slots(file_rel: str, src: str) -> List[AstSlot]:
    astver, ast_table = parse_ast_document(src)
    if ast_table is not None:
        if astver is None and isinstance(ast_table.get_attr("text"), LuaTable):
            return _extract_v1_slots(file_rel, src, ast_table)
        return _extract_v2_slots(file_rel, src, ast_table)
    scenarios = parse_scenario_lua_document(src)
    if scenarios:
        return _extract_scenario_lua_slots(file_rel, src, scenarios)
    return []


def apply_ast_translations(
    file_rel: str,
    src: str,
    translations_by_id: Dict[str, str],
    name_translations_by_source: Optional[Dict[str, str]] = None,
) -> Tuple[str, int]:
    """Rewrite only changed slots in an Artemis .ast UTF-8 source string.

    Returns (updated_src, changed_slot_count).
    """
    slots = extract_ast_slots(file_rel, src)
    if not slots:
        return src, 0

    name_map = name_translations_by_source or {}
    # Collect non-overlapping span replacements.
    # Because `name` LuaStrings live INSIDE `say` LuaTable spans, if BOTH a `say`
    # table and its inner `name` string change, we apply inner string updates first
    # inside a working copy of the `say` attr slice, OR handle nested spans cleanly!
    string_replacements: List[Tuple[int, int, str]] = []
    table_replacements: List[Tuple[int, int, LuaTable, str]] = []
    changed = 0

    for slot in slots:
        target: Optional[str] = None
        if slot.slot_id in translations_by_id:
            target = translations_by_id[slot.slot_id]
        elif slot.kind == "name" and slot.source in name_map:
            target = name_map[slot.source]

        if target is None or target == slot.source:
            continue

        if isinstance(slot.node, LuaString):
            if slot.write_mode == "long_string":
                string_replacements.append((slot.node.start, slot.node.end, escape_lua_long_string(target)))
            else:
                new_val = target.replace("\\n", "\n")
                if slot.write_mode == "append_v2_name":
                    string_replacements.append((slot.node.end, slot.node.end, f", {escape_lua_string(new_val)}"))
                elif slot.write_mode == "insert_v1_ja":
                    string_replacements.append((slot.node.end, slot.node.end, f", ja = {escape_lua_string(new_val)}"))
                else:
                    string_replacements.append((slot.node.start, slot.node.end, escape_lua_string(new_val)))
            changed += 1
        elif isinstance(slot.node, LuaTable):
            table_replacements.append((slot.node.start, slot.node.end, slot.node, target))
            changed += 1

    if changed == 0:
        return src, 0

    # Step 1: Resolve each changed LuaTable taking any nested LuaString edits inside its attrs into account.
    final_edits: List[Tuple[int, int, str]] = []
    covered_table_spans: List[Tuple[int, int]] = []

    for t_start, t_end, tbl, target_text in table_replacements:
        covered_table_spans.append((t_start, t_end))
        _, trailing_rt2_count = _split_trailing_rt2(tbl)
        # Apply any inner string replacements (e.g. `name = { "..." }`) to the table's attr slices
        inner_str_edits = [
            (s, e, rep) for (s, e, rep) in string_replacements if t_start <= s and e <= t_end
        ]
        if inner_str_edits:
            # Patch attr slices independently without shifting offsets
            attr_slices: List[str] = []
            for a in tbl.attr_items():
                slice_text = src[a.start : a.end]
                rel_edits = [
                    (s - a.start, e - a.start, rep)
                    for (s, e, rep) in inner_str_edits
                    if a.start <= s and e <= a.end
                ]
                for rs, re_pos, rep in sorted(rel_edits, key=lambda x: x[0], reverse=True):
                    slice_text = slice_text[:rs] + rep + slice_text[re_pos:]
                attr_slices.append(slice_text)
            rebuilt = _rebuild_message_with_attr_slices(
                attr_slices,
                target_text,
                newline=_detect_newline(src),
                trailing_rt2_count=trailing_rt2_count,
            )
        else:
            rebuilt = rebuild_message_table_lua(src, tbl, target_text)
        final_edits.append((t_start, t_end, rebuilt))

    # Step 2: Keep any LuaString edits that are NOT inside an already-rebuilt LuaTable span.
    for s, e, rep in string_replacements:
        if any(ts <= s and e <= te for ts, te in covered_table_spans):
            continue
        final_edits.append((s, e, rep))

    # Step 3: Splice in descending offset order (guarantees exact untouched bytes everywhere else).
    out = src
    for s, e, rep in sorted(final_edits, key=lambda x: x[0], reverse=True):
        out = out[:s] + rep + out[e:]

    return out, changed


def _rebuild_message_with_attr_slices(
    attr_slices: Sequence[str],
    new_text: str,
    newline: str = "\n",
    trailing_rt2_count: int = 0,
) -> str:
    pos_parts: List[str] = []
    cursor = 0
    for m in MESSAGE_SPLIT_RE.finditer(new_text):
        if m.start() > cursor:
            seg = new_text[cursor : m.start()]
            if seg:
                pos_parts.append(escape_lua_string(seg))
        tok = m.group(0)
        if tok == "\\n":
            pos_parts.append('{"rt2"}')
        else:
            pos_parts.append(_deserialize_command_tag(tok))
        cursor = m.end()
    if cursor < len(new_text):
        tail = new_text[cursor:]
        if tail:
            pos_parts.append(escape_lua_string(tail))
    if not pos_parts:
        pos_parts.append(escape_lua_string(new_text))
    if trailing_rt2_count > 0:
        existing_tail_rt2 = 0
        for part in reversed(pos_parts):
            if part == '{"rt2"}':
                existing_tail_rt2 += 1
            else:
                break
        missing_rt2 = trailing_rt2_count - existing_tail_rt2
        if missing_rt2 > 0:
            pos_parts.extend(['{"rt2"}'] * missing_rt2)
    all_parts = list(attr_slices) + pos_parts
    sep = f",{newline}\t\t\t\t"
    return f"{{{newline}\t\t\t\t" + sep.join(all_parts) + f",{newline}\t\t\t}}"
