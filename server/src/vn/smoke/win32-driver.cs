using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace PaperCupSmoke {
  public class WinInfo {
    public IntPtr Hwnd;
    public uint Pid;
    public string Title;
    public string ClassName;
    public int Width;
    public int Height;
  }

  public static class Native {
    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    public const int JobObjectBasicProcessIdList = 3;
    public const int JobObjectExtendedLimitInformation = 9;
    public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    public const uint STILL_ACTIVE = 259;
    public const uint TH32CS_SNAPPROCESS = 0x00000002;
    public const uint CLSCTX_ALL = 23;
    public const int E_RENDER = 0;
    public const int E_CONSOLE = 0;
    public const uint DEVICE_STATE_ACTIVE = 0x00000001;
    public const uint WM_ACTIVATE = 0x0006;
    public const uint WM_SETFOCUS = 0x0007;
    public const int WA_ACTIVE = 1;
    public const uint WM_KEYDOWN = 0x0100;
    public const uint WM_KEYUP = 0x0101;
    public const uint WM_MOUSEMOVE = 0x0200;
    public const uint WM_LBUTTONDOWN = 0x0201;
    public const uint WM_LBUTTONUP = 0x0202;
    public const uint WM_RBUTTONDOWN = 0x0204;
    public const uint WM_RBUTTONUP = 0x0205;
    public const uint WM_MOUSEWHEEL = 0x020A;
    public const uint MK_LBUTTON = 0x0001;
    public const uint MK_RBUTTON = 0x0002;
    public const uint PW_CLIENTONLY = 0x00000001;
    public const uint PW_RENDERFULLCONTENT = 0x00000002;
    public static readonly IntPtr HWND_TOP = IntPtr.Zero;
    public static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;
    public const int SW_RESTORE = 9;
    public const uint GA_ROOT = 2;
    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const int GWL_STYLE = -16;
    public const int BS_TYPEMASK = 0x0F;
    public const int BS_PUSHBUTTON = 0x00;
    public const int BS_DEFPUSHBUTTON = 0x01;
    public const int BS_SPLITBUTTON = 0x0C;
    public const int BS_DEFSPLITBUTTON = 0x0D;
    public const int BS_COMMANDLINK = 0x0E;
    public const int BS_DEFCOMMANDLINK = 0x0F;
    public const uint DESKTOP_SWITCHDESKTOP = 0x0100;
    public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;
    public const uint D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20;
    public const uint D3D11_SDK_VERSION = 7;
    public const int D3D_DRIVER_TYPE_HARDWARE = 1;
    public const int D3D_DRIVER_TYPE_WARP = 5;
    public const int D3D11_USAGE_STAGING = 3;
    public const uint D3D11_CPU_ACCESS_READ = 0x20000;
    public const int D3D11_MAP_READ = 1;
    public const int DXGI_FORMAT_B8G8R8A8_UNORM = 87;

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct SizeInt32 { public int Width; public int Height; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32W {
      public uint dwSize;
      public uint cntUsage;
      public uint th32ProcessID;
      public IntPtr th32DefaultHeapID;
      public uint th32ModuleID;
      public uint cntThreads;
      public uint th32ParentProcessID;
      public int pcPriClassBase;
      public uint dwFlags;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
      public string szExeFile;
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumeratorComObject { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator {
      [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
      [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
      [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
      [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr pClient);
      [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr pClient);
    }

    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceCollection {
      [PreserveSig] int GetCount(out int pcDevices);
      [PreserveSig] int Item(int nDevice, out IMMDevice ppDevice);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice {
      [PreserveSig] int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
      [PreserveSig] int OpenPropertyStore(uint stgmAccess, out IntPtr ppProperties);
      [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
      [PreserveSig] int GetState(out uint pdwState);
    }

    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2 {
      // IAudioSessionManager base slots (must precede IAudioSessionManager2 slots)
      [PreserveSig] int GetAudioSessionControl(IntPtr audioSessionGuid, uint streamFlags, out IntPtr sessionControl);
      [PreserveSig] int GetSimpleAudioVolume(IntPtr audioSessionGuid, uint streamFlags, out IntPtr audioVolume);
      // IAudioSessionManager2 slots
      [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessionEnum);
      [PreserveSig] int RegisterSessionNotification(IntPtr sessionNotification);
      [PreserveSig] int UnregisterSessionNotification(IntPtr sessionNotification);
      [PreserveSig] int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string sessionId, IntPtr duckNotification);
      [PreserveSig] int UnregisterDuckNotification(IntPtr duckNotification);
    }

    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator {
      [PreserveSig] int GetCount(out int sessionCount);
      [PreserveSig] int GetSession(int sessionCount, out IAudioSessionControl session);
    }

    [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl {
      [PreserveSig] int GetState(out int pRetVal);
      [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
      [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);
      [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
      [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);
      [PreserveSig] int GetGroupingParam(out Guid pRetVal);
      [PreserveSig] int SetGroupingParam(ref Guid overrideGuid, ref Guid eventContext);
      [PreserveSig] int RegisterAudioSessionNotification(IntPtr newNotifications);
      [PreserveSig] int UnregisterAudioSessionNotification(IntPtr newNotifications);
    }

    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2 {
      // IAudioSessionControl base slots (9 slots in exact audiopolicy.h vtable order)
      [PreserveSig] int GetState(out int pRetVal);
      [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
      [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);
      [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
      [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string value, ref Guid eventContext);
      [PreserveSig] int GetGroupingParam(out Guid pRetVal);
      [PreserveSig] int SetGroupingParam(ref Guid overrideGuid, ref Guid eventContext);
      [PreserveSig] int RegisterAudioSessionNotification(IntPtr newNotifications);
      [PreserveSig] int UnregisterAudioSessionNotification(IntPtr newNotifications);
      // IAudioSessionControl2 slots
      [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
      [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
      [PreserveSig] int GetProcessId(out uint pRetVal);
      [PreserveSig] int IsSystemSoundsSession();
      [PreserveSig] int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
    }

    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISimpleAudioVolume {
      [PreserveSig] int SetMasterVolume(float fLevel, ref Guid eventContext);
      [PreserveSig] int GetMasterVolume(out float pfLevel);
      [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, ref Guid eventContext);
      [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool pbMute);
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct OSVERSIONINFOEXW {
      public int dwOSVersionInfoSize;
      public int dwMajorVersion;
      public int dwMinorVersion;
      public int dwBuildNumber;
      public int dwPlatformId;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
      public string szCSDVersion;
      public ushort wServicePackMajor;
      public ushort wServicePackMinor;
      public ushort wSuiteMask;
      public byte wProductType;
      public byte wReserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct D3D11_TEXTURE2D_DESC {
      public uint Width, Height, MipLevels, ArraySize;
      public int Format;
      public uint SampleCount, SampleQuality;
      public int Usage;
      public uint BindFlags, CPUAccessFlags, MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct D3D11_MAPPED_SUBRESOURCE {
      public IntPtr pData;
      public uint RowPitch, DepthPitch;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
      public long PerProcessUserTimeLimit;
      public long PerJobUserTimeLimit;
      public uint LimitFlags;
      public UIntPtr MinimumWorkingSetSize;
      public UIntPtr MaximumWorkingSetSize;
      public uint ActiveProcessLimit;
      public UIntPtr Affinity;
      public uint PriorityClass;
      public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
      public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
      public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
      public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
      public IO_COUNTERS IoInfo;
      public UIntPtr ProcessMemoryLimit;
      public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed;
      public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
      public int dx, dy;
      public uint mouseData, dwFlags, time;
      public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
      public ushort wVk, wScan;
      public uint dwFlags, time;
      public UIntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
      [FieldOffset(0)] public MOUSEINPUT mi;
      [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
      public uint type;
      public INPUTUNION U;
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool QueryInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

    public const uint ES_SYSTEM_REQUIRED = 0x00000001;
    public const uint ES_DISPLAY_REQUIRED = 0x00000002;
    public const uint ES_CONTINUOUS = 0x80000000;

    [DllImport("kernel32.dll", SetLastError = true)] public static extern uint SetThreadExecutionState(uint esFlags);

    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiFlag);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc cb, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder sb, int maxCount);
    [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT pt);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr GetThreadDesktop(uint dwThreadId);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, byte[] pvInfo, int nLength, out int lpnLengthNeeded);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint uCode, uint uMapType);
    [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
    [DllImport("ntdll.dll")] private static extern int RtlGetVersion(ref OSVERSIONINFOEXW versionInfo);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
    [DllImport("combase.dll", PreserveSig = true)] private static extern int RoInitialize(int initType);
    [DllImport("combase.dll", PreserveSig = true)] private static extern void RoUninitialize();
    [DllImport("combase.dll", PreserveSig = true)] private static extern int WindowsCreateString([MarshalAs(UnmanagedType.LPWStr)] string sourceString, uint length, out IntPtr hstring);
    [DllImport("combase.dll", PreserveSig = true)] private static extern int WindowsDeleteString(IntPtr hstring);
    [DllImport("combase.dll", PreserveSig = true)] private static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, out IntPtr factory);
    [DllImport("d3d11.dll", CallingConvention = CallingConvention.StdCall, PreserveSig = true)] private static extern int D3D11CreateDevice(IntPtr pAdapter, int driverType, IntPtr software, uint flags, int[] pFeatureLevels, uint featureLevels, uint sdkVersion, out IntPtr ppDevice, out int pFeatureLevel, out IntPtr ppImmediateContext);
    [DllImport("d3d11.dll", CallingConvention = CallingConvention.StdCall, PreserveSig = true)] private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcIsSupportedDel(IntPtr self, [MarshalAs(UnmanagedType.I1)] out bool supported);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcCreateForWindowDel(IntPtr self, IntPtr hwnd, ref Guid iid, out IntPtr item);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcGetSizeDel(IntPtr self, out SizeInt32 size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcCreateFreeThreadedDel(IntPtr self, IntPtr device, int pixelFormat, int numBuffers, SizeInt32 size, out IntPtr pool);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcCreateCaptureSessionDel(IntPtr self, IntPtr item, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcTryGetNextFrameDel(IntPtr self, out IntPtr frame);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcStartCaptureDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcPutIsBorderRequiredDel(IntPtr self, [MarshalAs(UnmanagedType.I1)] bool value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcCloseDel(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcGetSurfaceDel(IntPtr self, out IntPtr surface);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcGetContentSizeDel(IntPtr self, out SizeInt32 size);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int WgcGetInterfaceDel(IntPtr self, ref Guid iid, out IntPtr p);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void D3DGetDescDel(IntPtr self, out D3D11_TEXTURE2D_DESC desc);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int D3DCreateTexture2DDel(IntPtr self, ref D3D11_TEXTURE2D_DESC desc, IntPtr initData, out IntPtr tex);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void D3DCopyResourceDel(IntPtr self, IntPtr dst, IntPtr src);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int D3DMapDel(IntPtr self, IntPtr res, uint subres, int mapType, uint mapFlags, out D3D11_MAPPED_SUBRESOURCE mapped);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate void D3DUnmapDel(IntPtr self, IntPtr res, uint subres);

    private static T GetVtblMethod<T>(IntPtr obj, int slot) where T : class {
      IntPtr vtbl = Marshal.ReadIntPtr(obj);
      IntPtr fn = Marshal.ReadIntPtr(vtbl, slot * IntPtr.Size);
      return Marshal.GetDelegateForFunctionPointer(fn, typeof(T)) as T;
    }

    private static string GetDesktopName(IntPtr hDesk) {
      if (hDesk == IntPtr.Zero) return "";
      try {
        byte[] buf = new byte[512];
        int needed = 0;
        if (GetUserObjectInformationW(hDesk, 2, buf, buf.Length, out needed) && needed >= 2) {
          return Encoding.Unicode.GetString(buf, 0, needed - 2).TrimEnd('\0');
        }
      } catch {}
      return "";
    }

    public static void GetDesktopDiagnostics(out bool desktopLocked, out bool inactiveDesktop, out string threadDesktop, out string inputDesktop) {
      desktopLocked = false;
      inactiveDesktop = false;
      threadDesktop = "";
      inputDesktop = "";
      try {
        threadDesktop = GetDesktopName(GetThreadDesktop(GetCurrentThreadId()));
      } catch {}
      IntPtr hDesk = IntPtr.Zero;
      try {
        hDesk = OpenInputDesktop(0, false, DESKTOP_SWITCHDESKTOP);
        if (hDesk == IntPtr.Zero) {
          desktopLocked = true;
          return;
        }
        inputDesktop = GetDesktopName(hDesk);
        if (!string.IsNullOrEmpty(threadDesktop) && !string.IsNullOrEmpty(inputDesktop) &&
            !string.Equals(threadDesktop, inputDesktop, StringComparison.OrdinalIgnoreCase)) {
          inactiveDesktop = true;
        }
      } catch {
        desktopLocked = true;
      } finally {
        if (hDesk != IntPtr.Zero) {
          try { CloseDesktop(hDesk); } catch {}
        }
      }
    }

    public static bool IsDesktopLocked() {
      bool locked, inactive;
      string tDesk, iDesk;
      GetDesktopDiagnostics(out locked, out inactive, out tDesk, out iDesk);
      return locked;
    }

    private static bool IsWin10_1903OrLater() {
      try {
        var os = new OSVERSIONINFOEXW();
        os.dwOSVersionInfoSize = Marshal.SizeOf(typeof(OSVERSIONINFOEXW));
        if (RtlGetVersion(ref os) != 0) return false;
        return os.dwMajorVersion > 10 || (os.dwMajorVersion == 10 && os.dwBuildNumber >= 18362);
      } catch {
        return false;
      }
    }

    private static void CloseAndReleaseCom(IntPtr ptr, ref Guid iidClosable) {
      if (ptr == IntPtr.Zero) return;
      IntPtr closablePtr;
      if (Marshal.QueryInterface(ptr, ref iidClosable, out closablePtr) == 0 && closablePtr != IntPtr.Zero) {
        try { GetVtblMethod<WgcCloseDel>(closablePtr, 6)(closablePtr); } catch {}
        Marshal.Release(closablePtr);
      }
      Marshal.Release(ptr);
    }

    private static bool TryGetWgcFactory(string className, ref Guid iid, string strTag, string facTag, out IntPtr hStr, out IntPtr factory, out string diag) {
      hStr = IntPtr.Zero;
      factory = IntPtr.Zero;
      diag = "";
      int hr = WindowsCreateString(className, (uint)className.Length, out hStr);
      if (hr != 0) { diag = strTag + ":0x" + hr.ToString("X8"); return false; }
      hr = RoGetActivationFactory(hStr, ref iid, out factory);
      if (hr != 0 || factory == IntPtr.Zero) { diag = facTag + ":0x" + hr.ToString("X8"); return false; }
      return true;
    }

    private static Bitmap FailWgc(string tag, int hr, out string diag) {
      diag = tag + ":0x" + hr.ToString("X8");
      return null;
    }

    private static Bitmap CaptureWindowWgcMta(IntPtr hwnd, int clientWidth, int clientHeight, out string wgcDiag) {
      wgcDiag = "init";
      int hrRo = -1;
      IntPtr hStrSession = IntPtr.Zero, hStrItem = IntPtr.Zero, hStrPool = IntPtr.Zero;
      IntPtr fSession = IntPtr.Zero, fItem = IntPtr.Zero, fPool = IntPtr.Zero;
      IntPtr d3dDev = IntPtr.Zero, d3dCtx = IntPtr.Zero, dxgiDev = IntPtr.Zero, rtDev = IntPtr.Zero, d3dRtDev = IntPtr.Zero;
      IntPtr item = IntPtr.Zero, pool = IntPtr.Zero, session = IntPtr.Zero, session3 = IntPtr.Zero, frame = IntPtr.Zero;
      IntPtr surface = IntPtr.Zero, dxgiAccess = IntPtr.Zero, srcTex = IntPtr.Zero, stagingTex = IntPtr.Zero;
      var iidClosable = new Guid("30d5a829-7fa4-4026-83bb-d75bae4ea99e");
      try {
        hrRo = RoInitialize(1);
        if (hrRo != 0 && hrRo != 1 && hrRo != unchecked((int)0x80010106)) return FailWgc("fail_ro", hrRo, out wgcDiag);

        var iidSessionStatics = new Guid("2224a540-5974-49aa-b232-0882536f4cb5");
        var iidItemInterop = new Guid("3628e81b-3cac-4c60-b7f4-23ce0e0c3356");
        var iidItem = new Guid("79c3f95b-31f7-4ec2-a464-632ef5d30760");
        var iidPoolStatics2 = new Guid("589b103f-6bbc-5df5-a991-02e28b3b66d5");
        var iidDxgiDev = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c");
        var iidDirect3DDev = new Guid("a37624ab-8d5f-4650-9d3e-9eae3d9bc670");
        var iidSession3 = new Guid("f2cdd966-22ae-5ea1-9596-3a289344c3be");
        var iidDxgiAccess = new Guid("a9b3d012-3df2-4ee3-b8d1-8695f457d3c1");
        var iidTex2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");

        int hr;
        if (!TryGetWgcFactory("Windows.Graphics.Capture.GraphicsCaptureSession", ref iidSessionStatics, "fail_str_ss", "fail_ss_factory", out hStrSession, out fSession, out wgcDiag)) return null;
        bool supported = false;
        if ((hr = GetVtblMethod<WgcIsSupportedDel>(fSession, 6)(fSession, out supported)) != 0 || !supported) {
          wgcDiag = !supported ? "wgc_unsupported" : "fail_issupported:0x" + hr.ToString("X8");
          return null;
        }

        int featLevel;
        hr = D3D11CreateDevice(IntPtr.Zero, D3D_DRIVER_TYPE_HARDWARE, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT, null, 0, D3D11_SDK_VERSION, out d3dDev, out featLevel, out d3dCtx);
        if (hr != 0 || d3dDev == IntPtr.Zero) {
          hr = D3D11CreateDevice(IntPtr.Zero, D3D_DRIVER_TYPE_WARP, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT, null, 0, D3D11_SDK_VERSION, out d3dDev, out featLevel, out d3dCtx);
        }
        if (hr != 0 || d3dDev == IntPtr.Zero || d3dCtx == IntPtr.Zero) return FailWgc("fail_d3d", hr, out wgcDiag);
        if ((hr = Marshal.QueryInterface(d3dDev, ref iidDxgiDev, out dxgiDev)) != 0 || dxgiDev == IntPtr.Zero) return FailWgc("fail_dxgi", hr, out wgcDiag);
        if ((hr = CreateDirect3D11DeviceFromDXGIDevice(dxgiDev, out rtDev)) != 0 || rtDev == IntPtr.Zero) return FailWgc("fail_rt", hr, out wgcDiag);
        if ((hr = Marshal.QueryInterface(rtDev, ref iidDirect3DDev, out d3dRtDev)) != 0 || d3dRtDev == IntPtr.Zero) return FailWgc("fail_d3drt", hr, out wgcDiag);

        if (!TryGetWgcFactory("Windows.Graphics.Capture.GraphicsCaptureItem", ref iidItemInterop, "fail_str_item", "fail_item_factory", out hStrItem, out fItem, out wgcDiag)) return null;
        if ((hr = GetVtblMethod<WgcCreateForWindowDel>(fItem, 3)(fItem, hwnd, ref iidItem, out item)) != 0 || item == IntPtr.Zero) return FailWgc("fail_cfw", hr, out wgcDiag);
        SizeInt32 itemSize;
        if ((hr = GetVtblMethod<WgcGetSizeDel>(item, 7)(item, out itemSize)) != 0) return FailWgc("fail_getsize", hr, out wgcDiag);
        if (itemSize.Width <= 0 || itemSize.Height <= 0) { wgcDiag = "item_size_zero"; return null; }

        if (!TryGetWgcFactory("Windows.Graphics.Capture.Direct3D11CaptureFramePool", ref iidPoolStatics2, "fail_str_pool", "fail_pool_factory", out hStrPool, out fPool, out wgcDiag)) return null;
        if ((hr = GetVtblMethod<WgcCreateFreeThreadedDel>(fPool, 6)(fPool, d3dRtDev, DXGI_FORMAT_B8G8R8A8_UNORM, 2, itemSize, out pool)) != 0 || pool == IntPtr.Zero) return FailWgc("fail_cft", hr, out wgcDiag);
        if ((hr = GetVtblMethod<WgcCreateCaptureSessionDel>(pool, 10)(pool, item, out session)) != 0 || session == IntPtr.Zero) return FailWgc("fail_ccs", hr, out wgcDiag);

        if (Marshal.QueryInterface(session, ref iidSession3, out session3) == 0 && session3 != IntPtr.Zero) {
          try { GetVtblMethod<WgcPutIsBorderRequiredDel>(session3, 7)(session3, false); } catch {}
          Marshal.Release(session3);
          session3 = IntPtr.Zero;
        }
        if ((hr = GetVtblMethod<WgcStartCaptureDel>(session, 6)(session)) != 0) return FailWgc("fail_start", hr, out wgcDiag);

        for (int i = 0; i < 60; i++) {
          if (GetVtblMethod<WgcTryGetNextFrameDel>(pool, 7)(pool, out frame) == 0 && frame != IntPtr.Zero) break;
          System.Threading.Thread.Sleep(20);
        }
        if (frame == IntPtr.Zero) { wgcDiag = "timeout_no_frame"; return null; }
        if ((hr = GetVtblMethod<WgcGetSurfaceDel>(frame, 6)(frame, out surface)) != 0 || surface == IntPtr.Zero) return FailWgc("fail_surface", hr, out wgcDiag);
        SizeInt32 contentSize;
        if (GetVtblMethod<WgcGetContentSizeDel>(frame, 8)(frame, out contentSize) != 0) contentSize = itemSize;
        if ((hr = Marshal.QueryInterface(surface, ref iidDxgiAccess, out dxgiAccess)) != 0 || dxgiAccess == IntPtr.Zero) return FailWgc("fail_dxgi_access", hr, out wgcDiag);
        if ((hr = GetVtblMethod<WgcGetInterfaceDel>(dxgiAccess, 3)(dxgiAccess, ref iidTex2D, out srcTex)) != 0 || srcTex == IntPtr.Zero) return FailWgc("fail_tex", hr, out wgcDiag);

        D3D11_TEXTURE2D_DESC desc;
        GetVtblMethod<D3DGetDescDel>(srcTex, 10)(srcTex, out desc);
        if (desc.Width == 0 || desc.Height == 0) { wgcDiag = "tex_size_zero"; return null; }

        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        desc.MiscFlags = 0;
        if ((hr = GetVtblMethod<D3DCreateTexture2DDel>(d3dDev, 5)(d3dDev, ref desc, IntPtr.Zero, out stagingTex)) != 0 || stagingTex == IntPtr.Zero) return FailWgc("fail_staging", hr, out wgcDiag);

        GetVtblMethod<D3DCopyResourceDel>(d3dCtx, 47)(d3dCtx, stagingTex, srcTex);
        D3D11_MAPPED_SUBRESOURCE mapped;
        if ((hr = GetVtblMethod<D3DMapDel>(d3dCtx, 14)(d3dCtx, stagingTex, 0, D3D11_MAP_READ, 0, out mapped)) != 0 || mapped.pData == IntPtr.Zero) return FailWgc("fail_map", hr, out wgcDiag);
        try {
          RECT extRect = new RECT();
          int dwmHr = -1;
          try { dwmHr = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out extRect, Marshal.SizeOf(typeof(RECT))); } catch { dwmHr = -1; }
          if (dwmHr != 0 && !GetWindowRect(hwnd, out extRect)) {
            extRect.Left = 0; extRect.Top = 0; extRect.Right = (int)desc.Width; extRect.Bottom = (int)desc.Height;
          }
          POINT cliOrigin = new POINT { X = 0, Y = 0 };
          int offX = 0, offY = 0;
          if (ClientToScreen(hwnd, ref cliOrigin)) {
            offX = Math.Max(0, cliOrigin.X - extRect.Left);
            offY = Math.Max(0, cliOrigin.Y - extRect.Top);
          }
          int maxW = contentSize.Width > 0 ? Math.Min((int)desc.Width, contentSize.Width) : (int)desc.Width;
          int maxH = contentSize.Height > 0 ? Math.Min((int)desc.Height, contentSize.Height) : (int)desc.Height;
          if (offX >= maxW || offY >= maxH) { offX = 0; offY = 0; }
          int targetW = Math.Max(1, Math.Min(clientWidth, maxW - offX));
          int targetH = Math.Max(1, Math.Min(clientHeight, maxH - offY));
          if (mapped.RowPitch < (uint)((offX + targetW) * 4)) { wgcDiag = "pitch_too_small"; return null; }

          var bmp = new Bitmap(targetW, targetH, PixelFormat.Format32bppArgb);
          BitmapData bmpData = bmp.LockBits(new Rectangle(0, 0, targetW, targetH), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
          try {
            int rowBytes = targetW * 4;
            byte[] rowBuf = new byte[rowBytes];
            int srcPitch = (int)mapped.RowPitch;
            for (int y = 0; y < targetH; y++) {
              Marshal.Copy(IntPtr.Add(mapped.pData, (offY + y) * srcPitch + offX * 4), rowBuf, 0, rowBytes);
              for (int x = 3; x < rowBytes; x += 4) rowBuf[x] = 255;
              Marshal.Copy(rowBuf, 0, IntPtr.Add(bmpData.Scan0, y * bmpData.Stride), rowBytes);
            }
          } finally {
            bmp.UnlockBits(bmpData);
          }
          wgcDiag = "ok";
          return bmp;
        } finally {
          GetVtblMethod<D3DUnmapDel>(d3dCtx, 15)(d3dCtx, stagingTex, 0);
        }
      } catch (Exception ex) {
        wgcDiag = "ex:" + ex.GetType().Name;
        return null;
      } finally {
        CloseAndReleaseCom(frame, ref iidClosable);
        CloseAndReleaseCom(session, ref iidClosable);
        CloseAndReleaseCom(pool, ref iidClosable);
        foreach (IntPtr p in new IntPtr[] { stagingTex, srcTex, dxgiAccess, surface, session3, item, fPool, fItem, fSession, d3dRtDev, rtDev, dxgiDev, d3dCtx, d3dDev }) {
          if (p != IntPtr.Zero) Marshal.Release(p);
        }
        foreach (IntPtr hs in new IntPtr[] { hStrPool, hStrItem, hStrSession }) {
          if (hs != IntPtr.Zero) WindowsDeleteString(hs);
        }
        if (hrRo == 0 || hrRo == 1) { try { RoUninitialize(); } catch {} }
      }
    }

    public static bool TryCaptureWindowWgc(IntPtr hwnd, int clientWidth, int clientHeight, out Bitmap bmp, out string wgcDiag) {
      bmp = null;
      wgcDiag = "not_run";
      if (hwnd == IntPtr.Zero) { wgcDiag = "null_hwnd"; return false; }
      if (IsIconic(hwnd)) { wgcDiag = "iconic"; return false; }
      if (!IsWin10_1903OrLater()) { wgcDiag = "unsupported_os"; return false; }
      Bitmap captured = null;
      string threadDiag = "timeout_thread";
      try {
        var t = new System.Threading.Thread(() => {
          captured = CaptureWindowWgcMta(hwnd, clientWidth, clientHeight, out threadDiag);
        });
        t.SetApartmentState(System.Threading.ApartmentState.MTA);
        t.IsBackground = true;
        t.Start();
        if (!t.Join(2500)) {
          wgcDiag = "timeout_thread";
          return false;
        }
        wgcDiag = threadDiag;
        if (captured != null) {
          bmp = captured;
          return true;
        }
      } catch (Exception ex) {
        wgcDiag = "ex:" + ex.GetType().Name;
        if (captured != null) captured.Dispose();
      }
      return false;
    }

    public static bool TryCaptureWindowWgc(IntPtr hwnd, int clientWidth, int clientHeight, out Bitmap bmp) {
      string ignoredDiag;
      return TryCaptureWindowWgc(hwnd, clientWidth, clientHeight, out bmp, out ignoredDiag);
    }

    public static void EnableDpiAwareness() {
      try {
        // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        if (!SetProcessDpiAwarenessContext((IntPtr)(-4))) SetProcessDPIAware();
      } catch {
        try { SetProcessDPIAware(); } catch {}
      }
    }

    public static uint PreventSystemSleep() {
      try { return SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED); } catch { return 0; }
    }

    public static uint RestoreSystemSleep() {
      try { return SetThreadExecutionState(ES_CONTINUOUS); } catch { return 0; }
    }

    public static IntPtr CreateKillOnCloseJob() {
      IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
      if (job == IntPtr.Zero) return IntPtr.Zero;
      var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr ptr = Marshal.AllocHGlobal(size);
      try {
        Marshal.StructureToPtr(info, ptr, false);
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr, (uint)size);
      } finally {
        Marshal.FreeHGlobal(ptr);
      }
      return job;
    }

    public static HashSet<uint> GetJobPids(IntPtr job, uint rootPid) {
      var pids = new HashSet<uint>();
      if (rootPid > 0) pids.Add(rootPid);
      if (job == IntPtr.Zero) return pids;
      int bufSize = 8 + 64 * IntPtr.Size;
      IntPtr buf = Marshal.AllocHGlobal(bufSize);
      try {
        uint retLen;
        if (QueryInformationJobObject(job, JobObjectBasicProcessIdList, buf, (uint)bufSize, out retLen)) {
          int count = Marshal.ReadInt32(buf, 4);
          for (int i = 0; i < count && i < 64; i++) {
            long pidVal = IntPtr.Size == 8
              ? Marshal.ReadInt64(buf, 8 + i * 8)
              : Marshal.ReadInt32(buf, 8 + i * 4);
            if (pidVal > 0) pids.Add((uint)pidVal);
          }
        }
      } finally {
        Marshal.FreeHGlobal(buf);
      }
      return pids;
    }

    public static HashSet<uint> GetProcessTreePids(HashSet<uint> seedPids) {
      var result = new HashSet<uint>();
      if (seedPids != null) {
        foreach (uint pid in seedPids) {
          if (pid > 0) result.Add(pid);
        }
      }
      if (result.Count == 0) return result;

      IntPtr snap = IntPtr.Zero;
      try {
        snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) {
          return result;
        }
        var childrenByParent = new Dictionary<uint, List<uint>>();
        var entry = new PROCESSENTRY32W();
        entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
        if (Process32FirstW(snap, ref entry)) {
          do {
            uint pid = entry.th32ProcessID;
            uint ppid = entry.th32ParentProcessID;
            if (pid > 0 && ppid > 0 && pid != ppid) {
              List<uint> children;
              if (!childrenByParent.TryGetValue(ppid, out children)) {
                children = new List<uint>();
                childrenByParent[ppid] = children;
              }
              children.Add(pid);
            }
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
          } while (Process32NextW(snap, ref entry));
        }

        var queue = new Queue<uint>(result);
        while (queue.Count > 0) {
          uint cur = queue.Dequeue();
          List<uint> kids;
          if (childrenByParent.TryGetValue(cur, out kids)) {
            for (int i = 0; i < kids.Count; i++) {
              uint childPid = kids[i];
              if (result.Add(childPid)) {
                queue.Enqueue(childPid);
              }
            }
          }
        }
      } catch {
        // Best-effort snapshot expansion; return at least seed PIDs
      } finally {
        if (snap != IntPtr.Zero && snap != new IntPtr(-1)) {
          try { CloseHandle(snap); } catch {}
        }
      }
      return result;
    }

    public static HashSet<uint> GetProcessTreePids(IntPtr job, uint rootPid) {
      return GetProcessTreePids(GetJobPids(job, rootPid));
    }

    private static void SafeReleaseCom(object obj) {
      if (obj != null) {
        try {
          if (Marshal.IsComObject(obj)) {
            Marshal.ReleaseComObject(obj);
          }
        } catch {}
      }
    }

    private static int ApplyAudioMuteOnDevice(IMMDevice device, HashSet<uint> pids, bool muted) {
      if (device == null || pids == null || pids.Count == 0) return 0;
      object mgrObj = null;
      IAudioSessionEnumerator sessionEnum = null;
      int updated = 0;
      try {
        Guid iidMgr2 = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
        if (device.Activate(ref iidMgr2, CLSCTX_ALL, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) {
          return 0;
        }
        var mgr2 = mgrObj as IAudioSessionManager2;
        if (mgr2 == null) return 0;
        if (mgr2.GetSessionEnumerator(out sessionEnum) != 0 || sessionEnum == null) {
          return 0;
        }
        int count = 0;
        if (sessionEnum.GetCount(out count) != 0 || count <= 0) {
          return 0;
        }
        for (int i = 0; i < count; i++) {
          IAudioSessionControl ctl = null;
          try {
            if (sessionEnum.GetSession(i, out ctl) != 0 || ctl == null) continue;
            var ctl2 = ctl as IAudioSessionControl2;
            if (ctl2 == null) continue;
            uint sessionPid = 0;
            if (ctl2.GetProcessId(out sessionPid) != 0 || sessionPid == 0) continue;
            if (!pids.Contains(sessionPid)) continue;
            var vol = ctl as ISimpleAudioVolume;
            if (vol == null) continue;
            Guid eventCtx = Guid.Empty;
            if (vol.SetMute(muted, ref eventCtx) == 0) {
              updated++;
            }
          } catch {
            // Ignore per-session COM errors (e.g. session disconnected mid-enumeration)
          } finally {
            // ctl, ctl2, and vol share the same RCW; release once via ctl
            SafeReleaseCom(ctl);
          }
        }
      } catch {
        // Ignore device-level COM errors (e.g. device unplugged / headless host)
      } finally {
        SafeReleaseCom(sessionEnum);
        SafeReleaseCom(mgrObj);
      }
      return updated;
    }

    public static int SetProcessTreeAudioMute(HashSet<uint> pids, bool muted) {
      if (pids == null || pids.Count == 0) return 0;
      IMMDeviceEnumerator enumerator = null;
      IMMDeviceCollection collection = null;
      IMMDevice defaultDev = null;
      int totalUpdated = 0;
      try {
        enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        if (enumerator.EnumAudioEndpoints(E_RENDER, DEVICE_STATE_ACTIVE, out collection) == 0 && collection != null) {
          int devCount = 0;
          if (collection.GetCount(out devCount) == 0 && devCount > 0) {
            for (int i = 0; i < devCount; i++) {
              IMMDevice dev = null;
              try {
                if (collection.Item(i, out dev) == 0 && dev != null) {
                  totalUpdated += ApplyAudioMuteOnDevice(dev, pids, muted);
                }
              } catch {
                // Ignore per-device errors
              } finally {
                SafeReleaseCom(dev);
              }
            }
            return totalUpdated;
          }
        }
        if (enumerator.GetDefaultAudioEndpoint(E_RENDER, E_CONSOLE, out defaultDev) == 0 && defaultDev != null) {
          totalUpdated += ApplyAudioMuteOnDevice(defaultDev, pids, muted);
        }
      } catch {
        // Missing audio device / headless host / COM error must never crash smoke
      } finally {
        SafeReleaseCom(defaultDev);
        SafeReleaseCom(collection);
        SafeReleaseCom(enumerator);
      }
      return totalUpdated;
    }

    public static int SetJobAudioMute(IntPtr job, uint rootPid, bool muted) {
      try {
        var pids = GetProcessTreePids(job, rootPid);
        return SetProcessTreeAudioMute(pids, muted);
      } catch {
        return 0;
      }
    }

    private static readonly HashSet<string> OS_HELPER_CLASSES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "UAC_InputIndicatorOverlayWnd", "UAC Input Indicator", "CiceroUIWndFrame", "CicLoaderWndClass",
      "MSCTFIME UI", "IME", "Touch Tooltip Window"
    };
    private static readonly HashSet<string> DIALOG_SKIP_TEXT_CLASSES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "Button", "ComboBox", "ComboBoxEx32", "ListBox", "SysTabControl32", "msctls_trackbar32"
    };
    private static readonly HashSet<string> CONFIG_CONTROL_CLASSES = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "ComboBox", "ComboBoxEx32", "ListBox", "SysTabControl32", "msctls_trackbar32", "msctls_updown32"
    };

    private static string GetWindowClassName(IntPtr hwnd) {
      var sb = new StringBuilder(256);
      GetClassNameW(hwnd, sb, sb.Capacity);
      return sb.ToString();
    }

    private static bool IsOsHelperWindowClass(string cls) {
      return !string.IsNullOrEmpty(cls) && OS_HELPER_CLASSES.Contains(cls);
    }

    public static List<WinInfo> FindJobWindows(HashSet<uint> pids) {
      var list = new List<WinInfo>();
      EnumWindows((hwnd, l) => {
        if (!IsWindowVisible(hwnd)) return true;
        uint pid;
        GetWindowThreadProcessId(hwnd, out pid);
        if (!pids.Contains(pid)) return true;
        RECT rc;
        GetClientRect(hwnd, out rc);
        int w = rc.Right - rc.Left, h = rc.Bottom - rc.Top;
        if (w < 60 || h < 40) return true;
        string cls = GetWindowClassName(hwnd);
        if (IsOsHelperWindowClass(cls)) return true;
        var sbTitle = new StringBuilder(512);
        GetWindowTextW(hwnd, sbTitle, sbTitle.Capacity);
        list.Add(new WinInfo { Hwnd = hwnd, Pid = pid, Title = sbTitle.ToString(), ClassName = cls, Width = w, Height = h });
        return true;
      }, IntPtr.Zero);
      return list;
    }

    public static string ReadDialogText(IntPtr hwnd) {
      var parts = new List<string>();
      EnumChildWindows(hwnd, (child, l) => {
        if (DIALOG_SKIP_TEXT_CLASSES.Contains(GetWindowClassName(child))) return true;
        var sb = new StringBuilder(512);
        GetWindowTextW(child, sb, sb.Capacity);
        string t = sb.ToString().Trim();
        if (t.Length > 0) parts.Add(t);
        return true;
      }, IntPtr.Zero);
      return string.Join(" | ", parts);
    }

    private static readonly string[] ERROR_DIALOG_KEYS = new string[] {
      "error", "exception", "crash", "fatal", "failed", "failure", "fault", "abort", "corrupt", "assert",
      "\u30a8\u30e9\u30fc", "\u4f8b\u5916", "\u5931\u6557", "\u7570\u5e38", "\u81f4\u547d",
      "\u9519\u8bef", "\u5f02\u5e38", "\u5931\u8d25", "\u5d29\u6e83", "\u65e0\u6cd5"
    };

    private static readonly string[] CONFIRM_TITLE_KEYS = new string[] {
      "confirm", "confirmation", "question", "notice", "information", "info", "setup", "config",
      "\u78ba\u8a8d", "\u8cea\u554f", "\u304a\u77e5\u3089\u305b", "\u6ce8\u610f", "\u8a2d\u5b9a",
      "\u786e\u8ba4", "\u63d0\u793a", "\u8be2\u95ee", "\u8bbe\u7f6e"
    };

    private static bool ContainsAnyKeyword(string s, string[] keys) {
      if (string.IsNullOrEmpty(s)) return false;
      string low = s.ToLowerInvariant();
      for (int i = 0; i < keys.Length; i++) {
        if (low.IndexOf(keys[i], StringComparison.Ordinal) >= 0) return true;
      }
      return false;
    }

    private static bool HasErrorKeyword(string s) { return ContainsAnyKeyword(s, ERROR_DIALOG_KEYS); }
    private static bool HasConfirmTitle(string s) { return ContainsAnyKeyword(s, CONFIRM_TITLE_KEYS); }

    public static bool IsErrorDialog(IntPtr hwnd, string title, string text) {
      if (HasErrorKeyword(title) || HasErrorKeyword(text)) return true;
      if (string.IsNullOrWhiteSpace(text)) return false;
      bool hasConfigControl = false;
      int pushBtnCount = 0;
      EnumChildWindows(hwnd, (child, l) => {
        string cls = GetWindowClassName(child);
        if (CONFIG_CONTROL_CLASSES.Contains(cls)) { hasConfigControl = true; return false; }
        if (string.Equals(cls, "Button", StringComparison.OrdinalIgnoreCase)) {
          int btnType = GetWindowLongW(child, GWL_STYLE) & BS_TYPEMASK;
          bool isPush = btnType == BS_PUSHBUTTON || btnType == BS_DEFPUSHBUTTON ||
                        btnType == BS_SPLITBUTTON || btnType == BS_DEFSPLITBUTTON ||
                        btnType == BS_COMMANDLINK || btnType == BS_DEFCOMMANDLINK;
          if (!isPush) { hasConfigControl = true; return false; }
          pushBtnCount++;
        }
        return true;
      }, IntPtr.Zero);
      if (hasConfigControl) return false;
      // Normal interactive confirmation dialogs (e.g. Yes/No, OK/Cancel, Japanese confirm U+78BA U+8A8D prompts without error keywords)
      // must NOT be misclassified as fatal error dialogs.
      if (pushBtnCount >= 2) return false;
      return !HasConfirmTitle(title);
    }

    public static bool IsBitmapUniformColor(Bitmap bmp) {
      if (bmp == null || bmp.Width <= 0 || bmp.Height <= 0) return true;
      var rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
      BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
      try {
        int stride = Math.Abs(data.Stride);
        int totalBytes = stride * bmp.Height;
        if (totalBytes < 4) return true;
        byte[] buf = new byte[totalBytes];
        Marshal.Copy(data.Scan0, buf, 0, totalBytes);
        byte b0 = buf[0], g0 = buf[1], r0 = buf[2];
        int stepY = Math.Max(1, bmp.Height / 64);
        int stepX = Math.Max(1, bmp.Width / 64);
        int totalSamples = 0;
        int diffSamples = 0;
        for (int y = 0; y < bmp.Height; y += stepY) {
          int rowOff = y * stride;
          for (int x = 0; x < bmp.Width; x += stepX) {
            int p = rowOff + x * 4;
            totalSamples++;
            if (Math.Abs(buf[p] - b0) > 2 || Math.Abs(buf[p + 1] - g0) > 2 || Math.Abs(buf[p + 2] - r0) > 2) {
              diffSamples++;
            }
          }
        }
        return totalSamples == 0 || (diffSamples * 200) < totalSamples;
      } finally {
        bmp.UnlockBits(data);
      }
    }

    private static double CompareBitmapRegionDiffRatio(string pathA, string pathB, double yStartRatio, double yEndRatio, int maxGridX, int maxGridY) {
      if (string.IsNullOrEmpty(pathA) || string.IsNullOrEmpty(pathB)) return 0.0;
      if (!File.Exists(pathA) || !File.Exists(pathB)) return 0.0;
      try {
        using (var bmpA = new Bitmap(pathA))
        using (var bmpB = new Bitmap(pathB)) {
          if (bmpA.Width <= 0 || bmpA.Height <= 0 || bmpB.Width <= 0 || bmpB.Height <= 0) return 0.0;
          if (bmpA.Width != bmpB.Width || bmpA.Height != bmpB.Height) return 1.0;
          int yStart = Math.Max(0, Math.Min(bmpA.Height - 1, (int)Math.Floor(bmpA.Height * yStartRatio)));
          int yEnd = Math.Max(yStart + 1, Math.Min(bmpA.Height, (int)Math.Floor(bmpA.Height * yEndRatio)));
          int regionH = yEnd - yStart;
          if (regionH <= 0) return 0.0;
          var rect = new Rectangle(0, 0, bmpA.Width, bmpA.Height);
          BitmapData dataA = bmpA.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
          BitmapData dataB = bmpB.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
          try {
            int strideA = Math.Abs(dataA.Stride);
            int strideB = Math.Abs(dataB.Stride);
            int totalA = strideA * bmpA.Height;
            int totalB = strideB * bmpB.Height;
            if (totalA < 4 || totalB < 4) return 0.0;
            byte[] bufA = new byte[totalA];
            byte[] bufB = new byte[totalB];
            Marshal.Copy(dataA.Scan0, bufA, 0, totalA);
            Marshal.Copy(dataB.Scan0, bufB, 0, totalB);
            int gridX = Math.Min(maxGridX, bmpA.Width);
            int gridY = Math.Min(maxGridY, regionH);
            int changed = 0;
            int total = 0;
            for (int gy = 0; gy < gridY; gy++) {
              int y = yStart + (int)((long)gy * regionH / gridY);
              int rowOffA = y * strideA;
              int rowOffB = y * strideB;
              for (int gx = 0; gx < gridX; gx++) {
                int x = (int)((long)gx * bmpA.Width / gridX);
                int pA = rowOffA + x * 4;
                int pB = rowOffB + x * 4;
                if (Math.Abs(bufA[pA] - bufB[pB]) > 12 ||
                    Math.Abs(bufA[pA + 1] - bufB[pB + 1]) > 12 ||
                    Math.Abs(bufA[pA + 2] - bufB[pB + 2]) > 12) {
                  changed++;
                }
                total++;
              }
            }
            return total > 0 ? (double)changed / total : 0.0;
          } finally {
            bmpA.UnlockBits(dataA);
            bmpB.UnlockBits(dataB);
          }
        }
      } catch {
        return 0.0;
      }
    }

    public static double CompareBitmapDiffRatio(string pathA, string pathB) {
      return CompareBitmapRegionDiffRatio(pathA, pathB, 0.0, 1.0, 64, 64);
    }

    public static double CompareBottomRegionDiffRatio(string pathA, string pathB) {
      return CompareBitmapRegionDiffRatio(pathA, pathB, 0.65, 0.95, 64, 32);
    }

    public static string ComputeBottomRegionHash(string pngPath) {
      if (string.IsNullOrEmpty(pngPath) || !File.Exists(pngPath)) return "";
      try {
        using (var bmp = new Bitmap(pngPath)) {
          if (bmp.Width <= 0 || bmp.Height <= 0) return "";
          int startY = (int)Math.Floor(bmp.Height * 0.65);
          if (startY >= bmp.Height) startY = Math.Max(0, bmp.Height - 1);
          int regionH = bmp.Height - startY;
          if (regionH <= 0) return "";
          var rect = new Rectangle(0, startY, bmp.Width, regionH);
          BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
          try {
            int rowBytes = bmp.Width * 4;
            byte[] row = new byte[rowBytes];
            using (var sha = SHA256.Create()) {
              for (int y = 0; y < regionH; y++) {
                IntPtr rowPtr = IntPtr.Add(data.Scan0, y * data.Stride);
                Marshal.Copy(rowPtr, row, 0, rowBytes);
                if (y + 1 < regionH) {
                  sha.TransformBlock(row, 0, rowBytes, null, 0);
                } else {
                  sha.TransformFinalBlock(row, 0, rowBytes);
                }
              }
              return BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
            }
          } finally {
            bmp.UnlockBits(data);
          }
        }
      } catch {
        return "";
      }
    }

    public static string CaptureClientPng(IntPtr hwnd, string outPath, out int width, out int height, out bool isUniform, out string captureMethod, out string wgcDiag) {
      captureMethod = "black_fallback";
      wgcDiag = "not_run";
      RECT rc;
      GetClientRect(hwnd, out rc);
      width = Math.Max(1, rc.Right - rc.Left);
      height = Math.Max(1, rc.Bottom - rc.Top);
      Bitmap activeBmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
      Bitmap wgcFallbackBmp = null;
      try {
        bool ok = false;
        Bitmap wgcBmp;
        if (TryCaptureWindowWgc(hwnd, width, height, out wgcBmp, out wgcDiag) && wgcBmp != null) {
          if (!IsBitmapUniformColor(wgcBmp)) {
            activeBmp.Dispose();
            activeBmp = wgcBmp;
            width = activeBmp.Width;
            height = activeBmp.Height;
            ok = true;
            captureMethod = "wgc";
          } else {
            wgcDiag = "uniform_black";
            wgcFallbackBmp = wgcBmp;
          }
        }
        if (!ok) {
          using (var g = Graphics.FromImage(activeBmp)) {
            IntPtr hdc = g.GetHdc();
            try {
              ok = PrintWindow(hwnd, hdc, PW_CLIENTONLY | PW_RENDERFULLCONTENT);
            } finally {
              g.ReleaseHdc(hdc);
            }
          }
          if (ok && !IsBitmapUniformColor(activeBmp)) {
            captureMethod = "printwindow";
          }
        }
        if (wgcFallbackBmp == null) {
          if (!ok || IsBitmapUniformColor(activeBmp)) {
            POINT pt = new POINT { X = 0, Y = 0 };
            if (ClientToScreen(hwnd, ref pt) && pt.X > -32000 && pt.Y > -32000) {
              IntPtr prevFg = GetForegroundWindow();
              BringWindowToTop(hwnd);
              SetForegroundWindow(hwnd);
              System.Threading.Thread.Sleep(120);
              var screenBmp = new Bitmap(width, height, PixelFormat.Format32bppArgb);
              try {
                bool copyOk = false;
                using (var sg = Graphics.FromImage(screenBmp)) {
                  try {
                    sg.CopyFromScreen(pt.X, pt.Y, 0, 0, new Size(width, height));
                    copyOk = true;
                  } catch {
                    // Ignore GDI+ CopyFromScreen failure on locked/headless desktop sessions
                  }
                }
                if (copyOk && (!ok || !IsBitmapUniformColor(screenBmp))) {
                  activeBmp.Dispose();
                  activeBmp = screenBmp;
                  screenBmp = null;
                  captureMethod = "copyfromscreen";
                }
              } finally {
                if (prevFg != IntPtr.Zero && prevFg != hwnd) {
                  SetForegroundWindow(prevFg);
                }
                if (screenBmp != null) screenBmp.Dispose();
              }
            }
          }
        }
        if (captureMethod == "black_fallback") {
          if (wgcFallbackBmp != null) {
            activeBmp.Dispose();
            activeBmp = wgcFallbackBmp;
            wgcFallbackBmp = null;
            width = activeBmp.Width;
            height = activeBmp.Height;
            captureMethod = "wgc";
          } else if (ok) {
            captureMethod = "printwindow";
          }
        }
        isUniform = IsBitmapUniformColor(activeBmp);
        Directory.CreateDirectory(Path.GetDirectoryName(outPath));
        using (var sha = SHA256.Create())
        using (var ms = new MemoryStream()) {
          activeBmp.Save(ms, ImageFormat.Png);
          byte[] pngBytes = ms.ToArray();
          File.WriteAllBytes(outPath, pngBytes);
          return BitConverter.ToString(sha.ComputeHash(pngBytes)).Replace("-", "").ToLowerInvariant();
        }
      } finally {
        if (wgcFallbackBmp != null) wgcFallbackBmp.Dispose();
        if (activeBmp != null) activeBmp.Dispose();
      }
    }

    public static string CaptureClientPng(IntPtr hwnd, string outPath, out int width, out int height, out bool isUniform, out string captureMethod) {
      string _;
      return CaptureClientPng(hwnd, outPath, out width, out height, out isUniform, out captureMethod, out _);
    }

    public static string CaptureClientPng(IntPtr hwnd, string outPath, out int width, out int height, out bool isUniform) {
      string _m, _w;
      return CaptureClientPng(hwnd, outPath, out width, out height, out isUniform, out _m, out _w);
    }

    public static string CaptureClientPng(IntPtr hwnd, string outPath, out int width, out int height) {
      bool _u; string _m, _w;
      return CaptureClientPng(hwnd, outPath, out width, out height, out _u, out _m, out _w);
    }

    private static IntPtr MakeLParam(int x, int y) { return (IntPtr)(((y & 0xFFFF) << 16) | (x & 0xFFFF)); }

    public static void PostKey(IntPtr hwnd, int vk) {
      uint scan = MapVirtualKeyW((uint)vk, 0);
      PostMessageW(hwnd, WM_KEYDOWN, (IntPtr)vk, (IntPtr)((int)(1u | (scan << 16))));
      System.Threading.Thread.Sleep(60);
      PostMessageW(hwnd, WM_KEYUP, (IntPtr)vk, (IntPtr)(unchecked((int)(0xC0000001u | (scan << 16)))));
    }

    private static void PostClickCore(IntPtr hwnd, int x, int y, bool rightButton) {
      IntPtr lp = MakeLParam(x, y);
      PostMessageW(hwnd, WM_ACTIVATE, (IntPtr)WA_ACTIVE, IntPtr.Zero);
      PostMessageW(hwnd, WM_MOUSEMOVE, IntPtr.Zero, lp);
      System.Threading.Thread.Sleep(60);
      PostMessageW(hwnd, rightButton ? WM_RBUTTONDOWN : WM_LBUTTONDOWN, (IntPtr)(rightButton ? MK_RBUTTON : MK_LBUTTON), lp);
      System.Threading.Thread.Sleep(65);
      PostMessageW(hwnd, rightButton ? WM_RBUTTONUP : WM_LBUTTONUP, IntPtr.Zero, lp);
    }

    public static void PostClick(IntPtr hwnd, int x, int y) { PostClickCore(hwnd, x, y, false); }
    public static void PostRightClick(IntPtr hwnd, int x, int y) { PostClickCore(hwnd, x, y, true); }

    public static void PostClickWithCursorPos(IntPtr hwnd, int x, int y) {
      POINT prevPt;
      bool hadPrev = GetCursorPos(out prevPt);
      try {
        POINT screenPt = new POINT { X = x, Y = y };
        if (ClientToScreen(hwnd, ref screenPt)) {
          SetCursorPos(screenPt.X, screenPt.Y);
          System.Threading.Thread.Sleep(35);
        }
        IntPtr lp = MakeLParam(x, y);
        PostMessageW(hwnd, WM_ACTIVATE, (IntPtr)WA_ACTIVE, IntPtr.Zero);
        PostMessageW(hwnd, WM_SETFOCUS, IntPtr.Zero, IntPtr.Zero);
        PostMessageW(hwnd, WM_MOUSEMOVE, IntPtr.Zero, lp);
        System.Threading.Thread.Sleep(60);
        PostMessageW(hwnd, WM_LBUTTONDOWN, (IntPtr)MK_LBUTTON, lp);
        System.Threading.Thread.Sleep(65);
        PostMessageW(hwnd, WM_LBUTTONUP, IntPtr.Zero, lp);
      } finally {
        if (hadPrev) SetCursorPos(prevPt.X, prevPt.Y);
      }
    }

    public static void SendWindowToBackground(IntPtr hwnd, IntPtr restoreFgHwnd) {
      if (hwnd == IntPtr.Zero) return;
      try {
        SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
        if (restoreFgHwnd != IntPtr.Zero && restoreFgHwnd != hwnd && GetForegroundWindow() == hwnd) {
          SetForegroundWindow(restoreFgHwnd);
        }
      } catch {}
    }

    private static bool TryBringToForeground(IntPtr hwnd, out IntPtr prevFg) {
      prevFg = GetForegroundWindow();
      if (hwnd == IntPtr.Zero) return false;
      if (prevFg == hwnd) return true;
      uint curTid = GetCurrentThreadId();
      uint fgPid = 0;
      uint fgTid = prevFg != IntPtr.Zero ? GetWindowThreadProcessId(prevFg, out fgPid) : 0;
      uint tgtPid = 0;
      uint tgtTid = GetWindowThreadProcessId(hwnd, out tgtPid);
      bool attachedFg = false;
      bool attachedTgt = false;
      try {
        if (IsIconic(hwnd)) {
          ShowWindow(hwnd, SW_RESTORE);
        }
        if (fgTid != 0 && fgTid != curTid) {
          attachedFg = AttachThreadInput(curTid, fgTid, true);
        }
        if (tgtTid != 0 && tgtTid != curTid && tgtTid != fgTid) {
          attachedTgt = AttachThreadInput(curTid, tgtTid, true);
        }
        SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_SHOWWINDOW);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        System.Threading.Thread.Sleep(45);
        return GetForegroundWindow() == hwnd;
      } catch {
        return GetForegroundWindow() == hwnd;
      } finally {
        if (attachedTgt) {
          try { AttachThreadInput(curTid, tgtTid, false); } catch {}
        }
        if (attachedFg) {
          try { AttachThreadInput(curTid, fgTid, false); } catch {}
        }
      }
    }

    private static bool IsPointOnTargetWindow(IntPtr hwnd, POINT screenPt) {
      IntPtr hit = WindowFromPoint(screenPt);
      if (hit == IntPtr.Zero) return false;
      if (hit == hwnd) return true;
      IntPtr rootHit = GetAncestor(hit, GA_ROOT);
      IntPtr rootTarget = GetAncestor(hwnd, GA_ROOT);
      return rootHit != IntPtr.Zero && (rootHit == hwnd || (rootTarget != IntPtr.Zero && rootHit == rootTarget));
    }

    public static void SendForegroundKey(IntPtr hwnd, ushort vk) {
      IntPtr prevFg = GetForegroundWindow();
      try {
        if (!TryBringToForeground(hwnd, out prevFg)) {
          PostKey(hwnd, vk);
          return;
        }
        var down = new INPUT[1];
        down[0].type = INPUT_KEYBOARD;
        down[0].U.ki.wVk = vk;
        down[0].U.ki.wScan = (ushort)MapVirtualKeyW(vk, 0);
        SendInput(1, down, Marshal.SizeOf(typeof(INPUT)));
        System.Threading.Thread.Sleep(65);
        var up = new INPUT[1];
        up[0].type = INPUT_KEYBOARD;
        up[0].U.ki.wVk = vk;
        up[0].U.ki.wScan = (ushort)MapVirtualKeyW(vk, 0);
        up[0].U.ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(1, up, Marshal.SizeOf(typeof(INPUT)));
        System.Threading.Thread.Sleep(35);
      } finally {
        if (prevFg != IntPtr.Zero && prevFg != hwnd) {
          SetForegroundWindow(prevFg);
        }
        SendWindowToBackground(hwnd, prevFg);
      }
    }

    public static void ForegroundKey(IntPtr hwnd, ushort vk) {
      SendForegroundKey(hwnd, vk);
    }

    public static void ForegroundClick(IntPtr hwnd, int clientX, int clientY) {
      SendForegroundClick(hwnd, clientX, clientY);
    }

    private static void SendMouseClickInputs(bool rightButton) {
      var down = new INPUT[1];
      down[0].type = INPUT_MOUSE;
      down[0].U.mi.dwFlags = rightButton ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
      SendInput(1, down, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(80);
      var up = new INPUT[1];
      up[0].type = INPUT_MOUSE;
      up[0].U.mi.dwFlags = rightButton ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
      SendInput(1, up, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(40);
    }

    private static void SendForegroundClickCore(IntPtr hwnd, int clientX, int clientY, bool rightButton) {
      IntPtr prevFg = GetForegroundWindow();
      POINT prevPt;
      bool hadPrevPt = GetCursorPos(out prevPt);
      try {
        if (!TryBringToForeground(hwnd, out prevFg)) {
          PostClickCore(hwnd, clientX, clientY, rightButton);
          return;
        }
        POINT pt = new POINT { X = clientX, Y = clientY };
        if (!ClientToScreen(hwnd, ref pt)) return;
        if (!IsPointOnTargetWindow(hwnd, pt)) {
          PostClickCore(hwnd, clientX, clientY, rightButton);
          return;
        }
        SetCursorPos(pt.X, pt.Y);
        IntPtr lp = (IntPtr)(((clientY & 0xFFFF) << 16) | (clientX & 0xFFFF));
        PostMessageW(hwnd, WM_MOUSEMOVE, IntPtr.Zero, lp);
        System.Threading.Thread.Sleep(120);
        SendMouseClickInputs(rightButton);
      } finally {
        if (hadPrevPt) {
          SetCursorPos(prevPt.X, prevPt.Y);
        }
        if (prevFg != IntPtr.Zero && prevFg != hwnd) {
          SetForegroundWindow(prevFg);
        }
        SendWindowToBackground(hwnd, prevFg);
      }
    }

    public static void SendForegroundClick(IntPtr hwnd, int clientX, int clientY) { SendForegroundClickCore(hwnd, clientX, clientY, false); }
    public static void SendForegroundRightClick(IntPtr hwnd, int clientX, int clientY) { SendForegroundClickCore(hwnd, clientX, clientY, true); }
  }

  public sealed class ProcessTreeMuteGuard : IDisposable {
    private readonly IntPtr _job;
    private readonly uint _rootPid;
    private readonly int _intervalMs;
    private readonly object _applyLock = new object();
    private readonly System.Threading.ManualResetEventSlim _wake = new System.Threading.ManualResetEventSlim(false);
    private volatile bool _muted;
    private volatile bool _disposed;
    private System.Threading.Thread _worker;

    public ProcessTreeMuteGuard(IntPtr job, uint rootPid, bool initialMuted, int intervalMs) {
      _job = job;
      _rootPid = rootPid;
      _muted = initialMuted;
      _intervalMs = intervalMs < 200 ? 200 : intervalMs;
      _worker = new System.Threading.Thread(WorkerLoop);
      _worker.SetApartmentState(System.Threading.ApartmentState.MTA);
      _worker.IsBackground = true;
      _worker.Start();
      if (_muted) {
        ApplyNow(true);
      }
    }

    public bool IsMuted {
      get { return _muted; }
    }

    public int SetMuted(bool muted) {
      _muted = muted;
      int updated = ApplyNow(muted);
      try { _wake.Set(); } catch {}
      return updated;
    }

    public int SyncNow() {
      return ApplyNow(_muted);
    }

    private int ApplyNow(bool targetMuted) {
      if (_disposed) return 0;
      lock (_applyLock) {
        if (_disposed) return 0;
        return Native.SetJobAudioMute(_job, _rootPid, targetMuted);
      }
    }

    private void WorkerLoop() {
      while (!_disposed) {
        try {
          _wake.Reset();
          if (_disposed) break;
          if (_muted) {
            ApplyNow(true);
          }
          if (_disposed) break;
          _wake.Wait(_muted ? _intervalMs : 1000);
        } catch {
          if (_disposed) break;
          try { System.Threading.Thread.Sleep(500); } catch {}
        }
      }
    }

    public void Dispose() {
      if (_disposed) return;
      _disposed = true;
      try { _wake.Set(); } catch {}
      if (_worker != null) {
        try { _worker.Join(500); } catch {}
        _worker = null;
      }
      try { _wake.Dispose(); } catch {}
    }
  }
}
