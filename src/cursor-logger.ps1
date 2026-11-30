# Windows PowerShell 5.1. Keep this file ASCII for hosts that read scripts as ANSI.
param(
    [string]$Carpeta = "$env:USERPROFILE\Videos\cursor",
    [switch]$Control
)

$ErrorActionPreference = 'Stop'

# The polling loop and console handler run in managed code, without a PowerShell
# runspace on the Windows control-event thread.
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class CursorRecorder
{
    public const int FormatVersion = 1;
    private const int PER_MONITOR_AWARE_V2 = -4;
    private const int CTRL_CLOSE_EVENT = 2;
    private const double PollPeriodMs = 1000.0 / 60;
    private static readonly int[] ButtonKeys = { 0x01, 0x02, 0x04 }; // L, R, middle
    private static readonly string[] ButtonNames = { "left", "right", "middle" };
    private static readonly DateTime UnixEpoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;

    [StructLayout(LayoutKind.Sequential)]
    public struct Point
    {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern bool IsProcessDPIAware();
    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int virtualKey);

    private delegate bool ConsoleHandler(uint signal);
    [DllImport("kernel32.dll")]
    private static extern bool SetConsoleCtrlHandler(ConsoleHandler handler, bool add);

    public static void EnablePhysicalPixels()
    {
        IntPtr context = new IntPtr(PER_MONITOR_AWARE_V2);
        try
        {
            if (SetProcessDpiAwarenessContext(context)) return;
            // A host with an already-set process mode can still use physical pixels on this thread.
            if (SetThreadDpiAwarenessContext(context) != IntPtr.Zero) return;
        }
        catch (EntryPointNotFoundException) { } // Older Windows.
        if (!SetProcessDPIAware() && !IsProcessDPIAware())
            throw new InvalidOperationException("No se pudo configurar el modo DPI del registrador.");
    }

    private readonly Stopwatch clock;
    private readonly long anchorMs;
    private readonly ManualResetEvent finished = new ManualResetEvent(false);
    private volatile bool stopping;
    private readonly object inputLock = new object();
    private int pendingMarks;
    private bool inputEnded;
    private long eventCount;
    public DateTime StartUtc { get; private set; }

    public CursorRecorder()
    {
        StartUtc = DateTime.UtcNow;
        clock = Stopwatch.StartNew();
        anchorMs = (StartUtc.Ticks - UnixEpoch.Ticks) / TimeSpan.TicksPerMillisecond;
    }

    private bool OnConsoleControl(uint signal)
    {
        if (signal > CTRL_CLOSE_EVENT) return false;
        stopping = true; // Ctrl+C, Ctrl+Break or closing the window.
        // Windows can kill the process as soon as the close handler returns.
        if (signal == CTRL_CLOSE_EVENT) finished.WaitOne(4000);
        return true;
    }

    private static void WriteControlLine(string line)
    {
        // Write UTF-8 to the redirected handle, not to a console code page.
        using (StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false), 1024, true))
        {
            output.WriteLine(line);
        }
    }

    public static StreamReader WaitForStart(string standbyLine)
    {
        StreamReader reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        WriteControlLine(standbyLine);
        try
        {
            string line;
            while ((line = reader.ReadLine()) != null && line != "fin")
            {
                // Hand the same reader to the capture loop: it may already have buffered fin or a mark.
                if (line == "start") return reader;
            }
        }
        catch (IOException) { } // A broken input pipe is equivalent to EOF.
        reader.Dispose();
        return null;
    }

    private void ReadControl(StreamReader reader)
    {
        try
        {
            using (reader)
            {
                string line;
                while ((line = reader.ReadLine()) != null && line != "fin")
                {
                    if (line == "marca")
                        lock (inputLock) { pendingMarks++; }
                }
            }
        }
        catch (IOException) { } // A broken input pipe is equivalent to EOF.
        finally { lock (inputLock) { inputEnded = true; } }
    }

    private bool DrainControl(StreamWriter writer, long ms)
    {
        int marks;
        bool ended;
        lock (inputLock)
        {
            marks = pendingMarks;
            pendingMarks = 0;
            ended = inputEnded;
        }
        // The polling thread alone writes events; drain marks even when EOF follows one.
        for (int i = 0; i < marks; i++) WriteEvent(writer, "marca", ms, "");
        return ended;
    }

    public void Run(string path, string header, string readyLine, StreamReader controlInput)
    {
        bool control = controlInput != null;
        ConsoleHandler handler = OnConsoleControl;
        bool handlerRegistered = SetConsoleCtrlHandler(handler, true);
        if (!handlerRegistered && !control)
            throw new InvalidOperationException("No se pudo preparar el cierre. Abre el archivo .cmd.");
        try
        {
            using (FileStream file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
            using (StreamWriter writer = new StreamWriter(file, new UTF8Encoding(false)))
            {
                writer.WriteLine(header);
                writer.Flush();
                try
                {
                    if (control)
                    {
                        WriteControlLine(readyLine);
                        Thread input = new Thread(() => ReadControl(controlInput));
                        input.IsBackground = true;
                        input.Start();
                    }
                    else
                    {
                        Console.WriteLine("Registro de cursor: {0}", path);
                        Console.WriteLine("Ctrl+Alt+M: marca de sincronizacion. Ctrl+C: detener.");
                    }
                    Poll(writer, control);
                }
                finally
                {
                    WriteEvent(writer, "fin", clock.ElapsedMilliseconds, "");
                    writer.Flush();
                }
            }
        }
        finally
        {
            finished.Set();
            if (handlerRegistered) SetConsoleCtrlHandler(handler, false);
        }
    }

    private static bool IsDown(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }

    private static bool MarkIsDown()
    {
        return IsDown(0x11) && IsDown(0x12) && IsDown(0x4D); // Ctrl+Alt+M only.
    }

    private static int MouseButtons()
    {
        int buttons = 0;
        for (int i = 0; i < ButtonKeys.Length; i++)
            if (IsDown(ButtonKeys[i])) buttons |= 1 << i;
        return buttons;
    }

    private void WriteEvent(StreamWriter writer, string kind, long ms, string fields)
    {
        writer.WriteLine(String.Format(Invariant,
            "{{\"type\":\"{0}\",\"elapsed_ms\":{1},\"utc_ms\":{2}{3}}}", kind, ms, anchorMs + ms, fields));
        eventCount++;
    }

    private void Poll(StreamWriter writer, bool control)
    {
        bool havePosition = false;
        Point previous = new Point();
        int previousButtons = MouseButtons();
        bool markWasDown = MarkIsDown();
        long nextHeartbeat = 1000;
        long nextFlush = clock.ElapsedMilliseconds + 900;
        long nextStatus = 10000;
        double nextPoll = clock.Elapsed.TotalMilliseconds;
        while (!stopping)
        {
            long ms = clock.ElapsedMilliseconds;
            if (control && DrainControl(writer, ms)) break;
            Point point;
            if (GetCursorPos(out point))
            {
                bool moved = !havePosition || previous.X != point.X || previous.Y != point.Y;
                int buttons = MouseButtons();
                int edges = buttons ^ previousButtons;
                if (moved || edges != 0)
                {
                    string xy = String.Format(Invariant, ",\"x\":{0},\"y\":{1}", point.X, point.Y);
                    if (moved) WriteEvent(writer, "pos", ms, xy);
                    for (int i = 0; i < ButtonKeys.Length; i++)
                    {
                        int mask = 1 << i;
                        if ((edges & mask) == 0) continue;
                        string state = (buttons & mask) == 0 ? "up" : "down";
                        WriteEvent(writer, "clic", ms, xy + ",\"button\":\"" + ButtonNames[i] + "\",\"state\":\"" + state + "\"");
                    }
                }
                previous = point;
                havePosition = true;
                previousButtons = buttons;
            }
            bool markDown = MarkIsDown();
            if (markDown && !markWasDown) WriteEvent(writer, "marca", ms, "");
            markWasDown = markDown;
            if (ms >= nextHeartbeat)
            {
                WriteEvent(writer, "latido", ms, "");
                nextHeartbeat = ms + 1000;
            }
            if (ms >= nextFlush)
            {
                writer.Flush();
                nextFlush = ms + 900;
            }
            if (!control && !stopping && ms >= nextStatus)
            {
                Console.WriteLine("{0} s | {1} eventos", ms / 1000, eventCount);
                nextStatus = ms + 10000;
            }

            // Sleep to a Stopwatch deadline without spinning or replaying missed polls.
            nextPoll += PollPeriodMs;
            double now = clock.Elapsed.TotalMilliseconds;
            if (nextPoll < now - PollPeriodMs) nextPoll = now;
            if (!stopping) Thread.Sleep(Math.Max(1, (int)(nextPoll - now)));
        }
    }
}
'@

