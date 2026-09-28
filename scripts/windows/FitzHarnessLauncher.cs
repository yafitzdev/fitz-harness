using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;

internal static class FitzHarnessLauncher
{
    [STAThread]
    private static void Main()
    {
        string launcherDirectory = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        string repository = Path.GetFullPath(Path.Combine(launcherDirectory, "..", ".."));
        string script = Path.Combine(launcherDirectory, "launch-fitz-desktop.ps1");
        try
        {
            if (!File.Exists(script)) throw new FileNotFoundException("Fitz launcher script is missing", script);
            Process.Start(new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\"",
                WorkingDirectory = repository,
                UseShellExecute = true
            });
        }
        catch (Exception error)
        {
            string report = Path.Combine(Path.GetTempPath(), "FitzHarnessLauncher-error.txt");
            File.WriteAllText(report, "Fitz Desktop could not start: " + error);
            Process.Start(new ProcessStartInfo
            {
                FileName = "notepad.exe",
                Arguments = "\"" + report + "\"",
                UseShellExecute = true
            });
        }
    }
}
