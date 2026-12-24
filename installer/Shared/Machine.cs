// What the elevated part of the installer does to the machine itself: checking and locking the
// program folder, stopping everything that uses it, and remembering the previous setup so a failed
// install can put it back. The rest of the setup is done by vpn-tui.exe (src/core/msi.ts).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

namespace VpnTui.Setup
{
    static class Places
    {
        public const string TaskName = "VPN-TUI", LegacyTaskName = "FortiVpn", RunValue = "VPN-TUI Tray";
        public const string RunKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
        public const string AppKey = @"SOFTWARE\VPN-TUI";
        public const string EnvironmentKey = @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";

        public static readonly string ProgramFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        public static readonly string ProgramFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        public static readonly string ProgramData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
        public static readonly string Windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        public static readonly string System32 = Environment.SystemDirectory;
        public static readonly string DefaultFolder = Path.Combine(ProgramFiles, "VPN-TUI");
        public static readonly string LegacyFolder = Path.Combine(ProgramFiles, "FortiVpn");
        public static readonly string Data = Path.Combine(ProgramData, "VPN-TUI");
        public static readonly string LegacyData = Path.Combine(ProgramData, "FortiVpn");
        public static readonly string OpenConnect = Path.Combine(ProgramFiles, @"OpenConnect\openconnect.exe");

        public static string FolderProblem(string dir)
        {
            return Folders.Problem(dir, Path.GetPathRoot(Windows), Windows, ProgramData, new[] { ProgramFiles, ProgramFilesX86 });
        }

        /// <summary>The folder an MSI install recorded, even if its files are gone, or null.</summary>
        public static string RegisteredFolder()
        {
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(AppKey))
            {
                string dir = k == null ? null : k.GetValue("InstallDir") as string;
                return string.IsNullOrEmpty(dir) ? null : Folders.Clean(dir);
            }
        }

