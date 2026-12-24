// The installer's rules that touch nothing on the machine, so they can be tested on their own
// (LogicTests.cs, compiled with Windows' C# 5 compiler).
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;

namespace VpnTui.Setup
{
    public enum StepKind
    {
        /// <summary>A new line in the log.</summary>
        Step,
        /// <summary>Replaces the previous line (download progress).</summary>
        Same,
        /// <summary>A problem that doesn't stop the install; repeated on the last screen.</summary>
        Warn,
        /// <summary>Why the install has to stop.</summary>
        Fail
    }

    /// <summary>
    /// One line of progress. "vpn-tui.exe msi ..." prints "step|text"; the elevated part of the
    /// installer passes it to the window, through the MSI log, as "VPN-TUI|percent|step|text".
    /// </summary>
    public sealed class Step
    {
        const string Prefix = "VPN-TUI|";

        public readonly StepKind Kind;
        public readonly string Text;
        /// <summary>0 to 100, or -1 for "unchanged".</summary>
        public readonly int Percent;

        public Step(StepKind kind, string text, int percent)
        {
            Kind = kind;
            Text = text;
            Percent = percent;
        }

        /// <summary>A line printed by vpn-tui.exe, or null if it isn't a progress line.</summary>
        public static Step FromProgram(string line, int percent)
        {
            if (line == null) return null;
            int bar = line.IndexOf('|');
            StepKind kind;
            if (bar < 0 || !TryKind(line.Substring(0, bar), out kind)) return null;
            return new Step(kind, line.Substring(bar + 1), percent);
        }

        public string ToMessage()
        {
            return Prefix + Percent.ToString(CultureInfo.InvariantCulture) + "|" + Kind.ToString().ToLowerInvariant() + "|" + Text;
        }

        /// <summary>A message from the elevated part, or null if it's another MSI message.</summary>
        public static Step FromMessage(string message)
        {
            if (message == null) return null;
            int at = message.IndexOf(Prefix, StringComparison.Ordinal);
            if (at < 0) return null;
            string[] parts = message.Substring(at + Prefix.Length).Split(new[] { '|' }, 3);
            int percent;
            StepKind kind;
            if (parts.Length != 3 || !int.TryParse(parts[0], NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out percent) || !TryKind(parts[1], out kind)) return null;
            return new Step(kind, parts[2].TrimEnd(), percent);
        }

        static bool TryKind(string s, out StepKind kind)
        {
            switch (s)
            {
                case "step": kind = StepKind.Step; return true;
                case "same": kind = StepKind.Same; return true;
                case "warn": kind = StepKind.Warn; return true;
                case "fail": kind = StepKind.Fail; return true;
                default: kind = StepKind.Step; return false;
            }
        }
    }

    public static class Folders
    {
        public const string Exe = "vpn-tui.exe";

        public static string Clean(string dir)
        {
            string d = (dir ?? "").Trim().Trim('"').Replace('/', '\\');
            return d.Length > 3 ? d.TrimEnd('\\') : d;
        }

        public static bool Same(string a, string b)
        {
            return string.Equals(Clean(a), Clean(b), StringComparison.OrdinalIgnoreCase);
        }

        public static bool Under(string path, string root)
        {
            return Same(path, root) || Clean(path).StartsWith(Clean(root).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
        }

        /// <summary>The first folder that holds vpn-tui.exe, or null.</summary>
        public static string FindInstalled(IEnumerable<string> candidates, Func<string, bool> fileExists)
        {
            foreach (string c in candidates)
            {
                string dir = Clean(c);
                if (dir.Length > 3 && dir[1] == ':' && fileExists(dir + "\\" + Exe)) return dir;
            }
            return null;
        }

        /// <summary>
        /// Why the folder can't be used, or null: the same rules as installDirProblem in
        /// src/core/install.ts. The service runs from there as SYSTEM, so only administrators
        /// may be able to change it (FolderAccess checks that part).
        /// </summary>
        public static string Problem(string dir, string systemDrive, string windows, string programData, string[] programFiles)
        {
            string d = Clean(dir);
            if (d.Length == 0) return "Enter a folder.";
            if (d.Length < 3 || !char.IsLetter(d[0]) || d[1] != ':' || d[2] != '\\') return "Enter a full path on a drive, e.g. D:\\Apps\\VPN-TUI.";
            if (d.Length == 3) return "Choose a folder, not a whole drive.";
            if (d.IndexOfAny(new[] { '<', '>', '"', '|', '?', '*', ';', '[', ']' }) >= 0 || d.IndexOf(':', 2) >= 0) return "The folder name contains characters that can't be used.";
            foreach (string part in d.Substring(3).Split('\\'))
                if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(" ") || part.EndsWith(".")) return "Enter the folder's full, exact path.";
            if (Under(d, systemDrive.TrimEnd('\\') + "\\Users")) return "The folder can't be inside user profiles (any user there could change the program).";
            if (Under(d, windows)) return "The folder can't be inside the Windows folder.";
            if (Under(d, programData)) return "The folder can't be inside ProgramData.";
            foreach (string p in programFiles) if (Same(d, p)) return "Choose a folder inside Program Files, not Program Files itself.";
            return null;
        }
    }

    /// <summary>The system PATH's raw text, edited without touching the other entries.</summary>
    public static class PathText
    {
        public static bool Has(string raw, string dir)
        {
            foreach (string p in (raw ?? "").Split(';')) if (p.Length > 0 && Folders.Same(p, dir)) return true;
            return false;
        }

        public static string With(string raw, string dir)
        {
            if (Has(raw, dir)) return raw;
            string r = (raw ?? "").TrimEnd(';');
            return r.Length == 0 ? dir : r + ";" + dir;
        }

        public static string Without(string raw, string dir)
        {
            var keep = new List<string>();
            foreach (string p in (raw ?? "").Split(';')) if (p.Length > 0 && !Folders.Same(p, dir)) keep.Add(p);
            return string.Join(";", keep.ToArray());
        }
    }
}
