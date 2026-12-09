#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(ROOT_DIR, 'server');
const WEB_DIR = path.join(ROOT_DIR, 'web');

export function readAppVersion(rootDir = ROOT_DIR) {
  try {
    const raw = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback if root package.json is unavailable
  }
  return '0.0.0-dev';
}

export function parsePortValue(raw, sourceLabel) {
  const str = String(raw ?? '').trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`无效端口 (${sourceLabel}): "${raw}"，需为 1–65535 之间的整数。`);
  }
  const port = Number(str);
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) {
    throw new Error(`端口超出范围 (${sourceLabel}): ${port}，需为 1–65535 之间的整数。`);
  }
  return port;
}

function printHelp() {
  const version = readAppVersion();
  console.log(`
Paper Cup Studio 快速启动器 (v${version})

用法:
  node scripts/start.mjs [选项]

选项:
  --dev               同时启动服务端与 Vite 开发服务器 (热更新模式，打开 http://localhost:5173)
  --rebuild           启动前强制重新构建 server 与 web 生产产物
  --no-open           仅启动服务，不自动打开系统默认浏览器
  --skip-python       跳过 Python 3 及依赖 (Pillow/fontTools/numpy) 的自动检查与准备
  --port=<端口>       指定服务端监听端口 (默认: 3100)
  --workspace=<目录>  指定初始视觉小说工作区目录
  -h, --help          显示帮助信息
`);
}

function isTruthyFlag(val) {
  const norm = String(val ?? '').trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    dev: false,
    rebuild: false,
    open: true,
    skipPython: isTruthyFlag(env.PAPERCUP_SKIP_PYTHON_BOOTSTRAP),
    port: env.PORT !== undefined && String(env.PORT).trim() !== ''
      ? parsePortValue(env.PORT, 'PORT')
      : 3100,
    workspace: env.PAPERCUP_WORKSPACE || '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else if (arg === '--dev') {
      opts.dev = true;
    } else if (arg === '--rebuild') {
      opts.rebuild = true;
    } else if (arg === '--no-open') {
      opts.open = false;
    } else if (arg === '--skip-python') {
      opts.skipPython = true;
    } else if (arg.startsWith('--port=')) {
      opts.port = parsePortValue(arg.slice('--port='.length), '--port');
    } else if (arg === '--port') {
      if (!argv[i + 1]) {
        throw new Error('缺少 --port 参数值。');
      }
      opts.port = parsePortValue(argv[++i], '--port');
    } else if (arg.startsWith('--workspace=')) {
      opts.workspace = arg.slice('--workspace='.length);
    } else if (arg === '--workspace' && argv[i + 1]) {
      opts.workspace = argv[++i];
    }
  }
  return opts;
}

// Pi Agent SDK and its undici dependency declare engines.node >= 22.19.0
// (undici uses zlib.createZstdDecompress, which older 22.x builds lack).
const MIN_NODE = [22, 19, 0];

export function isNodeVersionSupported(version = process.versions.node) {
  const clean = String(version ?? '').trim().replace(/^v/i, '');
  if (!clean) return false;
  const parts = clean.split('.');
  if (parts.length < 2) return false;
  const cur = [0, 1, 2].map((idx) => {
    const m = /^(\d+)/.exec(parts[idx] ?? '0');
    return m ? Number(m[1]) : NaN;
  });
  if (cur.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < MIN_NODE.length; i += 1) {
    if (cur[i] > MIN_NODE[i]) return true;
    if (cur[i] < MIN_NODE[i]) return false;
  }
  return true;
}

function checkNodeVersion() {
  if (!isNodeVersionSupported(process.versions.node)) {
    console.error(`[Paper Cup] 需要 Node.js >= ${MIN_NODE.join('.')}（当前为 v${process.versions.node}）。`);
    console.error(`[Paper Cup] 当前使用的 Node 路径：${process.execPath}`);
    console.error('[Paper Cup] 请升级 Node.js（https://nodejs.org/），或调整 PATH 让较新的 node.exe 排在前面。');
    process.exit(1);
  }
}

const MIN_PYTHON = [3, 9];
const REQUIRED_PYTHON_IMPORTS = ['PIL', 'fontTools', 'numpy'];
const REQUIRED_PYTHON_PACKAGES = ['Pillow', 'fontTools', 'numpy'];

const PYTHON_STANDALONE_TAG = '20261201';
const PYTHON_STANDALONE_VERSION = '3.12.16';
const PYTHON_STANDALONE_BASE_URL =
  'https://github.com/astral-sh/python-build-standalone/releases/download';