[CursorRecorder]::EnablePhysicalPixels()
Add-Type -AssemblyName System.Windows.Forms

function ConvertTo-PixelBounds($Bounds) {
    [ordered]@{ x = $Bounds.X; y = $Bounds.Y; width = $Bounds.Width; height = $Bounds.Height }
}

$controlInput = $null
if ($Control) {
    # Initialize JSON serialization before the time-sensitive header and ready response.
    $standbyLine = ConvertTo-Json -InputObject ([ordered]@{ standby = $true }) -Compress
    $controlInput = [CursorRecorder]::WaitForStart($standbyLine)
    if ($null -eq $controlInput) { return }
}

$monitors = @(
    foreach ($screen in [System.Windows.Forms.Screen]::AllScreens) {
        $monitor = ConvertTo-PixelBounds $screen.Bounds
        $monitor['device'] = $screen.DeviceName
        $monitor['primary'] = $screen.Primary
        $monitor
    }
)
$virtualScreen = ConvertTo-PixelBounds ([System.Windows.Forms.SystemInformation]::VirtualScreen)
$recorder = [CursorRecorder]::new()
$invariant = [Globalization.CultureInfo]::InvariantCulture
$name = 'cursor-' + $recorder.StartUtc.ToLocalTime().ToString('yyyy-MM-dd_HH-mm-ss', $invariant) + '.jsonl'
$folder = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Carpeta)
$path = Join-Path $folder $name
[IO.Directory]::CreateDirectory($folder) | Out-Null
$header = [ordered]@{
    type = 'header'
    version = [CursorRecorder]::FormatVersion
    start_utc = $recorder.StartUtc.ToString('o', $invariant)
    host = [Environment]::MachineName
    monitors = $monitors
    virtual_screen = $virtualScreen
}
$readyLine = if ($Control) {
    ConvertTo-Json -InputObject ([ordered]@{ ready = $true; file = $path }) -Compress
} else { '' }
$recorder.Run($path, (ConvertTo-Json -InputObject $header -Depth 5 -Compress), $readyLine, $controlInput)
