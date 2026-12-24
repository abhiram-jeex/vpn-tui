// What the tray icon shows and when it notifies. No windows, files or clocks in here, so it can
// be tested (test/tray.test.ts compiles this file with TrayTests.cs). C# 5: it's built with the
// compiler that comes with Windows.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Web.Script.Serialization;

namespace VpnTray
{
    public enum Tone { Good, Busy, Bad, Idle }

    /// <summary>What the service last published in state.json (see src/core/state.ts).</summary>
    public class ServiceState
    {
        public string Phase = "";
        public string Message = "";
        public string Gateway = "";
        public string Ip = "";
        public DateTime Heartbeat = DateTime.MinValue;

        /// <summary>Null if the text isn't a usable state.</summary>
        public static ServiceState Parse(string json)
        {
            try
            {
                var o = new JavaScriptSerializer().DeserializeObject(json) as Dictionary<string, object>;
                if (o == null || Str(o, "phase") == "") return null;
                var s = new ServiceState();
                s.Phase = Str(o, "phase");
                s.Message = Str(o, "message");
                s.Gateway = Str(o, "gateway");
                s.Ip = Str(o, "ip");
                DateTime t;
                if (DateTime.TryParse(Str(o, "heartbeatAt"), CultureInfo.InvariantCulture,
                    DateTimeStyles.AdjustToUniversal | DateTimeStyles.AssumeUniversal, out t)) s.Heartbeat = t;
                return s;
            }
            catch (ArgumentException) { return null; }
            catch (InvalidOperationException) { return null; }
        }

        static string Str(Dictionary<string, object> o, string key)
        {
            object v;
            return o.TryGetValue(key, out v) && v is string ? (string)v : "";
        }
    }

    /// <summary>What to show right now.</summary>
    public class View
    {
        public string Phase = "";
        public string Label = "";
        public string Message = "";
        public string Host = "";
        public string Ip = "";
        public Tone Tone = Tone.Idle;

        public bool ServiceUp { get { return Phase != "service-wait" && Phase != "service-down"; } }
        public bool CanConnect { get { return ServiceUp && Phase != "connected" && Phase != "connecting" && Phase != "starting"; } }
        public bool CanDisconnect { get { return ServiceUp && Phase != "stopped" && Phase != "not-configured"; } }
        public bool CanReconnect { get { return Phase == "connected"; } }

        /// <summary>The first menu line.</summary>
        public string Header
        {
            get
            {
                if (Phase == "connected" && Host != "") return "Connected to " + Host;
                return Tone == Tone.Bad && Message != "" ? Text.Cut(Label + ": " + Message, 90) : Label;
            }
        }

        /// <summary>The hover text. Windows allows 63 characters.</summary>
        public string Tooltip
        {
            get { return Text.Cut("VPN: " + Label + (Phase == "connected" && Ip != "" ? ", " + Ip : ""), 63); }
        }
    }

    public static class Text
    {
        public static string Cut(string s, int max)
        {
            return s.Length <= max ? s : s.Substring(0, max - 1) + "\u2026";
        }

        /// <summary>"https://vpn.x.com:10443/realm" gives "vpn.x.com".</summary>
        public static string Host(string gateway)
        {
            Uri u;
            string g = gateway.Contains("://") ? gateway : "https://" + gateway;
            return gateway != "" && Uri.TryCreate(g, UriKind.Absolute, out u) ? u.Host : gateway;
        }
    }

    public static class Status
    {
        /// <summary>The service writes a heartbeat every 5 s; older than this and it isn't running.</summary>
        public const double AliveSeconds = 20;
        /// <summary>It starts 30 s after boot and needs a moment after sleep: only then call it down.</summary>
        public const double ServiceGraceSeconds = 90;

        public static bool Alive(ServiceState s, DateTime utcNow)
        {
            return s != null && (utcNow - s.Heartbeat).TotalSeconds < AliveSeconds;
        }