const PYTHON_STANDALONE_SPECS = {
  'win32/x64': {
    filename: 'cpython-3.12.16%2B20261201-x86_64-pc-windows-msvc-install_only_stripped.tar.gz',
    sha256: '952f83b16f7e8023bac5e1c48dba9e4c1b9a14d63341eb5433c05869093acb97',
    executableRelativePath: 'python.exe',
  },
  'win32/arm64': {
    filename: 'cpython-3.12.16%2B20261201-aarch64-pc-windows-msvc-install_only_stripped.tar.gz',
    sha256: '78595db52b1583c4be3491581ec4116a0973e3ec22a8f216b6675fbac544fdfd',
    executableRelativePath: 'python.exe',
  },
  'darwin/arm64': {
    filename: 'cpython-3.12.16%2B20261201-aarch64-apple-darwin-install_only_stripped.tar.gz',
    sha256: '36a3944fac60849b70a557f7b3ae6bbe71ffd8776a903b836e9517067de83f65',
    executableRelativePath: path.posix.join('bin', 'python3'),
  },
  'darwin/x64': {
    filename: 'cpython-3.12.16%2B20261201-x86_64-apple-darwin-install_only_stripped.tar.gz',
    sha256: '67787e702e1deee0e5b718668371b122ae3df669298890c47a5a1b03874b1607',
    executableRelativePath: path.posix.join('bin', 'python3'),
  },
  'linux/x64': {
    filename: 'cpython-3.12.16%2B20261201-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz',
    sha256: '9c494efad4224aa6f6ed2e0083ff26abd2a743c6698451fd99758974b453a617',
    executableRelativePath: path.posix.join('bin', 'python3'),
  },
  'linux/arm64': {
    filename: 'cpython-3.12.16%2B20261201-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz',
    sha256: '75e8448caee1ad84d8ed3b923e7f48046da746b5f944acc9ff0834b5d27d4f67',
    executableRelativePath: path.posix.join('bin', 'python3'),
  },
};

export function resolvePythonStandaloneSpec(
  platform = process.platform,
  arch = process.arch,
  env = process.env
) {
  const key = `${platform}/${arch}`;
  const entry = PYTHON_STANDALONE_SPECS[key];
  if (!entry) return null;
  const mirror = typeof env?.PAPERCUP_PYTHON_MIRROR === 'string'
    ? env.PAPERCUP_PYTHON_MIRROR.trim().replace(/\/+$/, '')
    : '';
  const baseUrl = mirror || PYTHON_STANDALONE_BASE_URL;
  return {
    tag: PYTHON_STANDALONE_TAG,
    version: PYTHON_STANDALONE_VERSION,
    platform,
    arch,
    filename: entry.filename,
    url: `${baseUrl}/${PYTHON_STANDALONE_TAG}/${entry.filename}`,
    sha256: entry.sha256,
    executableRelativePath: entry.executableRelativePath,
  };
}

