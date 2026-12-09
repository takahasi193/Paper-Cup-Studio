import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface FolderPickResult {
  canceled: boolean;
  path: string | null;
}

export type FolderPickerFn = (options?: {
  initialDir?: string;
  title?: string;
}) => Promise<FolderPickResult>;

export type FilePickerFn = (options?: {
  initialPath?: string;
  title?: string;
  filter?: string;
}) => Promise<FolderPickResult>;

type PickKind = 'directory' | 'file';

const DEFAULT_TITLE = '选择游戏工作区目录';
const DEFAULT_FILE_TITLE = '选择 Ollama 可执行文件';
const DEFAULT_FILE_FILTER = 'Ollama 可执行文件 (ollama.exe)|ollama.exe|可执行文件 (*.exe)|*.exe|所有文件 (*.*)|*.*';
const PICKER_TIMEOUT_MS = 5 * 60 * 1000;
const EXEC_OPTS = { timeout: PICKER_TIMEOUT_MS, maxBuffer: 1024 * 1024 } as const;

const WIN_PS_PREAMBLE = String.raw`$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Windows.Forms | Out-Null
Add-Type -AssemblyName System.Drawing | Out-Null
[System.Windows.Forms.Application]::EnableVisualStyles()

$initDir = $env:PAPERCUP_PICKER_INIT
$dlgTitle = $env:PAPERCUP_PICKER_TITLE`;

const WIN_PS_OWNER_FORM = String.raw`$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Opacity = 0`;

export const WINDOWS_FILE_PICKER_SCRIPT = `
${WIN_PS_PREAMBLE}
$dlgFilter = $env:PAPERCUP_PICKER_FILTER
if ([string]::IsNullOrWhiteSpace($dlgTitle)) { $dlgTitle = '选择 Ollama 可执行文件' }
if ([string]::IsNullOrWhiteSpace($dlgFilter)) { $dlgFilter = '所有文件 (*.*)|*.*' }

${WIN_PS_OWNER_FORM}

$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = $dlgTitle
$dlg.Filter = $dlgFilter
$dlg.Multiselect = $false
$dlg.CheckFileExists = $true
$dlg.CheckPathExists = $true
$dlg.DereferenceLinks = $true
if (-not [string]::IsNullOrWhiteSpace($initDir) -and (Test-Path -LiteralPath $initDir -PathType Container)) {
  $dlg.InitialDirectory = $initDir
}

try {
  $owner.Show()
  $owner.Activate()
  $res = $dlg.ShowDialog($owner)
  if ($res -eq [System.Windows.Forms.DialogResult]::OK -and -not [string]::IsNullOrWhiteSpace($dlg.FileName)) {
    [Console]::Out.Write($dlg.FileName)
  }
} finally {
  $dlg.Dispose()
  $owner.Dispose()
}
`;

