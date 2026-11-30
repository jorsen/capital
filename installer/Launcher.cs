// "Capital Records Setup.exe": the one file to download and double-click.
// It runs scripts\setup.ps1, which installs everything a PC needs (Node.js,
// Git, the app, its settings) -- see that file. A .bat or .ps1 can't carry
// an icon or be double-clicked as easily, hence this tiny launcher.
//
// Which setup.ps1 it runs:
//   1. the one next to it, when it sits in a Capital Records folder;
//   2. otherwise the newest one from GitHub (so an old download still
//      installs the latest version);
//   3. otherwise (offline) the copy built into this .exe.
// Rebuild with installer\build.bat.
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;

class Launcher
{
    const string LatestScript = "https://raw.githubusercontent.com/jorsen/capital/main/scripts/setup.ps1";

    static int Main()
    {
        Console.Title = "Capital Records Setup";
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        string script = Path.Combine(dir, "scripts", "setup.ps1");

        if (!File.Exists(script))
        {
            script = Path.Combine(Path.GetTempPath(), "capital-records-setup.ps1");
            try
            {
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
                using (var web = new WebClient())
                {
                    web.Headers.Add("User-Agent", "CapitalRecordsSetup");
                    web.DownloadFile(LatestScript + "?t=" + DateTime.UtcNow.Ticks, script);
                }
            }
            catch
            {
                using (var res = Assembly.GetExecutingAssembly().GetManifestResourceStream("setup.ps1"))
                using (var file = File.Create(script))
                {
                    res.CopyTo(file);
                }
            }
        }

        var psi = new ProcessStartInfo("powershell.exe",
            "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\" -LauncherDir \"" + dir + "\"")
        {
            UseShellExecute = false,
        };
        using (var p = Process.Start(psi))
        {
            p.WaitForExit();
            return p.ExitCode;
        }
    }
}
