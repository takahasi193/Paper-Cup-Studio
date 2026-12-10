---
name: engine-nexas-pacf
description: 面向 NeXAS PACF（.pac）视觉小说的通用解包、回包、脚本/UI 提取与安全原子写回技能（.binu8/.bin 0x1C 文本池 + .lngt 语言表）。
source-engine: nexas-pacf
evidence: 已通过零版权合成 PACF（zstd + XOR 0xFF MSB-first Huffman TOC）+ 0x1C 文本池 + .lngt 回环夹具验证
---

面向 **NeXAS PACF** 引擎的已验证容器、提取与写回技能（`.pac` 封包采用 zstd 条目压缩与尾部 `^ 0xFF` MSB-first 静态 Huffman 76 字节 TOC，配合 `.binu8`/`.bin` `0x1C` 文本池与 `.lngt` UI 语言表）。

## 容器格式（`unpack.py` / `repack.py`）

- **头部（12 字节）**：`magic`（`PACF` 或 `PAC\x00`）、`uint32 LE count`、`uint32 LE pack_type`（`7` = zstd、`3`/`4` = zlib、`0` = raw）。
- **条目载荷**：从字节偏移 `12` 开始连续存放的压缩载荷。
- **尾部 TOC**：
  - 末尾 4 字节（`uint32 LE`）：压缩后 TOC 的字节长度。
  - 其前的 TOC 流：经 XOR `0xFF` 混淆的 MSB-first 静态 Huffman 比特流，解压后为 `count * 76` 字节。
  - 每条 76 字节 TOC 记录包含：64 字节 NUL 填充文件名（`utf-8` / `cp932`）、`uint32 LE offset`、`uint32 LE unpacked_size`、`uint32 LE packed_size`。
- `repack.py` 自动忽略点文件（如 `.skill-manifest.json`）与 `*.bak`，干净重算每个偏移/大小及尾部 Huffman TOC，且零写出伴生文件。

## 文本提取（`extract.py`）

- 解析 `.binu8`/`.bin` 编译型脚本（支持 `0x1C` 带头文本池、块标签 `0x1C` 文本池、`VER\x00` + 代码流 + 文本池，以及直接代码流 + 文本池），输出为 `kind="say"` 行。
- 解析按行组织的 `.lngt` UI/系统表，输出为 `kind="system"` 行。
- **TOC 跳转目标护栏**：构建全部已解包文件名及去扩展名词干（stem）的归一化集合，自动跳过与 TOC 条目匹配的脚本字符串（即使包含日文字符），确保场景切换永不中断或黑屏。
- 过滤资源/媒体文件名、纯 ASCII 标识符与控件/对象查找字符串。

## 安全写回（`apply.py`）

- 写盘前在内存中预校验每条 JSONL 记录与脚本槽位（通过临时文件 + `os.replace` 执行两阶段原子替换）。
- 写出 `row["target"]`（仅当 `target` 缺失或为空时回退至 `row["source"]`），并遵守 `PAPERCUP_TARGET_ENCODING`。
- 针对变长译文干净更新 `.binu8`/`.bin` 的 `0x1C` 文本池/块长度头，不干扰字节码索引或未修改字符串。
- 保留 `.lngt` 原始 BOM、换行符风格（`\r\n` vs `\n`）、空行及必需的**末尾空行**。
- 绝不向目标目录写入 `.papercup-*.json` 或任何其他辅助伴生文件。

## 内联控制代码

NeXAS 对白字符串使用 `@n`（换行）、`@k`/`@p`（暂停/翻页）、`@r<base>@<reading>@`（注音）以及 `<...>` 等内联标记。翻译期间必须原样保留全部控制标签。