function isRegularFile(filePath) {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function failPythonProbe(error) {
  return {
    ok: false,
    exists: false,
    versionSupported: false,
    version: null,
    executable: null,
    missing: [...REQUIRED_PYTHON_IMPORTS],
    error,
  };
}

export function checkPythonRuntimeReady(pythonCmd, extraArgsOrOpts = [], maybeDeps = {}) {
  const isOptsObj =
    !Array.isArray(extraArgsOrOpts) &&
    extraArgsOrOpts !== null &&
    typeof extraArgsOrOpts === 'object';
  const extraArgs = isOptsObj ? (extraArgsOrOpts.extraArgs || []) : (extraArgsOrOpts || []);
  const deps = isOptsObj ? extraArgsOrOpts : (maybeDeps || {});
  const spawnSyncImpl = deps.spawnSync ?? spawnSync;
  const timeoutMs = typeof deps.timeoutMs === 'number' ? deps.timeoutMs : 15000;

  if (!pythonCmd || typeof pythonCmd !== 'string') {
    return failPythonProbe('empty python command');
  }

  const probeScript = [
    'import importlib, json, sys',
    'mods = ["PIL", "fontTools", "numpy"]',
    'missing = []',
    'for m in mods:',
    '    try:',
    '        importlib.import_module(m)',
    '    except Exception:',
    '        missing.append(m)',
    'print(json.dumps({"version": list(sys.version_info[:3]), "executable": sys.executable, "missing": missing}))',
  ].join('\n');

  let res;
  try {
    res = spawnSyncImpl(pythonCmd, [...extraArgs, '-c', probeScript], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return failPythonProbe(err instanceof Error ? err.message : String(err));
  }

  if (!res || res.error || res.status !== 0) {
    return failPythonProbe(
      res?.error?.message ||
        String(res?.stderr || '').trim() ||
        `exit ${res?.status ?? 'unknown'}`
    );
  }

  const lines = String(res.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastLine = lines[lines.length - 1] || '';

  try {
    const parsed = JSON.parse(lastLine);
    const version = Array.isArray(parsed?.version)
      ? parsed.version.map((n) => Number(n) || 0)
      : null;
    const versionSupported =
      Array.isArray(version) &&
      version.length >= 2 &&
      (version[0] > MIN_PYTHON[0] ||
        (version[0] === MIN_PYTHON[0] && version[1] >= MIN_PYTHON[1]));
    const missing = Array.isArray(parsed?.missing)
      ? parsed.missing.filter((m) => typeof m === 'string')
      : [...REQUIRED_PYTHON_IMPORTS];
    const executable =
      typeof parsed?.executable === 'string' && parsed.executable.trim()
        ? parsed.executable.trim()
        : null;
    return {
      ok: versionSupported && missing.length === 0,
      exists: true,
      versionSupported,
      version,
      executable,
      missing,
    };
  } catch (err) {
    return failPythonProbe(`invalid probe output: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function getRuntimeVenvCandidates(rootDir, platform) {
  const venvDir = path.join(rootDir, '.runtime', 'venv');
  return platform === 'win32'
    ? [path.join(venvDir, 'Scripts', 'python.exe')]
    : [path.join(venvDir, 'bin', 'python3'), path.join(venvDir, 'bin', 'python')];
}

function getRuntimeStandaloneCandidates(rootDir, platform) {
  const standaloneDir = path.join(rootDir, '.runtime', 'python');
  return platform === 'win32'
    ? [path.join(standaloneDir, 'python.exe')]
    : [path.join(standaloneDir, 'bin', 'python3'), path.join(standaloneDir, 'bin', 'python')];
}

function installPythonPackages(pythonExe, { spawnSyncImpl = spawnSync, log = console.log, env = process.env } = {}) {
  const baseArgs = ['-m', 'pip', 'install', '--disable-pip-version-check'];
  const pipEnv = { ...env, PIP_DISABLE_PIP_VERSION_CHECK: '1' };

  log(`[Paper Cup] 正在隔离 Python 环境中安装依赖 (${REQUIRED_PYTHON_PACKAGES.join(', ')})...`);
  let res = spawnSyncImpl(
    pythonExe,
    [...baseArgs, '--only-binary=:all:', ...REQUIRED_PYTHON_PACKAGES],
    {
      stdio: 'inherit',
      env: pipEnv,
      windowsHide: true,
    }
  );
  if (res && !res.error && res.status === 0) {
    return;
  }

  log('[Paper Cup] 二进制 wheel 安装失败，尝试回退标准 pip 安装...');
  res = spawnSyncImpl(
    pythonExe,
    [...baseArgs, ...REQUIRED_PYTHON_PACKAGES],
    {
      stdio: 'inherit',
      env: pipEnv,
      windowsHide: true,
    }
  );
  if (!res || res.error || res.status !== 0) {
    const detail = res?.error?.message || `exit code ${res?.status ?? 'unknown'}`;
    throw new Error(`pip 安装 ${REQUIRED_PYTHON_PACKAGES.join('/')} 失败 (${detail})`);
  }
}

async function downloadFileWithSha256(url, destPath, fetchImpl = fetch) {
  const res = await fetchImpl(url);
  if (!res || !res.ok) {
    const status = res ? `${res.status} ${res.statusText || ''}`.trim() : 'no response';
    throw new Error(`下载失败 (${status}): ${url}`);
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const ws = fs.createWriteStream(destPath);
    const hash = crypto.createHash('sha256');
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        hash.update(chunk);
        if (!ws.write(chunk)) {
          await new Promise((resolve, reject) => {
            ws.once('drain', resolve);
            ws.once('error', reject);
          });
        }
      }
      await new Promise((resolve, reject) => {
        ws.end((err) => (err ? reject(err) : resolve()));
      });
      return hash.digest('hex');
    } catch (err) {
      ws.destroy();
      throw err;
    }
  }

  const buf = Buffer.from(await res.arrayBuffer());
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  fs.writeFileSync(destPath, buf);
  return hash;
}

function atomicSwapDirectory(sourceDir, targetDir) {
  const backupDir = `${targetDir}.backup-${crypto.randomBytes(4).toString('hex')}`;
  let movedOld = false;
  try {
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, backupDir);
      movedOld = true;
    }
    fs.renameSync(sourceDir, targetDir);
    if (movedOld && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    if (movedOld && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
      try {
        fs.renameSync(backupDir, targetDir);
      } catch {
        // Ignore rollback failure
      }
    }
    throw err;
  }
}

export async function ensurePythonRuntime(options = {}) {
  const rootDir = options.rootDir ?? ROOT_DIR;
  const env = options.env ?? process.env;
  const skipPython = Boolean(options.skipPython) || isTruthyFlag(env.PAPERCUP_SKIP_PYTHON_BOOTSTRAP);
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const spawnSyncImpl = options.spawnSync ?? spawnSync;
  const checkRuntime =
    options.checkRuntime ??
    ((cmd, args = []) => checkPythonRuntimeReady(cmd, args, { spawnSync: spawnSyncImpl }));
  const fetchImpl = options.fetchImpl ?? fetch;
  const fileExists = options.fileExists ?? isRegularFile;
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;

  // 1. Explicit skip
  if (skipPython) {
    return {
      pythonPath: env.PAPERCUP_PYTHON || undefined,
      source: 'skipped',
      skipped: true,
      ready: false,
    };
  }

  // 2. Respect explicit PAPERCUP_PYTHON without mutating it
  const explicitPython = typeof env.PAPERCUP_PYTHON === 'string' ? env.PAPERCUP_PYTHON.trim() : '';
  if (explicitPython) {
    const probe = checkRuntime(explicitPython, []);
    if (!probe.exists) {
      warn(`[Paper Cup] 警告：已配置 PAPERCUP_PYTHON="${explicitPython}"，但无法执行该 Python 解释器。`);
    } else if (!probe.versionSupported) {
      warn(
        `[Paper Cup] 警告：PAPERCUP_PYTHON="${explicitPython}" 版本过低（需 >= ${MIN_PYTHON.join('.')}），不会自动修改自定义环境。`
      );
    } else if (probe.missing.length > 0) {
      warn(
        `[Paper Cup] 警告：PAPERCUP_PYTHON="${explicitPython}" 缺少推荐依赖 (${probe.missing.join(', ')})，已按配置保留自定义环境不作修改。`
      );
    }
    return {
      pythonPath: explicitPython,
      source: 'env',
      skipped: false,
      ready: probe.ok,
    };
  }

  // 3. Check existing isolated .runtime/venv and .runtime/python
  const venvCandidates = getRuntimeVenvCandidates(rootDir, platform);
  const standaloneCandidates = getRuntimeStandaloneCandidates(rootDir, platform);
  const probeCachedCandidates = (candidates, source) => {
    let partial = null;
    for (const cand of candidates) {
      if (!fileExists(cand)) continue;
      const probe = checkRuntime(cand, []);
      if (probe.ok) return { ready: { pythonPath: cand, source, skipped: false, ready: true }, partial };
      if (probe.exists && probe.versionSupported && !partial) partial = cand;
    }
    return { ready: null, partial };
  };

  const venvCached = probeCachedCandidates(venvCandidates, 'runtime-venv-cache');
  if (venvCached.ready) return venvCached.ready;
  const standaloneCached = probeCachedCandidates(standaloneCandidates, 'runtime-standalone-cache');
  if (standaloneCached.ready) return standaloneCached.ready;
  const partialVenvPython = venvCached.partial;
  const partialStandalonePython = standaloneCached.partial;

  // 4. Probe host Python (>= 3.9)
  const hostCandidates =
    platform === 'win32'
      ? [
          { cmd: 'python', args: [] },
          { cmd: 'python3', args: [] },
          { cmd: 'py', args: ['-3'] },
        ]
      : [
          { cmd: 'python3', args: [] },
          { cmd: 'python', args: [] },
        ];

  let firstUsableHost = null;
  for (const cand of hostCandidates) {
    const probe = checkRuntime(cand.cmd, cand.args);
    if (probe.ok) {
      return {
        pythonPath: probe.executable || cand.cmd,
        source: 'host-ready',
        skipped: false,
        ready: true,
      };
    }
    if (probe.exists && probe.versionSupported && !firstUsableHost) {
      firstUsableHost = {
        cmd: probe.executable || cand.cmd,
        missing: probe.missing,
      };
    }
  }

  // 4b. Host Python exists (>= 3.9) but misses packages -> isolated .runtime/venv
  if (partialVenvPython || firstUsableHost) {
    const runtimeDir = path.join(rootDir, '.runtime');
    const venvDir = path.join(runtimeDir, 'venv');
    let venvPython = partialVenvPython;

    if (!venvPython && firstUsableHost) {
      fs.mkdirSync(runtimeDir, { recursive: true });
      log(
        `[Paper Cup] 检测到本机 Python 缺少 ${firstUsableHost.missing.join(', ')}，正在创建隔离虚拟环境 .runtime/venv ...`
      );
      const venvRes = spawnSyncImpl(firstUsableHost.cmd, ['-m', 'venv', venvDir], {
        stdio: 'inherit',
        windowsHide: true,
      });
      if (venvRes && !venvRes.error && venvRes.status === 0) {
        venvPython = venvCandidates.find((cand) => fileExists(cand)) || venvCandidates[0];
      } else {
        fs.rmSync(venvDir, { recursive: true, force: true });
        warn(
          '[Paper Cup] 创建本机 Python venv 失败，将改为下载独立 Python 3.12 运行时到 .runtime/python ...'
        );
      }
    }

    if (venvPython && fileExists(venvPython)) {
      installPythonPackages(venvPython, { spawnSyncImpl, log, env });
      const verified = checkRuntime(venvPython, []);
      if (verified.ok) {
        return {
          pythonPath: venvPython,
          source: 'runtime-venv',
          skipped: false,
          ready: true,
        };
      }
      throw new Error(
        `隔离虚拟环境 (${venvPython}) 安装后仍缺少依赖: ${verified.missing.join(', ')}`
      );
    }
  }

  // 5. No usable host Python (>= 3.9) or venv unavailable -> standalone Python 3.12
  let standalonePython = partialStandalonePython;
  if (!standalonePython) {
    const spec = resolvePythonStandaloneSpec(platform, arch, env);
    if (!spec) {
      throw new Error(`当前平台 (${platform}/${arch}) 暂不支持自动下载独立 Python 运行时。`);
    }

    const runtimeDir = path.join(rootDir, '.runtime');
    const targetDir = path.join(runtimeDir, 'python');
    fs.mkdirSync(runtimeDir, { recursive: true });

    const runTag = crypto.randomBytes(4).toString('hex');
    const tempTar = path.join(runtimeDir, `python-download-${runTag}.tar.gz`);
    const stagingDir = path.join(runtimeDir, `python-staging-${runTag}`);

    try {
      log(
        `[Paper Cup] 未检测到可用 Python >= ${MIN_PYTHON.join('.')}，正在下载独立 Python ${spec.version} (${platform}/${arch})...`
      );
      const actualSha256 = await downloadFileWithSha256(spec.url, tempTar, fetchImpl);
      if (actualSha256.toLowerCase() !== spec.sha256.toLowerCase()) {
        throw new Error(
          `Python 安装包 SHA-256 校验失败（期望 ${spec.sha256}，实际 ${actualSha256}）。`
        );
      }

      fs.mkdirSync(stagingDir, { recursive: true });
      const tarRes = spawnSyncImpl('tar', ['-xzf', tempTar, '-C', stagingDir], {
        stdio: 'inherit',
        windowsHide: true,
      });
      if (!tarRes || tarRes.error || tarRes.status !== 0) {
        throw new Error(
          `解压独立 Python 运行时失败 (${tarRes?.error?.message || `exit ${tarRes?.status ?? 'unknown'}`})`
        );
      }

      const extractedDir = path.join(stagingDir, 'python');
      const expectedExe = path.join(extractedDir, spec.executableRelativePath);
      if (!fileExists(expectedExe)) {
        throw new Error(`解压结果缺少预期 Python 可执行文件: ${expectedExe}`);
      }

      atomicSwapDirectory(extractedDir, targetDir);
      standalonePython = path.join(targetDir, spec.executableRelativePath);
    } finally {
      fs.rmSync(tempTar, { force: true });
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  installPythonPackages(standalonePython, { spawnSyncImpl, log, env });
  const verified = checkRuntime(standalonePython, []);
  if (!verified.ok) {
    throw new Error(
      `独立 Python 运行时 (${standalonePython}) 安装后仍缺少依赖: ${verified.missing.join(', ')}`
    );
  }
  return {
    pythonPath: standalonePython,
    source: 'runtime-standalone',
    skipped: false,
    ready: true,
  };
}

function npmCmd() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function hasBin(dir, name) {
  const binDir = path.join(dir, 'node_modules', '.bin');
  return fs.existsSync(path.join(binDir, process.platform === 'win32' ? `${name}.cmd` : name));
}

function getLatestMtimeMs(targetPath) {
  let maxMtime = 0;
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) {
    return stat.mtimeMs;
  }
  const stack = [targetPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
        } catch {
          // Ignore transient unreadable file
        }
      }
    }
  }
  return maxMtime;
}

export function isBuildStale(distEntry, inputPaths) {
  let distStat;
  try {
    distStat = fs.statSync(distEntry);
  } catch {
    return true;
  }
  const distMtime = distStat.mtimeMs;
  for (const input of inputPaths) {
    if (getLatestMtimeMs(input) > distMtime) {
      return true;
    }
  }
  return false;
}

function runSyncStep(label, args, cwd) {
  console.log(`[Paper Cup] ${label}...`);
  const res = spawnSync(npmCmd(), args, {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 'unknown'}`);
  }
}

const PORT_TOOL_TIMEOUT_MS = 5000;
const HEALTH_REQUEST_TIMEOUT_MS = 3000;
const HEALTH_HEARTBEAT_INTERVAL_MS = 4000;

/**
 * On Windows conhost, default QuickEdit Mode freezes stdout whenever the user
 * accidentally clicks inside the console window, deadlocking child servers on
 * console.log(). Disable QuickEdit asynchronously via CONIN$ so startup adds
 * 0ms latency and never steals stdin bytes.
 */
export function disableWindowsQuickEditNonBlocking({
  platform = process.platform,
  isTTY = Boolean(process.stdin?.isTTY),
  env = process.env,
  spawnImpl = spawn,
} = {}) {
  if (platform !== 'win32' || !isTTY) return false;
  if (isTruthyFlag(env.PAPERCUP_KEEP_QUICK_EDIT)) return false;
  const psScript = [
    '$code = @"',
    'using System; using System.Runtime.InteropServices;',
    'public static class PcCon {',
    '  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]',
    '  public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  public static extern bool GetConsoleMode(IntPtr h, out uint mode);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  public static extern bool SetConsoleMode(IntPtr h, uint mode);',
    '  [DllImport("kernel32.dll", SetLastError=true)]',
    '  public static extern bool CloseHandle(IntPtr h);',
    '  public static void DisableQE() {',
    '    IntPtr h = CreateFileW("CONIN$", 0xC0000000u, 3u, IntPtr.Zero, 3u, 0u, IntPtr.Zero);',
    '    if (h == IntPtr.Zero || h == new IntPtr(-1)) return;',
    '    try { uint m; if (GetConsoleMode(h, out m)) { m &= ~0x0040u; m |= 0x0080u; SetConsoleMode(h, m); } }',
    '    finally { CloseHandle(h); }',
    '  }',
    '}',
    '"@',
    'try { Add-Type -TypeDefinition $code -ErrorAction SilentlyContinue; [PcCon]::DisableQE() } catch {}',
  ].join('\n');
  try {
    const child = spawnImpl(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      {
        stdio: 'ignore',
        windowsHide: true,
      }
    );
    child?.on?.('error', () => {});
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Direct loopback HTTP/HTTPS health probe using node:http(s), completely
 * bypassing HTTP_PROXY/ALL_PROXY env vars and always draining/destroying the
 * response stream so sockets never leak.
 */
export function probeHttpUrlOnce(url, timeoutMs = HEALTH_REQUEST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      resolve(false);
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = client.request(
      parsed,
      {
        method: 'GET',
        agent: false,
        headers: { Connection: 'close' },
      },
      (res) => {
        const ok = typeof res.statusCode === 'number' && res.statusCode >= 200 && res.statusCode < 300;
        res.resume();
        res.once('end', () => finish(ok));
        res.once('close', () => finish(ok));
        res.once('error', () => finish(false));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('timeout'));
      finish(false);
    });
    req.once('error', () => finish(false));
    req.end();
  });
}

export async function waitForUrl(
  url,
  timeoutMs = 45000,
  shouldAbort = () => false,
  options = {}
) {
  const probeFn = options.probeFn ?? probeHttpUrlOnce;
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number' ? options.requestTimeoutMs : HEALTH_REQUEST_TIMEOUT_MS;
  const pollIntervalMs = typeof options.pollIntervalMs === 'number' ? options.pollIntervalMs : 250;
  const heartbeatIntervalMs =
    typeof options.heartbeatIntervalMs === 'number'
      ? options.heartbeatIntervalMs
      : HEALTH_HEARTBEAT_INTERVAL_MS;
  const log = options.log ?? console.log;
  const label = options.label || url;

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastHeartbeatAt = startedAt;

  while (Date.now() < deadline) {
    if (shouldAbort()) return false;
    const remaining = Math.max(100, deadline - Date.now());
    try {
      const ok = await probeFn(url, Math.min(requestTimeoutMs, remaining));
      if (ok) return true;
    } catch {
      // Wait for service startup
    }
    if (shouldAbort()) return false;
    const now = Date.now();
    if (heartbeatIntervalMs > 0 && now - lastHeartbeatAt >= heartbeatIntervalMs) {
      lastHeartbeatAt = now;
      const elapsedSec = Math.max(1, Math.round((now - startedAt) / 1000));
      log(`[Paper Cup] 仍在等待服务就绪 (${label}, 已等待 ${elapsedSec}s)...`);
    }
    const sleepMs = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await new Promise((r) => setTimeout(r, sleepMs));
    }
  }
  return false;
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: PORT_TOOL_TIMEOUT_MS,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // Ignore exit races
  }
}

