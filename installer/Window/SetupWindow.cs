// The installer's window: a first screen, progress with a scrolling log, and the result.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace VpnTui.Setup
{
    sealed class SetupWindow : Form
    {
        readonly Situation situation;
        readonly float scale = ScreenScale(); // DeviceDpi stays 96 without an app manifest
        readonly ManualResetEvent chosen = new ManualResetEvent(false);
        readonly Label title = new Label(), text = new Label(), folderLabel = new Label(), company = new Label();
        readonly TextBox folder = new TextBox();
        readonly Button browse = new Button(), copy = new Button(), main = new Button(), second = new Button(), cancel = new Button();
        readonly CheckBox tick = new CheckBox();
        readonly ProgressBar bar = new ProgressBar();
        readonly Panel logArea = new Panel();
        readonly ListBox log = new ListBox();
        readonly List<string> warnings = new List<string>();
        string problem = "";
        Choice choice = Choice.Cancel;
        bool working, done, openAtEnd;
        volatile bool cancelRequested;

        public SetupWindow(Situation situation)
        {
            this.situation = situation;
            SuspendLayout();
            AutoScaleMode = AutoScaleMode.None; // WinForms scaled some controls twice; Place does it
            Font = SystemFonts.MessageBoxFont;
            Text = "VPN-TUI Setup";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(Scaled(620), Scaled(430));
            BackColor = Color.White;
            using (Stream s = typeof(SetupWindow).Assembly.GetManifestResourceStream("icon.ico")) Icon = new Icon(s);

            var logo = new PictureBox { SizeMode = PictureBoxSizeMode.Zoom, AccessibleName = "VPN-TUI logo" };
            Place(logo, 24, 22, 56, 64);
            using (Stream s = typeof(SetupWindow).Assembly.GetManifestResourceStream("logo.png")) logo.Image = Shrink(s);
            Place(title, 98, 22, 500, 34);
            title.Font = new Font(Font.FontFamily, 15f);
            Place(text, 98, 58, 498, 150);
            Place(folderLabel, 98, 214, 400, 20);
            folderLabel.Text = "Install &folder:";
            Place(folder, 98, 236, 396, 24);
            Place(browse, 502, 235, 94, 26);
            browse.Text = "&Browse...";
            Place(tick, 98, 330, 498, 24);
            Place(bar, 24, 104, 572, 14);
            Place(logArea, 24, 130, 572, 230);
            logArea.Controls.Add(log);
            log.IntegralHeight = false;
            log.Dock = DockStyle.Fill;
            log.HorizontalScrollbar = true;
            log.SelectionMode = SelectionMode.None;
            log.AccessibleName = "Install log";

            var footer = new Panel { BackColor = SystemColors.Control };
            Place(footer, 0, 376, 620, 54);
            Place(copy, 24, 13, 100, 28);
            copy.Text = "Copy &log";
            Place(second, 280, 13, 100, 28);
            Place(main, 388, 13, 100, 28);
            Place(cancel, 496, 13, 100, 28);
            foreach (Button b in new[] { browse, copy, second, main, cancel }) b.UseVisualStyleBackColor = true;
            Place(company, 24, 13, 250, 28);
            company.Text = Company();
            company.TextAlign = ContentAlignment.MiddleLeft;
            company.ForeColor = SystemColors.GrayText;
            footer.Controls.AddRange(new Control[] { company, copy, second, main, cancel });
            Controls.AddRange(new Control[] { logo, title, text, folderLabel, folder, browse, tick, bar, logArea, footer });
            AcceptButton = main;
            CancelButton = cancel;

            browse.Click += delegate { Browse(); };
            copy.Click += delegate { CopyLog(); };
            main.Click += delegate { MainClick(); };
            second.Click += delegate { Choose(Choice.Uninstall); };
            cancel.Click += delegate { Close(); };
            folder.Text = situation.Folder;
            First();
            ResumeLayout(false);
        }

        int Scaled(int at96) { return (int)Math.Round(at96 * scale); }

        static float ScreenScale() { using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) return g.DpiX / 96f; }

        void Place(Control c, int x, int y, int width, int height)
        {
            c.SetBounds(Scaled(x), Scaled(y), Scaled(width), Scaled(height));
        }

        public string Folder { get; private set; }
        public bool DeleteSettings { get; private set; }
        public bool CancelRequested { get { return cancelRequested; } }

        /// <summary>The company in package.json, stamped into this assembly by scripts/build-msi.ps1.</summary>
        static string Company()
        {
            var a = (AssemblyCompanyAttribute)Attribute.GetCustomAttribute(typeof(SetupWindow).Assembly, typeof(AssemblyCompanyAttribute));
            return a == null ? "" : a.Company;
        }

        static Image Shrink(Stream s)
        {
            using (var full = new Bitmap(s))
            {
                var small = new Bitmap(full.Width * 256 / full.Height, 256);
                using (Graphics g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(full, 0, 0, small.Width, small.Height);
                }
                return small;
            }
        }

        // ---- the first screen -------------------------------------------------------------------

        void First()
        {
            bar.Visible = logArea.Visible = copy.Visible = second.Visible = false;
            bool isNew = situation.Mode == Mode.New;
            folderLabel.Visible = folder.Visible = browse.Visible = isNew;
            tick.Visible = situation.Mode == Mode.Maintain;
            tick.Text = "When uninstalling, also delete the VPN settings, password and logs";
            cancel.Text = "Cancel";
            string kept = "Your settings and saved password are kept.\n\nThe VPN disconnects during the update and reconnects afterwards if it was connected.";
            switch (situation.Mode)
            {
                case Mode.New:
                    title.Text = "Install VPN-TUI " + situation.Version;
                    text.Text = situation.Legacy
                        ? "This replaces the older FortiVpn version. " + kept
                        : "This installs the VPN app, its tray icon and the vpn command.\n\nIf OpenConnect isn't on this PC yet, it's downloaded from the OpenConnect project and installed too.";
                    main.Text = "&Install";
                    break;
                case Mode.Update:
                    title.Text = "Update VPN-TUI to " + situation.Version;
                    text.Text = "Updates the VPN-TUI in " + situation.Folder + ".\n\n" + kept;
                    main.Text = "&Update";
                    break;
                case Mode.Maintain:
                    title.Text = "VPN-TUI " + situation.Version + " is installed";
                    text.Text = "It's in " + situation.Folder + ".\n\nRepair puts back missing or damaged parts and keeps your settings.\n\nUninstall removes VPN-TUI. OpenConnect stays installed.";
                    main.Text = "&Repair";
                    second.Text = "&Uninstall";
                    second.Visible = true;
                    break;
                case Mode.Newer:
                    title.Text = "A newer VPN-TUI is installed";
                    text.Text = "This PC has version " + situation.OtherVersion + "; this installer is for " + situation.Version + ". Nothing was changed.\n\nTo go back to the older version, uninstall the newer one first.";
                    main.Visible = false;
                    cancel.Text = "Close";
                    break;
            }
        }

        void Browse()
        {
            using (var d = new FolderBrowserDialog { Description = "Choose where to create the VPN-TUI folder." })
                if (d.ShowDialog(this) == DialogResult.OK)
                    folder.Text = Folders.Same(Path.GetFileName(d.SelectedPath), "VPN-TUI") ? d.SelectedPath : Path.Combine(d.SelectedPath, "VPN-TUI");
        }

        void MainClick()
        {
            if (done) { openAtEnd = tick.Visible && tick.Checked; Close(); return; }
            if (situation.Mode == Mode.Maintain) { Choose(Choice.Repair); return; }
            if (situation.Mode == Mode.New)
            {
                string bad = Places.FolderProblem(folder.Text);
                try { bad = bad ?? FolderAccess.Problem(Folders.Clean(folder.Text)); }
                catch (Exception) { } // not readable without admin rights: Prepare checks again
                if (bad != null)
                {
                    MessageBox.Show(this, bad, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    folder.Focus();
                    return;
                }
            }
            Choose(Choice.Install);
        }

        void Choose(Choice c)
        {
            choice = c;
            Folder = situation.Mode == Mode.New ? Folders.Clean(folder.Text) : situation.Folder;
            DeleteSettings = c == Choice.Uninstall && tick.Checked;
            working = true;
            title.Text = c == Choice.Uninstall ? "Uninstalling VPN-TUI" : c == Choice.Repair ? "Repairing VPN-TUI" : "Installing VPN-TUI " + situation.Version;
            text.SetBounds(text.Left, text.Top, text.Width, bar.Top - text.Top - Scaled(4));
            text.Text = "Windows asks for administrator rights.";
            folderLabel.Visible = folder.Visible = browse.Visible = tick.Visible = main.Visible = second.Visible = false;
            bar.Visible = logArea.Visible = copy.Visible = true;
            company.Left = copy.Right + Scaled(12);
            cancel.Focus();
            chosen.Set();
        }

        /// <summary>Called from the installer's thread; returns when a button was pressed.</summary>
        public Choice WaitForChoice()
        {
            chosen.WaitOne();
            return choice;
        }

        // ---- progress ---------------------------------------------------------------------------

        public void Add(Step s)
        {
            BeginInvoke((MethodInvoker)delegate
            {
                if (s.Percent >= 0) bar.Value = Math.Max(bar.Value, Math.Min(100, s.Percent));
                if (!cancelRequested) text.Text = "This takes a minute or two.";
                if (s.Kind == StepKind.Warn) warnings.Add(s.Text);
                if (s.Kind == StepKind.Fail)
                {
                    if (problem == s.Text) return; // reported by the step and by Windows Installer
                    if (problem.Length == 0) problem = s.Text;
                }
                string line = (s.Kind == StepKind.Warn ? "Warning: " : s.Kind == StepKind.Fail ? "Error: " : "") + s.Text.Replace("\r", "").Replace("\n", " ");
                if (s.Kind == StepKind.Same && log.Items.Count > 0) log.Items[log.Items.Count - 1] = line;
                else log.Items.Add(line);
                log.HorizontalExtent = Math.Max(log.HorizontalExtent, TextRenderer.MeasureText(line, log.Font).Width);
                log.TopIndex = log.Items.Count - 1;
            });
        }

        void CopyLog()
        {
            var lines = new List<string>();
            foreach (object o in log.Items) lines.Add((string)o);
            if (lines.Count == 0) return;
            try { Clipboard.SetText(string.Join("\r\n", lines.ToArray())); copy.Text = "Copied"; }
            catch (ExternalException) { copy.Text = "Try again"; } // another program holds the clipboard
        }

        // ---- the result -------------------------------------------------------------------------

        public void Done(bool ok, bool cancelled)
        {
            BeginInvoke((MethodInvoker)delegate
            {
                working = false;
                done = true;
                bool removed = choice == Choice.Uninstall;
                bar.Value = ok ? 100 : bar.Value;
                if (ok)
                {
                    title.Text = removed ? "VPN-TUI is uninstalled" : warnings.Count > 0 ? "Installed, with something to check" : "VPN-TUI is ready";
                    text.Text = warnings.Count > 0 ? string.Join("\n", warnings.ToArray())
                        : removed ? (DeleteSettings ? "The settings were deleted too." : "Your settings were kept.")
                        : "Open it from the Start menu, or type vpn in a new terminal.";
                }
                else
                {
                    title.Text = cancelled ? "Cancelled" : "VPN-TUI wasn't " + (removed ? "uninstalled" : "installed");
                    text.Text = (problem.Length > 0 && !cancelled ? problem + "\n" : "") + "Everything was put back as it was.";
                }
                // Room for a few lines of text above the log.
                int needed = TextRenderer.MeasureText(text.Text, text.Font, new Size(text.Width, 0), TextFormatFlags.WordBreak).Height + Scaled(4);
                int down = Math.Max(0, text.Top + needed + Scaled(6) - bar.Top);
                text.Height = needed;
                bar.Top += down;
                logArea.SetBounds(logArea.Left, logArea.Top + down, logArea.Width, logArea.Height - down - (ok && !removed ? tick.Height + Scaled(10) : 0));
                tick.Visible = ok && !removed;
                tick.Left = logArea.Left;
                tick.Top = logArea.Bottom + Scaled(6);
                tick.Text = "&Open VPN-TUI";
                tick.Checked = true;
                cancel.Visible = false;
                main.Text = "&Close";
                main.Left = cancel.Left;
                main.Visible = true;
                main.Focus();
                CancelButton = main;
                Activate();
            });
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (working)
            {
                e.Cancel = true;
                if (cancelRequested) return;
                if (MessageBox.Show(this, "Stop, and put everything back as it was?", Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes && working)
                {
                    cancelRequested = true;
                    cancel.Enabled = false;
                    text.Text = "Cancelling...";
                }
                return;
            }
            chosen.Set();
            base.OnFormClosing(e);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            // Through Explorer, so the app never gets admin rights from this window.
            if (openAtEnd)
                try { Process.Start(Path.Combine(Places.Windows, "explorer.exe"), "\"" + Path.Combine(Folder, Folders.Exe) + "\""); }
                catch (System.ComponentModel.Win32Exception) { }
            base.OnFormClosed(e);
        }
    }
}