        /// <summary>Where VPN-TUI is installed now, or null. Works without admin rights.</summary>
        public static string InstalledFolder()
        {
            var found = new List<string>();
            found.Add(RegisteredFolder());
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(RunKey))
            {
                string tray = k == null ? null : k.GetValue(RunValue) as string;
                if (!string.IsNullOrEmpty(tray))
                    try { found.Add(Path.GetDirectoryName(tray.Trim('"'))); } catch (ArgumentException) { }
            }
            // Setup always puts the folder on the system PATH.
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(EnvironmentKey))
                if (k != null) found.AddRange(((k.GetValue("Path") as string) ?? "").Split(';'));
            found.Add(DefaultFolder);
            // A folder an install may not use can't be one of ours (e.g. a developer's own copy).
            return Folders.FindInstalled(found.Where(f => f != null && FolderProblem(f) == null), File.Exists);
        }

        public static bool HasLegacy()
        {
            return Directory.Exists(LegacyData) || File.Exists(Path.Combine(LegacyFolder, "vpn.exe")) || File.Exists(Path.Combine(LegacyFolder, "FortiVpn.ps1"));
        }
    }

    static class Tool
    {
        /// <summary>Runs a Windows tool; returns its exit code and output.</summary>
        public static int Run(string exe, string args, out string output)
        {
            var info = new ProcessStartInfo(Path.Combine(Places.System32, exe), args)
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            using (Process p = Process.Start(info))
            {
                string error = "";
                p.ErrorDataReceived += (o, e) => { if (e.Data != null) error += e.Data + "\n"; };
                p.BeginErrorReadLine();
                string text = p.StandardOutput.ReadToEnd();
                p.WaitForExit();
                output = (text + error).Trim();
                return p.ExitCode;
            }
        }

        public static bool Run(string exe, string args)
        {
            string ignored;
            return Run(exe, args, out ignored) == 0;
        }
    }

    /// <summary>The service runs as SYSTEM from the program folder, so nobody else may be able to change it.</summary>
    static class FolderAccess
    {
        static readonly HashSet<string> Trusted = new HashSet<string>
        {
            "S-1-5-18", "S-1-5-32-544", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464" // SYSTEM, Administrators, TrustedInstaller
        };
        const int Danger = 0x10000 | 0x40 | 0x40000 | 0x80000 | 0x10000000; // delete, delete children, change permissions, take ownership, all

        /// <summary>Same check as installDirSafetyProblem in src/core/install.ts.</summary>
        public static string Problem(string dir)
        {
            string root = Path.GetPathRoot(dir);
            var drive = new DriveInfo(root);
            if (drive.DriveType != DriveType.Fixed) return "Install on a local fixed drive: " + root + " isn't one.";
            for (string p = Path.GetDirectoryName(dir); p != null && !Folders.Same(p, root); p = Path.GetDirectoryName(p))
            {
                if (!Directory.Exists(p)) continue;
                DirectorySecurity acl = Directory.GetAccessControl(p, AccessControlSections.Access | AccessControlSections.Owner);
                string owner = acl.GetOwner(typeof(SecurityIdentifier)).Value;
                if (!Trusted.Contains(owner)) return p + " belongs to " + Name(owner) + ", who isn't an administrator account and could swap the program. Choose a folder under Program Files.";
                foreach (FileSystemAccessRule r in acl.GetAccessRules(true, true, typeof(SecurityIdentifier)))
                {
                    string sid = r.IdentityReference.Value;
                    if (r.AccessControlType != AccessControlType.Allow || (r.PropagationFlags & PropagationFlags.InheritOnly) != 0) continue;
                    if (Trusted.Contains(sid) || sid == "S-1-3-0") continue;
                    if (((int)r.FileSystemRights & Danger) != 0) return Name(sid) + " may change " + p + " and could swap the program. Choose a folder under Program Files.";
                }
            }
            return null;
        }

        static string Name(string sid)
        {
            try { return new SecurityIdentifier(sid).Translate(typeof(NTAccount)).Value; }
            catch (Exception) { return sid; }
        }

        /// <summary>Outside Program Files: only administrators may change the folder. Same as lockInstallDir.</summary>
        public static void Lock(string dir)
        {
            Directory.CreateDirectory(dir);
            if (Folders.Under(dir, Places.ProgramFiles) || Folders.Under(dir, Places.ProgramFilesX86)) return;
            Icacls("\"" + dir + "\" /setowner *S-1-5-32-544 /T /C /Q");
            Icacls("\"" + dir + "\" /inheritance:r /grant:r *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F *S-1-5-32-545:(OI)(CI)RX");
            if (Directory.EnumerateFileSystemEntries(dir).Any()) Icacls("\"" + dir + "\\*\" /reset /T /C /Q");
        }

        static void Icacls(string args)
        {
            string output;
            if (Tool.Run("icacls.exe", args, out output) != 0) throw new InvalidOperationException("Couldn't restrict the program folder: " + output);
        }

        /// <summary>A new folder only SYSTEM and administrators can open. It must not exist yet.</summary>
        public static void CreatePrivate(string dir)
        {
            if (Directory.Exists(dir) || File.Exists(dir)) throw new IOException(dir + " already exists.");
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            foreach (string sid in new[] { "S-1-5-18", "S-1-5-32-544" })
                acl.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            Directory.CreateDirectory(dir, acl);
        }
    }

    static class Programs
    {
        /// <summary>Stops the service, the VPN connection it runs, the tray icon and open windows.</summary>
        public static void Stop(string dir)
        {
            foreach (string task in new[] { Places.TaskName, Places.LegacyTaskName })
                if (File.Exists(TaskFile(task))) Tool.Run("schtasks.exe", "/End /TN \"\\" + task + "\"");
            CloseTray(dir);
            var ours = new List<string>
            {
                Path.Combine(dir, "vpn-tui.exe"), Path.Combine(dir, "vpn.exe"), Path.Combine(dir, "vpn-tray.exe"),
                Path.Combine(Places.LegacyFolder, "vpn.exe"), Places.OpenConnect
            };
            foreach (string data in new[] { Places.Data, Places.LegacyData })
            {
                string oc = ConfigValue(Path.Combine(data, "config.json"), "OpenConnectExe");
                if (!string.IsNullOrEmpty(oc)) ours.Add(oc);
            }
            // The service first: it would start openconnect.exe again.
            foreach (string file in ours)
                foreach (Process p in Running(file))
                    using (p)
                        try
                        {
                            p.Kill();
                            p.WaitForExit(10000);
                        }
                        catch (InvalidOperationException) { }               // already gone
                        catch (System.ComponentModel.Win32Exception) { }    // ending
        }

        public static bool ServiceRunning(string dir)
        {
            foreach (string f in new[] { Path.Combine(dir, "vpn-tui.exe"), Path.Combine(Places.LegacyFolder, "vpn.exe") })
                foreach (Process p in Running(f)) using (p) if (p.SessionId == 0) return true;
            return false;
        }

        static void CloseTray(string dir)
        {
            string exe = Path.Combine(dir, "vpn-tray.exe"), stop = Path.Combine(dir, "vpn-tray.stop");
            if (!Running(exe).Any()) return;
            try
            {
                File.WriteAllText(stop, "");
                for (int i = 0; i < 32 && Running(exe).Any(); i++) Thread.Sleep(250);
            }
            finally { File.Delete(stop); }
        }

        static List<Process> Running(string file)
        {
            var list = new List<Process>();
            foreach (Process p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(file)))
            {
                string path = Native.ImagePath(p.Id);
                if (path != null && Folders.Same(path, file)) list.Add(p); else p.Dispose();
            }
            return list;
        }

        static string ConfigValue(string file, string name)
        {
            try
            {
                var o = new JavaScriptSerializer().DeserializeObject(File.ReadAllText(file)) as Dictionary<string, object>;
                object v;
                return o != null && o.TryGetValue(name, out v) ? v as string : null;
            }
            catch (Exception) { return null; } // missing or unreadable: the default place is checked anyway
        }

        public static string TaskFile(string name) { return Path.Combine(Places.System32, "Tasks", name); }
    }

    /// <summary>The setup as it was before this install, kept in a private folder until it's finished.</summary>
    static class Snapshot
    {
        static readonly string[] DataFiles = { "config.json", @"status\settings.json" };

        public static void Take(string folder, string dir)
        {
            FolderAccess.CreatePrivate(folder);
            var info = new Dictionary<string, object>();
            info["dir"] = dir;
            info["dirExisted"] = Directory.Exists(dir);
            info["dataExisted"] = Directory.Exists(Places.Data);
            info["running"] = Programs.ServiceRunning(dir);
            foreach (string f in DataFiles)
            {
                string from = Path.Combine(Places.Data, f);
                if (File.Exists(from)) File.Copy(from, Path.Combine(folder, Path.GetFileName(f)));
            }
            string task = Programs.TaskFile(Places.TaskName);
            if (File.Exists(task)) File.Copy(task, Path.Combine(folder, "task.xml"));
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(Places.EnvironmentKey))
                info["onPath"] = PathText.Has(k.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string, dir);
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(Places.RunKey))
                info["tray"] = k == null ? null : k.GetValue(Places.RunValue) as string;
            File.WriteAllText(Path.Combine(folder, "info.json"), new JavaScriptSerializer().Serialize(info));
        }

        /// <summary>Puts the previous setup back. Each part is tried even if another fails.</summary>
        public static void Restore(string folder, Action<string> log)
        {
            string file = Path.Combine(folder, "info.json");
            if (!File.Exists(file)) return; // it stopped before anything was changed
            var info = (Dictionary<string, object>)new JavaScriptSerializer().DeserializeObject(File.ReadAllText(file));
            string dir = (string)info["dir"];
            Action<string, Action> part = (what, act) =>
            {
                try { act(); }
                catch (Exception e) { log("Couldn't restore " + what + ": " + e.Message); }
            };
            part("the running programs", () => Programs.Stop(dir));
            part("the settings", () =>
            {
                foreach (string f in DataFiles)
                {
                    string saved = Path.Combine(folder, Path.GetFileName(f)), to = Path.Combine(Places.Data, f);
                    if (File.Exists(saved))
                    {
                        // Into the existing file where there is one, so its access stays as it is.
                        Directory.CreateDirectory(Path.GetDirectoryName(to));
                        File.WriteAllBytes(to, File.ReadAllBytes(saved));
                    }
                    else File.Delete(to);
                }
            });
            if (!(bool)info["dataExisted"]) part("the data folder", () => { if (Directory.Exists(Places.Data)) Directory.Delete(Places.Data, true); });
            part("the system PATH", () => SetOnPath(dir, (bool)info["onPath"]));
            part("the tray icon", () =>
            {
                using (RegistryKey k = Registry.LocalMachine.CreateSubKey(Places.RunKey))
                {
                    var tray = info["tray"] as string;
                    if (tray != null) k.SetValue(Places.RunValue, tray); else k.DeleteValue(Places.RunValue, false);
                }
            });
            string exe = Path.Combine(dir, "vpn-tui.exe"), link = Path.Combine(dir, "vpn.exe");
            part("the vpn command", () =>
            {
                File.Delete(link);
                if (File.Exists(exe) && !Native.CreateHardLink(link, exe, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
                if (!(bool)info["dirExisted"] && Directory.Exists(dir) && !Directory.EnumerateFileSystemEntries(dir).Any()) Directory.Delete(dir);
            });
            part("the startup task", () =>
            {
                string xml = Path.Combine(folder, "task.xml"), output = "";
                if (File.Exists(xml))
                {
                    if (Tool.Run("schtasks.exe", "/Create /F /TN \"\\" + Places.TaskName + "\" /XML \"" + xml + "\"", out output) != 0) throw new InvalidOperationException(output);
                }
                else if (File.Exists(Programs.TaskFile(Places.TaskName))) Tool.Run("schtasks.exe", "/Delete /F /TN \"\\" + Places.TaskName + "\"");
                if ((bool)info["running"])
                    foreach (string t in new[] { Places.TaskName, Places.LegacyTaskName })
                        if (File.Exists(Programs.TaskFile(t))) { Tool.Run("schtasks.exe", "/Run /TN \"\\" + t + "\""); break; }
            });
            part("the tray icon", () => Native.StartForSignedInUser(Path.Combine(dir, "vpn-tray.exe")));
        }

        public static void Delete(string folder)
        {
            if (Directory.Exists(folder)) Directory.Delete(folder, true);
        }

        static void SetOnPath(string dir, bool wanted)
        {
            using (RegistryKey k = Registry.LocalMachine.OpenSubKey(Places.EnvironmentKey, true))
            {
                string raw = (string)k.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames);
                if (PathText.Has(raw, dir) == wanted) return;
                k.SetValue("Path", wanted ? PathText.With(raw, dir) : PathText.Without(raw, dir), RegistryValueKind.ExpandString);
            }
            Native.EnvironmentChanged();
        }
    }

    static class Native
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateHardLink(string link, string existing, IntPtr security);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool QueryFullProcessImageName(IntPtr process, int flags, System.Text.StringBuilder name, ref int size);
        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll")]
        static extern uint WTSGetActiveConsoleSessionId();
        [DllImport("wtsapi32.dll", SetLastError = true)]
        static extern bool WTSQueryUserToken(uint session, out IntPtr token);
        [DllImport("userenv.dll", SetLastError = true)]
        static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
        [DllImport("userenv.dll")]
        static extern bool DestroyEnvironmentBlock(IntPtr block);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr SendMessageTimeout(IntPtr window, uint message, UIntPtr w, string l, uint flags, uint timeout, out UIntPtr result);
        [DllImport("user32.dll")]
        public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFO
        {
            public int cb;
            public string reserved, desktop, title;
            public int x, y, xSize, ySize, xChars, yChars, fill, flags;
            public short show, reserved2;
            public IntPtr reserved3, input, output, error;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION
        {
            public IntPtr process, thread;
            public int pid, tid;
        }

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcessAsUser(IntPtr token, string app, string commandLine, IntPtr processSecurity, IntPtr threadSecurity,
            bool inherit, uint flags, IntPtr environment, string folder, ref STARTUPINFO startup, out PROCESS_INFORMATION info);

        public static string ImagePath(int pid)
        {
            IntPtr h = OpenProcess(0x1000, false, pid); // query limited information
            if (h == IntPtr.Zero) return null;
            try
            {
                var name = new System.Text.StringBuilder(32768);
                int size = name.Capacity;
                return QueryFullProcessImageName(h, 0, name, ref size) ? name.ToString() : null;
            }
            finally { CloseHandle(h); }
        }

        public static void EnvironmentChanged()
        {
            UIntPtr r;
            SendMessageTimeout((IntPtr)0xffff, 0x001A, UIntPtr.Zero, "Environment", 0x0002, 5000, out r);
        }

        /// <summary>
        /// Starts a program as whoever is signed in at this PC, without admin rights. Does nothing
        /// if nobody is; the tray icon starts at the next sign-in anyway.
        /// </summary>
        public static bool StartForSignedInUser(string exe)
        {
            IntPtr token, environment;
            if (!File.Exists(exe) || !WTSQueryUserToken(WTSGetActiveConsoleSessionId(), out token)) return false;
            try
            {
                if (!CreateEnvironmentBlock(out environment, token, false)) return false;
                try
                {
                    var startup = new STARTUPINFO { desktop = @"winsta0\default" };
                    startup.cb = Marshal.SizeOf(startup);
                    PROCESS_INFORMATION info;
                    if (!CreateProcessAsUser(token, exe, "\"" + exe + "\"", IntPtr.Zero, IntPtr.Zero, false, 0x400, environment, Places.Windows, ref startup, out info)) return false;
                    CloseHandle(info.process);
                    CloseHandle(info.thread);
                    return true;
                }
                finally { DestroyEnvironmentBlock(environment); }
            }
            finally { CloseHandle(token); }
        }
    }
}
