// vpn-tray.exe: the VPN's status next to the clock. It runs as the signed-in user, started at
// sign-in, and like the app it only reads what the service publishes (status\state.json) and
// writes requests (requests\*.req.json); it needs no admin rights and holds no secrets.
//
// Setup closes it before replacing or removing it by writing vpn-tray.stop next to the exe (a
// folder only administrators can write to), which works for every signed-in user.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace VpnTray
{
    static class Native
    {
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr handle);
    }

    /// <summary>The logo with a coloured status dot.</summary>
    public static class StatusIcon
    {
        public static Color DotColor(Tone tone)
        {
            switch (tone)
            {
                case Tone.Good: return Color.FromArgb(34, 197, 94);
                case Tone.Busy: return Color.FromArgb(250, 190, 20);
                case Tone.Bad: return Color.FromArgb(239, 68, 68);
                default: return Color.FromArgb(150, 156, 166);
            }
        }

        public static Bitmap Draw(Icon logo, Tone tone, int size)
        {
            var bmp = new Bitmap(size, size, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(bmp))
            using (var sized = new Icon(logo, size, size))
            using (var picture = sized.ToBitmap())
            {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(picture, new Rectangle(0, 0, size, size));
                float d = size * 0.5f, gap = Math.Max(1f, size / 16f);
                var dot = new RectangleF(size - d, size - d, d, d);
                // Clear a ring around the dot so it stands out from the logo on any taskbar colour.
                g.CompositingMode = CompositingMode.SourceCopy;
                using (var clear = new SolidBrush(Color.Transparent)) g.FillEllipse(clear, RectangleF.Inflate(dot, gap, gap));
                g.CompositingMode = CompositingMode.SourceOver;
                using (var fill = new SolidBrush(DotColor(tone))) g.FillEllipse(fill, dot);
            }
            return bmp;
        }
    }

    /// <summary>The service's files.</summary>
    class Service
    {
        readonly string stateFile, requestDir;

        public Service(string dataDir)
        {
            stateFile = Path.Combine(dataDir, "status", "state.json");
            requestDir = Path.Combine(dataDir, "requests");
        }

        /// <summary>The last state, or null. Throws UnauthorizedAccessException if this account may not read it.</summary>
        public ServiceState Read()
        {
            try
            {
                // Share everything: the service replaces this file while others read it.
                using (var f = new FileStream(stateFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var r = new StreamReader(f)) return ServiceState.Parse(r.ReadToEnd());
            }
            catch (IOException) { return null; }
        }

        /// <summary>Asks the service to do something (see src/core/queue.ts). Returns null, or why it failed.</summary>
        public string Request(string type)
        {
            string id = Guid.NewGuid().ToString("D");
            string req = Path.Combine(requestDir, id + ".req.json"), res = Path.Combine(requestDir, id + ".res.json");
            var json = new JavaScriptSerializer();
            try
            {
                byte[] body = new System.Text.UTF8Encoding(false).GetBytes(json.Serialize(new Dictionary<string, object> { { "id", id }, { "type", type } }));
                using (var f = new FileStream(req, FileMode.CreateNew, FileAccess.Write, FileShare.None)) f.Write(body, 0, body.Length);
            }
            catch (UnauthorizedAccessException) { return "This Windows account isn't allowed to control the VPN."; }
            catch (IOException e) { return e.Message; }
            var wait = Stopwatch.StartNew();
            while (wait.Elapsed.TotalSeconds < 30)
            {
                Thread.Sleep(150);
                try
                {
                    if (!File.Exists(res)) continue;
                    var o = json.DeserializeObject(File.ReadAllText(res)) as Dictionary<string, object>;
                    if (o == null) continue;
                    TryDelete(res);
                    object ok, error;
                    if (o.TryGetValue("ok", out ok) && ok is bool && (bool)ok) return null;
                    return o.TryGetValue("error", out error) && error is string ? (string)error : "The VPN service refused the request.";
                }
                catch (IOException) { }                 // still being written
                catch (UnauthorizedAccessException) { }
                catch (ArgumentException) { }           // partly written
                catch (InvalidOperationException) { }
            }
            TryDelete(req); // nobody took it: don't let it run later by surprise
            return "The VPN service isn't answering.";
        }

        static void TryDelete(string file)
        {
            try { File.Delete(file); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    /// <summary>Never shown: it owns the timer and lets Windows or an installer close the program.</summary>
    class TrayForm : Form
    {
        const int DeniedLimitSeconds = 60;

        readonly Service service;
        readonly string appDir = AppDomain.CurrentDomain.BaseDirectory;
        readonly DateTime startedUtc = DateTime.UtcNow;
        readonly Icon logo;
        readonly NotifyIcon tray = new NotifyIcon();
        readonly Dictionary<Tone, Icon> icons = new Dictionary<Tone, Icon>();
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        readonly Notifier notifier = new Notifier();
        readonly ToolStripMenuItem header, connect, disconnect, reconnect;
        readonly Stopwatch silent = Stopwatch.StartNew(), denied = new Stopwatch();
        bool busy;

        public TrayForm(Service service)
        {
            this.service = service;
            Text = "VPN-TUI tray icon";
            using (var s = typeof(TrayForm).Assembly.GetManifestResourceStream("icon.ico")) logo = new Icon(s, 64, 64);

            var menu = new ContextMenuStrip();
            header = new ToolStripMenuItem("VPN") { Enabled = false };
            connect = Item("Connect", delegate { Ask("connect"); });
            disconnect = Item("Disconnect", delegate { Ask("disconnect"); });
            reconnect = Item("Reconnect", delegate { Ask("connect"); });
            var open = Item("Open VPN-TUI", delegate { OpenApp(); });
            open.Font = new Font(open.Font, FontStyle.Bold); // what a double-click does
            menu.Items.AddRange(new ToolStripItem[] {
                header, new ToolStripSeparator(), connect, disconnect, reconnect, new ToolStripSeparator(),
                open, Item("Exit tray icon", delegate { Close(); }) });
            tray.ContextMenuStrip = menu;
            tray.MouseDoubleClick += delegate(object o, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenApp(); };

            timer.Interval = 2000;
            timer.Tick += delegate { Look(); };
        }

        static ToolStripMenuItem Item(string text, EventHandler onClick)
        {
            return new ToolStripMenuItem(text, null, onClick);
        }

        protected override void SetVisibleCore(bool value)
        {
            if (!IsHandleCreated)
            {
                CreateHandle();
                timer.Start();
                Look();
            }
            base.SetVisibleCore(false);
        }

        /// <summary>One look at the status: icon, texts, menu, and a notification if something happened.</summary>
        void Look()
        {
            if (StopRequested()) { Close(); return; }
            ServiceState state;
            try
            {
                state = service.Read();
                denied.Reset();
            }
            catch (UnauthorizedAccessException)
            {
                // The VPN belongs to another account on this PC: nothing to show here. (Not at
                // once: the service resets the folder's access when it starts.)
                denied.Start();
                if (denied.Elapsed.TotalSeconds > DeniedLimitSeconds) Close();
                return;
            }
            DateTime now = DateTime.UtcNow;
            if (Status.Alive(state, now)) silent.Restart();
            View v = Status.Describe(state, now, silent.Elapsed.TotalSeconds);
            tray.Icon = IconFor(v.Tone);
            tray.Text = v.Tooltip;
            tray.Visible = true;
            header.Text = v.Header.Replace("&", "&&");
            connect.Enabled = v.CanConnect && !busy;
            disconnect.Enabled = v.CanDisconnect && !busy;
            reconnect.Enabled = v.CanReconnect && !busy;
            Notice n = notifier.Next(v, now);
            if (n != null) Notify(n.Title, n.Body, n.Tone == Tone.Bad ? ToolTipIcon.Error : n.Tone == Tone.Busy ? ToolTipIcon.Warning : ToolTipIcon.Info);
        }

        /// <summary>Setup wants to replace or remove this program. A file left over from before we started doesn't count.</summary>
        bool StopRequested()
        {
            string f = Path.Combine(appDir, "vpn-tray.stop");
            return File.Exists(f) && File.GetLastWriteTimeUtc(f) > startedUtc;
        }

        Icon IconFor(Tone tone)
        {
            Icon icon;
            if (icons.TryGetValue(tone, out icon)) return icon;
            using (Bitmap b = StatusIcon.Draw(logo, tone, SystemInformation.SmallIconSize.Width))
            {
                IntPtr h = b.GetHicon();
                using (Icon borrowed = Icon.FromHandle(h)) icon = (Icon)borrowed.Clone();
                Native.DestroyIcon(h);
            }
            icons[tone] = icon;
            return icon;
        }

        void Notify(string title, string body, ToolTipIcon icon)
        {
            tray.ShowBalloonTip(10000, title, body, icon);
        }

        void Ask(string type)
        {
            if (busy) return;
            busy = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string problem;
                try { problem = service.Request(type); }
                catch (Exception e) { problem = e.Message; }
                try
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        busy = false;
                        if (problem != null) Notify("VPN: couldn't " + type, problem, ToolTipIcon.Error);
                        Look();
                    });
                }
                catch (InvalidOperationException) { } // closed meanwhile
            });
        }

        void OpenApp()
        {
            string exe = Path.Combine(appDir, "vpn-tui.exe");
            try
            {
                Process.Start(new ProcessStartInfo(exe)
                {
                    UseShellExecute = true,
                    WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
                });
            }
            catch (Exception e) { Notify("Couldn't open VPN-TUI", exe + ": " + e.Message, ToolTipIcon.Error); }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            timer.Stop();
            tray.Visible = false; // otherwise the icon stays until the mouse passes over it
            tray.Dispose();
            base.OnFormClosed(e);
        }
    }

    static class Program
    {
        /// <summary>"--data folder" reads another data folder (for trying it out).</summary>
        [STAThread]
        static void Main(string[] args)
        {
            string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "VPN-TUI");
            if (args.Length == 2 && args[0] == "--data") data = args[1];
            bool first;
            using (new Mutex(true, "Local\\VPN-TUI-Tray" + (args.Length == 2 ? "-test" : ""), out first))
            {
                if (!first) return;
                Native.SetProcessDPIAware();
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayForm(new Service(data)));
            }
        }
    }
}