export const WINDOWS_FOLDER_PICKER_SCRIPT = `
${WIN_PS_PREAMBLE}
if ([string]::IsNullOrWhiteSpace($dlgTitle)) { $dlgTitle = '选择游戏工作区目录' }

$cs = @'
using System;
using System.Runtime.InteropServices;

namespace PaperCupNative {
  [ComImport]
  [Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  internal class FileOpenDialogRCW {}

  [ComImport]
  [Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [ComImport]
  [Guid("d57c7288-d4ad-4768-be02-9d969532d960")]
  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int alignment);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
    void GetResults(out IntPtr ppenum);
    void GetSelectedItems(out IntPtr ppsai);
  }

  public static class FolderDialog {
    private const uint FOS_PICKFOLDERS = 0x00000020;
    private const uint FOS_FORCEFILESYSTEM = 0x00000040;
    private const uint FOS_PATHMUSTEXIST = 0x00000800;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int ERROR_CANCELLED = unchecked((int)0x800704C7);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    private static extern int SHCreateItemFromParsingName(
      string pszPath,
      IntPtr pbc,
      ref Guid riid,
      out IShellItem ppv
    );

    public static string Pick(IntPtr owner, string initialDir, string title) {
      IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogRCW();
      try {
        uint options;
        dialog.GetOptions(out options);
        dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
        if (!string.IsNullOrEmpty(title)) {
          dialog.SetTitle(title);
        }
        if (!string.IsNullOrEmpty(initialDir)) {
          Guid shellItemGuid = typeof(IShellItem).GUID;
          IShellItem folderItem;
          if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, ref shellItemGuid, out folderItem) == 0 && folderItem != null) {
            dialog.SetFolder(folderItem);
            Marshal.ReleaseComObject(folderItem);
          }
        }
        int hr = dialog.Show(owner);
        if (hr == ERROR_CANCELLED) {
          return null;
        }
        if (hr != 0) {
          Marshal.ThrowExceptionForHR(hr);
        }
        IShellItem resultItem;
        dialog.GetResult(out resultItem);
        if (resultItem == null) return null;
        try {
          string path;
          resultItem.GetDisplayName(SIGDN_FILESYSPATH, out path);
          return path;
        } finally {
          Marshal.ReleaseComObject(resultItem);
        }
      } finally {
        Marshal.ReleaseComObject(dialog);
      }
    }
  }
}
'@

${WIN_PS_OWNER_FORM}

try {
  $owner.Show()
  $owner.Activate()
  $selected = $null
  try {
    if (-not ([System.Management.Automation.PSTypeName]'PaperCupNative.FolderDialog').Type) {
      Add-Type -TypeDefinition $cs -Language CSharp | Out-Null
    }
    $selected = [PaperCupNative.FolderDialog]::Pick($owner.Handle, $initDir, $dlgTitle)
  } catch {
    $fb = New-Object System.Windows.Forms.FolderBrowserDialog
    $fb.Description = $dlgTitle
    $fb.ShowNewFolderButton = $false
    if (-not [string]::IsNullOrWhiteSpace($initDir) -and (Test-Path -LiteralPath $initDir -PathType Container)) {
      $fb.SelectedPath = $initDir
    }
    try {
      $res = $fb.ShowDialog($owner)
      if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
        $selected = $fb.SelectedPath
      }
    } finally {
      $fb.Dispose()
    }
  }

  if (-not [string]::IsNullOrWhiteSpace($selected)) {
    [Console]::Out.Write($selected)
  }
} finally {
  $owner.Dispose()
}
`;

function resolveInitialDir(initialDir?: string): string | undefined {
  if (!initialDir || !initialDir.trim()) return undefined;
  try {
    const resolved = path.resolve(initialDir.trim().replace(/^"(.*)"$/, '$1'));
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      if (st.isDirectory()) return resolved;
      if (st.isFile()) return path.dirname(resolved);
    }
    const parent = path.dirname(resolved);
    if (fs.existsSync(parent) && fs.statSync(parent).isDirectory()) return parent;
  } catch {
    // Ignore invalid initialDir hint
  }
  return undefined;
}

function validatePickedTarget(rawPath: string, kind: PickKind): FolderPickResult {
  const cleaned = rawPath.replace(/[\r\n]+$/g, '').trim();
  if (!cleaned) return { canceled: true, path: null };
  const resolved = path.resolve(cleaned);
  const exists = fs.existsSync(resolved);
  const valid = exists && (kind === 'directory' ? fs.statSync(resolved).isDirectory() : fs.statSync(resolved).isFile());
  if (!valid) {
    throw new Error(`所选路径不是有效${kind === 'directory' ? '目录' : '文件'}：${resolved}`);
  }
  return { canceled: false, path: resolved };
}

async function pickWindows(
  kind: PickKind,
  initialDir: string | undefined,
  title: string,
  filter?: string
): Promise<FolderPickResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, PAPERCUP_PICKER_TITLE: title };
  if (initialDir) env.PAPERCUP_PICKER_INIT = initialDir;
  else delete env.PAPERCUP_PICKER_INIT;
  if (filter !== undefined) env.PAPERCUP_PICKER_FILTER = filter;

  const script = kind === 'directory' ? WINDOWS_FOLDER_PICKER_SCRIPT : WINDOWS_FILE_PICKER_SCRIPT;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
    { ...EXEC_OPTS, env, windowsHide: true }
  );
  return validatePickedTarget(stdout || '', kind);
}