export function probePortStatus(host, port, { exclusive = true } = {}) {
  return new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    server.once('error', (err) => {
      const code = err && typeof err === 'object' ? String(err.code || '') : '';
      if (code === 'EADDRINUSE' || code === 'EACCES') {
        finish({ occupied: true, code });
      } else {
        finish({ occupied: false, code });
      }
    });
    server.once('listening', () => {
      server.close(() => finish({ occupied: false, code: '' }));
    });
    try {
      server.listen({ host, port, exclusive });
    } catch (err) {
      const code = err && typeof err === 'object' ? String(err.code || '') : 'ERR_LISTEN';
      finish({ occupied: true, code });
    }
  });
}

export async function probePortOccupied(host, port, options = {}) {
  const status = await probePortStatus(host, port, options);
  return status.occupied;
}

export function isOwnPaperCupServerCommand(commandLine, rootDir = ROOT_DIR) {
  const rawCmd = String(commandLine || '').trim();
  if (!rawCmd) return false;
  const normCmd = rawCmd.replace(/\\/g, '/');
  const normRoot = path.resolve(rootDir).replace(/\\/g, '/').replace(/\/+$/, '');
  const caseInsensitive = process.platform === 'win32' || /^[A-Za-z]:\//.test(normRoot);
  const hay = caseInsensitive ? normCmd.toLowerCase() : normCmd;
  const rootNeedle = caseInsensitive ? normRoot.toLowerCase() : normRoot;

  const exactEntries = [
    `${rootNeedle}/server/dist/index.js`,
    `${rootNeedle}/server/src/index.ts`,
  ];
  for (const entry of exactEntries) {
    let idx = hay.indexOf(entry);
    while (idx !== -1) {
      const before = idx === 0 ? '' : hay[idx - 1];
      const after = idx + entry.length >= hay.length ? '' : hay[idx + entry.length];
      const boundaryBefore = before === '' || /[\s"']/.test(before);
      const boundaryAfter = after === '' || /[\s"']/.test(after);
      if (boundaryBefore && boundaryAfter) return true;
      idx = hay.indexOf(entry, idx + entry.length);
    }
  }

  const serverRootPrefix = `${rootNeedle}/server/`;
  if (
    hay.includes(serverRootPrefix) &&
    /(?:^|[\s"'/])(?:src\/index\.ts|dist\/index\.js)(?:$|[\s"'])/.test(hay)
  ) {
    return true;
  }
  return false;
}

function addPidsFromWhitespace(text, pids) {
  for (const tok of String(text || '').split(/\s+/)) {
    const pid = Number(tok.trim());
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
}

function findListeningPidsOnPort(port) {
  const pids = new Set();
  const portStr = String(port);
  if (process.platform === 'win32') {
    const netstat = spawnSync('netstat', ['-ano', '-p', 'tcp'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: PORT_TOOL_TIMEOUT_MS,
    });
    if (netstat.status === 0 && netstat.stdout) {
      for (const line of netstat.stdout.split(/\r?\n/)) {
        const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i.exec(line);
        if (m && m[1] === portStr) {
          const pid = Number(m[2]);
          if (Number.isInteger(pid) && pid > 0) pids.add(pid);
        }
      }
    }
    if (pids.size === 0) {
      const ps = spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: PORT_TOOL_TIMEOUT_MS }
      );
      if (ps.status === 0 && ps.stdout) addPidsFromWhitespace(ps.stdout, pids);
    }
  } else {
    const lsof = spawnSync('lsof', ['-nP', `-iTCP:${portStr}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
      timeout: PORT_TOOL_TIMEOUT_MS,
    });
    if (lsof.status === 0 && lsof.stdout) addPidsFromWhitespace(lsof.stdout, pids);
  }
  return Array.from(pids);
}

function readProcessCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return '';
  if (process.platform === 'win32') {
    const res = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: PORT_TOOL_TIMEOUT_MS }
    );
    return res.status === 0 ? String(res.stdout || '').trim() : '';
  }
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'args='], {
    encoding: 'utf8',
    timeout: PORT_TOOL_TIMEOUT_MS,
  });
  return res.status === 0 ? String(res.stdout || '').trim() : '';
}

function terminatePid(pid) {
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: PORT_TOOL_TIMEOUT_MS,
      });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // Ignore exit races
  }
}

export async function ensurePortAvailableOrRestartOwnServer(host, port, deps = {}) {
  const hasCustomProbe = typeof deps.probePortOccupied === 'function';
  const probe = deps.probePortOccupied ?? probePortOccupied;
  const probeStatus = deps.probePortStatus ?? probePortStatus;
  const findPids = deps.findListeningPidsOnPort ?? findListeningPidsOnPort;
  const readCmd = deps.readProcessCommandLine ?? readProcessCommandLine;
  const stopPid = deps.terminatePid ?? terminatePid;
  const rootDir = deps.rootDir ?? ROOT_DIR;
  const waitMs = typeof deps.waitMs === 'number' ? deps.waitMs : 8000;

  let initialCode = '';
  if (hasCustomProbe) {
    if (!(await probe(host, port))) return { restartedPids: [] };
  } else {
    const status = await probeStatus(host, port, { exclusive: true });
    if (!status.occupied) return { restartedPids: [] };
    initialCode = status.code || '';
  }

  console.log(`[Paper Cup] 检测到端口 ${port} 暂不可用，正在检查占用进程...`);
  const pids = findPids(port).filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  if (pids.length === 0 && initialCode === 'EACCES') {
    throw new Error(
      `端口 ${port} 绑定被系统拒绝 (EACCES)，且未检测到占用进程。该端口可能位于 Windows Hyper-V/WSL2/WinNAT 动态保留端口范围内，请改用 --port=<端口>（例如 --port=3101）启动。`
    );
  }
  const inspected = pids.map((pid) => ({ pid, cmd: readCmd(pid) }));
  const allOwn =
    inspected.length > 0 &&
    inspected.every((entry) => isOwnPaperCupServerCommand(entry.cmd, rootDir));

  if (!allOwn) {
    const pidHint = pids.length > 0 ? ` (PID ${pids.join(', ')})` : '';
    throw new Error(
      `端口 ${port} 已被其他进程占用${pidHint}，无法启动 Paper Cup 服务端。请先关闭占用该端口的程序，或使用 --port=<端口> 指定其他端口。`
    );
  }

  console.log(
    `[Paper Cup] 检测到旧版 Paper Cup 服务端进程 (PID ${pids.join(', ')}) 占用端口 ${port}，正在自动关闭以加载最新构建...`
  );
  for (const pid of pids) {
    stopPid(pid);
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    // Use non-exclusive bind when polling post-kill release so residual
    // Windows SSE TIME_WAIT/FIN_WAIT_2 connections do not cause false EACCES stalls.
    const stillBusy = hasCustomProbe
      ? await probe(host, port)
      : (await probeStatus(host, port, { exclusive: false })).occupied;
    if (!stillBusy) {
      return { restartedPids: pids };
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  throw new Error(
    `端口 ${port} 仍被旧进程 (PID ${pids.join(', ')}) 占用且未及时释放，请手动结束该进程或使用 --port=<端口> 指定其他端口。`
  );
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // Non-fatal if browser auto-open fails in headless terminals
  }
}

async function main() {
  disableWindowsQuickEditNonBlocking();
  checkNodeVersion();
  const opts = parseArgs(process.argv.slice(2));

  const serverEntry = path.join(SERVER_DIR, 'dist', 'index.js');
  const webEntry = path.join(WEB_DIR, 'dist', 'index.html');
  const serverBuildInputs = [
    path.join(SERVER_DIR, 'src'),
    path.join(SERVER_DIR, 'package.json'),
    path.join(SERVER_DIR, 'tsconfig.json'),
  ];
  const webBuildInputs = [
    path.join(WEB_DIR, 'src'),
    path.join(WEB_DIR, 'index.html'),
    path.join(WEB_DIR, 'vite.config.ts'),
    path.join(WEB_DIR, 'package.json'),
    path.join(WEB_DIR, 'tsconfig.json'),
  ];
  const serverNeedsBuild = !opts.dev && (opts.rebuild || isBuildStale(serverEntry, serverBuildInputs));
  const webNeedsBuild = !opts.dev && (opts.rebuild || isBuildStale(webEntry, webBuildInputs));
  const needServerBuildDeps = opts.dev || serverNeedsBuild;
  const needWebDeps = opts.dev || webNeedsBuild;

  if (
    needServerBuildDeps
      ? !hasBin(SERVER_DIR, 'tsx') || !hasBin(SERVER_DIR, 'tsc')
      : !fs.existsSync(path.join(SERVER_DIR, 'node_modules'))
  ) {
    const installArgs = needServerBuildDeps ? ['install'] : ['install', '--omit=dev'];
    runSyncStep('安装服务端依赖 (server)', installArgs, SERVER_DIR);
  }
  if (needWebDeps && (!fs.existsSync(path.join(WEB_DIR, 'node_modules')) || !hasBin(WEB_DIR, 'vite'))) {
    runSyncStep('安装前端依赖 (web)', ['install'], WEB_DIR);
  }

  let resolvedPythonPath = process.env.PAPERCUP_PYTHON || '';
  try {
    const pyResult = await ensurePythonRuntime({
      rootDir: ROOT_DIR,
      env: process.env,
      skipPython: opts.skipPython,
    });
    if (pyResult?.pythonPath) {
      resolvedPythonPath = pyResult.pythonPath;
    }
  } catch (err) {
    console.warn(
      `[Paper Cup] 警告：Python 运行环境自动准备未完成（${err instanceof Error ? err.message : String(err)}）。`
    );
    console.warn(
      '[Paper Cup] 服务仍将正常启动；如需社区适配器、UI 图片汉化或字体补全，请联网重试、手动安装 Python 3 + Pillow/fontTools/numpy，或使用 --skip-python 跳过检查。'
    );
  }

  const sharedEnv = {
    ...process.env,
    PORT: String(opts.port),
    HOST: process.env.HOST || '127.0.0.1',
    ...(opts.workspace ? { PAPERCUP_WORKSPACE: path.resolve(opts.workspace) } : {}),
    ...(resolvedPythonPath ? { PAPERCUP_PYTHON: resolvedPythonPath } : {}),
  };

  const children = [];
  let shuttingDown = false;

  const cleanup = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const child of children) {
      killProcessTree(child);
    }
  };

  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.on('exit', () => {
    cleanup();
  });

  let childExited = false;
  const watchChild = (proc, errLabel, { callCleanup, fallbackExitCode }) => {
    proc.on('error', (err) => {
      childExited = true;
      if (!shuttingDown) {
        console.error(`[Paper Cup] ${errLabel}:`, err instanceof Error ? err.message : String(err));
        if (callCleanup) cleanup();
        process.exit(1);
      }
    });
    proc.on('exit', (code) => {
      childExited = true;
      if (!shuttingDown) {
        if (callCleanup) cleanup();
        process.exit(code ?? fallbackExitCode);
      }
    });
  };

  if (opts.dev) {
    await ensurePortAvailableOrRestartOwnServer(sharedEnv.HOST, opts.port);
    console.log('[Paper Cup] 以开发模式启动服务端与前端...');
    const serverProc = spawn(npmCmd(), ['run', 'dev'], {
      cwd: SERVER_DIR,
      env: sharedEnv,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    const webProc = spawn(npmCmd(), ['run', 'dev'], {
      cwd: WEB_DIR,
      env: sharedEnv,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    children.push(serverProc, webProc);
    watchChild(serverProc, '启动服务端进程失败', { callCleanup: true, fallbackExitCode: 1 });
    watchChild(webProc, '启动前端开发服务器失败', { callCleanup: true, fallbackExitCode: 1 });

    const healthUrl = `http://${sharedEnv.HOST}:${opts.port}/health`;
    const devUrl = 'http://localhost:5173/';
    const [okApi, okWeb] = await Promise.all([
      waitForUrl(healthUrl, 45000, () => shuttingDown || childExited),
      waitForUrl(devUrl, 45000, () => shuttingDown || childExited),
    ]);
    if (!okApi || !okWeb) {
      const failed = [
        !okApi ? `服务端 (${healthUrl})` : null,
        !okWeb ? `前端开发服务器 (${devUrl})` : null,
      ]
        .filter(Boolean)
        .join('、');
      cleanup();
      throw new Error(`等待服务就绪超时 (45s)：${failed} 未响应，已终止子进程。`);
    }
    console.log(`\n[Paper Cup] 开发工作台已就绪：${devUrl} (按 Ctrl+C 停止)\n`);
    if (opts.open) openBrowser(devUrl);
    return;
  }

  if (serverNeedsBuild) {
    runSyncStep('编译服务端 (server)', ['run', 'build'], SERVER_DIR);
  }
  if (webNeedsBuild) {
    runSyncStep('构建前端静态资源 (web)', ['run', 'build'], WEB_DIR);
  }

  await ensurePortAvailableOrRestartOwnServer(sharedEnv.HOST, opts.port);

  console.log(`[Paper Cup] 启动单端口整合服务 (http://${sharedEnv.HOST}:${opts.port}/)...`);
  const serverProc = spawn(process.execPath, [serverEntry], {
    cwd: ROOT_DIR,
    env: sharedEnv,
    stdio: 'inherit',
  });
  children.push(serverProc);
  watchChild(serverProc, '启动服务端进程失败', { callCleanup: false, fallbackExitCode: 0 });

  const targetUrl = `http://${sharedEnv.HOST}:${opts.port}/`;
  const healthUrl = `http://${sharedEnv.HOST}:${opts.port}/health`;
  const ready = await waitForUrl(healthUrl, 45000, () => shuttingDown || childExited, {
    label: `服务端 ${healthUrl}`,
  });
  if (!ready) {
    cleanup();
    throw new Error(`等待服务端就绪超时 (45s)：${healthUrl} 未响应，已终止子进程。`);
  }
  console.log(`\n[Paper Cup] 已启动：${targetUrl} (按 Ctrl+C 停止)\n`);
  if (opts.open) openBrowser(targetUrl);
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectEntry()) {
  main().catch((err) => {
    console.error('[Paper Cup] 启动失败:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
