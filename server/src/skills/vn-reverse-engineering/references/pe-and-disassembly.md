# PE 布局、动态追踪、静态内存与消费端反汇编

配合使用 `vn_re_inspect`（`pe_overview`、`xrefs`、`disasm`）、`vn_re_trace`（`io_trace`、`read_watch`）及只读 `pefile`/`capstone`，追踪游戏可执行文件如何定位、解密、解压与寻址脚本文本。

## 1. 动静结合定位法（`vn_re_trace` -> `vn_re_inspect`）

遵循经典 Galgame 逆向实战路线：

1. **先从文件 I/O 源头动态追踪（`vn_re_trace`）**：
   - 任何引擎读取自有封包都必然经过 Win32 文件 API（`CreateFileA/W`、`ReadFile`、`GetFileAttributesA/W`、`FindFirstFileW`）。
   - 先跑 `vn_re_trace(mode="io_trace")`，检查引擎打开封包前是否探测散文件覆盖，并捕获主 `.exe` 内精确的 `ReadFile` 偏移、长度与调用方 VA。
   - 再跑 `vn_re_trace(mode="read_watch", targetFilter="<archive>")`，直接在 `ReadFile` 目标缓冲区上下 `DR0` 硬件读写观察点。首批命中 `DR0`（并改写缓冲区字节）的指令将直指解密/解压例程 VA 与调用栈，无需在数 MB 的 `.text` 中大海捞针。
2. **用 `vn_re_inspect` 补齐静态上下文**：
   - 先运行 `pe_overview`，查看节表、`ImageBase`、Win32 文件/文本 API 的 IAT 槽位与 C++ RTTI 类名（`.?AV...@@`）。
   - 对字符串字面量、Win32 API 或 `vn_re_trace` 捕获的调用方 VA 运行 `xrefs`。
   - 调用 `disasm(..., neighbors=true)` 对目标 VA 做带 IAT/字符串自动注释的反汇编，并一并发现 `+/-0x600` 范围内的兄弟函数。
3. **聚焦输入输出、邻近局部性与两步式算法转写**：
   - 编译器生成的同一子系统辅助/成员函数（如加载器、XOR 解码器、解压器）通常在 `.text` 中连续排布。
   - 遇到充斥大量 MSVC C++ 模板样板代码（`std::wstring`/`std::vector`）的函数时，先验证其输入/输出缓冲区与调用方入参，避免深陷每个内部工具指令。
   - **两步式算法转写**：先将反汇编循环 **1:1 逐指令字面转写为 Python**（精确对齐移位、掩码、符号扩展与循环边界）并跑通字节 Oracle，通过后再重构为高级可读代码。
   - **MSVC STL 样板与尾调用序言指纹**：识别后直接跳过标准库拷贝封装，勿在其内部纠缠：
     - `std::string` SSO 容量判断：`cmp qword ptr [reg+0x18], 0xf`（x64）/ `cmp dword ptr [reg+0x14], 0xf`（x86）。
     - `std::_Tree` / `std::map` `_Isnil` 哨兵判断：`cmp byte ptr [reg+0x19], 0`（x64）/ `cmp byte ptr [reg+0xd], 0`（x86）。
     - `memcpy` / 分配器拷贝包装：沿主模块调用栈回溯调用方（`callers_static_va`）定位真正的业务消费者。
     - `int3`（`0xCC`）填充后的函数入口：紧接 `0xCC` 填充下方的合法序言前，前一个函数可能是以尾调用 `jmp [rax+...]` 结束而非 `ret`。

## 2. PE VA / RVA / 文件偏移不变量

- **严禁假设 `file_offset + ImageBase == VA` 或 `RVA == file_offset`。** 节区内存对齐（`SectionAlignment`，通常 `0x1000`）与磁盘文件对齐（`FileAlignment`，通常 `0x200` 或 `0x400`）几乎总是不相等。
- 始终通过 `pefile`（`pe.get_offset_from_rva(rva)`、`pe.get_rva_from_offset(fo)`、`ImageBase = pe.OPTIONAL_HEADER.ImageBase`）或 `vn_re_inspect` 换算地址：
  - `VA = ImageBase + RVA`
  - 反汇编**之前**务必确认 `RVA` 落在可执行节区（`IMAGE_SCN_MEM_EXECUTE`，通常为 `.text`）内；反汇编 `.rdata`/`.data` 只会产出看似合理的垃圾指令。
- 在 x86-32 下，立即数指针（`push imm32`）与间接 IAT 调用（`call dword ptr [imm32]`，操作码 `FF 15`）编码的是 **VA**（`ImageBase + RVA`）。在 x86-64 下，需检查 RIP 相对寻址偏移（`[rip + disp32]`）。

