// The MSI's custom actions (sequence: installer/Product/Package.wxs).
//
//   FindExisting   as the user      where it goes, and who may use the VPN
//   Prepare        elevated         check and lock the folder, remember the old setup, stop everything
//   (MSI)                           copies the files
//   Configure      elevated         vpn-tui.exe msi configure
//   OpenConnect    elevated         vpn-tui.exe msi openconnect (never fails the install)
//   Finish         elevated, commit vpn-tui.exe msi finish: FortiVpn removed, service and tray started
//   Remove         elevated         vpn-tui.exe msi remove (uninstall, before the files go)
//   Restore        elevated, rollback   puts the old setup back
using System;
using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.Text;
using WixToolset.Dtf.WindowsInstaller;

namespace VpnTui.Setup
{
    public static class Actions
    {
        [CustomAction]
        public static ActionResult FindExisting(Session session)
        {
            return Guard(session, () =>
            {
                string installed = Places.RegisteredFolder() ?? Places.InstalledFolder(), asked = Folders.Clean(session["INSTALLFOLDER"]);
                if (installed != null && asked.Length > 0 && !Folders.Same(asked, installed))
                    session.Log("VPN-TUI is already in " + installed + "; it's updated there, not in " + asked + ".");
                string dir = installed ?? (asked.Length > 0 ? asked : Places.DefaultFolder);
                string problem = Places.FolderProblem(dir);
                if (problem != null) throw new InstallProblem(dir + ": " + problem);
                session["INSTALLFOLDER"] = dir + "\\";
                session["VPNTUI_DIR"] = dir;
                session["VPNTUI_SNAPSHOT"] = Path.Combine(Places.ProgramData, "VPN-TUI-install-" + Guid.NewGuid().ToString("N"));

                string owner = session["OWNER"];
                if (owner.Length == 0) return;
                try { session["OWNERSID"] = new NTAccount(owner).Translate(typeof(SecurityIdentifier)).Value; }
                catch (IdentityNotMappedException) { throw new InstallProblem("OWNER=" + owner + ": Windows doesn't know this account."); }
            });
        }

        [CustomAction]
        public static ActionResult Prepare(Session session)
        {
            return Guard(session, () =>
            {
                string dir = session.CustomActionData["DIR"];
                bool removing = session.CustomActionData["REMOVING"] == "1";
                Say(session, StepKind.Step, "Checking " + dir, 3);
                if (!removing)
                {
                    string problem = FolderAccess.Problem(dir);
                    if (problem != null) throw new InstallProblem(problem);
                }
                Snapshot.Take(session.CustomActionData["SNAPSHOT"], dir);
                Say(session, StepKind.Step, "Stopping the VPN and VPN-TUI if they're running", 6);
                Programs.Stop(dir);
                if (!removing) FolderAccess.Lock(dir);
                Say(session, StepKind.Step, (removing ? "Stopped" : "Copying the program to " + dir), 12);
            });
        }

        [CustomAction]
        public static ActionResult Configure(Session session)
        {
            return Guard(session, () =>
            {
                string dir = session.CustomActionData["DIR"], owner = session.CustomActionData["OWNER"];
                string args = "configure --dir \"" + dir + "\"" + (owner.Length > 0 ? " --owner " + new SecurityIdentifier(owner).Value : "");
                RunProgram(session, dir, args, 35, 55);
            });
        }

        [CustomAction]
        public static ActionResult OpenConnect(Session session)
        {
            return Guard(session, () =>
            {
                try { RunProgram(session, session.CustomActionData["DIR"], "openconnect", 56, 88); }
                catch (InstallCanceledException) { throw; }
                catch (Exception e)
                {
                    Say(session, StepKind.Warn, "OpenConnect wasn't installed: " + e.Message, 88);
                    Say(session, StepKind.Warn, "The VPN needs it. To try again, open VPN-TUI, press 2 (Setup), then o.", 88);
                }
            });
        }

        [CustomAction]
        public static ActionResult Finish(Session session)
        {
            // Everything is installed by now, so a problem here is reported, not undone.
            string dir = session.CustomActionData["DIR"];
            if (session.CustomActionData["REMOVING"] == "1")
            {
                if (session.CustomActionData["DELETESETTINGS"] == "1")
                    Try(session, "Couldn't delete the settings", () =>
                    {
                        foreach (string d in new[] { Places.Data, Places.LegacyData }) if (Directory.Exists(d)) Directory.Delete(d, true);
                        Say(session, StepKind.Step, "Deleted the settings and logs", 95);
                    });
            }
            else
            {
                Try(session, "The VPN service", () => RunProgram(session, dir, "finish", 90, 98, false));
                Try(session, "The tray icon starts at the next sign-in", () => Native.StartForSignedInUser(Path.Combine(dir, "vpn-tray.exe")));
            }
            Try(session, "Couldn't delete temporary files", () => Snapshot.Delete(session.CustomActionData["SNAPSHOT"]));
            return ActionResult.Success;
        }

