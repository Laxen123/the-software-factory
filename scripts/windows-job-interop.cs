using System;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace VetappWindowsJobs {
  public static class JobInterop {
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo, uint cbInfoLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenJobObject(uint dwDesiredAccess, bool bInheritHandle, string lpName);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr hJob, int infoClass, IntPtr lpInfo,
      uint cbInfoLength, IntPtr lpReturnLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr hProcess, IntPtr hJob, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DuplicateHandle(IntPtr hSourceProcessHandle, IntPtr hSourceHandle,
      IntPtr hTargetProcessHandle, out IntPtr lpTargetHandle, uint dwDesiredAccess,
      bool bInheritHandle, uint dwOptions);

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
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
    struct IO_COUNTERS {
      public ulong ReadOperationCount;
      public ulong WriteOperationCount;
      public ulong OtherOperationCount;
      public ulong ReadTransferCount;
      public ulong WriteTransferCount;
      public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
      public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
      public IO_COUNTERS IoInfo;
      public UIntPtr ProcessMemoryLimit;
      public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed;
      public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
      public uint ControlFlags;
      public uint CpuRate;
    }

    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr hProcess, int infoClass,
      ref PROCESS_BASIC_INFORMATION info, int infoLength, out int returnLength);

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_BASIC_INFORMATION {
      public IntPtr ExitStatus;
      public IntPtr PebBaseAddress;
      public IntPtr AffinityMask;
      public IntPtr BasePriority;
      public IntPtr UniqueProcessId;
      public IntPtr InheritedFromUniqueProcessId;
    }

    public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    public const uint JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x1;
    public const uint JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x4;
    public const int JobObjectBasicLimitInformation = 2;
    public const int JobObjectBasicProcessIdList = 3;
    public const int JobObjectExtendedLimitInformation = 9;
    public const int JobObjectCpuRateControlInformation = 15;
    public const uint DUPLICATE_SAME_ACCESS = 0x2;
    public const uint JOB_OBJECT_QUERY = 0x4;
    public const int ERROR_ALREADY_EXISTS = 183;

    static IntPtr _killJob = IntPtr.Zero;

    // This anonymous inner job deliberately kills all members when this process closes its handle.
    // Creates a kill-on-close job and assigns THIS process to it; children created
    // afterwards inherit membership (nested jobs are fine on Windows 8+, and plan 3544's
    // outer named CPU-cap job nests with this one — measured, both memberships hold). The
    // handle is deliberately never closed -- process death closes it, and that close IS the
    // kill mechanism. Returns false (never throws) so the caller can degrade to taskkill.
    //
    // Lifted verbatim from prepush-job-wrapper.ps1's own here-string (plan 1674) when plan
    // 3544 extracted this interop into a file two callers share. The lesson is the comment,
    // not the code: keep it here, where the code now lives.
    public static bool AssignSelfToKillOnCloseJob() {
      IntPtr job = CreateJobObject(IntPtr.Zero, null);
      if (job == IntPtr.Zero) return false;
      var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
      IntPtr buf = Marshal.AllocHGlobal(len);
      try {
        Marshal.StructureToPtr(info, buf, false);
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, buf, (uint)len)) return false;
        if (!AssignProcessToJobObject(job, GetCurrentProcess())) return false;
        _killJob = job;
        return true;
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    }

    // The session hook's half of plan 6991: revalidate the process identity while holding its
    // handle (the handle prevents PID reuse between validation and the change), then lower its
    // priority to BelowNormal. It touches no job: the shared CPU cap moved to the heavy runners
    // (JoinJobFreeProcessToSharedCap below), because a session is already in Claude's own job and
    // can join a shared one only while that one is empty (plan 6991, verified evidence).
    // Returns 1 = priority set, 0 = not set, -1 = identity mismatch, -2 = any other exception.
    public static int ApplySessionPriority(int processId, string expectedImageName,
        long expectedStartTimeUtcTicks) {
      try {
        using (Process process = Process.GetProcessById(processId)) {
          // Force the OS handle open before reading either identity field. Process caches this
          // handle, so validation and the change below stay bound to the same process object.
          IntPtr processHandle = process.Handle;
          if (!String.Equals(process.ProcessName, StripExe(expectedImageName), StringComparison.OrdinalIgnoreCase) ||
              process.StartTime.ToUniversalTime().Ticks != expectedStartTimeUtcTicks) return -1;
          try {
            process.PriorityClass = ProcessPriorityClass.BelowNormal;
            return 1;
          } catch {
            return 0;
          }
        }
      } catch (ArgumentException) {
        return -1; // the pid no longer names a live process
      } catch {
        return -2;
      }
    }

    static string StripExe(string imageName) {
      string name = imageName ?? "";
      return name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
        ? name.Substring(0, name.Length - 4) : name;
    }

    // Plan 6991: a heavy runner (the test queue runner, the push test runner) joins ONE shared,
    // named job with a hard CPU rate cap, while it is still in no job. The rules this keeps:
    //   - A target that is already in ANY job is refused (code 2) and nothing is created. A job
    //     takes its place in the job tree from its first member: had that member been inside a
    //     kill-on-close job (Claude's and node's own are), the shared job would sit inside it and
    //     every later member would die when that job closed. Joining only job-free processes keeps
    //     the shared job at the top of the tree.
    //   - The job carries CPU rate control only (class 15). No limit information (class 2 or 9) is
    //     ever written, so it is never kill-on-close and allows no breakaway: every later child of
    //     the runner is born inside the cap.
    //   - An existing job (error 183) is never set again, so one run's percent cannot change the
    //     rate another run set.
    // Returns one line: code=<n> win32=<n> created=<0|1> cpuFlags=0x<hex> rate=<n> limitFlags=0x<hex>
    // (plus " msg=<text>" for code 9). Codes: 0 joined a job this call created, 1 joined an existing
    // job, 2 target already in a job, 3 image name mismatch, 4 CreateJobObject failed, 5 setting the
    // rate failed, 6 AssignProcessToJobObject failed, 7 joined but the parked handle failed (the
    // name may not outlive this helper), 9 any exception.
    public static string JoinJobFreeProcessToSharedCap(int processId, string expectedImageName,
        string jobName, uint cpuRate) {
      int win32 = 0;
      int created = 0;
      try {
        using (Process process = Process.GetProcessById(processId)) {
          IntPtr processHandle = process.Handle;
          if (!String.Equals(process.ProcessName, StripExe(expectedImageName), StringComparison.OrdinalIgnoreCase))
            return JoinLine(3, 0, 0, IntPtr.Zero);
          bool inJob;
          if (!IsProcessInJob(processHandle, IntPtr.Zero, out inJob))
            return JoinLine(9, Marshal.GetLastWin32Error(), 0, IntPtr.Zero, "IsProcessInJob failed");
          if (inJob) return JoinLine(2, 0, 0, IntPtr.Zero);

          IntPtr job = CreateJobObject(IntPtr.Zero, jobName);
          win32 = Marshal.GetLastWin32Error();
          if (job == IntPtr.Zero) return JoinLine(4, win32, 0, IntPtr.Zero);
          bool existed = win32 == ERROR_ALREADY_EXISTS;
          created = existed ? 0 : 1;
          win32 = 0;
          try {
            if (!existed) {
              var info = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION();
              info.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
              info.CpuRate = cpuRate;
              int len = Marshal.SizeOf(typeof(JOBOBJECT_CPU_RATE_CONTROL_INFORMATION));
              IntPtr buf = Marshal.AllocHGlobal(len);
              try {
                Marshal.StructureToPtr(info, buf, false);
                if (!SetInformationJobObject(job, JobObjectCpuRateControlInformation, buf, (uint)len))
                  return JoinLine(5, Marshal.GetLastWin32Error(), created, IntPtr.Zero);
              } finally {
                Marshal.FreeHGlobal(buf);
              }
            }
            if (!AssignProcessToJobObject(job, processHandle))
              return JoinLine(6, Marshal.GetLastWin32Error(), created, job);
            // A named job stays discoverable only while some process holds an open handle to it.
            // Park a duplicate in the target so the shared name outlives this short-lived helper.
            // The parked handle is intentionally never used or closed by the target.
            IntPtr parkedHandle;
            if (!DuplicateHandle(GetCurrentProcess(), job, processHandle, out parkedHandle,
                  0, false, DUPLICATE_SAME_ACCESS))
              return JoinLine(7, Marshal.GetLastWin32Error(), created, job);
            return JoinLine(existed ? 1 : 0, 0, created, job);
          } finally {
            CloseHandle(job);
          }
        }
      } catch (Exception error) {
        return JoinLine(9, win32, created, IntPtr.Zero, error.GetType().Name + ": " + error.Message);
      }
    }

    static string JoinLine(int code, int win32, int created, IntPtr job, string msg = null) {
      uint cpuFlags = 0, rate = 0, limitFlags = 0;
      if (job != IntPtr.Zero) ReadJobLimits(job, out cpuFlags, out rate, out limitFlags);
      string line = "code=" + code + " win32=" + win32 + " created=" + created +
        " cpuFlags=0x" + cpuFlags.ToString("x") + " rate=" + rate + " limitFlags=0x" + limitFlags.ToString("x");
      if (msg != null) line += " msg=" + msg.Replace("\r", " ").Replace("\n", " ");
      return line;
    }

    // Reads the CPU rate control (class 15) and the basic limit flags (class 2) back from a job.
    // Fields it cannot read stay 0.
    static void ReadJobLimits(IntPtr job, out uint cpuFlags, out uint rate, out uint limitFlags) {
      cpuFlags = 0; rate = 0; limitFlags = 0;
      int cpuLen = Marshal.SizeOf(typeof(JOBOBJECT_CPU_RATE_CONTROL_INFORMATION));
      IntPtr cpuBuf = Marshal.AllocHGlobal(cpuLen);
      try {
        if (QueryInformationJobObject(job, JobObjectCpuRateControlInformation, cpuBuf, (uint)cpuLen, IntPtr.Zero)) {
          var cpu = (JOBOBJECT_CPU_RATE_CONTROL_INFORMATION)Marshal.PtrToStructure(cpuBuf,
            typeof(JOBOBJECT_CPU_RATE_CONTROL_INFORMATION));
          cpuFlags = cpu.ControlFlags;
          rate = cpu.CpuRate;
        }
      } finally {
        Marshal.FreeHGlobal(cpuBuf);
      }
      int basicLen = Marshal.SizeOf(typeof(JOBOBJECT_BASIC_LIMIT_INFORMATION));
      IntPtr basicBuf = Marshal.AllocHGlobal(basicLen);
      try {
        if (QueryInformationJobObject(job, JobObjectBasicLimitInformation, basicBuf, (uint)basicLen, IntPtr.Zero)) {
          var basic = (JOBOBJECT_BASIC_LIMIT_INFORMATION)Marshal.PtrToStructure(basicBuf,
            typeof(JOBOBJECT_BASIC_LIMIT_INFORMATION));
          limitFlags = basic.LimitFlags;
        }
      } finally {
        Marshal.FreeHGlobal(basicBuf);
      }
    }

    // Read-only view of the shared cap (plan 6991, `win-cpu-cap.mjs --status`): opens the named job
    // for query only and assigns nothing. Prints `exists=0` when no job has that name, else
    // `exists=1 members=<pid,pid,...> cpuFlags=0x<hex> rate=<n> limitFlags=0x<hex>`.
    public static string DescribeSharedCap(string jobName) {
      IntPtr job = OpenJobObject(JOB_OBJECT_QUERY, false, jobName);
      if (job == IntPtr.Zero) {
        int error = Marshal.GetLastWin32Error();
        return error == 2 ? "exists=0" : "exists=? win32=" + error;
      }
      try {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST: two DWORD counts, then ULONG_PTR pids.
        const int maxPids = 4096;
        int headerLen = 8;
        int listLen = headerLen + maxPids * IntPtr.Size;
        IntPtr listBuf = Marshal.AllocHGlobal(listLen);
        string members = "";
        try {
          if (QueryInformationJobObject(job, JobObjectBasicProcessIdList, listBuf, (uint)listLen, IntPtr.Zero)) {
            int count = Marshal.ReadInt32(listBuf, 4);
            for (int i = 0; i < count && i < maxPids; i++) {
              long pid = Marshal.ReadIntPtr(listBuf, headerLen + i * IntPtr.Size).ToInt64();
              members += (i == 0 ? "" : ",") + pid;
            }
          } else {
            members = "? win32=" + Marshal.GetLastWin32Error();
          }
        } finally {
          Marshal.FreeHGlobal(listBuf);
        }
        uint cpuFlags, rate, limitFlags;
        ReadJobLimits(job, out cpuFlags, out rate, out limitFlags);
        return "exists=1 members=" + members + " cpuFlags=0x" + cpuFlags.ToString("x") +
          " rate=" + rate + " limitFlags=0x" + limitFlags.ToString("x");
      } finally {
        CloseHandle(job);
      }
    }

    // Terminates every process in the job -- INCLUDING the caller -- with exitCode.
    // On success this call never returns to PowerShell. (plan 1674)
    public static bool KillJob(uint exitCode) {
      if (_killJob == IntPtr.Zero) return false;
      return TerminateJobObject(_killJob, exitCode);
    }

    // Parent PID via NtQueryInformationProcess -- a direct in-process syscall, unlike a
    // Get-CimInstance/WMI query, which routes through the WMI service and is a documented
    // hang point on a loaded/AV-scanned host. A wrapper wedged in that pre-arm call while
    // the push died was the review-found unbounded-orphan startup window; this lookup
    // cannot block on another service. Returns -1 on failure. (plan 1674)
    //
    // STILL TRUE after plan 3544 reintroduced a WMI fallback in prepush-job-wrapper.ps1:
    // that fallback exists only for constrained-language mode, where Add-Type fails and
    // these syscalls therefore do not exist at all. It is bounded with the cmdlet-native
    // -OperationTimeoutSec because the .NET-typed bound it replaced could not run in the
    // very mode that triggers it. WMI remains service-mediated and can still hang under
    // host load; that is why it is the fallback and never the primary path.
    public static int GetParentPid() {
      return GetParentPidOf(Process.GetCurrentProcess().Id);
    }

    public static int GetParentPidOf(int processId) {
      var pbi = new PROCESS_BASIC_INFORMATION();
      int ret;
      using (Process process = Process.GetProcessById(processId)) {
        if (NtQueryInformationProcess(process.Handle, 0, ref pbi,
              Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out ret) != 0) return -1;
        return (int)pbi.InheritedFromUniqueProcessId.ToInt64();
      }
    }
  }
}