## 3. 高信号静态锚点（动态追踪不可用时）

1. **IAT 与延迟加载导入表**：
   - 文件 I/O：`CreateFileA/W`、`ReadFile`、`GetFileSizeEx`、`SetFilePointer`、`MapViewOfFile`、`_wfopen`。
   - 编码、字体与区域校验：`MultiByteToWideChar`、`WideCharToMultiByte`、`TextOutW`、`GetGlyphOutlineW`、`CreateFontA/W`、`CreateFontIndirectA/W`、`EnumFontFamiliesExA/W`、`GetACP`、`GetSystemDefaultLCID`、`IsDBCSLeadByte`、`IsDBCSLeadByteEx`。
2. **精确 `.rdata` 字符串交叉引用**：封包名（`Scene.pck`、`.arc`、`Gameexe.dat`）、断言/错误字面量（`failed to decompress`、日文报错信息），需同时覆盖 UTF-16LE、UTF-8 与 CP932。
3. **C++ RTTI（`.?AV...@@`）与虚函数表（VTables）**：快速暴露封包/场景管理器类名及虚函数调用槽位。
4. **导出表与资源元数据**：在断言 UI 文本只存在于脚本之前，先检查 PE 导出表与资源节（Resources）。

## 4. CP932 -> GBK 硬编码范围校验与半动态 Hook

- **硬编码 Shift-JIS 字节范围校验**：若汉化后的 GBK 文本出现字形截断或局部乱码，而 UTF-16/CP932 解码本身看似正常，须检查文本渲染与自动换行函数是否存在硬编码 Shift-JIS 边界判断——首字节 `0x81–0x9F` / `0xE0–0xEF`、尾字节 `0x40–0xFC` 且排除 `0x7F`（而 GBK 首字节为 `0x81–0xFE`、尾字节为 `0x40–0xFE`）。
- **文件级半动态替换优于文本级 Hook**：若封包静态回包过于复杂，优先 Hook 文件读取后/解密后的内存缓冲区（在内存中整体替换解密后的脚本缓冲区），避免 Hook 单次文本绘制调用导致回看历史（Backlog）与存档状态失步。
- **跨 CRT 分配器安全**：当 Hook DLL 扩容一块后续将由游戏主程序 `free`/`delete` 释放的缓冲区时，严禁使用 Hook DLL 自身 CRT 的 `malloc`/`new` 分配替换内存（不同 MSVC CRT 堆在释放时会直接崩溃）；必须复用游戏主程序自身的分配器槽位，或使用匹配的 Win32 堆（`HeapAlloc` / `VirtualAlloc`）。

## 5. 静态内存 vs 原始磁盘文件字节

- **加载器修正与未初始化区间**：当节区满足 `Misc_VirtualSize > SizeOfRawData`（`.bss`）或某 `.data` 槽位读出 `0x00000000` 时，该槽位是在运行时由构造函数或密钥派生例程填充的——在追踪写入方交叉引用（或用 `vn_re_trace` 观测实时内存）之前，切勿将未读区间当成零填充，也切勿断言密钥不存在。
- **读取边界核验**：对照 `SizeOfRawData` 校验切片长度；被截断的读取代表覆盖不全，而非末尾补零。
- **加壳/保护二进制**：`.text` 高熵（`> 7.2`）叠加极少导入函数通常意味着加壳；切勿把脱壳存根（unpacker stub）指令误认为脚本解析逻辑。
- **非连续函数与间接调用**：编译器优化会拆分冷代码段并通过虚表/函数指针分发；在宣称某槽位仅运行时存在前，先核实其存放的是 `.text` VA 还是未初始化的 `.data` 槽位。

## 6. 消费端寻址实证（编写 `apply.py` / 写回逻辑前必做）

在假设译文可以改变字节长度之前：

1. 定位脚本 VM / 加载器中从已解包脚本或字符串池读取字符串槽位的例程。
2. 从反汇编指令中实证消费端采用哪种字符串寻址方式：
   - **记录索引（Record Index）**：经由 `(offset, length)` 索引表按 `strings[idx]` 寻址——只要重算偏移/长度表及下游节区偏移，即可安全支持变长字符串；
   - **直接字节/码元偏移或内嵌指针**：必须原子化重定位所有字节码/表项中的引用，或保持槽位布局不变。
3. 将寻址指令的精确 `VA` / `file offset` 证据记录在 `.papercup/research/<engine>/01-layout.md`。
