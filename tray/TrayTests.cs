// Tests of TrayLogic.cs, compiled and run by test/tray.test.ts. Prints failures; exit code 1 if any.
using System;
using System.Collections.Generic;
using VpnTray;

static class TrayTests
{
    static int failed;
    static readonly DateTime T0 = new DateTime(2026, 12, 24, 10, 0, 0, DateTimeKind.Utc);

    static void Equal(string what, object expected, object actual)
    {
        if (Equals(expected, actual)) return;
        failed++;
        Console.WriteLine("FAIL " + what + ": expected <" + expected + ">, got <" + actual + ">");
    }

    static View At(string phase)
    {
        return Status.Describe(new ServiceState { Phase = phase, Heartbeat = T0, Gateway = "https://vpn.x.com:10443/r", Ip = "10.1.2.3", Message = "why" }, T0, 0);
    }

    /// <summary>Feeds "phase@second" steps to a Notifier and lists the titles it raised.</summary>
    static string Story(params string[] steps)
    {
        var n = new Notifier();
        var said = new List<string>();
        foreach (string step in steps)
        {
            string[] p = step.Split('@');
            View v = p[0] == "service-wait" ? Status.Describe(null, T0, 0) : p[0] == "service-down" ? Status.Describe(null, T0, 90) : At(p[0]);
            Notice x = n.Next(v, T0.AddSeconds(int.Parse(p[1])));
            if (x != null) said.Add(x.Title);
        }
        return string.Join(" | ", said);
    }

    static int Main()
    {
        ServiceState s = ServiceState.Parse("{\"phase\":\"connected\",\"message\":\"Tunnel up\",\"gateway\":\"https://g:1\",\"ip\":\"10.0.0.1\",\"ocPid\":4,\"networks\":[\"a\"],\"heartbeatAt\":\"2026-12-24T10:00:00.000Z\"}");
        Equal("parsed phase", "connected", s.Phase);
        Equal("parsed heartbeat", T0, s.Heartbeat);
        Equal("alive at 19 s", true, Status.Alive(s, T0.AddSeconds(19)));
        Equal("dead at 21 s", false, Status.Alive(s, T0.AddSeconds(21)));
        foreach (string bad in new[] { "", "{", "[1]", "{}", "{\"phase\":3}" }) Equal("unusable state " + bad, null, ServiceState.Parse(bad));

        Equal("connected header", "Connected to vpn.x.com", At("connected").Header);
        Equal("connected tooltip", "VPN: Connected, 10.1.2.3", At("connected").Tooltip);
        Equal("error header", "Error: why", At("error").Header);
        Equal("bare host", "vpn.x.com", Text.Host("vpn.x.com:443"));
        View longOne = At("something-new-" + new string('x', 80));
        Equal("tooltip fits", 63, longOne.Tooltip.Length);
        Equal("service grace", "service-wait", Status.Describe(null, T0, 89).Phase);
        Equal("service down", "service-down", Status.Describe(null, T0, 90).Phase);

        foreach (string p in new[] { "starting", "waiting-network", "connecting", "reconnecting" }) Equal(p, Tone.Busy, At(p).Tone);
        foreach (string p in new[] { "auth-failed", "cert-changed", "error" }) Equal(p, Tone.Bad, At(p).Tone);
        foreach (string p in new[] { "paused", "stopped", "not-configured" }) Equal(p, Tone.Idle, At(p).Tone);
        Equal("connected can connect", false, At("connected").CanConnect);
        Equal("connected can reconnect", true, At("connected").CanReconnect);
        Equal("stopped can connect", true, At("stopped").CanConnect);
        Equal("stopped can disconnect", false, At("stopped").CanDisconnect);
        Equal("reconnecting can disconnect", true, At("reconnecting").CanDisconnect);
        Equal("no service, no connect", false, Status.Describe(null, T0, 90).CanConnect);

        Equal("signing in is quiet", "", Story("service-wait@0", "starting@30", "connecting@60", "connected@70"));
        Equal("a blip is quiet", "", Story("connected@0", "reconnecting@2", "connecting@8", "connected@10"));
        Equal("a drop is said once, then back", "VPN disconnected | VPN connected again",
            Story("connected@0", "reconnecting@2", "connecting@8", "reconnecting@13", "connecting@40", "reconnecting@90", "connected@100"));
        Equal("two blips don't add up", "", Story("connected@0", "reconnecting@2", "connected@6", "reconnecting@20", "connected@24"));
        Equal("asked to disconnect", "", Story("connected@0", "stopped@2", "connecting@50", "reconnecting@70", "connected@80"));
        Equal("an error is said once", "VPN: Error | VPN connected again", Story("connected@0", "error@2", "error@4", "connecting@20", "connected@40"));
        Equal("login rejected at the start", "VPN: Login rejected", Story("connecting@0", "auth-failed@2", "auth-failed@4"));
        Equal("other VPN", "VPN paused | VPN connected again", Story("connected@0", "paused@2", "paused@12", "paused@60", "connected@90"));
        Equal("waking up is quiet", "", Story("connected@0", "service-wait@2", "service-wait@60", "connected@64"));
        Equal("service gone", "VPN: VPN service isn't running", Story("connected@0", "service-wait@20", "service-down@110", "service-down@112"));

        Console.WriteLine(failed == 0 ? "ok" : failed + " failed");
        return failed == 0 ? 0 : 1;
    }
}
