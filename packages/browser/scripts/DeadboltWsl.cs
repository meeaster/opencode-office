using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;

internal static class DeadboltWsl
{
    private static void Relay(Stream source, Stream destination)
    {
        var buffer = new byte[8192];
        int count;
        while ((count = source.Read(buffer, 0, buffer.Length)) > 0)
        {
            destination.Write(buffer, 0, count);
            destination.Flush();
        }
    }

    private static int Main(string[] args)
    {
        if (args.Length == 0 || args[0] != Target.Origin)
            return 1;

        var start = new ProcessStartInfo
        {
            FileName = Path.Combine(Environment.SystemDirectory, "wsl.exe"),
            Arguments = Target.Arguments,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true
        };
        using (var host = Process.Start(start))
        {
            Task.Run(() =>
            {
                using (var input = host.StandardInput.BaseStream)
                    Relay(Console.OpenStandardInput(), input);
            });
            Relay(host.StandardOutput.BaseStream, Console.OpenStandardOutput());
            host.WaitForExit();
            return host.ExitCode;
        }
    }
}