        [CustomAction]
        public static ActionResult Remove(Session session)
        {
            return Guard(session, () =>
            {
                string dir = session.CustomActionData["DIR"];
                if (File.Exists(Path.Combine(dir, Folders.Exe))) RunProgram(session, dir, "remove", 20, 70);
            });
        }

        [CustomAction]
        public static ActionResult Restore(Session session)
        {
            string folder = session.CustomActionData["SNAPSHOT"];
            try
            {
                Snapshot.Restore(folder, session.Log);
                Snapshot.Delete(folder);
            }
            catch (Exception e) { session.Log("Couldn't restore the previous setup: " + e); }
            return ActionResult.Success;
        }

        /// <summary>For scripts/test-msi.ps1 (FAILTEST=1): fails after everything else, to test Restore.</summary>
        [CustomAction]
        public static ActionResult FailForTest(Session session)
        {
            return Guard(session, () => { throw new InstallProblem("Stopped on purpose (FAILTEST)."); });
        }

        sealed class InstallProblem : Exception
        {
            public InstallProblem(string message) : base(message) { }
        }

        static ActionResult Guard(Session session, Action action)
        {
            try
            {
                action();
                return ActionResult.Success;
            }
            catch (InstallCanceledException) { return ActionResult.UserExit; }
            catch (Exception e)
            {
                if (!(e is InstallProblem)) session.Log(e.ToString());
                Say(session, StepKind.Fail, e.Message, -1);
                using (var r = new Record(0)) // shown by msiexec's own dialogs, and in the log
                {
                    r.FormatString = Literal(e.Message);
                    try { session.Message(InstallMessage.Error, r); }
                    catch (InstallCanceledException) { }
                }
                return ActionResult.Failure;
            }
        }

        static void Try(Session session, string what, Action action)
        {
            try { action(); }
            catch (Exception e) { Say(session, StepKind.Warn, what + ": " + e.Message, -1); }
        }

        /// <summary>Square brackets and braces have a meaning in MSI messages.</summary>
        static string Literal(string text)
        {
            return text.Replace('[', '(').Replace(']', ')').Replace('{', '(').Replace('}', ')');
        }

        /// <summary>Returns false if the person pressed Cancel.</summary>
        static bool Say(Session session, StepKind kind, string text, int percent)
        {
            using (var r = new Record(0))
            {
                r.FormatString = Literal(new Step(kind, text, percent).ToMessage());
                try { return session.Message(InstallMessage.Info, r) != MessageResult.Cancel; }
                catch (InstallCanceledException) { return false; }
            }
        }

        /// <summary>Runs "vpn-tui.exe msi ..." and passes on what it prints. Percentages go from `from` to `to`.</summary>
        static void RunProgram(Session session, string dir, string args, int from, int to, bool canCancel = true)
        {
            var info = new ProcessStartInfo(Path.Combine(dir, Folders.Exe), "msi " + args)
            {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = dir,
                RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            string problem = null;
            var errors = new StringBuilder();
            int percent = from;
            using (Process p = Process.Start(info))
            {
                p.ErrorDataReceived += (o, e) => { if (e.Data != null) lock (errors) errors.AppendLine(e.Data); };
                p.BeginErrorReadLine();
                string line;
                while ((line = p.StandardOutput.ReadLine()) != null)
                {
                    Step s = Step.FromProgram(line, percent);
                    if (s == null) { session.Log(Literal(line)); continue; }
                    if (s.Kind == StepKind.Fail) { problem = s.Text; continue; }
                    if (!Say(session, s.Kind, s.Text, percent) && canCancel)
                    {
                        string ignored;
                        Tool.Run("taskkill.exe", "/PID " + p.Id + " /T /F", out ignored);
                        throw new InstallCanceledException();
                    }
                    if (s.Kind == StepKind.Step) percent = Math.Min(to, percent + Math.Max(1, (to - from) / 6));
                }
                p.WaitForExit();
                if (errors.Length > 0) session.Log(Literal(errors.ToString()));
                if (p.ExitCode != 0 || problem != null)
                    throw new InstallProblem(problem ?? "vpn-tui.exe msi " + args.Split(' ')[0] + " stopped with code " + p.ExitCode + ".");
            }
        }
    }
}
