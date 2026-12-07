#!/usr/bin/env python3
"""Controlled lightweight Win32 API & DR0 hardware-breakpoint tracer (`vn_re_trace`).

Runs ONLY on Windows against an isolated sandbox copy inside a Job Object with
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and strict wall-clock timeout.
Supports both 32-bit WOW64 targets (from 64-bit Python) and native 64-bit targets.
"""
import argparse
import ctypes
import json
import ntpath
import os
import re
import struct
import sys
import time

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

OS_NOISE_EXTS = (
    ".dll",
    ".mui",
    ".nls",
    ".ttf",
    ".ttc",
    ".otf",
    ".fon",
    ".cat",
    ".manifest",
    ".inf",
    ".sys",
    ".drv",
    ".msc",
    ".cpl",
    ".lnk",
    ".pf",
)
OS_NOISE_DIR_MARKERS = (
    "\\windows\\",
    "/windows/",
    "\\programdata\\",
    "/programdata/",
    "\\system32\\",
    "/system32/",
    "\\syswow64\\",
    "/syswow64/",
    "\\winsxs\\",
    "/winsxs/",
    "\\appdata\\local\\microsoft\\",
    "/appdata/local/microsoft/",
    "\\appdata\\locallow\\",
    "/appdata/locallow/",
    "\\program files\\",
    "/program files/",
    "\\program files (x86)\\",
    "/program files (x86)/",
)


def _strip_win_device_prefix(path_str: str) -> str:
    p = (path_str or "").strip()
    low_p = p.lower()
    if low_p.startswith("\\\\?\\unc\\") or low_p.startswith("//?/unc/"):
        return "\\\\" + p[8:]
    if low_p.startswith(("\\\\?\\", "//?/", "\\??\\", "//??/")):
        return p[4:]
    return p


def normalize_win_path(path_str: str) -> str:
    """Normalize a Windows path (strip \\\\?\\ / \\??\\ prefixes, normalize slashes & case)."""
    p = _strip_win_device_prefix(path_str).replace("/", "\\")
    if not p:
        return ""
    return ntpath.normcase(ntpath.normpath(p))


_normalize_win_path = normalize_win_path


def resolve_against_cwd(path_str: str, cwd: str) -> str:
    """Resolve relative paths against cwd before normalizing for Win32 path matching."""
    stripped = _strip_win_device_prefix(path_str)
    if not stripped:
        return ""
    slashed = stripped.replace("/", "\\")
    is_rooted = slashed.startswith("\\") or (len(slashed) >= 2 and slashed[0].isalpha() and slashed[1] == ":")
    if not is_rooted and cwd:
        return normalize_win_path(ntpath.join(_strip_win_device_prefix(cwd), slashed))
    return normalize_win_path(slashed)


def build_overlay_watch_map(watch_files, overlay_root: str = "") -> dict:
    """Build normalized-path lookup map for staged overlay files."""
    watch_map = {}
    root_norm = normalize_win_path(overlay_root) if overlay_root else ""
    for raw_path in watch_files or []:
        abs_p = str(raw_path or "").strip()
        if not abs_p:
            continue
        key = normalize_win_path(abs_p)
        if not key:
            continue
        rel = os.path.basename(abs_p)
        if root_norm:
            try:
                rel_candidate = ntpath.relpath(key, root_norm)
                if rel_candidate and not rel_candidate.startswith("..") and not ntpath.isabs(rel_candidate):
                    # Preserve original case from abs_p tail when lengths match, else use rel_candidate
                    norm_abs = _strip_win_device_prefix(abs_p).replace("/", "\\")
                    norm_root = _strip_win_device_prefix(overlay_root).replace("/", "\\").rstrip("\\")
                    if norm_abs.lower().startswith(norm_root.lower() + "\\"):
                        rel = norm_abs[len(norm_root) + 1 :].replace("\\", "/")
                    else:
                        rel = rel_candidate.replace("\\", "/")
            except ValueError:
                pass
        watch_map[key] = {
            "rel": rel,
            "path": abs_p,
            "probed": 0,
            "create_attempts": 0,
            "opened": 0,
            "read_calls": 0,
            "read_bytes": 0,
            "dll_loaded": False,
            "callers_static_va": [],
        }
    return watch_map


def is_os_noise_path(path_str: str) -> bool:
    """Return True for Windows system/font/DLL noise paths that should not crowd target io_trace."""
    low = (path_str or "").strip().lower()
    if not low:
        return True
    if low.endswith(OS_NOISE_EXTS):
        return True
    low_slash = low.replace("/", "\\")
    if (
        low_slash.startswith(("appdata\\locallow\\", "appdata\\local\\microsoft\\"))
        or low_slash in ("appdata\\locallow", "appdata\\local\\microsoft")
        or low_slash.endswith(("\\appdata\\locallow", "\\appdata\\local\\microsoft"))
    ):
        return True
    return any(marker in low for marker in OS_NOISE_DIR_MARKERS)


def is_relative_or_sandbox_probe_path(path_str: str, cwd: str) -> bool:
    """Return True only for non-noise relative paths or paths resolving inside cwd."""
    stripped = _strip_win_device_prefix(path_str)
    if not stripped:
        return False
    if is_os_noise_path(path_str) or is_os_noise_path(stripped):
        return False

    slashed = stripped.replace("/", "\\")
    is_drive_or_rooted = (
        slashed.startswith("\\")
        or (len(slashed) >= 2 and slashed[0].isalpha() and slashed[1] == ":")
    )
    norm_path = _normalize_win_path(stripped)
    if not norm_path:
        return False

    if not is_drive_or_rooted:
        if norm_path == ".." or norm_path.startswith("..\\"):
            return False
        return True

    norm_cwd = _normalize_win_path(cwd)
    if not norm_cwd:
        return False
    if norm_path == norm_cwd:
        return True
    prefix = norm_cwd if norm_cwd.endswith("\\") else norm_cwd + "\\"
    return norm_path.startswith(prefix)


def read_pe_preferred_image_base(exe_path: str):
    """Read PE OptionalHeader preferred ImageBase from disk for ASLR static VA normalization."""
    try:
        with open(exe_path, "rb") as fh:
            hdr = fh.read(0x1000)
        if len(hdr) < 0x100 or hdr[:2] != b"MZ":
            return None
        e_lfanew = struct.unpack_from("<I", hdr, 0x3C)[0]
        if e_lfanew + 0x58 > len(hdr) or hdr[e_lfanew : e_lfanew + 4] != b"PE\x00\x00":
            return None
        opt_off = e_lfanew + 24
        magic = struct.unpack_from("<H", hdr, opt_off)[0]
        if magic == 0x20B:
            return struct.unpack_from("<Q", hdr, opt_off + 24)[0]
        if magic == 0x10B:
            return struct.unpack_from("<I", hdr, opt_off + 28)[0]
        return None
    except Exception:
        return None


def is_call_preceding_bytes(tail7: bytes, is_64: bool = False) -> bool:
    """Check whether the 7 bytes immediately preceding a stack DWORD end with an x86/x64 CALL."""
    if not tail7 or len(tail7) != 7:
        return False
    # Direct relative CALL rel32 (E8 xx xx xx xx)
    if tail7[2] == 0xE8:
        return True

    def _ff_len2(op: int, modrm: int) -> bool:
        if op != 0xFF or (modrm & 0x38) != 0x10:
            return False
        mod = modrm >> 6
        rm = modrm & 7
        return mod == 3 or (mod == 0 and rm not in (4, 5))

    def _ff_len3(b0: int, b1: int, b2: int) -> bool:
        if b0 != 0xFF or (b1 & 0x38) != 0x10:
            return False
        mod = b1 >> 6
        rm = b1 & 7
        if mod == 0 and rm == 4:
            return (b2 & 7) != 5
        return mod == 1 and rm != 4

    def _ff_len6(op: int, modrm: int) -> bool:
        if op != 0xFF or (modrm & 0x38) != 0x10:
            return False
        mod = modrm >> 6
        rm = modrm & 7
        return modrm == 0x15 or (mod == 2 and rm != 4)

    # 2-byte: FF D0..D7 / FF 10..17 (excl rm=4,5)
    if _ff_len2(tail7[5], tail7[6]):
        return True
    # 3-byte: [REX] + len2 (x64), or FF modrm sib/disp8
    if is_64 and 0x40 <= tail7[4] <= 0x4F and _ff_len2(tail7[5], tail7[6]):
        return True
    if _ff_len3(tail7[4], tail7[5], tail7[6]):
        return True
    # 4-byte: [REX] + len3 (x64), or FF 54 sib disp8
    if is_64 and 0x40 <= tail7[3] <= 0x4F and _ff_len3(tail7[4], tail7[5], tail7[6]):
        return True
    if tail7[3] == 0xFF and tail7[4] == 0x54:
        return True
    # 5-byte: [REX] + FF 54 sib disp8 (x64)
    if is_64 and 0x40 <= tail7[2] <= 0x4F and tail7[3] == 0xFF and tail7[4] == 0x54:
        return True
    # 6-byte: FF 15 disp32 / FF 90..97 disp32
    if _ff_len6(tail7[1], tail7[2]):
        return True
    # 7-byte: [REX] + len6 (x64), FF 94 sib disp32, or FF 14 [base=5] disp32
    if is_64 and 0x40 <= tail7[0] <= 0x4F and _ff_len6(tail7[1], tail7[2]):
        return True
    if tail7[0] == 0xFF and (tail7[1] == 0x94 or (tail7[1] == 0x14 and (tail7[2] & 7) == 5)):
        return True
    return False


