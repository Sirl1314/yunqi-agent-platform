// 阶段 39 修订：Windows 原生沙箱启动助手（Win10/11，无需管理员权限，不依赖 Docker Desktop）。
// 机制：低完整性受限令牌（CreateRestrictedToken + TokenIntegrityLevel=Low）+ Job Object 资源/生命周期限制，
// 配合把当前工作区标记为 Low 完整性（icacls /setintegritylevel），实现：
// - 只能写入工作区与沙箱临时目录，其他宿主机文件默认中等完整性，写入被系统强制拒绝（No-Write-Up）；
// - 可读取宿主机文件（与 macOS Seatbelt 默认策略一致）；
// - 内存上限、进程数上限与随助手进程退出自动杀死整棵沙箱子进程树（KILL_ON_JOB_CLOSE）；
// 用法：WinSandboxHelper.exe --workspace <ws> --cwd <cwd> --temp-dir <tmp> --memory-mb <n> --max-processes <n> [--readonly] -- <exe> [args...]

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

internal static class WinSandboxHelper
{
    // 打开当前进程令牌所需的全部权限（含 TOKEN_ADJUST_DEFAULT 以设置完整性级别）
    private const uint TOKEN_ALL_ACCESS = 0x000F01FF;
    // 创建受限令牌时禁用最大权限，避免继承管理员等特权
    private const uint DISABLE_MAX_PRIVILEGE = 0x00000001;
    // TokenIntegrityLevel 信息类编号
    private const int TokenIntegrityLevel = 25;
    // 完整性标签属性：SE_GROUP_INTEGRITY
    private const uint SE_GROUP_INTEGRITY = 0x00000020;
    // Job Object 限制标志：活动进程数上限
    private const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
    // Job Object 限制标志：单进程内存上限
    private const uint JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x00000100;
    // Job Object 限制标志：整个 Job 内存上限
    private const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200;
    // Job Object 限制标志：关闭 Job 句柄时杀掉 Job 内全部进程
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    // JobObjectExtendedLimitInformation 信息类编号
    private const int JobObjectExtendedLimitInformation = 9;
    // STARTUPINFO 标志：使用自定义标准句柄
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    // 标准输入句柄常量
    private const int STD_INPUT_HANDLE = -10;
    // 标准输出句柄常量
    private const int STD_OUTPUT_HANDLE = -11;
    // 标准错误句柄常量
    private const int STD_ERROR_HANDLE = -12;
    // 以只读方式打开 NUL 设备
    private const uint GENERIC_READ = 0x80000000;
    // 以只写方式打开 NUL 设备
    private const uint GENERIC_WRITE = 0x40000000;
    // 文件共享读
    private const uint FILE_SHARE_READ = 0x00000001;
    // 文件共享写
    private const uint FILE_SHARE_WRITE = 0x00000002;
    // 仅打开已存在对象
    private const uint OPEN_EXISTING = 3;
    // 句柄可继承标志
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    // 创建进程后挂起主线程，便于先加入 Job Object 再恢复执行
    private const uint CREATE_SUSPENDED = 0x00000004;
    // 环境块为 Unicode 格式
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    // 不创建可见控制台窗口
    private const uint CREATE_NO_WINDOW = 0x08000000;
    // 无限等待
    private const uint INFINITE = 0xFFFFFFFF;
    // 助手内部错误退出码（与普通命令退出码区分）
    private const int HELPER_ERROR_EXIT_CODE = 125;

