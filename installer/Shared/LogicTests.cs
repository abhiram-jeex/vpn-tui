// Run by test/installer.test.ts. Prints "ok", or the first check that failed.
using System;
using System.Collections.Generic;
using VpnTui.Setup;

static class LogicTests
{
    static void Check(bool ok, string what)
    {
        if (ok) return;
        Console.WriteLine("FAILED: " + what);
        Environment.Exit(1);
    }

    static string Problem(string dir)
    {
        return Folders.Problem(dir, "C:", @"C:\Windows", @"C:\ProgramData", new[] { @"C:\Program Files", @"C:\Program Files (x86)" });
    }

    static void Main()
    {
        // Progress lines
        Step s = Step.FromProgram("step|Copied a|b", 40);
        Check(s != null && s.Kind == StepKind.Step && s.Text == "Copied a|b" && s.Percent == 40, "program line");
        Step back = Step.FromMessage("Info 1. " + s.ToMessage() + " \r\n");
        Check(back != null && back.Text == "Copied a|b" && back.Percent == 40 && back.Kind == StepKind.Step, "round trip");
        Check(Step.FromMessage(new Step(StepKind.Same, "3.1 / 5.0 MB", -1).ToMessage()).Percent == -1, "unchanged percent");
        Check(Step.FromProgram("hello", 0) == null && Step.FromProgram("other|x", 0) == null && Step.FromProgram(null, 0) == null, "not a program line");
        Check(Step.FromMessage("Action start 10:00:00: InstallFiles.") == null && Step.FromMessage("VPN-TUI|x|step|y") == null, "not our message");

        // Folders
        Check(Problem(@"C:\Program Files\VPN-TUI") == null && Problem(@"D:\Apps\VPN-TUI\") == null, "good folders");
        foreach (string bad in new[] { "", "VPN-TUI", @"\\server\share\x", @"D:\", "D:", "D:x", @"C:\Users\me\VPN", @"C:\Windows\x", @"C:\ProgramData\x", @"C:\Program Files", @"D:\a;b", @"D:\a\..\b", @"D:\a:b", @"D:\[TEMP]" })
            Check(Problem(bad) != null, "bad folder " + bad);
        Check(Problem(@"C:\UsersOther\VPN") == null, "similar name isn't inside Users");

        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { @"D:\Apps\VPN\vpn-tui.exe" };
        Check(Folders.FindInstalled(new[] { null, "", @"C:\Program Files\VPN-TUI", @"D:\Apps\VPN\" }, files.Contains) == @"D:\Apps\VPN", "finds a custom folder");
        Check(Folders.FindInstalled(new[] { @"C:\Windows" }, files.Contains) == null, "nothing installed");

        // PATH
        const string path = @"%SystemRoot%\system32;C:\Tools\;D:\Apps\VPN";
        Check(PathText.Has(path, @"d:\apps\vpn\") && !PathText.Has(path, @"D:\Apps"), "PATH has");
        Check(PathText.Without(path, @"D:\Apps\VPN") == @"%SystemRoot%\system32;C:\Tools\", "PATH without");
        Check(PathText.With(@"C:\Tools;", @"D:\X") == @"C:\Tools;D:\X" && PathText.With(path, @"D:\Apps\VPN") == path, "PATH with");
        Console.WriteLine("ok");
    }
}