_VA_HEX_RE = re.compile(r"^(?:0x)?([0-9a-fA-F]{1,16})$")
_MEM_EXPR_RE = re.compile(
    r"^\s*(?:"
    r"\[\s*([a-zA-Z][a-zA-Z0-9]{1,3})\s*(?:([+-])\s*(0x[0-9a-fA-F]+|\d+))?\s*\]"
    r"(?:\s*([+-])\s*(0x[0-9a-fA-F]+|\d+))?"
    r"|"
    r"([a-zA-Z][a-zA-Z0-9]{1,3})\s*(?:([+-])\s*(0x[0-9a-fA-F]+|\d+))?"
    r")\s*$"
)
_VALID_REGS = frozenset({
    "rax", "rbx", "rcx", "rdx", "rsi", "rdi", "rbp", "rsp", "rip",
    "r8", "r9", "r10", "r11", "r12", "r13", "r14", "r15",
    "eax", "ebx", "ecx", "edx", "esi", "edi", "ebp", "esp", "eip",
})


def parse_va_spec(raw: str):
    """Parse a static VA or RVA spec ('0x140012340', 'rva:0x1234', '+0x1234')."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("Empty VA spec")
    low = text.lower()
    if low.startswith("rva:"):
        kind = "rva"
        num_part = text[4:].strip()
    elif text.startswith("+"):
        kind = "rva"
        num_part = text[1:].strip()
    else:
        kind = "va"
        num_part = text
    m = _VA_HEX_RE.fullmatch(num_part)
    if not m:
        raise ValueError(f"Invalid VA/RVA spec: {raw!r}")
    val = int(m.group(1), 16)
    if val < 0:
        raise ValueError(f"Negative VA/RVA spec: {raw!r}")
    return (kind, val)


def resolve_va_spec(spec, main_base: int, main_end: int, preferred_base=None):
    """Resolve a parsed (kind, val) spec against the runtime module bounds (handling ASLR)."""
    kind, val = spec
    span = max(0, int(main_end) - int(main_base))
    if span <= 0:
        return None
    if kind == "rva":
        return (main_base + val) if (0 <= val < span) else None
    if preferred_base is not None and preferred_base <= val < preferred_base + span:
        return main_base + (val - preferred_base)
    if main_base <= val < main_end:
        return val
    if 0 < val < span:
        return main_base + val
    return None


def _parse_expr_imm(token: str) -> int:
    val = int(token, 16) if token.lower().startswith("0x") else int(token, 10)
    if val > 0x10000000:
        raise ValueError("Offset exceeds 256 MiB bound")
    return val


def eval_mem_expr(expr: str, regs: dict, read_ptr_fn=None):
    """Safely evaluate a bounded register/pointer expression without eval()."""
    m = _MEM_EXPR_RE.fullmatch(expr or "")
    if not m:
        return None
    regs_low = {str(k).lower(): int(v) for k, v in (regs or {}).items()}
    b_reg, b_op, b_imm, out_op, out_imm, d_reg, d_op, d_imm = m.groups()
    try:
        if b_reg is not None:
            rname = b_reg.lower()
            if rname not in _VALID_REGS or rname not in regs_low:
                return None
            ptr_addr = regs_low[rname]
            if b_imm is not None:
                delta = _parse_expr_imm(b_imm)
                ptr_addr = ptr_addr + delta if b_op == "+" else ptr_addr - delta
            if ptr_addr < 0x10000 or read_ptr_fn is None:
                return None
            deref = int(read_ptr_fn(ptr_addr) or 0)
            if deref < 0x10000:
                return None
            if out_imm is not None:
                odelta = _parse_expr_imm(out_imm)
                deref = deref + odelta if out_op == "+" else deref - odelta
            return deref if deref >= 0x10000 else None

        rname = d_reg.lower()
        if rname not in _VALID_REGS or rname not in regs_low:
            return None
        addr = regs_low[rname]
        if d_imm is not None:
            delta = _parse_expr_imm(d_imm)
            addr = addr + delta if d_op == "+" else addr - delta
        return addr if addr >= 0x10000 else None
    except Exception:
        return None


def _clean_decoded_preview(raw_bytes: bytes, encoding: str, nul_width: int = 1):
    if not raw_bytes:
        return None
    chunk = raw_bytes
    if nul_width == 2:
        even_len = len(chunk) - (len(chunk) % 2)
        chunk = chunk[:even_len]
        for i in range(0, len(chunk) - 1, 2):
            if chunk[i] == 0 and chunk[i + 1] == 0:
                chunk = chunk[:i]
                break
        if len(chunk) < 4:
            return None
    else:
        nul = chunk.find(b"\x00")
        if nul >= 0:
            chunk = chunk[:nul]
        if len(chunk) < 2:
            return None
    decoded = chunk.decode(encoding, "replace")
    repl = decoded.count("\ufffd")
    if repl > 0 and (len(decoded) <= 8 or (repl / len(decoded)) >= 0.2):
        return None
    normalized = decoded.replace("\r", "\\r").replace("\n", "\\n").replace("\t", "\\t")
    printable = sum(1 for ch in normalized if ord(ch) >= 0x20 and ch != "\ufffd")
    if printable < 2:
        return None
    # Reject utf16le noise when high bytes look like plain dense ASCII unless non-ASCII CJK/kana appears
    if encoding == "utf-16le":
        has_cjk_or_kana = any(
            (0x3040 <= ord(ch) <= 0x30FF) or (0x4E00 <= ord(ch) <= 0x9FFF) or (0xFF00 <= ord(ch) <= 0xFFEF)
            for ch in normalized
        )
        has_even_nul = any(raw_bytes[i + 1] == 0 and 0x20 <= raw_bytes[i] < 0x7F for i in range(0, min(len(raw_bytes) - 1, 16), 2))
        if not has_cjk_or_kana and not has_even_nul:
            return None
    return normalized[:120]


def decode_mem_preview(raw: bytes) -> dict:
    """Produce bounded multi-encoding previews (hex, ascii, utf8, cp932, utf16le) for a memory dump."""
    if not raw:
        return {"hex": "", "ascii": ""}
    ascii_str = "".join(chr(b) if 0x20 <= b < 0x7F else "." for b in raw)[:120]
    out = {"hex": raw.hex(), "ascii": ascii_str}
    utf8_s = _clean_decoded_preview(raw, "utf-8", 1)
    if utf8_s:
        out["utf8"] = utf8_s
    cp932_s = _clean_decoded_preview(raw, "cp932", 1)
    if cp932_s and cp932_s != utf8_s:
        out["cp932"] = cp932_s
    utf16_s = _clean_decoded_preview(raw, "utf-16le", 2)
    if utf16_s:
        out["utf16le"] = utf16_s
    return out


if os.name != "nt":
    def main():
        print(json.dumps({"ok": True, "supported": False, "reason": "vn_re_trace requires Windows"}))
        return 0
    if __name__ == "__main__":
        sys.exit(main())
    # Allow cross-platform unit imports to return early before ctypes.WinDLL
    WintypesDummy = None
else:
    from ctypes import wintypes


# Win32 constants
DEBUG_ONLY_THIS_PROCESS = 0x00000002
CREATE_SUSPENDED = 0x00000004
CREATE_NO_WINDOW = 0x08000000

INFINITE = 0xFFFFFFFF
DBG_CONTINUE = 0x00010002
DBG_EXCEPTION_NOT_HANDLED = 0x80010001

EXCEPTION_DEBUG_EVENT = 1
CREATE_THREAD_DEBUG_EVENT = 2
CREATE_PROCESS_DEBUG_EVENT = 3
EXIT_THREAD_DEBUG_EVENT = 4
EXIT_PROCESS_DEBUG_EVENT = 5
LOAD_DLL_DEBUG_EVENT = 6
UNLOAD_DLL_DEBUG_EVENT = 7

EXCEPTION_BREAKPOINT = 0x80000003
STATUS_WX86_BREAKPOINT = 0x4000001F
EXCEPTION_SINGLE_STEP = 0x80000004
STATUS_WX86_SINGLE_STEP = 0x4000001E

THREAD_ALL_ACCESS = 0x001FFFFF
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JobObjectExtendedLimitInformation = 9

WOW64_CONTEXT_i386 = 0x00010000
WOW64_CONTEXT_CONTROL = WOW64_CONTEXT_i386 | 0x01
WOW64_CONTEXT_INTEGER = WOW64_CONTEXT_i386 | 0x02
WOW64_CONTEXT_SEGMENTS = WOW64_CONTEXT_i386 | 0x04
WOW64_CONTEXT_FLOATING_POINT = WOW64_CONTEXT_i386 | 0x08
WOW64_CONTEXT_DEBUG_REGISTERS = WOW64_CONTEXT_i386 | 0x10
WOW64_CONTEXT_ALL = (
    WOW64_CONTEXT_CONTROL
    | WOW64_CONTEXT_INTEGER
    | WOW64_CONTEXT_SEGMENTS
    | WOW64_CONTEXT_FLOATING_POINT
    | WOW64_CONTEXT_DEBUG_REGISTERS
)

AMD64_CONTEXT = 0x00100000
AMD64_CONTEXT_CONTROL = AMD64_CONTEXT | 0x01
AMD64_CONTEXT_INTEGER = AMD64_CONTEXT | 0x02
AMD64_CONTEXT_SEGMENTS = AMD64_CONTEXT | 0x04
AMD64_CONTEXT_FLOATING_POINT = AMD64_CONTEXT | 0x08
AMD64_CONTEXT_DEBUG_REGISTERS = AMD64_CONTEXT | 0x10
AMD64_CONTEXT_FULL = AMD64_CONTEXT_CONTROL | AMD64_CONTEXT_INTEGER | AMD64_CONTEXT_FLOATING_POINT
AMD64_CONTEXT_ALL = AMD64_CONTEXT_FULL | AMD64_CONTEXT_SEGMENTS | AMD64_CONTEXT_DEBUG_REGISTERS

MAX_PATH_CHARS = 520


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.POINTER(ctypes.c_ubyte)),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class IO_COUNTERS(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in (
        "ReadOperationCount",
        "WriteOperationCount",
        "OtherOperationCount",
        "ReadTransferCount",
        "WriteTransferCount",
        "OtherTransferCount",
    )]


class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class EXCEPTION_RECORD(ctypes.Structure):
    pass


EXCEPTION_RECORD._fields_ = [
    ("ExceptionCode", wintypes.DWORD),
    ("ExceptionFlags", wintypes.DWORD),
    ("ExceptionRecord", ctypes.POINTER(EXCEPTION_RECORD)),
    ("ExceptionAddress", ctypes.c_void_p),
    ("NumberParameters", wintypes.DWORD),
    ("ExceptionInformation", ctypes.c_size_t * 15),
]


class EXCEPTION_DEBUG_INFO(ctypes.Structure):
    _fields_ = [("ExceptionRecord", EXCEPTION_RECORD), ("dwFirstChance", wintypes.DWORD)]


class CREATE_THREAD_DEBUG_INFO(ctypes.Structure):
    _fields_ = [
        ("hThread", wintypes.HANDLE),
        ("lpThreadLocalBase", ctypes.c_void_p),
        ("lpStartAddress", ctypes.c_void_p),
    ]


class CREATE_PROCESS_DEBUG_INFO(ctypes.Structure):
    _fields_ = [
        ("hFile", wintypes.HANDLE),
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("lpBaseOfImage", ctypes.c_void_p),
        ("dwDebugInfoFileOffset", wintypes.DWORD),
        ("nDebugInfoSize", wintypes.DWORD),
        ("lpThreadLocalBase", ctypes.c_void_p),
        ("lpStartAddress", ctypes.c_void_p),
        ("lpImageName", ctypes.c_void_p),
        ("fUnicode", wintypes.WORD),
    ]


class EXIT_THREAD_DEBUG_INFO(ctypes.Structure):
    _fields_ = [("dwExitCode", wintypes.DWORD)]


class EXIT_PROCESS_DEBUG_INFO(ctypes.Structure):
    _fields_ = [("dwExitCode", wintypes.DWORD)]


class LOAD_DLL_DEBUG_INFO(ctypes.Structure):
    _fields_ = [
        ("hFile", wintypes.HANDLE),
        ("lpBaseOfDll", ctypes.c_void_p),
        ("dwDebugInfoFileOffset", wintypes.DWORD),
        ("nDebugInfoSize", wintypes.DWORD),
        ("lpImageName", ctypes.c_void_p),
        ("fUnicode", wintypes.WORD),
    ]


class UNLOAD_DLL_DEBUG_INFO(ctypes.Structure):
    _fields_ = [("lpBaseOfDll", ctypes.c_void_p)]


class DEBUG_EVENT_UNION(ctypes.Union):
    _fields_ = [
        ("Exception", EXCEPTION_DEBUG_INFO),
        ("CreateThread", CREATE_THREAD_DEBUG_INFO),
        ("CreateProcessInfo", CREATE_PROCESS_DEBUG_INFO),
        ("ExitThread", EXIT_THREAD_DEBUG_INFO),
        ("ExitProcess", EXIT_PROCESS_DEBUG_INFO),
        ("LoadDll", LOAD_DLL_DEBUG_INFO),
        ("UnloadDll", UNLOAD_DLL_DEBUG_INFO),
        ("Pad", ctypes.c_ubyte * 160),
    ]


class DEBUG_EVENT(ctypes.Structure):
    _fields_ = [
        ("dwDebugEventCode", wintypes.DWORD),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
        ("u", DEBUG_EVENT_UNION),
    ]


class WOW64_FLOATING_SAVE_AREA(ctypes.Structure):
    _fields_ = [
        ("ControlWord", wintypes.DWORD),
        ("StatusWord", wintypes.DWORD),
        ("TagWord", wintypes.DWORD),
        ("ErrorOffset", wintypes.DWORD),
        ("ErrorSelector", wintypes.DWORD),
        ("DataOffset", wintypes.DWORD),
        ("DataSelector", wintypes.DWORD),
        ("RegisterArea", ctypes.c_ubyte * 80),
        ("Cr0NpxState", wintypes.DWORD),
    ]


class WOW64_CONTEXT(ctypes.Structure):
    _fields_ = [
        ("ContextFlags", wintypes.DWORD),
        ("Dr0", wintypes.DWORD),
        ("Dr1", wintypes.DWORD),
        ("Dr2", wintypes.DWORD),
        ("Dr3", wintypes.DWORD),
        ("Dr6", wintypes.DWORD),
        ("Dr7", wintypes.DWORD),
        ("FloatSave", WOW64_FLOATING_SAVE_AREA),
        ("SegGs", wintypes.DWORD),
        ("SegFs", wintypes.DWORD),
        ("SegEs", wintypes.DWORD),
        ("SegDs", wintypes.DWORD),
        ("Edi", wintypes.DWORD),
        ("Esi", wintypes.DWORD),
        ("Ebx", wintypes.DWORD),
        ("Edx", wintypes.DWORD),
        ("Ecx", wintypes.DWORD),
        ("Eax", wintypes.DWORD),
        ("Ebp", wintypes.DWORD),
        ("Eip", wintypes.DWORD),
        ("SegCs", wintypes.DWORD),
        ("EFlags", wintypes.DWORD),
        ("Esp", wintypes.DWORD),
        ("SegSs", wintypes.DWORD),
        ("ExtendedRegisters", ctypes.c_ubyte * 512),
    ]


assert ctypes.sizeof(WOW64_CONTEXT) == 716


class M128A(ctypes.Structure):
    _fields_ = [("Low", ctypes.c_uint64), ("High", ctypes.c_int64)]


class CONTEXT64(ctypes.Structure):
    _fields_ = [
        ("P1Home", ctypes.c_uint64),
        ("P2Home", ctypes.c_uint64),
        ("P3Home", ctypes.c_uint64),
        ("P4Home", ctypes.c_uint64),
        ("P5Home", ctypes.c_uint64),
        ("P6Home", ctypes.c_uint64),
        ("ContextFlags", wintypes.DWORD),
        ("MxCsr", wintypes.DWORD),
        ("SegCs", wintypes.WORD),
        ("SegDs", wintypes.WORD),
        ("SegEs", wintypes.WORD),
        ("SegFs", wintypes.WORD),
        ("SegGs", wintypes.WORD),
        ("SegSs", wintypes.WORD),
        ("EFlags", wintypes.DWORD),
        ("Dr0", ctypes.c_uint64),
        ("Dr1", ctypes.c_uint64),
        ("Dr2", ctypes.c_uint64),
        ("Dr3", ctypes.c_uint64),
        ("Dr6", ctypes.c_uint64),
        ("Dr7", ctypes.c_uint64),
        ("Rax", ctypes.c_uint64),
        ("Rcx", ctypes.c_uint64),
        ("Rdx", ctypes.c_uint64),
        ("Rbx", ctypes.c_uint64),
        ("Rsp", ctypes.c_uint64),
        ("Rbp", ctypes.c_uint64),
        ("Rsi", ctypes.c_uint64),
        ("Rdi", ctypes.c_uint64),
        ("R8", ctypes.c_uint64),
        ("R9", ctypes.c_uint64),
        ("R10", ctypes.c_uint64),
        ("R11", ctypes.c_uint64),
        ("R12", ctypes.c_uint64),
        ("R13", ctypes.c_uint64),
        ("R14", ctypes.c_uint64),
        ("R15", ctypes.c_uint64),
        ("Rip", ctypes.c_uint64),
        ("FltSave", ctypes.c_ubyte * 512),
        ("VectorRegister", M128A * 26),
        ("VectorControl", ctypes.c_uint64),
        ("DebugControl", ctypes.c_uint64),
        ("LastBranchToRip", ctypes.c_uint64),
        ("LastBranchFromRip", ctypes.c_uint64),
        ("LastExceptionToRip", ctypes.c_uint64),
        ("LastExceptionFromRip", ctypes.c_uint64),
    ]


if os.name == "nt":
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateJobObjectW.restype = wintypes.HANDLE
    k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    k32.SetInformationJobObject.restype = wintypes.BOOL
    k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k32.AssignProcessToJobObject.restype = wintypes.BOOL
    k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    k32.TerminateJobObject.restype = wintypes.BOOL
    k32.CreateProcessW.restype = wintypes.BOOL
    k32.ResumeThread.argtypes = [wintypes.HANDLE]
    k32.ResumeThread.restype = wintypes.DWORD
    k32.WaitForDebugEvent.argtypes = [ctypes.POINTER(DEBUG_EVENT), wintypes.DWORD]
    k32.WaitForDebugEvent.restype = wintypes.BOOL
    k32.ContinueDebugEvent.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.DWORD]
    k32.ContinueDebugEvent.restype = wintypes.BOOL
    k32.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenThread.restype = wintypes.HANDLE
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    k32.ReadProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
    k32.ReadProcessMemory.restype = wintypes.BOOL
    k32.WriteProcessMemory.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t)]
    k32.WriteProcessMemory.restype = wintypes.BOOL
    k32.FlushInstructionCache.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_size_t]
    k32.FlushInstructionCache.restype = wintypes.BOOL
    k32.IsWow64Process.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
    k32.IsWow64Process.restype = wintypes.BOOL
    k32.Wow64GetThreadContext.argtypes = [wintypes.HANDLE, ctypes.POINTER(WOW64_CONTEXT)]
    k32.Wow64GetThreadContext.restype = wintypes.BOOL
    k32.Wow64SetThreadContext.argtypes = [wintypes.HANDLE, ctypes.POINTER(WOW64_CONTEXT)]
    k32.Wow64SetThreadContext.restype = wintypes.BOOL
    k32.GetThreadContext.argtypes = [wintypes.HANDLE, ctypes.POINTER(CONTEXT64)]
    k32.GetThreadContext.restype = wintypes.BOOL
    k32.SetThreadContext.argtypes = [wintypes.HANDLE, ctypes.POINTER(CONTEXT64)]
    k32.SetThreadContext.restype = wintypes.BOOL
    k32.GetFinalPathNameByHandleW.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
    k32.GetFinalPathNameByHandleW.restype = wintypes.DWORD


def read_mem(h_proc, addr: int, size: int) -> bytes:
    if not addr or size <= 0:
        return b""
    buf = ctypes.create_string_buffer(size)
    nread = ctypes.c_size_t(0)
    ok = k32.ReadProcessMemory(h_proc, ctypes.c_void_p(addr), buf, size, ctypes.byref(nread))
    if not ok or nread.value == 0:
        return b""
    return buf.raw[: nread.value]


def write_mem(h_proc, addr: int, data: bytes) -> bool:
    nw = ctypes.c_size_t(0)
    buf = ctypes.create_string_buffer(data, len(data))
    ok = k32.WriteProcessMemory(h_proc, ctypes.c_void_p(addr), buf, len(data), ctypes.byref(nw))
    if ok and nw.value == len(data):
        k32.FlushInstructionCache(h_proc, ctypes.c_void_p(addr), len(data))
        return True
    return False


def read_cstr(h_proc, addr: int, max_len: int = 260) -> str:
    raw = read_mem(h_proc, addr, max_len)
    if not raw:
        return ""
    nul = raw.find(b"\x00")
    if nul >= 0:
        raw = raw[:nul]
    return raw.decode("mbcs", "replace")


def read_wstr(h_proc, addr: int, max_chars: int = 260) -> str:
    raw = read_mem(h_proc, addr, max_chars * 2)
    if len(raw) < 2:
        return ""
    for i in range(0, len(raw) - 1, 2):
        if raw[i] == 0 and raw[i + 1] == 0:
            raw = raw[:i]
            break
    return raw[: len(raw) - (len(raw) % 2)].decode("utf-16le", "replace")


def alloc_aligned_context64():
    raw_buf = ctypes.create_string_buffer(ctypes.sizeof(CONTEXT64) + 32)
    base_addr = ctypes.addressof(raw_buf)
    aligned = (base_addr + 15) & ~15
    ctx = CONTEXT64.from_address(aligned)
    return raw_buf, ctx


def get_thread_ctx(h_thread, is_wow64: bool):
    if is_wow64:
        ctx = WOW64_CONTEXT()
        ctx.ContextFlags = WOW64_CONTEXT_ALL
        if not k32.Wow64GetThreadContext(h_thread, ctypes.byref(ctx)):
            raise OSError(ctypes.get_last_error(), "Wow64GetThreadContext failed")
        return ctx, None
    holder, ctx = alloc_aligned_context64()
    ctx.ContextFlags = AMD64_CONTEXT_ALL
    if not k32.GetThreadContext(h_thread, ctypes.byref(ctx)):
        raise OSError(ctypes.get_last_error(), "GetThreadContext failed")
    return ctx, holder


def set_thread_ctx(h_thread, ctx, is_wow64: bool):
    if is_wow64:
        if not k32.Wow64SetThreadContext(h_thread, ctypes.byref(ctx)):
            raise OSError(ctypes.get_last_error(), "Wow64SetThreadContext failed")
    else:
        if not k32.SetThreadContext(h_thread, ctypes.byref(ctx)):
            raise OSError(ctypes.get_last_error(), "SetThreadContext failed")


def parse_pe_module_info(h_proc, base_addr: int):
    hdr = read_mem(h_proc, base_addr, 0x1000)
    if len(hdr) < 0x100 or hdr[:2] != b"MZ":
        return None
    e_lfanew = struct.unpack_from("<I", hdr, 0x3C)[0]
    if e_lfanew + 0x100 > len(hdr) or hdr[e_lfanew : e_lfanew + 4] != b"PE\x00\x00":
        return None
    magic = struct.unpack_from("<H", hdr, e_lfanew + 24)[0]
    is_pe64 = magic == 0x20B
    n_sec = struct.unpack_from("<H", hdr, e_lfanew + 6)[0]
    opt_size = struct.unpack_from("<H", hdr, e_lfanew + 20)[0]
    sec_off = e_lfanew + 24 + opt_size
    size_of_image = struct.unpack_from("<I", hdr, e_lfanew + 24 + 56)[0]
    exec_ranges = []
    for i in range(min(n_sec, 32)):
        off = sec_off + i * 40
        if off + 40 > len(hdr):
            break
        vsize, rva, rsize = struct.unpack_from("<III", hdr, off + 8)
        chars = struct.unpack_from("<I", hdr, off + 36)[0]
        if chars & 0x20000000:
            span = max(vsize, rsize)
            exec_ranges.append((base_addr + rva, base_addr + rva + span))
    exp_dd_off = e_lfanew + 24 + (112 if is_pe64 else 96)
    exp_rva, exp_size = struct.unpack_from("<II", hdr, exp_dd_off)
    return {
        "base": base_addr,
        "end": base_addr + size_of_image,
        "is_pe64": is_pe64,
        "exec_ranges": exec_ranges,
        "exp_rva": exp_rva,
        "exp_size": exp_size,
    }


def parse_exports(h_proc, mod_info, wanted_names):
    exp_rva = mod_info["exp_rva"]
    exp_size = mod_info["exp_size"]
    base = mod_info["base"]
    if not exp_rva or exp_size < 40:
        return "", {}
    dir_raw = read_mem(h_proc, base + exp_rva, 40)
    if len(dir_raw) < 40:
        return "", {}
    name_rva, ord_base, n_funcs, n_names, addr_tbl_rva, name_ptr_rva, ord_tbl_rva = struct.unpack_from(
        "<IIIIIII", dir_raw, 12
    )
    dll_name = read_cstr(h_proc, base + name_rva, 128).lower()
    if not any(tag in dll_name for tag in ("kernelbase", "kernel32")):
        return dll_name, {}

    name_ptrs = read_mem(h_proc, base + name_ptr_rva, n_names * 4)
    ords = read_mem(h_proc, base + ord_tbl_rva, n_names * 2)
    addrs = read_mem(h_proc, base + addr_tbl_rva, n_funcs * 4)
    if len(name_ptrs) < n_names * 4 or len(ords) < n_names * 2 or len(addrs) < n_funcs * 4:
        return dll_name, {}

    resolved = {}
    for idx in range(n_names):
        nrva = struct.unpack_from("<I", name_ptrs, idx * 4)[0]
        fname = read_cstr(h_proc, base + nrva, 96)
        if fname in wanted_names:
            o = struct.unpack_from("<H", ords, idx * 2)[0]
            if o < n_funcs:
                frva = struct.unpack_from("<I", addrs, o * 4)[0]
                if not (exp_rva <= frva < exp_rva + exp_size):
                    resolved[fname] = base + frva
    return dll_name, resolved


class Win32Tracer:
    PROBE_APIS = (
        "GetFileAttributesW",
        "GetFileAttributesA",
        "GetFileAttributesExW",
        "GetFileAttributesExA",
        "FindFirstFileW",
        "FindFirstFileExW",
        "FindFirstFileA",
    )

    TARGET_APIS = {
        "CreateFileW",
        "CreateFileA",
        "GetFileAttributesW",
        "GetFileAttributesA",
        "GetFileAttributesExW",
        "GetFileAttributesExA",
        "FindFirstFileW",
        "FindFirstFileExW",
        "FindFirstFileA",
        "ReadFile",
        "SetFilePointer",
        "SetFilePointerEx",
        "CloseHandle",
    }

    LOOSE_PROBES_CAP = 80
    LOOSE_PROBES_UNMATCHED_CAP = 20
    UNMATCHED_EVENTS_CAP = 30
    IO_EVENTS_RETURN_CAP = 80

    def __init__(self, args):
        self.args = args
        self.cwd = (getattr(args, "cwd", None) or "").strip()
        self.h_proc = None
        self.h_job = None
        self.is_wow64 = False
        self.ptr_size = 8
        self.preferred_image_base = read_pe_preferred_image_base(args.exe)
        self.main_mod = None
        self.modules = []
        self.threads = {}
        self.bps = {}  # addr -> orig_byte
        self.bp_handlers = {}  # addr -> (kind, meta)
        self.ret_waiters = {}  # addr -> {tid: [meta, ...]}
        self.pending_step = {}  # tid -> restore_addr
        self.open_handles = {}  # handle -> {"path": str, "offset": int}
        self.events = []
        self.matched_events_count = 0
        self.unmatched_events_count = 0
        self.total_io_events = 0
        self.os_noise_skipped = 0
        self.watch_armed = False
        self.watch_buf_base = 0
        self.watch_addr = 0
        self.watch_before_hex = ""
        self.watch_prev16_before_hex = ""
        self.watch_file = ""
        self.watch_read_offset = 0
        self.watch_hits = []
        self.watch_hit_count_by_va = {}
        self.watch_last_state_by_va = {}
        self.loose_probes = []
        self.loose_probes_matched = []
        self.loose_probes_unmatched = []
        self.total_loose_probes = 0
        self.seen_loose = set()
        self.overlay_watch_map = build_overlay_watch_map(
            getattr(args, "watch_overlay_file", None),
            getattr(args, "overlay_root", ""),
        )
        self.api_hooked = set()
        self.va_snapshots = []
        self.va_armed = []
        self.va_unresolved = []
        self.va_hit_count_by_addr = {}
        self.va_bps_armed = False
        req_vas = getattr(args, "va", None) or []
        max_hits = max(1, int(getattr(args, "max_hits", 12) or 12))
        self.va_per_addr_cap = (
            max_hits if len(req_vas) <= 1 else max(2, max_hits // len(req_vas) + 1)
        )

    def ptr_read(self, addr: int) -> int:
        raw = read_mem(self.h_proc, addr, self.ptr_size)
        if len(raw) < self.ptr_size:
            return 0
        return struct.unpack_from("<I" if self.ptr_size == 4 else "<Q", raw, 0)[0]

    def in_main_exec(self, addr: int) -> bool:
        if not self.main_mod:
            return False
        return any(lo <= addr < hi for lo, hi in self.main_mod["exec_ranges"])

    def to_static_main_va(self, runtime_va: int):
        if (
            self.main_mod
            and self.preferred_image_base is not None
            and self.main_mod["base"] <= runtime_va < self.main_mod["end"]
        ):
            return hex(self.preferred_image_base + (runtime_va - self.main_mod["base"]))
        return None

    def find_module_for_va(self, addr: int):
        for m in self.modules:
            if m["base"] <= addr < m["end"]:
                return m
        return None

    def capture_main_callers(self, ctx):
        sp = ctx.Esp if self.is_wow64 else ctx.Rsp
        raw = read_mem(self.h_proc, sp, self.ptr_size * 48)
        callers_va = []
        callers_static_va = []
        is_64 = not self.is_wow64
        for i in range(0, len(raw) - self.ptr_size + 1, self.ptr_size):
            val = struct.unpack_from("<I" if self.ptr_size == 4 else "<Q", raw, i)[0]
            if not self.in_main_exec(val):
                continue
            tail7 = read_mem(self.h_proc, val - 7, 7) if val >= 7 else b""
            if not is_call_preceding_bytes(tail7, is_64=is_64):
                continue
            h = hex(val)
            if h not in callers_va:
                callers_va.append(h)
                s_va = self.to_static_main_va(val)
                if s_va:
                    callers_static_va.append(s_va)
                if len(callers_va) >= 4:
                    break
        return callers_va, callers_static_va

    def add_bp(self, addr: int, kind: str, meta=None):
        if addr in self.bps:
            self.bp_handlers[addr] = (kind, meta)
            return True
        orig = read_mem(self.h_proc, addr, 1)
        if len(orig) != 1:
            return False
        if write_mem(self.h_proc, addr, b"\xcc"):
            self.bps[addr] = orig
            self.bp_handlers[addr] = (kind, meta)
            return True
        return False

    def add_ret_bp(self, addr: int, tid: int, meta) -> bool:
        if addr in self.bps:
            existing_kind, _ = self.bp_handlers.get(addr, (None, None))
            if existing_kind != "ret":
                return False
        else:
            if not self.add_bp(addr, "ret", None):
                return False
        waiters = self.ret_waiters.setdefault(addr, {})
        waiters.setdefault(tid, []).append(meta)
        return True

    def remove_bp(self, addr: int):
        orig = self.bps.pop(addr, None)
        self.bp_handlers.pop(addr, None)
        self.ret_waiters.pop(addr, None)
        if orig is not None:
            write_mem(self.h_proc, addr, orig)

    def read_api_args(self, ctx, count: int):
        if self.is_wow64:
            ret_addr = self.ptr_read(ctx.Esp)
            args = [self.ptr_read(ctx.Esp + 4 * (i + 1)) for i in range(count)]
            return ret_addr, args
        ret_addr = self.ptr_read(ctx.Rsp)
        reg_args = [ctx.Rcx, ctx.Rdx, ctx.R8, ctx.R9]
        args = []
        for i in range(count):
            if i < 4:
                args.append(reg_args[i])
            else:
                args.append(self.ptr_read(ctx.Rsp + 8 * (i + 1)))
        return ret_addr, args

    def _is_inside_cwd(self, path_str: str) -> bool:
        cwd = getattr(self, "cwd", "") or (getattr(self.args, "cwd", None) or "").strip()
        if not cwd or not path_str:
            return False

        norm_cwd = _normalize_win_path(cwd)
        norm_path = _normalize_win_path(path_str)
        if not norm_cwd or not norm_path:
            return False
        if norm_path == norm_cwd:
            return True
        prefix = norm_cwd if norm_cwd.endswith("\\") else norm_cwd + "\\"
        return norm_path.startswith(prefix)

    def match_target(self, path_str: str) -> bool:
        flt = (self.args.target_filter or "").strip().lower()
        if not flt:
            return True
        return flt in path_str.lower()

    def match_overlay_path(self, path_str: str):
        if not self.overlay_watch_map or not path_str:
            return None
        key = resolve_against_cwd(path_str, self.cwd)
        if key in self.overlay_watch_map:
            return key
        return None

    def _record_overlay_callers(self, ov_key: str, callers_static: list):
        entry = self.overlay_watch_map.get(ov_key)
        if entry and not entry["callers_static_va"] and callers_static:
            entry["callers_static_va"] = list(callers_static[:4])

    def record_loose_probe_bucket(
        self, kind: str, path_str: str, matched: bool, has_filter: bool, is_overlay: bool, callers_va: list, callers_static: list
    ):
        low = path_str.lower()
        if low in self.seen_loose:
            return
        self.seen_loose.add(low)
        self.total_loose_probes += 1
        item = {
            "api": kind,
            "path": path_str,
            "callers_va": callers_va,
            "callers_static_va": callers_static,
        }
        if has_filter:
            if matched or is_overlay:
                if len(self.loose_probes_matched) < self.LOOSE_PROBES_CAP:
                    self.loose_probes_matched.append(item)
            elif len(self.loose_probes_unmatched) < self.LOOSE_PROBES_UNMATCHED_CAP:
                self.loose_probes_unmatched.append(item)
        else:
            if len(self.loose_probes_matched) < self.LOOSE_PROBES_CAP:
                self.loose_probes_matched.append(item)
        self.loose_probes = (self.loose_probes_matched + self.loose_probes_unmatched)[: self.LOOSE_PROBES_CAP]

    def record_io_event(self, kind: str, path_str: str, ctx, extra=None):
        matched = self.match_target(path_str)
        ov_key = self.match_overlay_path(path_str)
        is_overlay = ov_key is not None
        has_filter = bool((self.args.target_filter or "").strip())
        inside_cwd = self._is_inside_cwd(path_str)
        noise_skip = False if is_overlay else (is_os_noise_path(path_str) and not inside_cwd)
        counted_noise = False
        cached_callers = None

        def get_callers():
            nonlocal cached_callers
            if cached_callers is None:
                cached_callers = self.capture_main_callers(ctx)
            return cached_callers

        if kind in self.PROBE_APIS:
            low = path_str.lower()
            sandbox_or_rel = is_relative_or_sandbox_probe_path(path_str, self.cwd)
            if is_overlay or (sandbox_or_rel and not low.endswith((".dll", ".mui", ".nls", ".exe"))):
                c_va, c_static = get_callers()
                if is_overlay:
                    self.overlay_watch_map[ov_key]["probed"] += 1
                    self._record_overlay_callers(ov_key, c_static)
                self.record_loose_probe_bucket(kind, path_str, matched, has_filter, is_overlay, c_va, c_static)
            elif noise_skip or (not inside_cwd and not sandbox_or_rel):
                self.os_noise_skipped += 1
                counted_noise = True

        if not is_overlay and (noise_skip or counted_noise):
            if not counted_noise:
                self.os_noise_skipped += 1
            return None

        self.total_io_events += 1
        if not is_overlay:
            if has_filter:
                if not matched:
                    if self.unmatched_events_count >= self.UNMATCHED_EVENTS_CAP:
                        return None
                    self.unmatched_events_count += 1
                else:
                    if self.matched_events_count >= self.args.max_events:
                        return None
                    self.matched_events_count += 1
            else:
                if len(self.events) >= self.args.max_events:
                    return None
                if not matched and len(self.events) > 40 and kind in self.PROBE_APIS:
                    return None
        elif len(self.events) >= self.args.max_events + 40:
            return None

        if not is_overlay and len(self.events) >= self.args.max_events + 20:
            return None

        callers_va, callers_static = get_callers()
        ev = {
            "api": kind,
            "path": path_str,
            "matched_filter": matched or is_overlay,
            "callers_va": callers_va,
            "callers_static_va": callers_static,
        }
        if extra:
            ev.update(extra)
        self.events.append(ev)
        return ev

    def on_load_dll(self, info):
        base = ctypes.c_void_p(info.lpBaseOfDll).value
        if not base:
            return
        mod = parse_pe_module_info(self.h_proc, base)
        dll_path = ""
        if info.hFile:
            buf = ctypes.create_unicode_buffer(MAX_PATH_CHARS)
            n = k32.GetFinalPathNameByHandleW(info.hFile, buf, MAX_PATH_CHARS, 0)
            if n > 0:
                dll_path = buf.value
            k32.CloseHandle(info.hFile)
        if dll_path:
            ov_key = self.match_overlay_path(dll_path)
            if ov_key:
                self.overlay_watch_map[ov_key]["dll_loaded"] = True
        if not mod:
            return
        mod["name"] = os.path.basename(dll_path) if dll_path else ""
        self.modules.append(mod)
        if self.args.mode == "va_snapshot" and not (self.args.target_filter or "").strip() and not self.overlay_watch_map:
            return
        low_path = dll_path.lower()
        if "kernelbase.dll" in low_path or "kernel32.dll" in low_path:
            # Ensure DLL bitness matches the target process (avoid hooking 64-bit
            # System32 kernelbase/kernel32 inside a 32-bit WOW64 process).
            target_is_64 = not self.is_wow64
            if bool(mod.get("is_pe64")) != target_is_64:
                return
            dll_name, exps = parse_exports(self.h_proc, mod, self.TARGET_APIS)
            if not mod["name"]:
                mod["name"] = dll_name
            for fname, va in exps.items():
                if "kernelbase" in (dll_name or low_path) or fname not in self.api_hooked:
                    if self.add_bp(va, "api", fname):
                        self.api_hooked.add(fname)

    def handle_api_entry(self, tid: int, h_thread, ctx, api_name: str):
        ret_addr, args = self.read_api_args(ctx, 5)
        if api_name in ("CreateFileW", "CreateFileA"):
            p = read_wstr(self.h_proc, args[0]) if api_name.endswith("W") else read_cstr(self.h_proc, args[0])
            if p:
                ov_key = self.match_overlay_path(p)
                if ov_key:
                    self.overlay_watch_map[ov_key]["create_attempts"] += 1
                    _, callers_static = self.capture_main_callers(ctx)
                    self._record_overlay_callers(ov_key, callers_static)
                ev = self.record_io_event(api_name, p, ctx)
                track_loose_miss = (
                    self.args.mode == "io_trace"
                    and p.lower() not in self.seen_loose
                    and len(self.seen_loose) < self.LOOSE_PROBES_CAP * 2
                    and is_relative_or_sandbox_probe_path(p, self.cwd)
                    and not p.lower().endswith((".dll", ".mui", ".nls", ".exe"))
                )
                if ret_addr and (self.match_target(p) or ov_key is not None or (self.args.mode == "io_trace" and ev is not None) or track_loose_miss):
                    self.add_ret_bp(ret_addr, tid, ("CreateFile_ret", tid, p, ev, ov_key, api_name))
        elif api_name in self.PROBE_APIS:
            p = read_wstr(self.h_proc, args[0]) if api_name.endswith("W") else read_cstr(self.h_proc, args[0])
            if p:
                self.record_io_event(api_name, p, ctx)
        elif api_name == "CloseHandle":
            self.open_handles.pop(args[0], None)
        elif api_name == "SetFilePointer":
            h = args[0]
            if h in self.open_handles:
                dist_lo = ctypes.c_int32(args[1]).value
                method = args[3]
                if method == 0:
                    self.open_handles[h]["offset"] = max(0, dist_lo)
                elif method == 1:
                    self.open_handles[h]["offset"] = max(0, self.open_handles[h]["offset"] + dist_lo)
        elif api_name == "SetFilePointerEx":
            h = args[0]
            if h in self.open_handles:
                if self.is_wow64:
                    # stdcall 32-bit: LARGE_INTEGER takes two 32-bit stack slots (Low, High), followed by lpNewFilePointer, dwMoveMethod
                    dist = struct.unpack("<q", struct.pack("<II", args[1], args[2]))[0]
                    method = args[4]
                else:
                    dist = struct.unpack("<q", struct.pack("<Q", args[1]))[0]
                    method = args[3]
                if method == 0:
                    self.open_handles[h]["offset"] = max(0, dist)
                elif method == 1:
                    self.open_handles[h]["offset"] = max(0, self.open_handles[h]["offset"] + dist)
        elif api_name == "ReadFile":
            h, buf_ptr, to_read, nread_ptr = args[0], args[1], args[2], args[3]
            info = self.open_handles.get(h)
            if info and ret_addr and (self.match_target(info["path"]) or info.get("ov_key") is not None):
                cur_off = info["offset"]
                if cur_off >= self.args.min_offset and (self.args.max_offset < 0 or cur_off <= self.args.max_offset):
                    if to_read >= self.args.min_size:
                        self.add_ret_bp(
                            ret_addr,
                            tid,
                            ("ReadFile_ret", tid, h, info["path"], cur_off, buf_ptr, to_read, nread_ptr, info.get("ov_key")),
                        )

    def handle_ret_bp(self, tid: int, h_thread, ctx, meta):
        kind = meta[0]
        if kind == "CreateFile_ret":
            _, orig_tid, p, ev, ov_key, create_api = meta
            if tid != orig_tid:
                return
            handle_val = ctx.Eax if self.is_wow64 else ctx.Rax
            invalid = 0xFFFFFFFF if self.is_wow64 else 0xFFFFFFFFFFFFFFFF
            ok_handle = bool(handle_val and handle_val != invalid)
            if ev is not None:
                ev["opened"] = ok_handle
            if ok_handle:
                self.open_handles[handle_val] = {"path": p, "offset": 0, "ov_key": ov_key}
                if ov_key and ov_key in self.overlay_watch_map:
                    self.overlay_watch_map[ov_key]["opened"] += 1
            else:
                low = (p or "").lower()
                is_overlay = ov_key is not None
                if is_overlay or (is_relative_or_sandbox_probe_path(p, self.cwd) and not low.endswith((".dll", ".mui", ".nls", ".exe"))):
                    c_va = ev.get("callers_va", []) if isinstance(ev, dict) else []
                    c_static = ev.get("callers_static_va", []) if isinstance(ev, dict) else []
                    if not c_va and not c_static:
                        c_va, c_static = self.capture_main_callers(ctx)
                    has_filter = bool((self.args.target_filter or "").strip())
                    self.record_loose_probe_bucket(
                        f"{create_api}:miss",
                        p,
                        self.match_target(p),
                        has_filter,
                        is_overlay,
                        c_va,
                        c_static,
                    )
        elif kind == "ReadFile_ret":
            _, orig_tid, h, p, cur_off, buf_ptr, to_read, nread_ptr, ov_key = meta
            if tid != orig_tid:
                return
            ok_ret = ctx.Eax if self.is_wow64 else ctx.Rax
            actual_read = to_read
            if nread_ptr:
                raw_n = read_mem(self.h_proc, nread_ptr, 4)
                if len(raw_n) == 4:
                    actual_read = struct.unpack("<I", raw_n)[0]
            if h in self.open_handles and ok_ret:
                self.open_handles[h]["offset"] = cur_off + actual_read
            if ok_ret and ov_key and ov_key in self.overlay_watch_map:
                self.overlay_watch_map[ov_key]["read_calls"] += 1
                self.overlay_watch_map[ov_key]["read_bytes"] += int(actual_read or 0)
            sample = read_mem(self.h_proc, buf_ptr, min(32, actual_read))
            self.record_io_event(
                "ReadFile",
                p,
                ctx,
                {
                    "file_offset": cur_off,
                    "requested": to_read,
                    "actual_read": actual_read,
                    "buf_addr": hex(buf_ptr),
                    "head_hex": sample.hex(),
                },
            )
            if (
                self.args.mode == "read_watch"
                and not self.watch_armed
                and ok_ret
                and actual_read > self.args.watch_offset
            ):
                waddr = buf_ptr + self.args.watch_offset
                before = read_mem(self.h_proc, waddr, 32)
                prev_start = max(buf_ptr, waddr - 16)
                prev_len = max(0, waddr - prev_start)
                prev16_before = read_mem(self.h_proc, prev_start, prev_len).hex() if prev_len > 0 else ""
                self.watch_armed = True
                self.watch_buf_base = buf_ptr
                self.watch_addr = waddr
                self.watch_before_hex = before.hex()
                self.watch_prev16_before_hex = prev16_before
                self.watch_file = p
                self.watch_read_offset = cur_off + self.args.watch_offset
                ctx.Dr0 = waddr & (0xFFFFFFFF if self.is_wow64 else 0xFFFFFFFFFFFFFFFF)
                # Enable DR0 local (bit 0), RW access (11b at bits 16..17), length 4 bytes (11b at bits 18..19) -> 0x000F0001
                ctx.Dr7 = (ctx.Dr7 & ~0x000F0003) | 0x000F0001
                ctx.Dr6 = 0
                set_thread_ctx(h_thread, ctx, self.is_wow64)

    def handle_hw_watch(self, h_thread, ctx, exc_addr: int):
        hit_count = self.watch_hit_count_by_va.get(exc_addr, 0)
        after = read_mem(self.h_proc, self.watch_addr, 32).hex()
        prev_start = max(self.watch_buf_base, self.watch_addr - 16)
        prev_len = max(0, self.watch_addr - prev_start)
        prev16 = read_mem(self.h_proc, prev_start, prev_len).hex() if prev_len > 0 else ""
        prev_state = self.watch_last_state_by_va.get(exc_addr)
        should_record = hit_count == 0 or (
            hit_count < 2 and prev_state is not None and (after, prev16) != prev_state
        )
        if should_record:
            self.watch_hit_count_by_va[exc_addr] = hit_count + 1
            self.watch_last_state_by_va[exc_addr] = (after, prev16)
            mod = self.find_module_for_va(exc_addr)
            mod_name = mod.get("name", "") if mod else ""
            rva_hex = hex(exc_addr - mod["base"]) if mod else None
            callers_va, callers_static = self.capture_main_callers(ctx)
            if self.is_wow64:
                regs = {
                    "eax": hex(ctx.Eax),
                    "ecx": hex(ctx.Ecx),
                    "edx": hex(ctx.Edx),
                    "ebx": hex(ctx.Ebx),
                    "esi": hex(ctx.Esi),
                    "edi": hex(ctx.Edi),
                }
            else:
                regs = {
                    "rax": hex(ctx.Rax),
                    "rcx": hex(ctx.Rcx),
                    "rdx": hex(ctx.Rdx),
                    "rbx": hex(ctx.Rbx),
                    "rsi": hex(ctx.Rsi),
                    "rdi": hex(ctx.Rdi),
                }
            self.watch_hits.append(
                {
                    "insn_va": hex(exc_addr),
                    "static_va": self.to_static_main_va(exc_addr),
                    "module": mod_name,
                    "rva": rva_hex,
                    "in_main_exe": self.in_main_exec(exc_addr),
                    "callers_va": callers_va,
                    "callers_static_va": callers_static,
                    "regs": regs,
                    "prev16_hex": prev16,
                    "after_hex": after,
                    "changed_from_read": after != self.watch_before_hex,
                }
            )
        # Clear DR6 status and set Resume Flag (RF bit 16) to skip re-triggering on same instruction
        ctx.Dr6 = 0
        ctx.EFlags |= 0x10000
        if len(self.watch_hits) >= self.args.max_hits:
            ctx.Dr7 &= ~0x3
        set_thread_ctx(h_thread, ctx, self.is_wow64)

    def capture_full_regs(self, ctx) -> dict:
        if self.is_wow64:
            return {
                "eax": ctx.Eax,
                "ecx": ctx.Ecx,
                "edx": ctx.Edx,
                "ebx": ctx.Ebx,
                "esp": ctx.Esp,
                "ebp": ctx.Ebp,
                "esi": ctx.Esi,
                "edi": ctx.Edi,
                "eip": ctx.Eip,
                "eflags": ctx.EFlags,
            }
        return {
            "rax": ctx.Rax,
            "rcx": ctx.Rcx,
            "rdx": ctx.Rdx,
            "rbx": ctx.Rbx,
            "rsp": ctx.Rsp,
            "rbp": ctx.Rbp,
            "rsi": ctx.Rsi,
            "rdi": ctx.Rdi,
            "r8": ctx.R8,
            "r9": ctx.R9,
            "r10": ctx.R10,
            "r11": ctx.R11,
            "r12": ctx.R12,
            "r13": ctx.R13,
            "r14": ctx.R14,
            "r15": ctx.R15,
            "rip": ctx.Rip,
            "eflags": ctx.EFlags,
        }

    def capture_stack_top(self, ctx, count: int = 8) -> list:
        sp = ctx.Esp if self.is_wow64 else ctx.Rsp
        raw = read_mem(self.h_proc, sp, self.ptr_size * count)
        out = []
        fmt = "<I" if self.ptr_size == 4 else "<Q"
        for i in range(0, len(raw) - self.ptr_size + 1, self.ptr_size):
            val = struct.unpack_from(fmt, raw, i)[0]
            slot = {"offset": hex(i), "value": hex(val)}
            if self.in_main_exec(val):
                s_va = self.to_static_main_va(val)
                if s_va:
                    slot["static_va"] = s_va
            out.append(slot)
        return out

    def arm_va_snapshot_bps(self):
        if self.va_bps_armed:
            return
        self.va_bps_armed = True
        if not self.main_mod:
            for raw_va in (getattr(self.args, "va", None) or [])[:16]:
                self.va_unresolved.append({"input": raw_va, "reason": "main module unavailable"})
            return
        seen_runtime = set()
        for raw_va in (getattr(self.args, "va", None) or [])[:16]:
            try:
                spec = parse_va_spec(raw_va)
            except ValueError as ex:
                self.va_unresolved.append({"input": raw_va, "reason": str(ex)})
                continue
            runtime_va = resolve_va_spec(
                spec,
                self.main_mod["base"],
                self.main_mod["end"],
                self.preferred_image_base,
            )
            if runtime_va is None or not (self.main_mod["base"] <= runtime_va < self.main_mod["end"]):
                self.va_unresolved.append({"input": raw_va, "reason": "VA/RVA out of main image bounds"})
                continue
            if runtime_va in seen_runtime:
                continue
            seen_runtime.add(runtime_va)
            static_va = self.to_static_main_va(runtime_va)
            if self.add_bp(runtime_va, "va_snapshot", {"raw": raw_va, "static_va": static_va}):
                self.va_armed.append({"input": raw_va, "va": hex(runtime_va), "static_va": static_va})
            else:
                self.va_unresolved.append({"input": raw_va, "reason": "failed to patch INT3 breakpoint"})

    def handle_va_snapshot(self, tid: int, h_thread, ctx, exc_addr: int, meta):
        raw_regs = self.capture_full_regs(ctx)
        regs_hex = {k: hex(v) for k, v in raw_regs.items()}
        callers_va, callers_static = self.capture_main_callers(ctx)
        stack_top = self.capture_stack_top(ctx, 8)
        exprs = list(getattr(self.args, "mem_expr", None) or [])
        if not exprs:
            exprs = (
                ["eax", "ecx", "edx", "esi", "edi", "[esp+4]", "[esp+8]", "[esp+0xc]"]
                if self.is_wow64
                else ["rcx", "rdx", "r8", "r9", "rax", "rsi", "rdi"]
            )
        dump_bytes = max(16, min(512, int(getattr(self.args, "dump_bytes", 64) or 64)))
        mem_dumps = []
        for expr in exprs[:8]:
            addr = eval_mem_expr(expr, raw_regs, self.ptr_read)
            if addr is None:
                continue
            raw_mem = read_mem(self.h_proc, addr, dump_bytes)
            if not raw_mem:
                continue
            preview = decode_mem_preview(raw_mem)
            mem_dumps.append({"expr": expr, "addr": hex(addr), **preview})

        hit_num = self.va_hit_count_by_addr.get(exc_addr, 0) + 1
        self.va_hit_count_by_addr[exc_addr] = hit_num
        self.va_snapshots.append(
            {
                "input": meta.get("raw") if isinstance(meta, dict) else None,
                "va": hex(exc_addr),
                "static_va": (meta.get("static_va") if isinstance(meta, dict) else None)
                or self.to_static_main_va(exc_addr),
                "hit_index": hit_num,
                "tid": tid,
                "regs": regs_hex,
                "stack_top": stack_top,
                "callers_va": callers_va,
                "callers_static_va": callers_static,
                "mem_dumps": mem_dumps,
            }
        )

        if self.is_wow64:
            ctx.Eip = exc_addr
        else:
            ctx.Rip = exc_addr
        if len(self.va_snapshots) >= self.args.max_hits or hit_num >= self.va_per_addr_cap:
            self.remove_bp(exc_addr)
            set_thread_ctx(h_thread, ctx, self.is_wow64)
        else:
            orig = self.bps.get(exc_addr)
            if orig is not None:
                write_mem(self.h_proc, exc_addr, orig)
                ctx.EFlags |= 0x100
                set_thread_ctx(h_thread, ctx, self.is_wow64)
                self.pending_step[tid] = exc_addr
            else:
                set_thread_ctx(h_thread, ctx, self.is_wow64)

    def run(self):
        sa_job = k32.CreateJobObjectW(None, None)
        if not sa_job:
            raise OSError(ctypes.get_last_error(), "CreateJobObjectW failed")
        self.h_job = sa_job
        jinfo = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        jinfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not k32.SetInformationJobObject(
            self.h_job, JobObjectExtendedLimitInformation, ctypes.byref(jinfo), ctypes.sizeof(jinfo)
        ):
            raise OSError(ctypes.get_last_error(), "SetInformationJobObject failed")

        si = STARTUPINFOW()
        si.cb = ctypes.sizeof(STARTUPINFOW)
        pi = PROCESS_INFORMATION()
        flags = DEBUG_ONLY_THIS_PROCESS | CREATE_SUSPENDED | CREATE_NO_WINDOW
        ok = k32.CreateProcessW(
            self.args.exe,
            None,
            None,
            None,
            False,
            flags,
            None,
            self.args.cwd,
            ctypes.byref(si),
            ctypes.byref(pi),
        )
        if not ok:
            raise OSError(ctypes.get_last_error(), f"CreateProcessW failed for {self.args.exe}")

        self.h_proc = pi.hProcess
        self.threads[pi.dwThreadId] = pi.hThread
        k32.AssignProcessToJobObject(self.h_job, self.h_proc)

        wow = wintypes.BOOL(False)
        k32.IsWow64Process(self.h_proc, ctypes.byref(wow))
        self.is_wow64 = bool(wow.value)
        self.ptr_size = 4 if self.is_wow64 else 8
        k32.ResumeThread(pi.hThread)

        deadline = time.monotonic() + self.args.timeout_sec
        stop_reason = "completed"
        seen_init_bp = False
        seen_wow64_init_bp = False
        ev = DEBUG_EVENT()

        while True:
            rem_ms = int((deadline - time.monotonic()) * 1000)
            if rem_ms <= 0:
                stop_reason = "timeout"
                break
            if not k32.WaitForDebugEvent(ctypes.byref(ev), min(rem_ms, 250)):
                continue

            code = ev.dwDebugEventCode
            tid = ev.dwThreadId
            cont_status = DBG_CONTINUE

            if code == CREATE_PROCESS_DEBUG_EVENT:
                cp = ev.u.CreateProcessInfo
                base = ctypes.c_void_p(cp.lpBaseOfImage).value
                self.main_mod = parse_pe_module_info(self.h_proc, base)
                if self.main_mod:
                    self.main_mod["name"] = os.path.basename(self.args.exe)
                    self.modules.append(self.main_mod)
                if cp.hFile:
                    k32.CloseHandle(cp.hFile)
            elif code == CREATE_THREAD_DEBUG_EVENT:
                self.threads[tid] = ev.u.CreateThread.hThread
            elif code == EXIT_THREAD_DEBUG_EVENT:
                self.threads.pop(tid, None)
                self.pending_step.pop(tid, None)
                for r_addr in list(self.ret_waiters.keys()):
                    w = self.ret_waiters.get(r_addr)
                    if w and tid in w:
                        w.pop(tid, None)
                        if not w:
                            self.ret_waiters.pop(r_addr, None)
                            if self.bp_handlers.get(r_addr, (None, None))[0] == "ret":
                                self.remove_bp(r_addr)
            elif code == LOAD_DLL_DEBUG_EVENT:
                self.on_load_dll(ev.u.LoadDll)
            elif code == EXIT_PROCESS_DEBUG_EVENT:
                stop_reason = f"process_exit:{ev.u.ExitProcess.dwExitCode}"
                k32.ContinueDebugEvent(ev.dwProcessId, tid, DBG_CONTINUE)
                break
            elif code == EXCEPTION_DEBUG_EVENT:
                exc = ev.u.Exception.ExceptionRecord
                exc_code = exc.ExceptionCode
                exc_addr = ctypes.c_void_p(exc.ExceptionAddress).value or 0
                h_thread = self.threads.get(tid) or k32.OpenThread(THREAD_ALL_ACCESS, False, tid)
                if h_thread:
                    self.threads[tid] = h_thread

                if exc_code in (EXCEPTION_BREAKPOINT, STATUS_WX86_BREAKPOINT):
                    if exc_addr in self.bps and h_thread:
                        ctx, _holder = get_thread_ctx(h_thread, self.is_wow64)
                        kind, meta = self.bp_handlers.get(exc_addr, (None, None))
                        if kind == "api":
                            self.handle_api_entry(tid, h_thread, ctx, meta)
                            # Re-wind IP to exc_addr, restore orig byte temporarily, single-step
                            if self.is_wow64:
                                ctx.Eip = exc_addr
                            else:
                                ctx.Rip = exc_addr
                            orig = self.bps[exc_addr]
                            write_mem(self.h_proc, exc_addr, orig)
                            ctx.EFlags |= 0x100  # Trap Flag
                            set_thread_ctx(h_thread, ctx, self.is_wow64)
                            self.pending_step[tid] = exc_addr
                        elif kind == "ret":
                            waiters = self.ret_waiters.get(exc_addr)
                            matched_meta = None
                            if waiters and tid in waiters and waiters[tid]:
                                matched_meta = waiters[tid].pop()
                                if not waiters[tid]:
                                    del waiters[tid]
                                if not waiters:
                                    self.ret_waiters.pop(exc_addr, None)
                            if matched_meta is not None:
                                self.handle_ret_bp(tid, h_thread, ctx, matched_meta)
                            if self.is_wow64:
                                ctx.Eip = exc_addr
                            else:
                                ctx.Rip = exc_addr
                            if self.ret_waiters.get(exc_addr):
                                # Other thread(s) (or outer call) still await this ret_addr BP:
                                # restore orig byte, single-step this thread, and re-arm 0xCC.
                                orig = self.bps[exc_addr]
                                write_mem(self.h_proc, exc_addr, orig)
                                ctx.EFlags |= 0x100  # Trap Flag
                                set_thread_ctx(h_thread, ctx, self.is_wow64)
                                self.pending_step[tid] = exc_addr
                            else:
                                self.remove_bp(exc_addr)
                                set_thread_ctx(h_thread, ctx, self.is_wow64)
                        elif kind == "va_snapshot":
                            self.handle_va_snapshot(tid, h_thread, ctx, exc_addr, meta)
                    elif exc_code == EXCEPTION_BREAKPOINT and not seen_init_bp:
                        seen_init_bp = True
                        if not self.is_wow64 and self.args.mode == "va_snapshot":
                            self.arm_va_snapshot_bps()
                        cont_status = DBG_CONTINUE
                    elif self.is_wow64 and exc_code == STATUS_WX86_BREAKPOINT and not seen_wow64_init_bp:
                        seen_wow64_init_bp = True
                        if self.args.mode == "va_snapshot" and not self.va_bps_armed:
                            self.arm_va_snapshot_bps()
                        cont_status = DBG_CONTINUE
                    else:
                        cont_status = DBG_EXCEPTION_NOT_HANDLED if ev.u.Exception.dwFirstChance else DBG_CONTINUE
                elif exc_code in (EXCEPTION_SINGLE_STEP, STATUS_WX86_SINGLE_STEP) and h_thread:
                    ctx, _holder = get_thread_ctx(h_thread, self.is_wow64)
                    if tid in self.pending_step:
                        restore_addr = self.pending_step.pop(tid)
                        if restore_addr in self.bps:
                            write_mem(self.h_proc, restore_addr, b"\xcc")
                        ctx.EFlags &= ~0x100
                        set_thread_ctx(h_thread, ctx, self.is_wow64)
                    elif self.watch_armed and (ctx.Dr6 & 0x1):
                        self.handle_hw_watch(h_thread, ctx, exc_addr)
                    else:
                        cont_status = DBG_EXCEPTION_NOT_HANDLED
                else:
                    cont_status = DBG_EXCEPTION_NOT_HANDLED

            k32.ContinueDebugEvent(ev.dwProcessId, tid, cont_status)

            if self.args.mode == "va_snapshot":
                init_bp_done = seen_wow64_init_bp if self.is_wow64 else seen_init_bp
                if init_bp_done and self.va_bps_armed and len(self.va_armed) == 0:
                    stop_reason = "no_va_breakpoints_armed"
                    break
                if len(self.va_snapshots) >= self.args.max_hits:
                    stop_reason = "va_snapshots_collected"
                    break
            if self.args.mode == "read_watch" and len(self.watch_hits) >= self.args.max_hits:
                stop_reason = "watch_hits_collected"
                break
            has_filter = bool((self.args.target_filter or "").strip())
            io_target_count = self.matched_events_count if has_filter else len(self.events)
            if self.args.mode == "io_trace" and io_target_count >= self.args.max_events:
                stop_reason = "max_events_collected"
                break

        loose_combined = (self.loose_probes_matched + self.loose_probes_unmatched)[: self.LOOSE_PROBES_CAP]
        return {
            "ok": True,
            "supported": True,
            "mode": self.args.mode,
            "arch": "x86" if self.is_wow64 else "x64",
            "stop_reason": stop_reason,
            "main_image_base": hex(self.main_mod["base"]) if self.main_mod else None,
            "preferred_image_base": hex(self.preferred_image_base) if self.preferred_image_base is not None else None,
            "hooked_apis": sorted(self.api_hooked),
            "loose_file_probes": loose_combined,
            "total_loose_probes": self.total_loose_probes,
            "io_events": self.events[: self.IO_EVENTS_RETURN_CAP],
            "total_io_events": self.total_io_events,
            "overlay_access": list(self.overlay_watch_map.values()),
            "os_noise_skipped": self.os_noise_skipped,
            "read_watch": {
                "armed": self.watch_armed,
                "file": self.watch_file,
                "read_offset": self.watch_read_offset,
                "watch_addr": hex(self.watch_addr) if self.watch_addr else None,
                "prev16_before_hex": self.watch_prev16_before_hex,
                "before_hex": self.watch_before_hex,
                "hits": self.watch_hits,
            },
            "va_snapshot": {
                "requested_vas": list(getattr(self.args, "va", None) or []),
                "armed_vas": self.va_armed,
                "unresolved_vas": self.va_unresolved,
                "hits": self.va_snapshots,
            },
        }

    def close(self):
        if self.h_job:
            try:
                k32.TerminateJobObject(self.h_job, 0)
            except Exception:
                pass
            k32.CloseHandle(self.h_job)
            self.h_job = None


def main():
    parser = argparse.ArgumentParser(description="Controlled Win32 API & DR0 hardware-breakpoint tracer")
    parser.add_argument("--exe", required=True)
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--mode", choices=["io_trace", "read_watch", "va_snapshot"], default="io_trace")
    parser.add_argument("--target-filter", default="")
    parser.add_argument("--overlay-root", default="")
    parser.add_argument("--watch-overlay-file", action="append", default=[])
    parser.add_argument("--min-offset", type=int, default=0)
    parser.add_argument("--max-offset", type=int, default=-1)
    parser.add_argument("--min-size", type=int, default=1)
    parser.add_argument("--watch-offset", type=int, default=0)
    parser.add_argument("--va", action="append", default=[])
    parser.add_argument("--mem-expr", action="append", default=[])
    parser.add_argument("--dump-bytes", type=int, default=64)
    parser.add_argument("--max-events", type=int, default=120)
    parser.add_argument("--max-hits", type=int, default=12)
    parser.add_argument("--timeout-sec", type=int, default=20)
    args = parser.parse_args()

    tracer = Win32Tracer(args)
    try:
        res = tracer.run()
    except Exception as ex:
        res = {"ok": False, "supported": True, "error": str(ex)}
    finally:
        tracer.close()
    print(json.dumps(res, ensure_ascii=False))
    return 0 if res.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