async function pickMac(
  kind: PickKind,
  initialDir: string | undefined,
  title: string
): Promise<FolderPickResult> {
  const safePrompt = title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const chooseCmd = kind === 'directory' ? 'choose folder' : 'choose file';
  const scriptLines = initialDir
    ? [
        `set defaultAlias to POSIX file ${JSON.stringify(initialDir)}`,
        `POSIX path of (${chooseCmd} with prompt "${safePrompt}" default location defaultAlias)`,
      ]
    : [`POSIX path of (${chooseCmd} with prompt "${safePrompt}")`];
  try {
    const { stdout } = await execFileAsync(
      'osascript',
      scriptLines.flatMap((line) => ['-e', line]),
      EXEC_OPTS
    );
    return validatePickedTarget(stdout || '', kind);
  } catch (err: any) {
    const msg = String(err?.stderr || err?.message || '');
    if (err?.code === 1 || /-128/.test(msg) || /User canceled/i.test(msg)) {
      return { canceled: true, path: null };
    }
    throw new Error(`系统${kind === 'directory' ? '目录' : '文件'}选择器调用失败：${msg || '未知错误'}`);
  }
}

async function pickLinux(
  kind: PickKind,
  initialDir: string | undefined,
  title: string
): Promise<FolderPickResult> {
  const label = kind === 'directory' ? '目录' : '文件';
  const zenityArgs = ['--file-selection', ...(kind === 'directory' ? ['--directory'] : []), `--title=${title}`];
  if (initialDir) {
    zenityArgs.push(`--filename=${initialDir.endsWith('/') ? initialDir : `${initialDir}/`}`);
  }
  const kdialogArgs =
    kind === 'directory'
      ? ['--getexistingdirectory', initialDir || process.cwd(), '--title', title]
      : ['--getopenfilename', initialDir || process.cwd(), '*', '--title', title];

  const commands: Array<[string, string[]]> = [
    ['zenity', zenityArgs],
    ['kdialog', kdialogArgs],
  ];
  for (let i = 0; i < commands.length; i++) {
    const [cmd, args] = commands[i];
    try {
      const { stdout } = await execFileAsync(cmd, args, EXEC_OPTS);
      return validatePickedTarget(stdout || '', kind);
    } catch (err: any) {
      if (err?.code === 1) return { canceled: true, path: null };
      if (err?.code === 'ENOENT' && i === 0) continue;
      if (err?.code === 'ENOENT') {
        const hint = kind === 'directory' ? '目录路径' : '可执行文件路径';
        throw new Error(`当前系统环境未安装原生${label}选择器（zenity / kdialog），请在输入框中直接输入${hint}。`);
      }
      throw new Error(`系统${label}选择器调用失败：${err?.message || err}`);
    }
  }
  return { canceled: true, path: null };
}

function pickNative(
  kind: PickKind,
  initialDir: string | undefined,
  title: string,
  filter?: string
): Promise<FolderPickResult> {
  if (process.platform === 'win32') return pickWindows(kind, initialDir, title, filter);
  if (process.platform === 'darwin') return pickMac(kind, initialDir, title);
  return pickLinux(kind, initialDir, title);
}

export async function pickFolderNative(options?: {
  initialDir?: string;
  title?: string;
}): Promise<FolderPickResult> {
  return pickNative('directory', resolveInitialDir(options?.initialDir), options?.title?.trim() || DEFAULT_TITLE);
}

export async function pickFileNative(options?: {
  initialPath?: string;
  title?: string;
  filter?: string;
}): Promise<FolderPickResult> {
  return pickNative(
    'file',
    resolveInitialDir(options?.initialPath),
    options?.title?.trim() || DEFAULT_FILE_TITLE,
    options?.filter?.trim() || DEFAULT_FILE_FILTER
  );
}
