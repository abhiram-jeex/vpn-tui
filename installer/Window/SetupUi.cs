// Connects the MSI to its window. Windows Installer calls this in the process of the person who
// started the installer, without admin rights; the elevated work reports back through messages.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;
using WixToolset.Dtf.WindowsInstaller;

namespace VpnTui.Setup
{
    enum Mode { New, Update, Maintain, Newer }

    /// <summary>What the first screen needs to know.</summary>
    sealed class Situation
    {
        public Mode Mode;
        public string Version = "", OtherVersion = "", Folder = "";
        public bool Legacy;
    }

    enum Choice { Cancel, Install, Repair, Uninstall }

    public sealed class SetupUi : IEmbeddedUI
    {
        SetupWindow window;
        Thread thread;
        int result; // from InstallEnd: 1 = finished
        bool failed;

        public bool Initialize(Session session, string resourcePath, ref InstallUIOptions internalUILevel)
        {
            // Silent and basic installs need no window. Uninstalling from Installed apps is always
            // basic: Windows asks "are you sure" itself, and the settings are kept.
            InstallUIOptions level = internalUILevel & (InstallUIOptions)7;
            if (level != InstallUIOptions.Full) return false;

            Situation situation = Look(session);
            var ready = new ManualResetEvent(false);
            thread = new Thread(() =>
            {
                try { Native.SetThreadDpiAwarenessContext((IntPtr)(-2)); } // sharp text on scaled screens
                catch (EntryPointNotFoundException) { }
                Application.EnableVisualStyles();
                window = new SetupWindow(situation);
                window.Shown += delegate { ready.Set(); };
                Application.Run(window);
            });
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            ready.WaitOne();

            Choice choice = window.WaitForChoice();
            if (choice == Choice.Cancel)
            {
                thread.Join();
                throw new InstallCanceledException();
            }
            if (choice == Choice.Uninstall)
            {
                session["REMOVE"] = "ALL";
                session["DELETESETTINGS"] = window.DeleteSettings ? "1" : "";
            }
            else
            {
                if (choice == Choice.Repair) session["REINSTALL"] = "ALL";
                else session["INSTALLFOLDER"] = window.Folder + "\\";
                using (WindowsIdentity me = WindowsIdentity.GetCurrent()) session["OWNERSID"] = me.User.Value;
            }
            internalUILevel = InstallUIOptions.Silent | InstallUIOptions.SourceResolutionOnly;
            return true;
        }

        static Situation Look(Session session)
        {
            string code = session["ProductCode"];
            var s = new Situation { Version = session["ProductVersion"], Legacy = Places.HasLegacy() };
            string installed = Places.RegisteredFolder() ?? Places.InstalledFolder();
            s.Folder = installed ?? Folders.Clean(session["INSTALLFOLDER"]);
            if (s.Folder.Length == 0) s.Folder = Places.DefaultFolder;
            if (new ProductInstallation(code).IsInstalled)
            {
                s.Mode = Mode.Maintain;
                return s;
            }
            var mine = new Version(s.Version);
            Version newest = ProductInstallation.GetRelatedProducts(session["UpgradeCode"])
                .Where(p => p.IsInstalled && p.ProductVersion != null).Select(p => p.ProductVersion).DefaultIfEmpty(null).Max();
            if (newest != null && Three(newest) > Three(mine))
            {
                s.Mode = Mode.Newer;
                s.OtherVersion = Three(newest).ToString();
            }
            else s.Mode = installed != null ? Mode.Update : Mode.New;
            return s;
        }

        static Version Three(Version v) { return new Version(v.Major, v.Minor, Math.Max(0, v.Build)); }

        public MessageResult ProcessMessage(InstallMessage messageType, Record messageRecord, MessageButtons buttons, MessageIcon icon, MessageDefaultButton defaultButton)
        {
            try
            {
                switch (messageType)
                {
                    case InstallMessage.Info:
                        Step step = messageRecord == null ? null : Step.FromMessage(messageRecord.ToString());
                        if (step != null) window.Add(step);
                        break;
                    case InstallMessage.Error:
                    case InstallMessage.FatalExit:
                    case InstallMessage.OutOfDiskSpace:
                        failed = true;
                        string text = messageRecord == null ? "" : messageRecord.ToString();
                        if (text.Length > 0) window.Add(new Step(StepKind.Fail, text, -1));
                        return buttons == MessageButtons.OK ? MessageResult.OK : MessageResult.Cancel;
                    case InstallMessage.InstallEnd:
                        if (messageRecord != null && messageRecord.FieldCount >= 3) result = messageRecord.GetInteger(3);
                        break;
                    case InstallMessage.FilesInUse:
                    case InstallMessage.RMFilesInUse:
                        return MessageResult.Ignore; // Prepare closes them before any file is copied
                }
            }
            catch (InvalidOperationException) { } // the window is closing
            return window.CancelRequested ? MessageResult.Cancel : MessageResult.OK;
        }

        public void Shutdown()
        {
            window.Done(result == 1 && !failed, window.CancelRequested);
            thread.Join();
        }
    }
}