        /// <param name="silentSeconds">How long this program has seen no live service.</param>
        public static View Describe(ServiceState s, DateTime utcNow, double silentSeconds)
        {
            var v = new View();
            if (!Alive(s, utcNow))
            {
                bool down = silentSeconds >= ServiceGraceSeconds;
                v.Phase = down ? "service-down" : "service-wait";
                v.Label = down ? "VPN service isn't running" : "Waiting for the VPN service";
                v.Tone = down ? Tone.Bad : Tone.Idle;
                return v;
            }
            v.Phase = s.Phase;
            v.Message = s.Message;
            v.Host = Text.Host(s.Gateway);
            v.Ip = s.Ip;
            // Same words and colours as src/core/format.ts.
            switch (s.Phase)
            {
                case "connected": v.Label = "Connected"; v.Tone = Tone.Good; break;
                case "starting": v.Label = "Starting"; v.Tone = Tone.Busy; break;
                case "waiting-network": v.Label = "Waiting for network"; v.Tone = Tone.Busy; break;
                case "connecting": v.Label = "Connecting"; v.Tone = Tone.Busy; break;
                case "reconnecting": v.Label = "Reconnecting"; v.Tone = Tone.Busy; break;
                case "paused": v.Label = "Paused (other VPN)"; break;
                case "auth-failed": v.Label = "Login rejected"; v.Tone = Tone.Bad; break;
                case "cert-changed": v.Label = "Certificate changed"; v.Tone = Tone.Bad; break;
                case "error": v.Label = "Error"; v.Tone = Tone.Bad; break;
                case "not-configured": v.Label = "Not configured"; break;
                case "stopped": v.Label = "Disconnected"; break;
                default: v.Label = s.Phase; break;
            }
            return v;
        }
    }

    public class Notice
    {
        public string Title;
        public string Body;
        public Tone Tone;
    }

    /// <summary>
    /// Decides when to notify: the VPN dropped (and didn't come back within a few seconds), it
    /// needs attention, or it's back after either. Not for each retry, and not for what the user
    /// asked for (connect, disconnect).
    /// </summary>
    public class Notifier
    {
        public const double DropSeconds = 10;

        string told = "quiet"; // what the user knows: quiet, ok, down, paused or a phase that needs attention
        bool dropping;
        DateTime dropSince;

        /// <summary>Call it with every new look at the status. Null: nothing to say.</summary>
        public Notice Next(View v, DateTime utcNow)
        {
            if (v.Phase == "service-wait") return null; // unknown for the moment
            if (v.Phase == "connected")
            {
                dropping = false;
                bool back = told != "ok" && told != "quiet";
                told = "ok";
                return back ? Make("VPN connected again", v.Host, Tone.Good) : null;
            }
            if (v.Phase == "stopped" || v.Phase == "not-configured")
            {
                dropping = false;
                told = "quiet";
                return null;
            }
            if (v.Tone == Tone.Bad)
            {
                dropping = false;
                if (told == v.Phase) return null;
                told = v.Phase;
                return Make("VPN: " + v.Label, v.Message != "" ? v.Message : "Open VPN-TUI for details.", Tone.Bad);
            }
            // Paused, or trying to connect.
            bool paused = v.Phase == "paused";
            if (paused ? told == "paused" : told != "ok") { dropping = false; return null; }
            if (!dropping) { dropping = true; dropSince = utcNow; }
            if ((utcNow - dropSince).TotalSeconds < DropSeconds) return null;
            dropping = false;
            told = paused ? "paused" : "down";
            return paused
                ? Make("VPN paused", "Another VPN is connected. This one reconnects when it disconnects.", Tone.Idle)
                : Make("VPN disconnected", "Trying to reconnect.", Tone.Busy);
        }

        static Notice Make(string title, string body, Tone tone)
        {
            return new Notice { Title = title, Body = body == "" ? title : Text.Cut(body, 250), Tone = tone };
        }
    }
}