    // SID_AND_ATTRIBUTES 结构（用于完整性标签）
    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        // SID 指针
        public IntPtr Sid;
        // SID 属性
        public uint Attributes;
    }

    // TOKEN_MANDATORY_LABEL 结构（用于设置令牌完整性级别）
    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_MANDATORY_LABEL
    {
        // 标签 SID 与属性
        public SID_AND_ATTRIBUTES Label;
    }

    // STARTUPINFO 结构（进程启动窗口与标准句柄配置）
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        // 结构大小
        public int cb;
        // 保留字段
        public string lpReserved;
        // 目标桌面（WinSta0\Default）
        public string lpDesktop;
        // 窗口标题
        public string lpTitle;
        // 窗口位置 X
        public int dwX;
        // 窗口位置 Y
        public int dwY;
        // 窗口宽度
        public int dwXSize;
        // 窗口高度
        public int dwYSize;
        // 字符宽度
        public int dwXCountChars;
        // 字符高度
        public int dwYCountChars;
        // 填充属性
        public int dwFillAttribute;
        // 启动标志
        public int dwFlags;
        // 显示方式
        public short wShowWindow;
        // 保留字段
        public short cbReserved2;
        // 保留字段指针
        public IntPtr lpReserved2;
        // 标准输入句柄
        public IntPtr hStdInput;
        // 标准输出句柄
        public IntPtr hStdOutput;
        // 标准错误句柄
        public IntPtr hStdError;
    }

    // PROCESS_INFORMATION 结构
    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        // 进程句柄
        public IntPtr hProcess;
        // 主线程句柄
        public IntPtr hThread;
        // 进程 ID
        public int dwProcessId;
        // 主线程 ID
        public int dwThreadId;
    }

    // JOBOBJECT_BASIC_LIMIT_INFORMATION 结构
    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        // 单进程用户态时间限制
        public long PerProcessUserTimeLimit;
        // 整 Job 用户态时间限制
        public long PerJobUserTimeLimit;
        // 限制标志
        public uint LimitFlags;
        // 最小工作集
        public UIntPtr MinimumWorkingSetSize;
        // 最大工作集
        public UIntPtr MaximumWorkingSetSize;
        // 最大活动进程数
        public uint ActiveProcessLimit;
        // 处理器亲和性
        public UIntPtr Affinity;
        // 优先级
        public uint PriorityClass;
        // 调度类
        public uint SchedulingClass;
    }

    // IO_COUNTERS 结构
    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        // 读操作次数
        public ulong ReadOperationCount;
        // 写操作次数
        public ulong WriteOperationCount;
        // 其他操作次数
        public ulong OtherOperationCount;
        // 读传输字节数
        public ulong ReadTransferCount;
        // 写传输字节数
        public ulong WriteTransferCount;
        // 其他传输字节数
        public ulong OtherTransferCount;
    }

    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION 结构
    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        // 基础限制
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        // IO 统计
        public IO_COUNTERS IoInfo;
        // 单进程内存上限
        public UIntPtr ProcessMemoryLimit;
        // 整 Job 内存上限
        public UIntPtr JobMemoryLimit;
        // 峰值单进程内存
        public UIntPtr PeakProcessMemoryUsed;
        // 峰值整 Job 内存
        public UIntPtr PeakJobMemoryUsed;
    }

    // 打开进程令牌
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

    // 创建受限令牌
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CreateRestrictedToken(
        IntPtr existingTokenHandle,
        uint flags,
        uint disableSidCount,
        IntPtr sidsToDisable,
        uint deletePrivilegeCount,
        IntPtr privilegesToDelete,
        uint restrictedSidCount,
        IntPtr sidsToRestrict,
        out IntPtr newTokenHandle);

    // 把字符串 SID 转换为二进制 SID 指针
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSidToSidW(string stringSid, out IntPtr sid);

    // 设置令牌信息（此处用于设置低完整性级别）
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(
        IntPtr tokenHandle,
        int tokenInformationClass,
        IntPtr tokenInformation,
        int tokenInformationLength);

    // 使用指定令牌在目标桌面启动进程
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessAsUserW(
        IntPtr token,
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool inheritHandles,
        uint creationFlags,
        IntPtr environment,
        string currentDirectory,
        ref STARTUPINFO startupInfo,
        out PROCESS_INFORMATION processInformation);

    // 创建匿名 Job Object
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr jobAttributes, string name);

    // 设置 Job Object 限制信息
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int infoClass,
        IntPtr lpJobObjectInfo,
        uint cbJobObjectInfoLength);

    // 把进程加入 Job Object
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    // 恢复挂起的主线程
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    // 等待进程/对象结束
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    // 读取进程退出码
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    // 关闭内核对象句柄
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    // 获取本进程标准句柄
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    // 设置句柄继承标志
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    // 打开或创建设备/文件句柄（用于 NUL 兜底）
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string name,
        uint access,
        uint share,
        IntPtr securityAttributes,
        uint disposition,
        uint flags,
        IntPtr template);

    // 强制终止进程（Job 加入失败时兜底清理）
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    // 释放系统分配的内存（ConvertStringSidToSid 分配的 SID 需用 LocalFree 释放）
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    // 获取当前进程伪句柄
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    // 程序入口：解析参数、标记工作区、创建沙箱令牌与 Job Object 并运行目标命令
    private static int Main(string[] rawArgs)
    {
        try
        {
            // 解析命令行参数
            var options = ParseArgs(rawArgs);
            // 校验工作区存在
            if (!Directory.Exists(options.Workspace))
            {
                // 工作区不存在直接报错
                throw new InvalidOperationException("工作区目录不存在：" + options.Workspace);
            }
            // 创建并标记沙箱临时目录，供命令写临时文件（不污染工作区快照）
            Directory.CreateDirectory(options.TempDir);
            // 临时目录只允许低完整性写入
            RunIcaclsLowIntegrity(options.TempDir, false);
            // 非只读模式下把工作区标记为低完整性，低完整性进程才可写入工作区
            if (!options.ReadOnly)
            {
                // 用临时目录里的标记文件记录该工作区是否已递归打过标签，避免每次命令都重扫
                string marker = Path.Combine(options.TempDir, ".workspace-labeled");
                // 首次使用时递归设置工作区（含既有子目录与文件）低完整性标签
                if (!File.Exists(marker))
                {
                    // 递归给工作区打低完整性继承标签，确保既有嵌套文件也可被低完整性进程改写
                    RunIcaclsLowIntegrity(options.Workspace, true);
                    // 写入标记文件，后续命令跳过耗时递归
                    File.WriteAllText(marker, DateTime.UtcNow.ToString("o"));
                }
            }
            // 创建低完整性受限令牌
            IntPtr token;
            // 创建失败抛出可读错误
            if (!CreateLowIntegrityToken(out token))
            {
                // 返回系统错误码
                throw new InvalidOperationException("创建低完整性令牌失败，Win32 错误码 " + Marshal.GetLastWin32Error());
            }
            // 创建 Job Object 并设置资源与生命周期限制
            IntPtr job = CreateAndConfigureJob(options.MemoryMb, options.MaxProcesses);
            // 组装环境变量块（包含 Node 注入的 TEMP/TMP/HOME 等）
            IntPtr environment = BuildEnvironmentBlock();
            // 标准输入句柄（无效时用 NUL 兜底）
            IntPtr hIn = EnsureStdHandle(STD_INPUT_HANDLE, true);
            // 标准输出句柄（无效时用 NUL 兜底）
            IntPtr hOut = EnsureStdHandle(STD_OUTPUT_HANDLE, false);
            // 标准错误句柄（无效时用 NUL 兜底）
            IntPtr hErr = EnsureStdHandle(STD_ERROR_HANDLE, false);
            // 标记标准句柄可继承，保证子进程输出能回流 Node 管道
            SetHandleInformation(hIn, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            // 输出句柄可继承
            SetHandleInformation(hOut, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            // 错误句柄可继承
            SetHandleInformation(hErr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            // 组装启动信息
            var si = new STARTUPINFO();
            // 填充结构大小
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            // 使用自定义标准句柄
            si.dwFlags = (int)STARTF_USESTDHANDLES;
            // 绑定标准输入输出错误句柄
            si.hStdInput = hIn;
            // 绑定标准输出句柄
            si.hStdOutput = hOut;
            // 绑定标准错误句柄
            si.hStdError = hErr;
            // 指定交互桌面，避免默认非交互窗口站导致控制台初始化失败
            si.lpDesktop = "WinSta0\\Default";
            // 解析目标可执行文件路径（存在则传绝对路径，否则交由 Windows 按 PATH 搜索）
            string application = File.Exists(options.Command[0]) ? Path.GetFullPath(options.Command[0]) : null;
            // 组装传给目标进程的命令行
            StringBuilder commandLine = BuildProcessCommandLine(options.Command);
            // 启动参数：挂起 + 无窗口 + Unicode 环境
            uint creationFlags = CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT;
            // 进程信息输出
            PROCESS_INFORMATION pi;
            // 用低完整性令牌创建目标进程
            bool created = CreateProcessAsUserW(
                token,
                application,
                commandLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                creationFlags,
                environment,
                options.Cwd,
                ref si,
                out pi);
            // 创建失败时输出明确错误并退出
            if (!created)
            {
                // 记录 Win32 错误码
                int err = Marshal.GetLastWin32Error();
                // 打印到 stderr 由 Node 收集
                throw new InvalidOperationException("启动沙箱命令失败，Win32 错误码 " + err);
            }
            // 先把进程加入 Job Object，确保其后续派生的所有子进程都受资源与生命周期限制
            if (!AssignProcessToJobObject(job, pi.hProcess))
            {
                // 记录 Win32 错误码
                int err = Marshal.GetLastWin32Error();
                // 加入失败时终止仍处于挂起状态的子进程，避免脱管执行
                TerminateProcess(pi.hProcess, 1);
                // 关闭线程句柄
                CloseHandle(pi.hThread);
                // 关闭进程句柄
                CloseHandle(pi.hProcess);
                // 关闭 Job 句柄
                CloseHandle(job);
                // 关闭令牌句柄
                CloseHandle(token);
                // 抛出错误
                throw new InvalidOperationException("把沙箱进程加入 Job Object 失败，Win32 错误码 " + err);
            }
            // 恢复主线程执行
            ResumeThread(pi.hThread);
            // 关闭线程句柄（不再需要）
            CloseHandle(pi.hThread);
            // 等待目标进程退出（超时由 Node 侧终止本助手进程，Job 关闭后自动清理整棵子进程树）
            WaitForSingleObject(pi.hProcess, INFINITE);
            // 读取目标进程退出码
            uint exitCode;
            // 读取失败时按 1 处理
            if (!GetExitCodeProcess(pi.hProcess, out exitCode)) exitCode = 1;
            // 关闭进程句柄
            CloseHandle(pi.hProcess);
            // 关闭 Job 句柄（KILL_ON_JOB_CLOSE 会清理任何残留后代进程）
            CloseHandle(job);
            // 关闭受限令牌句柄
            CloseHandle(token);
            // 释放环境块内存
            Marshal.FreeHGlobal(environment);
            // 把子进程退出码透传给 Node
            return unchecked((int)exitCode);
        }
        catch (Exception ex)
        {
            // 统一输出助手错误到 stderr，Node 会把它并入命令 stderr
            Console.Error.WriteLine("[win-sandbox] " + ex.Message);
            // 返回助手错误退出码
            return HELPER_ERROR_EXIT_CODE;
        }
    }

    // 解析后的助手参数
    private sealed class HelperOptions
    {
        // 工作区根目录
        public string Workspace;
        // 当前工作目录
        public string Cwd;
        // 沙箱临时目录
        public string TempDir;
        // 内存上限（MB），<=0 表示不限制
        public int MemoryMb;
        // 最大活动进程数，<=0 表示不限制
        public int MaxProcesses;
        // 工作区只读模式
        public bool ReadOnly;
        // 目标命令（可执行文件 + 参数）
        public List<string> Command;
    }

    // 解析命令行参数
    private static HelperOptions ParseArgs(string[] args)
    {
        // 初始化参数对象
        var options = new HelperOptions();
        // 目标命令列表
        options.Command = new List<string>();
        // 遍历参数
        for (int i = 0; i < args.Length; i++)
        {
            // 读取当前参数
            string arg = args[i];
            // 遇到 "--" 后剩余全部作为目标命令
            if (arg == "--")
            {
                // 收集剩余参数
                for (int j = i + 1; j < args.Length; j++) options.Command.Add(args[j]);
                // 结束遍历
                break;
            }
            // 根据选项名取出下一个参数值
            if (arg == "--workspace") options.Workspace = NextValue(args, ref i, arg);
            // 当前工作目录
            else if (arg == "--cwd") options.Cwd = NextValue(args, ref i, arg);
            // 临时目录
            else if (arg == "--temp-dir") options.TempDir = NextValue(args, ref i, arg);
            // 内存上限
            else if (arg == "--memory-mb") options.MemoryMb = int.Parse(NextValue(args, ref i, arg));
            // 进程数上限
            else if (arg == "--max-processes") options.MaxProcesses = int.Parse(NextValue(args, ref i, arg));
            // 只读标记
            else if (arg == "--readonly") options.ReadOnly = true;
            // 未知选项报错
            else throw new InvalidOperationException("未知参数：" + arg);
        }
        // 校验必填项
        if (string.IsNullOrEmpty(options.Workspace) || string.IsNullOrEmpty(options.Cwd) || string.IsNullOrEmpty(options.TempDir) || options.Command.Count == 0)
        {
            // 参数不足时抛错
            throw new InvalidOperationException("参数不足：需要 --workspace、--cwd、--temp-dir 与 -- <command>");
        }
        // 解析工作区与工作目录绝对路径
        options.Workspace = Path.GetFullPath(options.Workspace);
        // 解析工作目录绝对路径
        options.Cwd = Path.GetFullPath(options.Cwd);
        // 解析临时目录绝对路径
        options.TempDir = Path.GetFullPath(options.TempDir);
        // 返回解析结果
        return options;
    }

    // 取选项值并推进索引
    private static string NextValue(string[] args, ref int index, string name)
    {
        // 索引越界说明缺值
        if (index + 1 >= args.Length) throw new InvalidOperationException("参数缺少值：" + name);
        // 推进到值位置
        index++;
        // 返回参数值
        return args[index];
    }

    // 调用系统 icacls 给目录打低完整性继承标签
    private static void RunIcaclsLowIntegrity(string dir, bool recursive)
    {
        // 构造隐藏窗口的 icacls 启动参数
        var psi = new ProcessStartInfo();
        // 使用系统目录下的 icacls.exe，避免 PATH 被篡改
        psi.FileName = Path.Combine(Environment.SystemDirectory, "icacls.exe");
        // 设置目录低完整性标签，OI/CI 让子文件与子目录继承；recursive 时同时处理既有子目录与文件
        psi.Arguments = "\"" + dir.TrimEnd('\\') + "\" /setintegritylevel (OI)(CI)L" + (recursive ? " /T /Q" : " /Q");
        // 不创建窗口
        psi.CreateNoWindow = true;
        // 不经过 shell
        psi.UseShellExecute = false;
        // 捕获输出便于报错
        psi.RedirectStandardOutput = true;
        // 捕获错误输出
        psi.RedirectStandardError = true;
        // 启动 icacls
        using (Process process = Process.Start(psi))
        {
            // 启动失败抛错
            if (process == null) throw new InvalidOperationException("无法启动 icacls.exe");
            // 读取标准错误
            string stderr = process.StandardError.ReadToEnd();
            // 读取标准输出（避免管道阻塞）
            process.StandardOutput.ReadToEnd();
            // 最多等待 10 秒
            if (!process.WaitForExit(10000))
            {
                // 超时尝试结束进程
                try { process.Kill(); } catch { }
                // 抛出超时错误
                throw new InvalidOperationException("设置低完整性标签超时：" + dir);
            }
            // 非零退出表示设置失败
            if (process.ExitCode != 0)
            {
                // 携带错误输出抛错
                throw new InvalidOperationException("设置低完整性标签失败（" + dir + "）：" + stderr.Trim());
            }
        }
    }

    // 创建低完整性令牌
    private static bool CreateLowIntegrityToken(out IntPtr newToken)
    {
        // 打开当前进程令牌
        IntPtr currentToken;
        // 需要全部访问权限以便设置完整性标签
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, out currentToken))
        {
            // 失败时输出 0
            newToken = IntPtr.Zero;
            // 返回失败
            return false;
        }
        try
        {
            // 创建受限令牌：禁用最大权限，不附加限制 SID（低完整性自身承担写入边界）
            if (!CreateRestrictedToken(currentToken, DISABLE_MAX_PRIVILEGE, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out newToken))
            {
                // 失败返回
                return false;
            }
        }
        finally
        {
            // 关闭原始令牌句柄
            CloseHandle(currentToken);
        }
        // 分配低完整性 SID
        IntPtr lowSid;
        // 字符串 SID 转二进制
        if (!ConvertStringSidToSidW("S-1-16-4096", out lowSid))
        {
            // 关闭已创建令牌
            CloseHandle(newToken);
            // 置空输出
            newToken = IntPtr.Zero;
            // 返回失败
            return false;
        }
        try
        {
            // 构造强制标签结构
            var label = new TOKEN_MANDATORY_LABEL();
            // 绑定低完整性 SID
            label.Label.Sid = lowSid;
            // 设置完整性标签属性
            label.Label.Attributes = SE_GROUP_INTEGRITY;
            // 结构大小
            int size = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL));
            // 分配非托管内存
            IntPtr labelPtr = Marshal.AllocHGlobal(size);
            try
            {
                // 写入结构
                Marshal.StructureToPtr(label, labelPtr, false);
                // 设置令牌完整性级别为低
                if (!SetTokenInformation(newToken, TokenIntegrityLevel, labelPtr, size))
                {
                    // 设置失败关闭令牌
                    CloseHandle(newToken);
                    // 置空输出
                    newToken = IntPtr.Zero;
                    // 返回失败
                    return false;
                }
            }
            finally
            {
                // 释放结构内存
                Marshal.FreeHGlobal(labelPtr);
            }
        }
        finally
        {
            // 释放系统分配的二进制 SID
            LocalFree(lowSid);
        }
        // 创建成功
        return true;
    }

    // 创建并配置 Job Object
    private static IntPtr CreateAndConfigureJob(int memoryMb, int maxProcesses)
    {
        // 创建匿名 Job Object
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        // 创建失败抛错
        if (job == IntPtr.Zero) throw new InvalidOperationException("创建 Job Object 失败，Win32 错误码 " + Marshal.GetLastWin32Error());
        // 构造扩展限制信息
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        // 组装限制标志
        uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // 配置进程数上限
        if (maxProcesses > 0)
        {
            // 启用活动进程数限制
            flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
            // 写入上限值
            info.BasicLimitInformation.ActiveProcessLimit = (uint)maxProcesses;
        }
        // 配置内存上限
        if (memoryMb > 0)
        {
            // 计算字节上限
            ulong bytes = (ulong)memoryMb * 1024UL * 1024UL;
            // 启用单进程与整 Job 内存限制
            flags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_JOB_MEMORY;
            // 写入单进程内存上限
            info.ProcessMemoryLimit = new UIntPtr(bytes);
            // 写入整 Job 内存上限
            info.JobMemoryLimit = new UIntPtr(bytes);
        }
        // 写入限制标志
        info.BasicLimitInformation.LimitFlags = flags;
        // 分配非托管内存
        int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        // 申请结构内存
        IntPtr infoPtr = Marshal.AllocHGlobal(size);
        try
        {
            // 写入结构内容
            Marshal.StructureToPtr(info, infoPtr, false);
            // 设置 Job 限制信息
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, infoPtr, (uint)size))
            {
                // 失败关闭 Job
                int err = Marshal.GetLastWin32Error();
                // 关闭句柄
                CloseHandle(job);
                // 抛出可读错误
                throw new InvalidOperationException("设置 Job Object 限制失败，Win32 错误码 " + err);
            }
        }
        finally
        {
            // 释放结构内存
            Marshal.FreeHGlobal(infoPtr);
        }
        // 返回配置好的 Job 句柄
        return job;
    }

    // 保证标准句柄有效：无效时打开 NUL 设备兜底
    private static IntPtr EnsureStdHandle(int stdId, bool forRead)
    {
        // 获取当前标准句柄
        IntPtr handle = GetStdHandle(stdId);
        // 无效句柄值（0 或 -1）时打开 NUL 兜底
        if (handle == IntPtr.Zero || handle == new IntPtr(-1))
        {
            // 读句柄用 GENERIC_READ，写/错误句柄用 GENERIC_WRITE
            uint access = forRead ? GENERIC_READ : GENERIC_WRITE;
            // 打开 NUL 设备
            handle = CreateFileW("NUL", access, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, OPEN_EXISTING, 0, IntPtr.Zero);
        }
        // 返回可用句柄
        return handle;
    }

    // 把当前进程环境变量封装为 Unicode 环境块
    private static IntPtr BuildEnvironmentBlock()
    {
        // 有序字典保证环境块顺序稳定
        var dict = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        // 遍历当前环境变量（来自 Node spawn 时传入的 env）
        foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
        {
            // 取键值字符串
            string key = entry.Key as string;
            // 取环境变量值
            string value = entry.Value as string;
            // 忽略空键
            if (key == null || value == null) continue;
            // 忽略含等号的非法键
            if (key.IndexOf('=') >= 0) continue;
            // 写入字典（覆盖同名）
            dict[key] = value;
        }
        // 构造环境块文本
        var sb = new StringBuilder();
        // 逐项拼接 key=value\0
        foreach (KeyValuePair<string, string> item in dict)
        {
            // 拼键
            sb.Append(item.Key);
            // 分隔符
            sb.Append('=');
            // 拼值
            sb.Append(item.Value);
            // 字符串结束符
            sb.Append('\0');
        }
        // 环境块额外结束符
        sb.Append('\0');
        // 转换为非托管 Unicode 字符串
        return Marshal.StringToHGlobalUni(sb.ToString());
    }

    // 组装传给子进程的命令行
    private static StringBuilder BuildProcessCommandLine(List<string> command)
    {
        // 取可执行文件参数
        string exe = command[0];
        // 构造结果
        var sb = new StringBuilder();
        // cmd.exe 的 /c 后整条命令是 shell 语法，需要保留原始引号与重定向符，不能走通用参数转义
        if (IsCmdExe(exe) && command.Count >= 4 && string.Equals(command[1], "/d", StringComparison.OrdinalIgnoreCase) && string.Equals(command[2], "/s", StringComparison.OrdinalIgnoreCase) && string.Equals(command[3], "/c", StringComparison.OrdinalIgnoreCase))
        {
            // 拼接可执行文件名
            sb.Append(QuoteWindowsArg(exe));
            // 固定参数 + /c 引出整条命令
            sb.Append(" /d /s /c \"");
            // 写入原始 shell 命令
            sb.Append(command[4]);
            // 结尾引号
            sb.Append('"');
            // 返回命令行
            return sb;
        }
        // 非 cmd 情况按 Windows 参数转义规则逐个拼接
        sb.Append(QuoteWindowsArg(exe));
        // 遍历其余参数
        for (int i = 1; i < command.Count; i++)
        {
            // 参数前加空格
            sb.Append(' ');
            // 写入转义后的参数
            sb.Append(QuoteWindowsArg(command[i]));
        }
        // 返回命令行
        return sb;
    }

    // 判断是否 cmd.exe（兼容仅写 cmd 或完整路径）
    private static bool IsCmdExe(string exe)
    {
        // 取小写文件名
        string name = Path.GetFileName(exe).ToLowerInvariant();
        // 匹配 cmd 或 cmd.exe
        return name == "cmd" || name == "cmd.exe";
    }

    // 按 Windows 命令行解析规则转义单个参数
    private static string QuoteWindowsArg(string arg)
    {
        // 空参数固定为两个双引号
        if (arg.Length == 0) return "\"\"";
        // 不含空白与双引号时无需加引号
        if (arg.IndexOfAny(new char[] { ' ', '\t', '"', '\n', '\v' }) < 0) return arg;
        // 开始构造带引号参数
        var sb = new StringBuilder();
        // 起始引号
        sb.Append('"');
        // 记录连续反斜杠数量
        int backslashes = 0;
        // 逐字符处理
        foreach (char c in arg)
        {
            // 反斜杠累计
            if (c == '\\')
            {
                // 计数并继续
                backslashes++;
                // 进入下一字符
                continue;
            }
            // 遇到双引号：前面的反斜杠加倍并补一个转义反斜杠
            if (c == '"')
            {
                // 追加 2n+1 个反斜杠
                sb.Append('\\', backslashes * 2 + 1);
                // 追加引号
                sb.Append('"');
                // 清空计数
                backslashes = 0;
                // 进入下一字符
                continue;
            }
            // 普通字符：先把累计反斜杠原样输出
            sb.Append('\\', backslashes);
            // 清空计数
            backslashes = 0;
            // 追加当前字符
            sb.Append(c);
        }
        // 参数末尾反斜杠需加倍，避免转义结尾引号
        sb.Append('\\', backslashes * 2);
        // 结束引号
        sb.Append('"');
        // 返回转义结果
        return sb.ToString();
    }
}