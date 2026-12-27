/*
 * QED.exe — the Windows launcher of the QED server (D-2026-10-23-T018, T-032): starts `node <cli> serve` without a
 * console window and stays as an icon next to the clock. `qed install` builds it (src/skills/launcher.ts) with the
 * csc.exe of the .NET Framework 4.8.1 — C# 5 only: no string interpolation, `?.`, `nameof`, expression-bodied members,
 * auto-property initializers — together with the generated QedBuild.cs (Node, Cli, Root: paths of this machine; Version).
 *
 *   QED.exe [--port N] [--autostart]      (--autostart: started at Windows sign-in, never opens the board window)
 *   QED.exe --tunnel [--parent <pid>]      (the channel to the VPS, T-033: no icon, no window, no dialog box)
 *
 * - One per port and Windows session: mutex Local\QED.tray.<port>. A second launch (the shortcut clicked again) sets the
 *   event Local\QED.open.<port> and exits 0; the first one opens the board window.
 * - Start: a QED server already answers on the port (GET /api/health) → watch it; a QED of an older version (no
 *   /api/health, /api/state answers) → open the board and exit 0; nothing listens → start the server hidden and wait for
 *   /api/health; another program → say so and exit 1.
 * - The server runs with CreateNoWindow and no pipe to this process (stdin/stdout → NUL, stderr → a regular file
 *   <QED_HOME>\server-stderr-<port>.log with share flags, truncated on each start; QED_QUIET_STDERR=1 suppresses normal
 *   log duplication once `serve --log` opens server.log): no EPIPE when QED.exe dies, yet early startup crashes are
 *   captured in the journal. No job object either: the server outlives QED.exe.
 * - The board window: the Start-menu shortcut of the board installed as an app (its --app-id), else chrome.exe --app=,
 *   else a tab — the order of src/server/window.ts.
 * - The server stops through POST /api/shutdown (it closes the Claude sessions itself), 20 s without an exit → taskkill.
 *   It exits with 0 by itself (the board's button, `qed stop`) → QED.exe exits too; any other exit → auto-restart with
 *   increasing backoff (2, 5, 10 s; env QED_RESTART_DELAYS in ms for tests), including retries when a restart fails on
 *   startup, at most 3 attempts in 10 min.
 * - Windows sign-out / shutdown: a hidden top-level window (message-only windows get no broadcasts) says yes to
 *   WM_QUERYENDSESSION — another program may still cancel the sign-out, so the sessions stay — and on WM_ENDSESSION, when
 *   the sign-out is certain, asks the server to stop and holds until it exits (≤ 4.5 s);
 *   SetProcessShutdownParameters(0x3FF) puts this process before node (0x280).
 * - Its own lines go to the server's journal (QED_HOME or %USERPROFILE%\.qed, server.log) with the prefix «QED.exe: ».
 * - The channel to the VPS (T-033, `QED.exe --tunnel`), one per Windows session and QED home (mutex
 *   Local\QED.tunnel.<16 hex of the home path's SHA-256>): it keeps
 *   `ssh -F <home>\remote\ssh_config -N -n -o LogLevel=VERBOSE qed-tunnel` alive (the reverse forwards are in that
 *   file, written by `qed remote`) — hidden, inside a job object that kills ssh together with this process. «Up» = the
 *   line «Authenticated to …» and 5 s alive (15 s alive without it). ssh exits → again after 5, 10, 20, 40, 60, 60… s
 *   (5 again after a minute up; 2 s after a network change while waiting); the file changed → ssh again at once; the
 *   file gone → it exits 0. Its state: <home>\remote\tunnel.state, one JSON line {state: connecting|up|waiting|off|
 *   failed, since (when the channel came up, or went down), reason, attention (a human has to act), pid}.
 * - The channel lives while the icon next to the clock lives (T-034: no program in the background the owner cannot
 *   reach): the tray QED.exe starts `QED.exe --tunnel --parent <its pid>`; the channel holds a handle of that process
 *   (its pid is not reused meanwhile), hears its exit and looks again every 2 s. The icon gone — «Закрыть», the server
 *   stopped (the icon leaves with it), a crash, taskkill — → ssh killed, state off («значок QED у часов закрыт»), exit 0.
 *   A parent gone already at the start (or its pid taken by a later process) → exit 0 at once, tunnel.state untouched.
 *   Without --parent — as before (T-033): a process of its own that outlives any icon.
 * - The tray QED.exe starts the channel while ssh_config exists and none runs (≤ 3 in 10 min), shows its state in the
 *   menu and the tooltip, a balloon for a problem a human has to fix. An icon of another port with the same QED home
 *   finds the channel of the first one running (the mutex) and starts its own once that one is gone.
 * env: QED_HOME — the journal folder; QED_OPEN_DRY=1 — nothing pops up (the board window, the dialog boxes and the
 * notifications become journal lines, a question is answered «нет»); QED_RUN_VALUE — the name of the Run value (default
 * «QED», tests); QED_SSH — the channel's ssh.exe (tests: that file or none); QED_TUNNEL_DELAYS — the pauses between the
 * channel's attempts, seconds («1,1,2», tests); QED_TUNNEL_TIMERS — timer intervals in ms
 * («upAfterAuth,configCheck,parentCheck,trayCheck», tests); QED_RESTART_DELAYS — pauses before crash-recovery server
 * restarts, ms («150,300,600», tests).
 */
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

// the description Task Manager and the Windows notifications show for this exe
[assembly: AssemblyTitle("QED")]
[assembly: AssemblyProduct("QED")]
[assembly: AssemblyDescription("QED: сервер доски задач и сессий агентов")]
[assembly: AssemblyInformationalVersion(QedBuild.Version)]

namespace QedLauncher
{
    static class Program
    {
        public const int DefaultPort = 4242;

        [STAThread]
        static int Main(string[] args)
        {
            if (Array.IndexOf(args, "--tunnel") >= 0) return TunnelApp.Run(args);
            Native.SetProcessDPIAware();
            // 0x3FF: the first of the applications to hear of a sign-out — before node (0x280) is told to end
            Native.SetProcessShutdownParameters(0x3FF, 0);
            // before any window, a message box included
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);

            int port = DefaultPort;
            bool autostart = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--autostart") autostart = true;
                else if (args[i] == "--port" && i + 1 < args.Length && ParsePort(args[i + 1], out port)) i++;
                else
                {
                    Dialogs.Error("QED.exe: непонятный параметр «" + args[i] + "» → запусти без него (QED.exe [--port N] [--autostart])");
                    return 2;
                }
            }

            ServicePointManager.Expect100Continue = false;
            ServicePointManager.DefaultConnectionLimit = 16;

            // the event before the mutex: whoever finds the mutex taken finds the event too
            EventWaitHandle openEvent = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\QED.open." + port);
            bool first;
            Mutex mutex = new Mutex(true, @"Local\QED.tray." + port, out first);
            if (!first)
            {
                if (!autostart)
                {
                    // this launch came from a click: hand the right to come to the front on to the first QED.exe and the browser
                    Native.AllowSetForegroundWindow(Native.ASFW_ANY);
                    openEvent.Set();
                    Journal.Write("уже запущен для порта " + port + " → попросил его открыть доску");
                }
                mutex.Close();
                openEvent.Close();
                return 0;
            }

            try
            {
                Application.ThreadException += delegate (object sender, ThreadExceptionEventArgs e) { Journal.Write("ошибка: " + Journal.Describe(e.Exception)); };
                AppDomain.CurrentDomain.UnhandledException += delegate (object sender, UnhandledExceptionEventArgs e)
                {
                    Journal.Write("ошибка, QED.exe закрывается: " + Journal.Describe(e.ExceptionObject as Exception));
                };
                TrayApp app = new TrayApp(port, autostart, openEvent);
                Application.Run(app);
                return app.ExitCode;
            }
            finally
            {
                try { mutex.ReleaseMutex(); }
                catch (Exception) { /* not owned: nothing to release */ }
                mutex.Close();
                openEvent.Close();
            }
        }

        static bool ParsePort(string s, out int port)
        {
            return int.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out port) && port > 0 && port <= 65535;
        }
    }

    enum ServerState { Probing, Starting, Running, Stopping, Down }

    /// <summary>The icon next to the clock and the life of the server process. Every field is touched on the UI thread only.</summary>
    sealed class TrayApp : ApplicationContext
    {
        const int CrashLimit = 3;
        const int StartWaitMs = 30000;
        /// <summary>NotifyIcon.Text of the .NET Framework throws past 63 characters</summary>
        const int MaxTipChars = 63;
        static readonly TimeSpan CrashWindow = TimeSpan.FromMinutes(10);
        static readonly TimeSpan OpenDebounce = TimeSpan.FromMilliseconds(1500);

        readonly int port;
        readonly bool autostart;
        readonly EventWaitHandle openEvent;
        /// <summary>this process: the channel it starts watches it (--parent) and leaves together with it</summary>
        readonly int ownPid;
        /// <summary>work of other threads comes back to the UI thread through its BeginInvoke</summary>
        readonly Control invoker;
        readonly SessionWindow sessionWindow;
        readonly NotifyIcon icon;
        readonly ContextMenuStrip menu;
        readonly ToolStripMenuItem restartItem;
        readonly ToolStripMenuItem stopItem;
        readonly ToolStripMenuItem autostartItem;
        readonly ToolStripSeparator closeSeparator;
        readonly ToolStripMenuItem closeItem;
        readonly ToolStripMenuItem tunnelItem;
        readonly System.Windows.Forms.Timer tunnelTimer;
        readonly System.Windows.Forms.Timer restartTimer;
        readonly int[] restartDelays = RestartPolicy.DelaysMs;
        readonly List<DateTime> crashes = new List<DateTime>();
        readonly List<DateTime> tunnelStarts = new List<DateTime>();
        /// <summary>the channel's problems a balloon has told of already</summary>
        readonly List<string> tunnelShown = new List<string>();
        readonly DateTime startedUtc = DateTime.UtcNow;

        ServerState state = ServerState.Probing;
        /// <summary>the watched server process (started here or found running); null — none</summary>
        Process server;
        /// <summary>open the board window once the server answers</summary>
        bool openPending;
        bool confirming;
        /// <summary>waiting for backoff timer before auto-restarting after a crash or failed restart (T-408)</summary>
        bool restartPending;
        /// <summary>the current start attempt is a crash-recovery auto-restart (eligible for bounded backoff retries)</summary>
        bool startIsAutoRestart;
        int startAttempt;
        /// <summary>the terminal holder of the server, as its last answer named it (T-173); 0 — none known</summary>
        int ptyHost;
        /// <summary>ms since the epoch: a moment ptyHost surely was the holder (its own word, T-198); 0 — unknown</summary>
        long ptyHostAt;
        /// <summary>Windows asked to end the session (WM_QUERYENDSESSION) and has not cancelled it</summary>
        bool sessionEnding;
        volatile bool exiting;
        bool balloonOpensLog;
        DateTime lastOpen = DateTime.MinValue;
        int exitCode;
        /// <summary>the channel to the VPS as last seen: ssh_config exists, a QED.exe --tunnel runs, its state file</summary>
        bool tunnelConfigured;
        bool tunnelRunning;
        bool tunnelGaveUp;
        TunnelStatus tunnelStatus;

        public int ExitCode { get { return exitCode; } }

        public TrayApp(int port, bool autostart, EventWaitHandle openEvent)
        {
            this.port = port;
            this.autostart = autostart;
            this.openEvent = openEvent;
            using (Process self = Process.GetCurrentProcess()) ownPid = self.Id;

            invoker = new Control();
            GC.KeepAlive(invoker.Handle); // BeginInvoke needs the window handle
            sessionWindow = new SessionWindow(this);

            menu = new ContextMenuStrip();
            menu.RenderMode = ToolStripRenderMode.System;
            ToolStripMenuItem openItem = new ToolStripMenuItem("Открыть доску");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { OpenRequested(null); };
            restartItem = new ToolStripMenuItem("Перезапустить сервер");
            restartItem.Click += delegate { RestartClicked(); };
            stopItem = new ToolStripMenuItem("Выключить сервер");
            stopItem.Click += delegate { StopClicked(); };
            ToolStripMenuItem logItem = new ToolStripMenuItem("Журнал");
            logItem.Click += delegate { OpenJournal(); };
            autostartItem = new ToolStripMenuItem("Запускать при входе в Windows");
            autostartItem.Click += delegate { ToggleAutostart(); };
            closeSeparator = new ToolStripSeparator();
            closeItem = new ToolStripMenuItem("Закрыть");
            // after the click is through: the menu is not torn down under its own handler
            closeItem.Click += delegate { Ui(delegate { Quit(0, "закрыт из меню"); }); };
            // information only, while the channel is configured: its state from tunnel.state
            tunnelItem = new ToolStripMenuItem("Канал до VPS");
            tunnelItem.Enabled = false;
            tunnelItem.Visible = false;
            menu.Items.AddRange(new ToolStripItem[] { openItem, restartItem, stopItem, new ToolStripSeparator(), tunnelItem, logItem, autostartItem, closeSeparator, closeItem });
            menu.Opening += delegate
            {
                ReadTunnel();
                RefreshMenu();
            };

            icon = new NotifyIcon();
            icon.Icon = TrayIcon();
            icon.Text = "QED";
            icon.ContextMenuStrip = menu;
            icon.MouseClick += delegate (object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenRequested(null); };
            icon.BalloonTipClicked += delegate { if (balloonOpensLog) OpenJournal(); };
            RefreshMenu();

            Thread waiter = new Thread(WaitOpenRequests);
            waiter.IsBackground = true;
            waiter.Start();

            Journal.Write("запущен: версия " + QedBuild.Version + ", порт " + port + (autostart ? ", при входе в Windows" : ""));
            openPending = !autostart;
            Background(delegate
            {
                Health h;
                Found found = Server.Probe(port, out h);
                Ui(delegate { OnProbed(found, h); });
            });

            restartTimer = new System.Windows.Forms.Timer();
            restartTimer.Tick += delegate { OnRestartTimer(); };

            tunnelTimer = new System.Windows.Forms.Timer();
            tunnelTimer.Interval = TunnelTimers.TrayCheckMs;
            tunnelTimer.Tick += delegate { CheckTunnel(); };
            CheckTunnel();
            tunnelTimer.Start();
        }

        // ---------- threads --------------------------------------------------------------------------------

        void Background(ThreadStart work)
        {
            Thread t = new Thread(delegate ()
            {
                try { work(); }
                catch (Exception e) { Journal.Write("ошибка: " + Journal.Describe(e)); }
            });
            t.IsBackground = true;
            t.Start();
        }

        void Ui(MethodInvoker action)
        {
            if (exiting) return;
            // checked again when it runs: work queued before Quit must not touch the disposed icon
            try { invoker.BeginInvoke((MethodInvoker)delegate { if (!exiting) action(); }); }
            catch (Exception) { /* QED.exe is closing */ }
        }

        void WaitOpenRequests()
        {
            while (!exiting)
            {
                try { openEvent.WaitOne(); }
                catch (Exception) { return; }
                Ui(delegate { OpenRequested("повторный запуск QED.exe: открываю доску"); });
            }
        }

        // ---------- start --------------------------------------------------------------------------------

        void OnProbed(Found found, Health h)
        {
            if (found == Found.Qed)
            {
                Adopt(h, "на порту " + port + " уже работает сервер QED");
                return;
            }
            if (found == Found.OldQed)
            {
                Journal.Write("на порту " + port + " работает QED старой версии: им не управляю, только открываю доску");
                if (openPending) OpenBoard();
                Quit(0, null);
                return;
            }
            if (found == Found.Other || found == Found.Busy)
            {
                string what = found == Found.Busy ? "занят программой, которая не отвечает" : "занят другой программой";
                Journal.Write("порт " + port + " " + what + " → сервер не запускаю");
                Dialogs.Error("Порт " + port + " " + what + " → закрой её или запусти QED на другом порту (QED.exe --port " + (port == 65535 ? 4243 : port + 1) + ")");
                Quit(1, null);
                return;
            }
            StartServer(autostart ? "вход в Windows" : "первый запуск");
        }

        /// <summary>Watches a server QED did not start: its exit is seen through the process handle.</summary>
        void Adopt(Health h, string what)
        {
            Process p;
            try
            {
                p = Process.GetProcessById(h.Pid);
            }
            catch (ArgumentException)
            {
                Journal.Write(what + ", но его процесс " + h.Pid + " уже вышел → запускаю свой");
                StartServer("сервер на порту вышел");
                return;
            }
            try
            {
                // held from here: the pid is not reused while it is watched; one that started after the answer is another
                // program — the server exited and Windows gave its pid away meanwhile (T-198)
                GC.KeepAlive(p.Handle);
                if (p.HasExited || p.StartTime.ToUniversalTime() > h.At)
                {
                    p.Dispose();
                    Journal.Write(what + ", но его процесс " + h.Pid + " уже вышел → запускаю свой");
                    StartServer("сервер на порту вышел");
                    return;
                }
                Watch(p);
            }
            catch (Exception e)
            {
                // e.g. a server started as administrator: no handle for this process → it cannot be watched
                Journal.Write(what + " (процесс " + h.Pid + "), но следить за ним нельзя: " + e.Message + " → только открываю доску");
                p.Dispose();
                if (openPending) OpenBoard();
                Quit(0, null);
                return;
            }
            server = p;
            Journal.Write(what + ": версия " + h.Version + ", процесс " + h.Pid + " → слежу за ним");
            ptyHost = h.PtyHost;
            ptyHostAt = h.PtyHostAt;
            SetState(ServerState.Running);
            icon.Visible = true;
            if (openPending)
            {
                openPending = false;
                OpenBoard();
            }
        }

        void Watch(Process p)
        {
            // the handler before EnableRaisingEvents: a process that has already exited raises Exited at once
            p.Exited += delegate { Ui(delegate { OnServerExited(p); }); };
            p.EnableRaisingEvents = true;
        }

        void CancelRestartTimer()
        {
            if (restartTimer != null) restartTimer.Stop();
            restartPending = false;
        }

        void StartServer(string why)
        {
            StartServer(why, false);
        }

        void StartServer(string why, bool autoRestart)
        {
            if (server != null || exiting) return;
            CancelRestartTimer();
            startIsAutoRestart = autoRestart;
            string node, root, missing;
            string[] cli;
            if (!Launch.Resolve(out node, out cli, out root, out missing))
            {
                Journal.Write("сервер не запускаю: " + missing);
                openPending = false;
                if (!icon.Visible)
                {
                    Dialogs.Error("QED не запускается: " + missing + " → переустанови: qed install");
                    Quit(1, null);
                    return;
                }
                SetState(ServerState.Down);
                Balloon("Сервер QED не запустился: " + missing + " → переустанови: qed install", ToolTipIcon.Error, false);
                return;
            }
            long offset = Journal.Length();
            string args = Launch.ServeArguments(cli, port);
            string stderrFile = Journal.StderrFile(port);
            Journal.Write("запускаю сервер (" + why + "): " + Launch.Quote(node) + " " + args + " · папка " + root);
            int immediateCode;
            string startError;
            Process p = Native.StartHiddenWithStderr(node, args, root, stderrFile, out immediateCode, out startError);
            if (startError != null)
            {
                string reason = "node не запустился (" + startError + ")";
                Journal.Write("сервер не запустился: " + reason);
                if (autoRestart && !sessionEnding) ScheduleCrashRestart("повторный запуск сервера не удался", reason);
                else StartFailed(reason);
                return;
            }
            if (p == null)
            {
                // exited before Process.GetProcessById could open a second handle: handle as startup crash
                HandleStartDied(immediateCode, offset, stderrFile, autoRestart);
                return;
            }
            Watch(p);
            server = p;
            SetState(ServerState.Starting);
            icon.Visible = true;
            Background(delegate { WaitForHealth(p, offset, stderrFile); });
        }

        /// <summary>Background: polls /api/health until the started server answers, dies or 30 s pass.</summary>
        void WaitForHealth(Process p, long offset, string stderrFile)
        {
            Stopwatch clock = Stopwatch.StartNew();
            while (clock.ElapsedMilliseconds < StartWaitMs)
            {
                if (p.HasExited)
                {
                    Ui(delegate { OnStartDied(p, offset, stderrFile); });
                    return;
                }
                Health h = Server.GetHealth(port, 1000);
                if (h != null)
                {
                    // tsx (before `npm run build`) runs the server as its child: the answering pid is then a child of p
                    bool ours = h.Pid == p.Id || Native.ParentOf(h.Pid) == p.Id;
                    Ui(delegate
                    {
                        if (ours) OnServerUp(p, h);
                        else OnOtherServerUp(p, h);
                    });
                    return;
                }
                Thread.Sleep(250);
            }
            Ui(delegate { OnStartSlow(p); });
        }

        void OnServerUp(Process p, Health h)
        {
            if (p != server || state != ServerState.Starting) return;
            startIsAutoRestart = false;
            Journal.Write("сервер отвечает: процесс " + h.Pid + ", порт " + port);
            ptyHost = h.PtyHost;
            ptyHostAt = h.PtyHostAt;
            SetState(ServerState.Running);
            if (p.HasExited)
            {
                OnServerExited(p); // it died right after answering, before its exit was seen
                return;
            }
            if (openPending)
            {
                openPending = false;
                OpenBoard();
            }
        }

        /// <summary>Two launches at once: another QED took the port; ours sees it and steps aside with exit code 0.</summary>
        void OnOtherServerUp(Process p, Health h)
        {
            if (p != server || state != ServerState.Starting) return;
            startIsAutoRestart = false;
            server = null;
            try { p.Dispose(); }
            catch (Exception) { }
            Adopt(h, "порт " + port + " занял другой сервер QED");
        }

        void OnStartSlow(Process p)
        {
            if (p != server || state != ServerState.Starting) return;
            startIsAutoRestart = false;
            Journal.Write("сервер не ответил за " + StartWaitMs / 1000 + " с");
            SetState(ServerState.Running);
            if (p.HasExited)
            {
                OnServerExited(p);
                return;
            }
            Balloon("Сервер QED не ответил за " + StartWaitMs / 1000 + " с → открой журнал", ToolTipIcon.Warning, true);
            if (openPending)
            {
                openPending = false;
                OpenBoard();
            }
        }

        void OnStartDied(Process p, long offset, string stderrFile)
        {
            if (p != server || state != ServerState.Starting) return;
            int code = ExitCodeOf(p);
            bool autoRestart = startIsAutoRestart;
            server = null;
            try { p.Dispose(); }
            catch (Exception) { }
            HandleStartDied(code, offset, stderrFile, autoRestart);
        }

        void HandleStartDied(int code, long offset, string stderrFile, bool autoRestart)
        {
            Background(delegate
            {
                // `serve` steps aside with code 0 when a QED server answers on the port meanwhile: look again
                Health h;
                Found found = Server.Probe(port, out h);
                string logLine = Journal.LastServerLine(offset);
                string errLine = Journal.LastStderrLine(stderrFile);
                string detail = logLine != null ? Strip(logLine, "не запустился: ") : errLine;
                Ui(delegate
                {
                    if (found == Found.Qed)
                    {
                        startIsAutoRestart = false;
                        Adopt(h, "порт " + port + " занял другой сервер QED");
                        return;
                    }
                    string codeText = "код " + CodeText(code);
                    string loggedReason = detail != null ? codeText + " — " + detail : codeText + ", причина не записана";
                    Journal.Write("сервер не запустился: " + loggedReason);
                    if (autoRestart && !sessionEnding)
                    {
                        ScheduleCrashRestart("повторный запуск сервера не удался", loggedReason);
                    }
                    else
                    {
                        StartFailed(detail != null ? detail : "сервер вышел с кодом " + CodeText(code) + " и не записал причину");
                    }
                });
            });
        }

        void StartFailed(string reason)
        {
            CancelRestartTimer();
            startIsAutoRestart = false;
            openPending = false;
            SetState(ServerState.Down);
            icon.Visible = true;
            Balloon("Сервер QED не запустился: " + reason, ToolTipIcon.Error, true);
        }

        // ---------- the server exits ----------------------------------------------------------------------

        void OnServerExited(Process p)
        {
            if (p != server || state == ServerState.Starting) return; // a death before /api/health: WaitForHealth decides
            int code = ExitCodeOf(p);
            Journal.Write("сервер вышел: код " + CodeText(code));
            if (state == ServerState.Stopping) return; // StopServer waits for this exit and goes on
            server = null;
            try { p.Dispose(); }
            catch (Exception) { }
            if (sessionEnding)
            {
                SetState(ServerState.Down);
                return;
            }
            if (code == 0)
            {
                Quit(0, "сервер выключили (кнопкой на доске или qed stop)");
                return;
            }
            Crashed(code);
        }

        void Crashed(int code)
        {
            ScheduleCrashRestart("сервер упал", "код " + CodeText(code));
        }

        /// <summary>
        /// Schedules a crash-recovery restart with increasing backoff within CrashLimit / CrashWindow (T-408).
        /// Counts both runtime crashes and failed startup retries against the same 10-minute budget.
        /// </summary>
        void ScheduleCrashRestart(string trigger, string reason)
        {
            CancelRestartTimer();
            DateTime now = DateTime.UtcNow;
            crashes.Add(now);
            crashes.RemoveAll(delegate (DateTime t) { return now - t > CrashWindow; });
            SetState(ServerState.Down);
            if (crashes.Count > CrashLimit)
            {
                startIsAutoRestart = false;
                openPending = false;
                string tail = string.IsNullOrEmpty(reason) ? "" : " (" + reason + ")";
                Journal.Write("сервер упал в " + crashes.Count + "-й раз за 10 мин" + tail + " → больше не перезапускаю");
                Balloon("Сервер QED не поднимается → открой журнал", ToolTipIcon.Error, true);
                return;
            }
            int attempt = crashes.Count;
            int delayMs = RestartPolicy.DelayForAttempt(restartDelays, attempt);
            string delayText = RestartPolicy.FormatDelay(delayMs);
            string detail = string.IsNullOrEmpty(reason) ? "" : " (" + reason + ")";
            Journal.Write(trigger + detail + " → перезапуск через " + delayText + " (попытка " + attempt + " из " + CrashLimit + ")");
            if (attempt == 1) Balloon("Сервер QED упал" + detail + " — перезапускаю через " + delayText, ToolTipIcon.Warning, true);
            restartPending = true;
            startAttempt = attempt;
            restartTimer.Interval = Math.Max(50, delayMs);
            restartTimer.Start();
            RefreshMenu();
        }

        void OnRestartTimer()
        {
            CancelRestartTimer();
            if (exiting || sessionEnding || server != null) return;
            StartServer("после падения, попытка " + startAttempt + " из " + CrashLimit, true);
        }

        // ---------- menu ------------------------------------------------------------------------------------

        void SetState(ServerState s)
        {
            state = s;
            RefreshMenu();
        }

        void RefreshMenu()
        {
            bool down = state == ServerState.Down;
            restartItem.Text = down ? "Запустить сервер" : "Перезапустить сервер";
            restartItem.Enabled = down || state == ServerState.Running;
            stopItem.Enabled = state == ServerState.Running;
            closeSeparator.Visible = down;
            closeItem.Visible = down;
            autostartItem.Checked = Autostart.IsOn();
            string text = "QED";
            if (state == ServerState.Probing || state == ServerState.Starting) text = "QED: сервер запускается";
            else if (state == ServerState.Stopping) text = "QED: сервер выключается";
            else if (down) text = restartPending ? "QED: сервер перезапускается" : "QED: сервер не запущен";
            tunnelItem.Visible = tunnelConfigured;
            if (tunnelConfigured) tunnelItem.Text = "Канал до VPS: " + TunnelWords();
            icon.Text = Remote.Cut(text + TunnelSuffix(), MaxTipChars);
        }

        void OpenRequested(string line)
        {
            if (exiting) return;
            if (line != null) Journal.Write(line);
            if (state == ServerState.Running)
            {
                OpenBoard();
                return;
            }
            openPending = true; // opened once the server answers
            if (state == ServerState.Down)
            {
                CancelRestartTimer();
                crashes.Clear();
                StartServer("открыть доску");
            }
        }

        void OpenBoard()
        {
            DateTime now = DateTime.UtcNow;
            if (now - lastOpen < OpenDebounce) return; // a double click: one window
            lastOpen = now;
            Native.AllowSetForegroundWindow(Native.ASFW_ANY);
            Board.Open(port);
        }

        void RestartClicked()
        {
            if (state == ServerState.Down)
            {
                CancelRestartTimer();
                crashes.Clear();
                StartServer("из меню");
                return;
            }
            // a server with the terminal holder (T-173) restarts without closing them: Confirm does not ask then
            Confirm("Перезапуск их закроет. Перезапустить сервер?", true);
        }

        void StopClicked()
        {
            Confirm("Выключение их закроет. Выключить сервер?", false);
        }

        /// <summary>
        /// Asks the server how many sessions live; with live ones asks the user first — unless it is a restart of a server
        /// whose sessions live in the terminal holder (T-173): they keep running, the next server takes them back.
        /// </summary>
        void Confirm(string question, bool restart)
        {
            if (state != ServerState.Running || confirming) return;
            confirming = true;
            Background(delegate
            {
                Health h = Server.GetHealth(port, 2000);
                Ui(delegate
                {
                    try
                    {
                        if (state != ServerState.Running) return;
                        bool keep = restart && h != null && h.Keeps;
                        if (h != null && h.Live > 0 && !keep && !Dialogs.YesNo("Живых сессий: " + h.Live + ". " + question))
                        {
                            Journal.Write((restart ? "перезапуск" : "выключение") + " сервера отменён (живых сессий: " + h.Live + ")");
                            return;
                        }
                        // a server that does not answer now (hung): the holder it named when it came up
                        if (h != null)
                        {
                            ptyHost = h.PtyHost;
                            ptyHostAt = h.PtyHostAt;
                        }
                        // the box pumps messages: the server may be gone
                        if (state == ServerState.Running) StopServer(restart, keep, ptyHost, ptyHostAt);
                    }
                    finally
                    {
                        confirming = false;
                    }
                });
            });
        }

        /// <summary>
        /// keep — the sessions stay in the terminal holder for the next server (T-173). A full stop: the holder (ptyHost)
        /// ends with the server; one left behind — the server had to be killed — is ended here.
        /// </summary>
        void StopServer(bool restart, bool keep, int ptyHost, long ptyHostAt)
        {
            Process p = server;
            if (p == null || state != ServerState.Running) return;
            Journal.Write(restart ? (keep ? "перезапускаю сервер (меню), сессии работают дальше" : "перезапускаю сервер (меню)") : "выключаю сервер (меню)");
            SetState(ServerState.Stopping);
            Background(delegate
            {
                bool exited = Server.StopAndWait(port, p, keep);
                if (!restart && ptyHost > 0) Server.EndHolder(ptyHost, ptyHostAt, 5000);
                Ui(delegate { AfterStop(p, exited, restart); });
            });
        }

        void AfterStop(Process p, bool exited, bool restart)
        {
            if (p != server) return;
            server = null;
            if (!exited) Journal.Write("процесс " + p.Id + " так и не вышел");
            if (restart && !sessionEnding)
            {
                SetState(ServerState.Down);
                StartServer("перезапуск из меню"); // no new board window: an open one reconnects by itself
            }
            else Quit(0, restart ? null : "сервер выключен из меню");
        }

        void OpenJournal()
        {
            if (!File.Exists(Journal.LogFile))
            {
                Balloon("Журнала пока нет", ToolTipIcon.Info, false);
                return;
            }
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(Journal.LogFile);
                psi.UseShellExecute = true;
                using (Process.Start(psi)) { }
            }
            catch (Exception)
            {
                try
                {
                    using (Process.Start("notepad.exe", Launch.Quote(Journal.LogFile))) { }
                }
                catch (Exception e)
                {
                    Balloon("Журнал не открылся: " + e.Message, ToolTipIcon.Error, false);
                }
            }
        }

        void ToggleAutostart()
        {
            bool on = !Autostart.IsOn();
            try
            {
                Autostart.Set(on, port);
                Journal.Write(on ? "запуск при входе в Windows: включён (" + Autostart.Command(port) + ")" : "запуск при входе в Windows: выключен");
            }
            catch (Exception e)
            {
                Balloon("Запуск при входе в Windows не изменён: " + e.Message, ToolTipIcon.Error, false);
            }
            RefreshMenu();
        }

        void Balloon(string text, ToolTipIcon kind, bool opensLog)
        {
            if (exiting) return;
            Journal.Write("сообщение у часов: " + text);
            balloonOpensLog = opensLog;
            icon.Visible = true;
            if (Dialogs.Dry()) return;
            icon.ShowBalloonTip(15000, "QED", text.Length > 250 ? text.Substring(0, 249) + "…" : text, kind);
        }

        void Quit(int code, string line)
        {
            if (exiting) return;
            if (line != null) Journal.Write(line);
            Journal.Write("закрываюсь, код выхода " + code);
            exiting = true;
            exitCode = code;
            CancelRestartTimer();
            if (tunnelTimer != null) tunnelTimer.Stop(); // the channel closes itself: it watches this process (--parent)
            icon.Visible = false;
            icon.Dispose();
            // the hidden window stays until the process exits: Quit may run inside its own WM_ENDSESSION
            GC.KeepAlive(sessionWindow);
            ExitThread();
        }

        // ---------- the channel to the VPS (QED.exe --tunnel) -------------------------------------------------

        /// <summary>
        /// Every 5 s: ssh_config exists and no channel runs → start one (≤ 3 in 10 min, then not until QED.exe starts
        /// again); a problem a human has to fix, not told yet → a balloon.
        /// </summary>
        void CheckTunnel()
        {
            if (exiting) return;
            ReadTunnel();
            if (tunnelConfigured && !tunnelRunning && !tunnelGaveUp) StartTunnel();
            TunnelStatus st = tunnelStatus;
            if (st != null && st.Attention && st.Reason.Length > 0 && Fresh(st) && !tunnelShown.Contains(st.Reason))
            {
                tunnelShown.Add(st.Reason);
                Balloon("Канал до VPS не поднимается: " + st.Reason + " → " + Remote.Hint(st.Reason), ToolTipIcon.Warning, true);
            }
            RefreshMenu();
        }

        void ReadTunnel()
        {
            tunnelConfigured = Remote.ChannelConfigured();
            tunnelRunning = tunnelConfigured && Remote.Running();
            tunnelStatus = tunnelConfigured ? Remote.ReadStatus() : null;
        }

        /// <summary>The state comes from the running channel, or was written since this QED.exe started (not yesterday's).</summary>
        bool Fresh(TunnelStatus st)
        {
            return st.Alive || st.WrittenUtc >= startedUtc.AddSeconds(-2);
        }

        void StartTunnel()
        {
            DateTime now = DateTime.UtcNow;
            tunnelStarts.RemoveAll(delegate (DateTime t) { return now - t > CrashWindow; });
            if (tunnelStarts.Count >= CrashLimit)
            {
                tunnelGaveUp = true;
                Journal.Write("канал до VPS запускал " + tunnelStarts.Count + " раза за 10 мин, он выходит → больше не запускаю до перезапуска QED.exe");
                return;
            }
            tunnelStarts.Add(now);
            Journal.Write("запускаю канал до VPS");
            try
            {
                // a process of its own, outside any job, tied to this icon: it watches this process and closes itself
                // (ssh with it) once this QED.exe is gone
                ProcessStartInfo psi = new ProcessStartInfo(Application.ExecutablePath, "--tunnel --parent " + ownPid.ToString(CultureInfo.InvariantCulture));
                psi.UseShellExecute = false;
                using (Process.Start(psi)) { }
            }
            catch (Exception e)
            {
                Journal.Write("канал до VPS не запустился: " + e.Message);
            }
        }

        /// <summary>The words after «Канал до VPS: » in the menu.</summary>
        string TunnelWords()
        {
            TunnelStatus st = tunnelStatus;
            if (!tunnelRunning)
            {
                if (st != null && st.State == "failed" && Fresh(st)) return "ошибка: " + Remote.Cut(st.Reason, 60);
                return tunnelGaveUp ? "не запускается — открой журнал" : "не запущен";
            }
            if (st == null || !st.Alive || st.State == "connecting") return "подключается";
            if (st.State == "up") return "работает";
            if (st.State == "off") return "выключен";
            if (st.State == "failed" || st.Attention) return "ошибка: " + Remote.Cut(st.Reason, 60);
            if (st.State == "waiting") return st.Reason.Length > 0 ? "нет связи (" + Remote.Cut(st.Reason, 50) + ")" : "нет связи";
            return "подключается";
        }

        /// <summary>The tooltip's tail while the channel is configured and not up; short: the whole tooltip is ≤ 63 characters.</summary>
        string TunnelSuffix()
        {
            if (!tunnelConfigured) return "";
            TunnelStatus st = tunnelStatus;
            if (!tunnelRunning) return st != null && st.State == "failed" && Fresh(st) ? " · канал: ошибка" : " · канал: не запущен";
            if (st == null || !st.Alive || st.State == "connecting") return " · канал: подключается";
            if (st.State == "up") return "";
            if (st.State == "off") return " · канал: выключен";
            if (st.State == "failed" || st.Attention) return " · канал: ошибка";
            return " · канал: нет связи";
        }

        // ---------- Windows sign-out / shutdown --------------------------------------------------------------

        /// <summary>
        /// WM_QUERYENDSESSION: yes, but the sessions stay — another program may still cancel the sign-out (a file it has not
        /// saved, «Отмена» on the Windows screen). The reason is set now: it names QED if Windows has to wait for it later.
        /// </summary>
        public void OnQueryEndSession(IntPtr hwnd)
        {
            if (sessionEnding || exiting) return;
            sessionEnding = true;
            CancelRestartTimer();
            if (server == null) return;
            Native.ShutdownBlockReasonCreate(hwnd, "QED закрывает сессии");
            Journal.Write("Windows собирается выйти: сессии закрою, когда выход начнётся");
        }

        /// <summary>WM_ENDSESSION: the sign-out is certain (or cancelled) — the server closes the sessions and exits, ≤ 4.5 s.</summary>
        public void OnEndSession(IntPtr hwnd, bool ending)
        {
            if (exiting) return;
            if (!ending)
            {
                sessionEnding = false;
                Native.ShutdownBlockReasonDestroy(hwnd);
                Journal.Write("выход из Windows отменён: сессии не тронуты");
                return;
            }
            sessionEnding = true; // a forced sign-out sends no question first
            CancelRestartTimer();
            Process p = server;
            if (p != null)
            {
                Journal.Write("выход из Windows: прошу сервер закрыть сессии");
                HttpAnswer a = Http.Send(port, "POST", "/api/shutdown", 1000);
                bool asked = a.Status == 202 || a.Status == 409; // 409: it is stopping already
                bool exited;
                try { exited = p.WaitForExit(asked ? 3500 : 500); }
                catch (Exception) { exited = true; }
                Journal.Write(exited ? "выход из Windows: сервер закрыл сессии и вышел" : "выход из Windows: сервер не вышел вовремя (" + a.Describe() + ")");
            }
            Native.ShutdownBlockReasonDestroy(hwnd);
            Quit(0, null);
        }

        // ---------- helpers -----------------------------------------------------------------------------------

        static Icon TrayIcon()
        {
            Size size = SystemInformation.SmallIconSize;
            foreach (string dir in new string[] { Launch.Root(), Launch.ExeDir() })
            {
                try
                {
                    string file = Path.Combine(dir, @"ui\public\favicon.ico");
                    if (File.Exists(file)) return new Icon(file, size);
                }
                catch (Exception) { /* the next one */ }
            }
            try
            {
                Icon own = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (own != null) return own;
            }
            catch (Exception) { /* the stock one */ }
            return SystemIcons.Application;
        }

        static int ExitCodeOf(Process p)
        {
            try { return p.ExitCode; }
            catch (Exception) { return int.MinValue; }
        }

        static string CodeText(int code)
        {
            if (code == int.MinValue) return "неизвестен";
            if (code >= 0 && code < 256) return code.ToString(CultureInfo.InvariantCulture);
            return "0x" + code.ToString("X8", CultureInfo.InvariantCulture);
        }

        static string Strip(string s, string prefix)
        {
            return s.StartsWith(prefix, StringComparison.Ordinal) ? s.Substring(prefix.Length) : s;
        }
    }

    /// <summary>A hidden top-level window: it gets WM_QUERYENDSESSION / WM_ENDSESSION (a message-only window does not).</summary>
    sealed class SessionWindow : NativeWindow
    {
        const int WM_QUERYENDSESSION = 0x11;
        const int WM_ENDSESSION = 0x16;
        const int WS_EX_TOOLWINDOW = 0x80;
        readonly TrayApp app;

        public SessionWindow(TrayApp app)
        {
            this.app = app;
            CreateParams cp = new CreateParams();
            cp.ExStyle = WS_EX_TOOLWINDOW;
            CreateHandle(cp);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_QUERYENDSESSION)
            {
                app.OnQueryEndSession(Handle);
                m.Result = new IntPtr(1); // never in the way of a sign-out: only a few seconds for the sessions
                return;
            }
            if (m.Msg == WM_ENDSESSION)
            {
                app.OnEndSession(Handle, m.WParam != IntPtr.Zero);
                m.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref m);
        }
    }

    // ---------- the server over HTTP ----------------------------------------------------------------------------

    enum Found { Nothing, Qed, OldQed, Other, Busy }

    sealed class Health
    {
        public int Pid;
        public int Live;
        public int Waiting;
        public string Version;
        /// <summary>the sessions live in the terminal holder (T-173): a restart keeps them</summary>
        public bool Keeps;
        /// <summary>the terminal holder's process id; 0 — none</summary>
        public int PtyHost;
        /// <summary>ms since the epoch: a moment PtyHost surely was the holder (pty_host_at, T-198); 0 — unknown</summary>
        public long PtyHostAt;
        /// <summary>when the answer came (UTC): the server ran then — a process under its pid that started later is another</summary>
        public DateTime At;
    }

    static class Server
    {
        /// <summary>
        /// Something listens on the port (127.0.0.1, 0.0.0.0 or [::]). Asked before any HTTP request: on Windows a
        /// connection to a closed port is refused only after ~2 s (the connect is retried), a timeout would mistake it
        /// for a busy server.
        /// </summary>
        public static bool Listening(int port)
        {
            try
            {
                foreach (IPEndPoint ep in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
                {
                    if (ep.Port != port) continue;
                    if (ep.Address.Equals(IPAddress.Loopback) || ep.Address.Equals(IPAddress.Any) || ep.Address.Equals(IPAddress.IPv6Any)) return true;
                }
                return false;
            }
            catch (Exception)
            {
                return true; // unknown: ask over HTTP
            }
        }

        public static Health GetHealth(int port, int timeoutMs)
        {
            if (!Listening(port)) return null;
            HttpAnswer a = Http.Send(port, "GET", "/api/health", timeoutMs);
            return a.Status == 200 ? ParseHealth(a.Body) : null;
        }

        /// <summary>Who is on the port: nothing, QED (health), an older QED (no health, but /api/state with tasks), another program.</summary>
        public static Found Probe(int port, out Health health)
        {
            health = null;
            if (!Listening(port)) return Found.Nothing;
            HttpAnswer a = Http.Send(port, "GET", "/api/health", 3000);
            if (a.Status == 0)
            {
                if (a.TimedOut) return Found.Busy;
                return Listening(port) ? Found.Other : Found.Nothing;
            }
            if (a.Status == 200)
            {
                health = ParseHealth(a.Body);
                if (health != null) return Found.Qed;
            }
            HttpAnswer state = Http.Send(port, "GET", "/api/state", 5000);
            if (state.Status == 200 && Regex.IsMatch(state.Body, @"""tasks""\s*:\s*\[")) return Found.OldQed;
            if (state.Status == 0 && state.TimedOut) return Found.Busy;
            return Found.Other;
        }

        /// <summary>The flat HealthResponse of src/shared/api.ts: {app:'qed', version, pid, live, waiting, keeps?, pty_host?, pty_host_at?}.</summary>
        public static Health ParseHealth(string body)
        {
            if (body == null || !Regex.IsMatch(body, @"""app""\s*:\s*""qed""")) return null;
            int pid = IntField(body, "pid");
            if (pid <= 0) return null;
            Health h = new Health();
            h.Pid = pid;
            h.Live = Math.Max(0, IntField(body, "live"));
            h.Waiting = Math.Max(0, IntField(body, "waiting"));
            h.Keeps = Regex.IsMatch(body, @"""keeps""\s*:\s*true");
            h.PtyHost = Math.Max(0, IntField(body, "pty_host"));
            Match at = Regex.Match(body, @"""pty_host_at""\s*:\s*(\d{1,15})(?![\d.])");
            long ms;
            h.PtyHostAt = at.Success && long.TryParse(at.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out ms) ? ms : 0;
            h.At = DateTime.UtcNow;
            Match v = Regex.Match(body, @"""version""\s*:\s*""([^""\\]*)""");
            h.Version = v.Success && v.Groups[1].Value.Length > 0 ? v.Groups[1].Value : "без номера";
            return h;
        }

        static int IntField(string body, string name)
        {
            Match m = Regex.Match(body, "\"" + name + "\"\\s*:\\s*(\\d{1,9})(?![\\d.])");
            int v;
            return m.Success && int.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out v) ? v : -1;
        }

        /// <summary>
        /// Background: POST /api/shutdown (the server closes its sessions, then exits 0; keep — a restart: they stay in the
        /// terminal holder, T-173), wait for the exit — 20 s, or 5 s when it did not take the request; then taskkill the
        /// tree (the holder is no part of it). true — the process exited.
        /// </summary>
        public static bool StopAndWait(int port, Process p, bool keep)
        {
            HttpAnswer a = Http.Send(port, "POST", keep ? "/api/shutdown?keep=1" : "/api/shutdown", 3000);
            bool asked = a.Status == 202 || a.Status == 409; // 409: it is stopping already
            Journal.Write(asked ? "попросил сервер выключиться" : "сервер не принял просьбу выключиться (" + a.Describe() + ")");
            int waitMs = asked ? 20000 : 5000;
            if (WaitExit(p, waitMs)) return true;
            // the Process holds its handle (Watch): the pid is still the server's, unless it exited this very moment
            try { if (p.HasExited) return true; }
            catch (Exception) { return true; }
            Journal.Write("сервер не вышел за " + waitMs / 1000 + " с → taskkill /T /F /PID " + p.Id);
            Taskkill(p.Id);
            return WaitExit(p, 5000);
        }

        static bool WaitExit(Process p, int ms)
        {
            try { return p.WaitForExit(ms); }
            catch (Exception) { return true; }
        }

        /// <summary>
        /// A full stop (T-173): the terminal holder ends by itself once the server asked it to; one still there after
        /// waitMs (the server was killed before it could ask) is ended with its sessions. Only the holder: the pid may have
        /// gone to another program meanwhile (T-198) — a node process that started by the holder's own moment (at, ms since
        /// the epoch; 0 — unknown, an older server: only the name), held open from the check to the kill.
        /// </summary>
        public static void EndHolder(int pid, long at, int waitMs)
        {
            try
            {
                using (Process h = Process.GetProcessById(pid))
                {
                    GC.KeepAlive(h.Handle); // opened and kept by the Process: the pid is not reused until it is disposed
                    if (!string.Equals(h.ProcessName, "node", StringComparison.OrdinalIgnoreCase)) return;
                    if (at > 0 && h.StartTime.ToUniversalTime() > new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(at + 1)) return;
                    if (h.WaitForExit(waitMs)) return;
                    Journal.Write("держатель терминалов " + pid + " не вышел сам → taskkill /T /F");
                    Taskkill(pid);
                }
            }
            catch (Exception)
            {
                /* gone already */
            }
        }

        static void Taskkill(int pid)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "taskkill.exe"), "/T /F /PID " + pid);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                using (Process k = Process.Start(psi))
                {
                    if (k != null) k.WaitForExit(10000);
                }
            }
            catch (Exception e)
            {
                Journal.Write("taskkill не сработал: " + e.Message);
            }
        }
    }

    sealed class HttpAnswer
    {
        /// <summary>HTTP status; 0 — no answer</summary>
        public int Status;
        public bool TimedOut;
        public string Body = "";
        public string Error = "";

        public string Describe()
        {
            if (Status != 0) return "ответ " + Status;
            return TimedOut ? "нет ответа" : "нет соединения: " + Error;
        }
    }

    static class Http
    {
        const int MaxBody = 8 * 1024 * 1024;

        public static HttpAnswer Send(int port, string method, string path, int timeoutMs)
        {
            HttpAnswer a = new HttpAnswer();
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture) + path);
                req.Method = method;
                req.Proxy = null; // a system proxy must never get 127.0.0.1
                req.KeepAlive = false;
                req.AllowAutoRedirect = false;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.UserAgent = "QED.exe";
                req.Accept = "application/json";
                // no Origin header: the server's Origin check lets non-browser clients through
                if (method == "POST")
                {
                    byte[] body = Encoding.ASCII.GetBytes("{}");
                    req.ContentType = "application/json";
                    req.ContentLength = body.Length;
                    using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
                }
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse()) Read(resp, a);
            }
            catch (WebException e)
            {
                HttpWebResponse resp = e.Response as HttpWebResponse;
                if (resp != null)
                {
                    using (resp) Read(resp, a);
                }
                else
                {
                    a.Status = 0;
                    a.TimedOut = e.Status == WebExceptionStatus.Timeout;
                    a.Error = e.Status.ToString();
                }
            }
            catch (Exception e)
            {
                a.Status = 0;
                a.Error = e.Message;
            }
            return a;
        }

        static void Read(HttpWebResponse resp, HttpAnswer a)
        {
            a.Status = (int)resp.StatusCode;
            try
            {
                using (Stream s = resp.GetResponseStream())
                using (StreamReader r = new StreamReader(s, Encoding.UTF8))
                {
                    char[] buf = new char[16384];
                    StringBuilder sb = new StringBuilder();
                    int n;
                    while (sb.Length < MaxBody && (n = r.Read(buf, 0, buf.Length)) > 0) sb.Append(buf, 0, n);
                    a.Body = sb.ToString();
                }
            }
            catch (Exception)
            {
                /* the status is enough */
            }
        }
    }

    // ---------- the board window -------------------------------------------------------------------------------

    static class Board
    {
        public static string Url(int port)
        {
            return "http://127.0.0.1:" + port.ToString(CultureInfo.InvariantCulture) + "/";
        }

        /// <summary>
        /// Chromium's id of a web app with this manifest id: SHA-256 of the id, SHA-256 of that digest, its first 16 bytes
        /// as hex digits, each digit 0–f → a letter a–p. http://127.0.0.1:4242/ → fdbdpdcjpmknfhkjdkfddlpebgehpaah.
        /// </summary>
        public static string AppId(string manifestId)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] twice = sha.ComputeHash(sha.ComputeHash(Encoding.UTF8.GetBytes(manifestId)));
                StringBuilder sb = new StringBuilder(32);
                for (int i = 0; i < 16; i++)
                {
                    sb.Append((char)('a' + (twice[i] >> 4)));
                    sb.Append((char)('a' + (twice[i] & 15)));
                }
                return sb.ToString();
            }
        }

        /// <summary>
        /// The newest .lnk in the Start menu (subfolders 3 deep) whose bytes hold `--app-id=&lt;appId&gt;` — a shortcut keeps
        /// its arguments as UTF-16LE text; null — the board is not installed as an app.
        /// </summary>
        public static string FindAppShortcut(string appId)
        {
            string dir = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            if (string.IsNullOrEmpty(dir))
            {
                string appData = Environment.GetEnvironmentVariable("APPDATA");
                if (string.IsNullOrEmpty(appData)) return null;
                dir = Path.Combine(appData, @"Microsoft\Windows\Start Menu\Programs");
            }
            byte[] needle = Encoding.Unicode.GetBytes("--app-id=" + appId);
            string best = null;
            DateTime bestTime = DateTime.MinValue;
            Stack<KeyValuePair<string, int>> stack = new Stack<KeyValuePair<string, int>>();
            stack.Push(new KeyValuePair<string, int>(dir, 3));
            while (stack.Count > 0)
            {
                KeyValuePair<string, int> cur = stack.Pop();
                string[] files;
                try { files = Directory.GetFiles(cur.Key, "*.lnk"); }
                catch (Exception) { files = new string[0]; }
                foreach (string file in files)
                {
                    if (!file.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase)) continue;
                    try
                    {
                        FileInfo fi = new FileInfo(file);
                        if (fi.Length > 64 * 1024 || fi.LastWriteTimeUtc <= bestTime) continue;
                        if (IndexOf(File.ReadAllBytes(file), needle) < 0) continue;
                        best = file;
                        bestTime = fi.LastWriteTimeUtc;
                    }
                    catch (Exception) { /* an unreadable shortcut */ }
                }
                if (cur.Value <= 0) continue;
                string[] dirs;
                try { dirs = Directory.GetDirectories(cur.Key); }
                catch (Exception) { dirs = new string[0]; }
                foreach (string d in dirs) stack.Push(new KeyValuePair<string, int>(d, cur.Value - 1));
            }
            return best;
        }

        static int IndexOf(byte[] hay, byte[] needle)
        {
            for (int i = 0; i + needle.Length <= hay.Length; i++)
            {
                int j = 0;
                while (j < needle.Length && hay[i + j] == needle[j]) j++;
                if (j == needle.Length) return i;
            }
            return -1;
        }

        /// <summary>
        /// Google Chrome: its usual folders first (as src/server/window.ts), then App Paths of the machine, then of the user;
        /// null — none. The user's App Paths last: another Chromium may register itself there as chrome.exe (BrowserOS on
        /// the owner's PC does).
        /// </summary>
        public static string FindChrome()
        {
            foreach (string var in new string[] { "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA" })
            {
                string dir = Environment.GetEnvironmentVariable(var);
                if (string.IsNullOrEmpty(dir)) continue;
                string file = Path.Combine(dir, @"Google\Chrome\Application\chrome.exe");
                if (File.Exists(file)) return file;
            }
            foreach (RegistryView view in new RegistryView[] { RegistryView.Registry64, RegistryView.Registry32 })
            {
                try
                {
                    using (RegistryKey hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view))
                    {
                        string found = AppPath(hklm);
                        if (found != null) return found;
                    }
                }
                catch (Exception) { /* the next view */ }
            }
            return AppPath(Registry.CurrentUser);
        }

        static string AppPath(RegistryKey root)
        {
            try
            {
                using (RegistryKey k = root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe"))
                {
                    if (k == null) return null;
                    string v = k.GetValue(null) as string;
                    if (string.IsNullOrEmpty(v)) return null;
                    v = Environment.ExpandEnvironmentVariables(v.Trim().Trim('"'));
                    return File.Exists(v) ? v : null;
                }
            }
            catch (Exception)
            {
                return null;
            }
        }

        /// <summary>The installed app's shortcut → chrome.exe --app= → a tab of the default browser (src/server/window.ts).</summary>
        public static void Open(int port)
        {
            string url = Url(port);
            string lnk = null;
            try { lnk = FindAppShortcut(AppId(url)); }
            catch (Exception e) { Journal.Write("ярлык приложения QED не найден: " + e.Message); }
            string how, target, args = null;
            if (lnk != null)
            {
                how = "app";
                target = lnk;
            }
            else
            {
                string chrome = FindChrome();
                if (chrome != null)
                {
                    how = "chrome";
                    target = chrome;
                    args = "--app=" + url;
                }
                else
                {
                    how = "tab";
                    target = url;
                }
            }
            if (Environment.GetEnvironmentVariable("QED_OPEN_DRY") == "1")
            {
                Journal.Write("открыл бы окно доски: " + how + " " + target + (args != null ? " " + args : ""));
                return;
            }
            if (Start(target, args))
            {
                Journal.Write(Describe(how) + " · " + target);
                return;
            }
            if (how != "tab" && Start(url, null)) Journal.Write(Describe("tab") + " · " + url);
        }

        static bool Start(string target, string args)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(target);
                if (args != null) psi.Arguments = args;
                psi.UseShellExecute = true; // the shell opens it as a normal window; the shortcut runs its own browser proxy
                using (Process.Start(psi)) { }
                return true;
            }
            catch (Exception e)
            {
                Journal.Write("не открылось: " + target + " — " + e.Message);
                return false;
            }
        }

        /// <summary>The words of describeWindow in src/server/window.ts.</summary>
        static string Describe(string how)
        {
            if (how == "app") return "открываю доску: окно приложения QED";
            if (how == "chrome") return "открываю доску окном Chrome; своё окно со значком — «Установить» в адресной строке браузера";
            return "открываю доску вкладкой браузера; своё окно — «Установить» в адресной строке браузера";
        }
    }

    // ---------- start at Windows sign-in -------------------------------------------------------------------------

    static class Autostart
    {
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        static string ValueName()
        {
            string name = Environment.GetEnvironmentVariable("QED_RUN_VALUE");
            return string.IsNullOrEmpty(name) ? "QED" : name;
        }

        /// <summary>`"&lt;exe&gt;" --autostart [--port N]` — `qed install --uninstall` removes the value only when it starts this exe.</summary>
        public static string Command(int port)
        {
            return "\"" + Application.ExecutablePath + "\" --autostart" + (port != Program.DefaultPort ? " --port " + port.ToString(CultureInfo.InvariantCulture) : "");
        }

        /// <summary>The value exists and starts this QED.exe.</summary>
        public static bool IsOn()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey, false))
                {
                    if (k == null) return false;
                    string v = k.GetValue(ValueName()) as string;
                    return v != null && SamePath(FirstToken(v), Application.ExecutablePath);
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        public static void Set(bool on, int port)
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
            {
                if (on) k.SetValue(ValueName(), Command(port), RegistryValueKind.String);
                else if (IsOn()) k.DeleteValue(ValueName(), false); // only ours
            }
        }

        static string FirstToken(string command)
        {
            string c = command.Trim();
            if (c.StartsWith("\"", StringComparison.Ordinal))
            {
                int end = c.IndexOf('"', 1);
                return end < 0 ? c.Substring(1) : c.Substring(1, end - 1);
            }
            int space = c.IndexOf(' ');
            return space < 0 ? c : c.Substring(0, space);
        }

        static bool SamePath(string a, string b)
        {
            try
            {
                return Path.IsPathRooted(a) && string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception)
            {
                return false;
            }
        }
    }

    // ---------- the channel to the VPS (T-033) -----------------------------------------------------------------

    /// <summary>What tunnel.state says (read by the tray QED.exe here, by `qed remote` in TypeScript).</summary>
    sealed class TunnelStatus
    {
        /// <summary>connecting | up | waiting | off | failed</summary>
        public string State;
        public string Reason;
        public bool Attention;
        public int Pid;
        /// <summary>the pid runs this very exe: the channel that wrote the file is alive</summary>
        public bool Alive;
        public DateTime WrittenUtc;
    }

    /// <summary>The files of the channel in &lt;home&gt;\remote and what both kinds of QED.exe need of them.</summary>
    static class Remote
    {
        /// <summary>the Host of ssh_config the channel connects to</summary>
        public const string HostAlias = "qed-tunnel";

        /// <summary>
        /// One channel per Windows session and QED home: Local\QED.tunnel.&lt;the first 16 hex of SHA-256 of the home path,
        /// lower case&gt;. A test with its own QED_HOME never meets the owner's running channel, and the other way round.
        /// </summary>
        public static string MutexName()
        {
            string home;
            try { home = Path.GetFullPath(Journal.Home()); }
            catch (Exception) { home = Journal.Home(); }
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(home.TrimEnd('\\', '/').ToLowerInvariant()));
                StringBuilder sb = new StringBuilder(@"Local\QED.tunnel.", 33);
                for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }

        public static string Dir()
        {
            return Path.Combine(Journal.Home(), "remote");
        }

        public static string ConfigFile()
        {
            return Path.Combine(Dir(), "ssh_config");
        }

        public static string StateFile()
        {
            return Path.Combine(Dir(), "tunnel.state");
        }

        // Only a configured VPS carries the device listener. Never reuse an old SSH forward to the PC.
        public static bool ChannelConfigured()
        {
            try
            {
                string setup = File.ReadAllText(Path.Combine(Dir(), "remote.json"));
                if (Regex.IsMatch(setup, @"""mode""\s*:") && !Regex.IsMatch(setup, @"""mode""\s*:\s*""vps-ssh""")) return false;
                Match port = Regex.Match(setup, @"""https""\s*:\s*\{[^{}]*""listen""\s*:\s*(\d{4,5})\s*[,}]");
                if (!port.Success || port.Groups[1].Value == Program.DefaultPort.ToString(CultureInfo.InvariantCulture)) return false;
                string config = File.ReadAllText(ConfigFile());
                MatchCollection forwards = Regex.Matches(config, @"(?im)^[ \t]*RemoteForward[ \t]+([^\r\n]+)");
                string ep = "127.0.0.1:" + port.Groups[1].Value;
                if (forwards.Count != 1 || forwards[0].Groups[1].Value.Trim() != ep + " " + ep) return false;
                bool viaUdp = Regex.IsMatch(config, @"(?im)^[ \t]*HostKeyAlias[ \t]+");
                return viaUdp == Regex.IsMatch(setup, @"""udp""\s*:\s*true\s*[,}]");
            }
            catch (Exception) { return false; }
        }

        /// <summary>A QED.exe --tunnel of this Windows session holds the mutex.</summary>
        public static bool Running()
        {
            try
            {
                Mutex m;
                if (!Mutex.TryOpenExisting(MutexName(), MutexRights.Synchronize, out m)) return false;
                m.Close();
                return true;
            }
            catch (UnauthorizedAccessException)
            {
                return true; // it exists
            }
            catch (Exception)
            {
                return false;
            }
        }

        /// <summary>
        /// The channel's ssh.exe: env QED_SSH (tests — that file or none at all), else the OpenSSH client of Windows
        /// (System32; Sysnative from a 32-bit process), else ssh.exe on PATH; null — none.
        /// </summary>
        public static string FindSsh()
        {
            string forced = Environment.GetEnvironmentVariable("QED_SSH");
            if (!string.IsNullOrEmpty(forced)) return File.Exists(forced) ? forced : null;
            string windows = Environment.GetEnvironmentVariable("SystemRoot");
            if (string.IsNullOrEmpty(windows)) windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (!string.IsNullOrEmpty(windows))
            {
                foreach (string sub in new string[] { "System32", "Sysnative" })
                {
                    string file = Path.Combine(windows, sub + @"\OpenSSH\ssh.exe");
                    if (File.Exists(file)) return file;
                }
            }
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string part in path.Split(';'))
            {
                string dir = part.Trim().Trim('"');
                if (dir.Length == 0) continue;
                try
                {
                    string file = Path.Combine(dir, "ssh.exe");
                    if (File.Exists(file)) return file;
                }
                catch (ArgumentException) { /* a broken PATH entry */ }
            }
            return null;
        }

        /// <summary>
        /// Why ssh exited, in the owner's words, from its stderr (Windows OpenSSH 9.5): broken settings anywhere in it
        /// first (they cause what follows), then the newest line a known pattern matches, then the newest line as it is.
        /// attention — a human has to act: waiting does not help.
        /// </summary>
        public static string Reason(List<string> lines, int code, out bool attention)
        {
            attention = true;
            for (int i = lines.Count - 1; i >= 0; i--)
            {
                if (Broken(lines[i])) return "настройки канала испорчены: " + Cut(lines[i], 120);
            }
            for (int i = lines.Count - 1; i >= 0; i--)
            {
                string known = Known(lines[i], out attention);
                if (known != null) return known;
            }
            attention = false;
            for (int i = lines.Count - 1; i >= 0; i--)
            {
                if (!IsNoise(lines[i])) return Cut(lines[i], 150);
            }
            return code == int.MinValue ? "ssh вышел, код неизвестен" : "ssh вышел с кодом " + code.ToString(CultureInfo.InvariantCulture);
        }

        static bool Broken(string line)
        {
            return Has(line, "Bad configuration option") || Has(line, "bad owner or permissions") || Has(line, "UNPROTECTED PRIVATE KEY FILE")
                || Has(line, "Load key") || Has(line, "no such identity") || Has(line, "Can't open user config file");
        }

        static string Known(string line, out bool attention)
        {
            attention = true;
            if (Has(line, "Permission denied")) return "VPS не принимает ключ ПК";
            if (Has(line, "Host key verification failed") || Has(line, "REMOTE HOST IDENTIFICATION HAS CHANGED")) return "ключ VPS не совпадает с сохранённым";
            attention = false;
            if (Has(line, "remote port forwarding failed")) return "порт на VPS ещё занят прошлым соединением";
            if (Has(line, "Could not resolve hostname")) return "нет сети: имя VPS не находится";
            if (Has(line, "Connection timed out") || Has(line, "Operation timed out")) return "VPS не отвечает";
            if (Has(line, "Connection refused")) return "VPS отказал в соединении";
            if (Has(line, "Network is unreachable") || Has(line, "No route to host")) return "нет сети";
            if (Has(line, "Timeout, server") && Has(line, "not responding")) return "связь с VPS пропала";
            if (Has(line, "Connection closed by") || Has(line, "Connection reset by")) return "VPS закрыл соединение";
            return null;
        }

        static bool Has(string line, string what)
        {
            return line.IndexOf(what, StringComparison.OrdinalIgnoreCase) >= 0;
        }

        /// <summary>Lines that say nothing about a problem: they never become the reason or a journal line.</summary>
        public static bool IsNoise(string line)
        {
            return line.StartsWith("Authenticated to ", StringComparison.Ordinal) || line.StartsWith("Transferred: ", StringComparison.Ordinal)
                || line.StartsWith("Bytes per second", StringComparison.Ordinal) || line.StartsWith("debug", StringComparison.Ordinal)
                || line.StartsWith("Warning: Permanently added", StringComparison.Ordinal);
        }

        /// <summary>«Authenticated to 203.0.113.7 ([203.0.113.7]:22) using "publickey".» → 203.0.113.7</summary>
        public static string HostOf(string line)
        {
            string rest = line.Substring("Authenticated to ".Length).Trim();
            int space = rest.IndexOf(' ');
            string host = space < 0 ? rest : rest.Substring(0, space);
            return host.Length > 0 ? host : HostAlias;
        }

        /// <summary>What to do about a problem of the channel: the tail of the balloon.</summary>
        public static string Hint(string reason)
        {
            if (reason.StartsWith("ключ VPS", StringComparison.Ordinal)) return "проверь сервер, потом qed remote vps";
            if (reason.StartsWith("нет ssh.exe", StringComparison.Ordinal)) return "включи «Клиент OpenSSH» в параметрах Windows";
            return "настрой канал заново (qed remote vps)";
        }

        /// <summary>`s` of at most `max` characters, cut with «…».</summary>
        public static string Cut(string s, int max)
        {
            if (s == null) return "";
            return s.Length <= max ? s : s.Substring(0, max - 1) + "…";
        }

        /// <summary>
        /// tunnel.state: one JSON line, UTF-8 without BOM, replaced as a whole (a reader never sees half of it); since —
        /// local time with the offset, `2026-10-23T21:05:00+03:00`.
        /// </summary>
        public static void WriteState(string state, DateTime since, string reason, bool attention, int pid)
        {
            string json = "{\"state\":\"" + state + "\",\"since\":\"" + since.ToString("yyyy-MM-dd'T'HH:mm:sszzz", CultureInfo.InvariantCulture)
                + "\",\"reason\":\"" + JsonEscape(reason ?? "") + "\",\"attention\":" + (attention ? "true" : "false")
                + ",\"pid\":" + pid.ToString(CultureInfo.InvariantCulture) + "}\n";
            byte[] bytes = new UTF8Encoding(false).GetBytes(json);
            string file = StateFile();
            string tmp = file + ".tmp-" + pid.ToString(CultureInfo.InvariantCulture);
            for (int attempt = 1; ; attempt++)
            {
                try
                {
                    Directory.CreateDirectory(Dir());
                    File.WriteAllBytes(tmp, bytes);
                    if (File.Exists(file)) File.Replace(tmp, file, null, true);
                    else File.Move(tmp, file);
                    return;
                }
                catch (Exception e)
                {
                    if (attempt >= 5)
                    {
                        Journal.Write("канал до VPS: файл состояния не записан: " + e.Message);
                        try { File.Delete(tmp); }
                        catch (Exception) { /* a scanner holds it: `*.tmp-*` */ }
                        return;
                    }
                    Thread.Sleep(50 * attempt); // an antivirus or a reader holds the file for a moment
                }
            }
        }

        /// <summary>tunnel.state as the channel wrote it; null — no file, or not one of ours.</summary>
        public static TunnelStatus ReadStatus()
        {
            string file = StateFile();
            string text;
            DateTime written;
            try
            {
                written = File.GetLastWriteTimeUtc(file);
                using (FileStream fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (StreamReader r = new StreamReader(fs, new UTF8Encoding(false)))
                    text = r.ReadToEnd();
            }
            catch (Exception)
            {
                return null;
            }
            Match state = Regex.Match(text, @"""state""\s*:\s*""([a-z]+)""");
            if (!state.Success) return null;
            TunnelStatus st = new TunnelStatus();
            st.State = state.Groups[1].Value;
            Match reason = Regex.Match(text, @"""reason""\s*:\s*""((?:[^""\\]|\\.)*)""");
            st.Reason = reason.Success ? JsonUnescape(reason.Groups[1].Value) : "";
            st.Attention = Regex.IsMatch(text, @"""attention""\s*:\s*true");
            Match pid = Regex.Match(text, @"""pid""\s*:\s*(\d{1,9})(?![\d.])");
            int n;
            st.Pid = pid.Success && int.TryParse(pid.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out n) ? n : 0;
            st.Alive = IsChannel(st.Pid);
            st.WrittenUtc = written;
            return st;
        }

        /// <summary>`pid` runs this very exe (a recycled pid of another program does not count).</summary>
        public static bool IsChannel(int pid)
        {
            if (pid <= 0) return false;
            try
            {
                using (Process p = Process.GetProcessById(pid))
                {
                    return !p.HasExited && string.Equals(p.ProcessName, Path.GetFileNameWithoutExtension(Application.ExecutablePath), StringComparison.OrdinalIgnoreCase);
                }
            }
            catch (Exception)
            {
                return false;
            }
        }

        static string JsonEscape(string s)
        {
            StringBuilder sb = new StringBuilder(s.Length + 8);
            foreach (char c in s)
            {
                if (c == '"' || c == '\\')
                {
                    sb.Append('\\');
                    sb.Append(c);
                }
                else if (c < 0x20) sb.Append("\\u" + ((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else sb.Append(c);
            }
            return sb.ToString();
        }

        static string JsonUnescape(string s)
        {
            if (s.IndexOf('\\') < 0) return s;
            StringBuilder sb = new StringBuilder(s.Length);
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c != '\\' || i + 1 >= s.Length)
                {
                    sb.Append(c);
                    continue;
                }
                char e = s[++i];
                if (e == 'n') sb.Append('\n');
                else if (e == 'r') sb.Append('\r');
                else if (e == 't') sb.Append('\t');
                else if (e == 'b') sb.Append('\b');
                else if (e == 'f') sb.Append('\f');
                else if (e == 'u')
                {
                    int code;
                    if (i + 4 < s.Length && int.TryParse(s.Substring(i + 1, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out code))
                    {
                        sb.Append((char)code);
                        i += 4;
                    }
                    else sb.Append('u');
                }
                else sb.Append(e); // \" \\ \/
            }
            return sb.ToString();
        }
    }

    /// <summary>One ssh of the channel: its process and what it said (the lines come on a reader thread — under Gate).</summary>
    sealed class SshRun
    {
        public readonly object Gate = new object();
        /// <summary>stderr reached its end: the lines that carry the reason are in</summary>
        public readonly ManualResetEvent ErrEof = new ManualResetEvent(false);
        /// <summary>every non-empty stderr line, the last 200</summary>
        public readonly List<string> Lines = new List<string>();
        /// <summary>lines for the journal once this attempt is told of (≤ 20)</summary>
        public readonly List<string> Pending = new List<string>();
        public Process P;
        public int Logged;
        public bool Up;
        public string AuthHost;
    }

    /// <summary>
    /// QED.exe --tunnel [--parent &lt;pid&gt;]: keeps one `ssh -N` with the reverse forwards of ssh_config alive, hidden, in
    /// a job object (ssh dies with this process); with --parent — only while that process (the icon next to the clock)
    /// lives. Every field is touched on the UI thread only; ssh's lines come on a reader thread.
    /// </summary>
    sealed class TunnelApp : ApplicationContext
    {
        /// <summary>stderr lines of one attempt the journal gets at most</summary>
        const int MaxLines = 20;
        const int UpWithoutAuthMs = 15000;
        const int NetworkRetryMs = 2000;
        const string ParentGoneReason = "значок QED у часов закрыт";
        const string LinePrefix = "канал до VPS: ssh: ";
        static readonly int[] DefaultDelays = { 5, 10, 20, 40, 60 };
        static readonly TimeSpan ResetAfter = TimeSpan.FromSeconds(60);
        static readonly TimeSpan SummaryEvery = TimeSpan.FromMinutes(30);

        readonly string ssh;
        readonly int pid;
        readonly int[] delays;
        readonly IntPtr job;
        /// <summary>work of other threads comes back to the UI thread through its BeginInvoke</summary>
        readonly Control invoker;
        readonly System.Windows.Forms.Timer retryTimer;
        readonly System.Windows.Forms.Timer upTimer;
        readonly System.Windows.Forms.Timer configTimer;
        readonly System.Windows.Forms.Timer parentTimer;
        /// <summary>--parent: the pid of the icon that started this channel; 0 — none (started by hand, lives on its own)</summary>
        readonly int parentPid;
        /// <summary>--parent: that process with its handle held (its pid is not reused meanwhile); null — no rights for a handle</summary>
        readonly Process parent;
        /// <summary>--parent: its start time (a later process with the same pid is not it); MinValue — unknown</summary>
        readonly DateTime parentStart;

        /// <summary>the ssh that runs; null — none (the next attempt is due)</summary>
        SshRun current;
        /// <summary>the ssh upTimer is to call up</summary>
        SshRun upRun;
        int delayIndex;
        /// <summary>the state last set, and the state line last written to tunnel.state</summary>
        string state = "";
        string written = "";
        /// <summary>the reason of the last failed attempt and how many in a row had it: the journal tells the 1st and every 10th</summary>
        string failReason;
        bool failAttention;
        int failRepeats;
        int attemptsSinceDown;
        DateTime upSinceLocal;
        DateTime upSinceUtc;
        DateTime downSinceLocal;
        DateTime downSinceUtc;
        DateTime lastSummaryUtc;
        DateTime retryAtUtc;
        bool networkTold;
        long configLength;
        DateTime configTime;
        volatile bool exiting;
        int exitCode;

        /// <summary>
        /// QED.exe --tunnel [--parent &lt;pid&gt;]: the arguments, the icon that started it, one channel per Windows session,
        /// ssh_config and ssh.exe, then the loop.
        /// </summary>
        public static int Run(string[] args)
        {
            int parentPid = 0;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--tunnel") continue;
                if (a == "--parent" && i + 1 < args.Length && ParsePid(args[i + 1], out parentPid))
                {
                    i++;
                    continue;
                }
                string odd = a == "--parent" && i + 1 < args.Length ? a + " " + args[i + 1] : a;
                Journal.Write("канал до VPS: непонятный параметр «" + odd + "» → запусти без него (QED.exe --tunnel)");
                return 2;
            }
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            int me;
            DateTime myStart;
            using (Process self = Process.GetCurrentProcess())
            {
                me = self.Id;
                myStart = self.StartTime;
            }
            // the icon before the mutex: gone already → nobody is there to show this channel; tunnel.state stays with
            // the channel that may run
            Process parent = null;
            DateTime parentStart = DateTime.MinValue;
            if (parentPid > 0 && !OpenParent(parentPid, myStart, out parent, out parentStart))
            {
                Journal.Write("канал до VPS: значок QED, который его запустил, уже закрыт → выхожу");
                return 0;
            }
            // WaitOne, not «created new»: a reader holding the mutex open for a moment (Remote.Running) must not turn a
            // starting channel away
            Mutex mutex = new Mutex(false, Remote.MutexName());
            bool owned;
            try { owned = mutex.WaitOne(0); }
            catch (AbandonedMutexException) { owned = true; }
            if (!owned)
            {
                mutex.Close();
                Journal.Write("канал до VPS уже держит другой QED.exe → выхожу");
                return 0;
            }
            try
            {
                if (!Remote.ChannelConfigured())
                {
                    Journal.Write("канал до VPS не настроен или настройки не совпадают → проверь qed remote status");
                    Remote.WriteState("off", DateTime.Now, "", false, me);
                    return 0;
                }
                string ssh = Remote.FindSsh();
                if (ssh == null)
                {
                    string why = "нет ssh.exe (клиент OpenSSH в Windows)";
                    Journal.Write("канал до VPS не запущен: " + why + " → " + Remote.Hint(why));
                    Remote.WriteState("failed", DateTime.Now, why, true, me);
                    return 2;
                }
                Application.ThreadException += delegate (object sender, ThreadExceptionEventArgs e) { Journal.Write("канал до VPS: ошибка: " + Journal.Describe(e.Exception)); };
                AppDomain.CurrentDomain.UnhandledException += delegate (object sender, UnhandledExceptionEventArgs e)
                {
                    Journal.Write("канал до VPS: ошибка, закрываюсь: " + Journal.Describe(e.ExceptionObject as Exception));
                };
                TunnelApp app = new TunnelApp(ssh, me, parentPid, parent, parentStart);
                Application.Run(app);
                return app.exitCode;
            }
            finally
            {
                try { mutex.ReleaseMutex(); }
                catch (Exception) { /* not owned: nothing to release */ }
                mutex.Close();
            }
        }

        static bool ParsePid(string s, out int pid)
        {
            return int.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out pid) && pid > 0;
        }

        /// <summary>
        /// --parent: the process of `pid`, started before this one (a later one took the pid of a parent gone); false —
        /// gone. parent — that process with its handle held from here on (pinned first, checked after: the pid cannot
        /// change hands in between); null when no rights for a handle (then its pid is polled, start — MinValue).
        /// </summary>
        static bool OpenParent(int pid, DateTime myStart, out Process parent, out DateTime start)
        {
            parent = null;
            start = DateTime.MinValue;
            Process p;
            try { p = Process.GetProcessById(pid); }
            catch (Exception) { return false; } // no such process
            DateTime started;
            try
            {
                GC.KeepAlive(p.Handle); // opened and kept by the Process: the pid is not reused while this channel lives
                if (p.HasExited)
                {
                    p.Dispose();
                    return false;
                }
                started = p.StartTime;
            }
            catch (InvalidOperationException)
            {
                p.Dispose();
                return false; // it exited meanwhile
            }
            catch (Exception)
            {
                p.Dispose();
                return true; // no rights to look into it (another user, elevated): it runs
            }
            if (started > myStart)
            {
                p.Dispose();
                return false;
            }
            parent = p;
            start = started;
            return true;
        }

        TunnelApp(string ssh, int pid, int parentPid, Process parent, DateTime parentStart)
        {
            this.ssh = ssh;
            this.pid = pid;
            this.parentPid = parentPid;
            this.parent = parent;
            this.parentStart = parentStart;
            delays = Delays();
            invoker = new Control();
            GC.KeepAlive(invoker.Handle); // BeginInvoke needs the window handle
            int error;
            job = Native.KillOnCloseJob(out error);
            retryTimer = NewTimer(1000, delegate
            {
                retryTimer.Stop();
                StartSsh();
            });
            upTimer = NewTimer(UpWithoutAuthMs, delegate { OnUpTimer(); });
            configTimer = NewTimer(TunnelTimers.ConfigCheckMs, delegate { CheckConfig(); });
            parentTimer = NewTimer(TunnelTimers.ParentCheckMs, delegate { CheckParent(); });
            WentDown();
            Journal.Write("канал до VPS: запущен (версия " + QedBuild.Version + ", " + ssh
                + (parentPid > 0 ? ", живёт, пока работает значок QED у часов — процесс " + parentPid.ToString(CultureInfo.InvariantCulture) : "") + ")");
            if (job == IntPtr.Zero) Journal.Write("канал до VPS: ssh не привязать к этому процессу (ошибка Windows " + error + ") → он может пережить QED.exe");
            ConfigStamp(out configLength, out configTime);
            NetworkChange.NetworkAddressChanged += OnAddressChanged;
            NetworkChange.NetworkAvailabilityChanged += OnAvailabilityChanged;
            configTimer.Start();
            if (parentPid > 0)
            {
                WatchParent();
                parentTimer.Start();
            }
            StartSsh();
        }

        static System.Windows.Forms.Timer NewTimer(int ms, EventHandler tick)
        {
            System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
            t.Interval = ms;
            t.Tick += tick;
            return t;
        }

        void Ui(MethodInvoker action)
        {
            if (exiting) return;
            // checked again when it runs: work queued before Quit must not start another ssh
            try { invoker.BeginInvoke((MethodInvoker)delegate { if (!exiting) action(); }); }
            catch (Exception) { /* the channel is closing */ }
        }

        // ---------- one attempt ------------------------------------------------------------------------------

        void StartSsh()
        {
            if (exiting || current != null) return;
            retryTimer.Stop();
            networkTold = false;
            SshRun run = new SshRun();
            Process p = new Process();
            p.StartInfo = new ProcessStartInfo(ssh, "-F " + Launch.Quote(Remote.ConfigFile()) + " -N -n -o LogLevel=VERBOSE " + Remote.HostAlias);
            p.StartInfo.UseShellExecute = false;
            p.StartInfo.CreateNoWindow = true;
            p.StartInfo.RedirectStandardInput = true;
            p.StartInfo.RedirectStandardOutput = true;
            p.StartInfo.RedirectStandardError = true;
            p.StartInfo.StandardOutputEncoding = Encoding.UTF8;
            p.StartInfo.StandardErrorEncoding = Encoding.UTF8;
            p.StartInfo.WorkingDirectory = Remote.Dir();
            run.P = p;
            p.ErrorDataReceived += delegate (object sender, DataReceivedEventArgs e)
            {
                if (e.Data == null) run.ErrEof.Set();
                else OnLine(run, e.Data);
            };
            p.OutputDataReceived += delegate (object sender, DataReceivedEventArgs e) { /* -N: nothing comes on stdout */ };
            // the handler before EnableRaisingEvents; the reason is in the last lines → they first (≤ 3 s)
            p.Exited += delegate
            {
                run.ErrEof.WaitOne(3000);
                Ui(delegate { OnSshExited(run); });
            };
            p.EnableRaisingEvents = true;
            attemptsSinceDown++;
            Write("connecting", failReason ?? "", failAttention);
            try
            {
                p.Start();
            }
            catch (Exception e)
            {
                p.Dispose();
                Retry("ssh не запустился: " + e.Message, true, false, null);
                return;
            }
            current = run;
            if (job != IntPtr.Zero && !Native.AssignProcessToJobObject(job, p.Handle))
            {
                Journal.Write("канал до VPS: ssh не привязан к этому процессу (ошибка Windows " + Marshal.GetLastWin32Error() + ") → он может пережить QED.exe");
            }
            try { p.StandardInput.Close(); }
            catch (Exception) { /* it has exited already */ }
            p.BeginErrorReadLine();
            p.BeginOutputReadLine();
            upRun = run;
            upTimer.Stop();
            upTimer.Interval = UpWithoutAuthMs;
            upTimer.Start();
        }

        /// <summary>A reader thread: one line of ssh's stderr.</summary>
        void OnLine(SshRun run, string raw)
        {
            string line = raw.Trim();
            if (line.Length == 0) return;
            bool auth = line.StartsWith("Authenticated to ", StringComparison.Ordinal);
            lock (run.Gate)
            {
                run.Lines.Add(line);
                if (run.Lines.Count > 200) run.Lines.RemoveAt(0);
                if (auth && run.AuthHost == null) run.AuthHost = Remote.HostOf(line);
                if (!Remote.IsNoise(line))
                {
                    if (!run.Up)
                    {
                        if (run.Pending.Count < MaxLines) run.Pending.Add(line);
                    }
                    else if (run.Logged < MaxLines)
                    {
                        run.Logged++;
                        Journal.Write(LinePrefix + Said(line));
                    }
                }
            }
            if (auth) Ui(delegate { OnAuthenticated(run); });
        }

        /// <summary>Under run.Gate: the lines kept for the journal go there (≤ 20 an attempt).</summary>
        static void FlushPending(SshRun run)
        {
            foreach (string l in run.Pending)
            {
                if (run.Logged >= MaxLines) break;
                run.Logged++;
                Journal.Write(LinePrefix + Said(l));
            }
            run.Pending.Clear();
        }

        /// <summary>«ssh: connect to host …» → «connect to host …»: the journal line says «ssh:» already.</summary>
        static string Said(string line)
        {
            return line.StartsWith("ssh: ", StringComparison.Ordinal) ? line.Substring(5) : line;
        }

        void OnAuthenticated(SshRun run)
        {
            if (run != current || run != upRun) return;
            upTimer.Stop();
            upTimer.Interval = TunnelTimers.UpAfterAuthMs;
            upTimer.Start();
        }

        void OnUpTimer()
        {
            upTimer.Stop();
            SshRun run = upRun;
            upRun = null;
            if (run == null || run != current) return;
            bool alive;
            try { alive = !run.P.HasExited; }
            catch (Exception) { alive = false; }
            if (alive) BecameUp(run); // else its Exited is on the way
        }

        void BecameUp(SshRun run)
        {
            string host;
            lock (run.Gate)
            {
                run.Up = true;
                FlushPending(run);
                host = run.AuthHost;
            }
            upSinceLocal = DateTime.Now;
            upSinceUtc = upSinceLocal.ToUniversalTime();
            failReason = null;
            failAttention = false;
            failRepeats = 0;
            Journal.Write("канал до VPS поднят: " + (host ?? Remote.HostAlias));
            Write("up", "", false);
        }

        void OnSshExited(SshRun run)
        {
            int code = ExitCodeOf(run.P);
            List<string> lines;
            bool wasUp;
            lock (run.Gate)
            {
                lines = new List<string>(run.Lines);
                wasUp = run.Up;
            }
            try { run.P.Dispose(); }
            catch (Exception) { /* nothing to free */ }
            if (run != current) return; // killed on purpose: the settings changed, or the channel closes
            current = null;
            if (upRun == run)
            {
                upRun = null;
                upTimer.Stop();
            }
            bool attention;
            string reason = Remote.Reason(lines, code, out attention);
            Retry(reason, attention, wasUp, run);
        }

        /// <summary>An attempt is over: the journal (the 1st of a reason, then every 10th), tunnel.state, the next attempt.</summary>
        void Retry(string reason, bool attention, bool wasUp, SshRun run)
        {
            if (wasUp)
            {
                if (DateTime.UtcNow - upSinceUtc >= ResetAfter) delayIndex = 0;
                WentDown();
            }
            int delay = delays[Math.Min(delayIndex, delays.Length - 1)];
            if (delayIndex < delays.Length) delayIndex++;
            if (reason == failReason) failRepeats++;
            else
            {
                failReason = reason;
                failRepeats = 1;
            }
            failAttention = attention;
            bool tell = wasUp || failRepeats == 1 || failRepeats % 10 == 0;
            if (run != null)
            {
                lock (run.Gate)
                {
                    if (tell) FlushPending(run);
                    else run.Pending.Clear();
                }
            }
            if (tell)
            {
                Journal.Write((wasUp ? "канал до VPS оборвался: " : "канал до VPS не поднялся: ") + reason + " → повтор через " + delay + " с"
                    + (failRepeats > 1 ? " (так уже " + failRepeats + " раз подряд)" : ""));
            }
            Write("waiting", reason, attention);
            retryAtUtc = DateTime.UtcNow.AddSeconds(delay);
            retryTimer.Stop();
            retryTimer.Interval = delay * 1000;
            retryTimer.Start();
        }

        /// <summary>The channel is not up from now on: «since» of connecting/waiting, the 30-minute line.</summary>
        void WentDown()
        {
            downSinceLocal = DateTime.Now;
            downSinceUtc = downSinceLocal.ToUniversalTime();
            lastSummaryUtc = downSinceUtc;
            attemptsSinceDown = 0;
        }

        void KillCurrent()
        {
            retryTimer.Stop();
            upTimer.Stop();
            upRun = null;
            SshRun run = current;
            current = null; // its Exited sees it is not current: no retry
            if (run == null) return;
            try { run.P.Kill(); }
            catch (Exception) { /* it has exited meanwhile */ }
        }

        // ---------- the timers ---------------------------------------------------------------------------------

        /// <summary>Every 5 s: ssh_config changed → ssh again at once; gone → the channel closes; the 30-minute line.</summary>
        void CheckConfig()
        {
            if (exiting) return;
            long length;
            DateTime time;
            int found = ConfigStamp(out length, out time);
            if (found < 0) return; // unreadable this time: neither changed nor gone
            if (found == 0)
            {
                KillCurrent();
                Journal.Write("канал до VPS выключен: нет настроек");
                Write("off", "", false);
                Quit(0);
                return;
            }
            if (length != configLength || time != configTime)
            {
                configLength = length;
                configTime = time;
                Journal.Write("настройки канала изменились → переподключаю");
                KillCurrent();
                if (state == "up") WentDown();
                delayIndex = 0;
                failReason = null;
                failAttention = false;
                failRepeats = 0;
                StartSsh();
                return;
            }
            if (state == "up" || state == "off") return;
            DateTime now = DateTime.UtcNow;
            if (now - lastSummaryUtc < SummaryEvery) return;
            lastSummaryUtc = now;
            Journal.Write("нет связи с VPS уже " + (int)(now - downSinceUtc).TotalMinutes + " мин (попыток: " + attemptsSinceDown + ")");
        }

        /// <summary>1 — ssh_config is there (its length and time), 0 — it is not, −1 — unknown this time.</summary>
        static int ConfigStamp(out long length, out DateTime time)
        {
            length = -1;
            time = DateTime.MinValue;
            try
            {
                FileInfo fi = new FileInfo(Remote.ConfigFile());
                if (!fi.Exists || !Remote.ChannelConfigured()) return 0;
                length = fi.Length;
                time = fi.LastWriteTimeUtc;
                return 1;
            }
            catch (Exception)
            {
                return -1;
            }
        }

        /// <summary>--parent: the exit of the icon comes at once through its held handle; CheckParent every 2 s stays the second way.</summary>
        void WatchParent()
        {
            string why = "нет прав на его процесс";
            if (parent != null)
            {
                try
                {
                    // the handler before EnableRaisingEvents: a process that has already exited raises Exited at once
                    parent.Exited += delegate { Ui(ParentGone); };
                    parent.EnableRaisingEvents = true;
                    return;
                }
                catch (Exception e)
                {
                    why = e.Message;
                }
            }
            Journal.Write("канал до VPS: за значком QED (процесс " + parentPid.ToString(CultureInfo.InvariantCulture) + ") не уследить сразу (" + why + ") → проверяю его раз в 2 с");
        }

        /// <summary>Every 2 s with --parent: the icon gone → the channel goes with it.</summary>
        void CheckParent()
        {
            if (exiting || ParentAlive()) return;
            ParentGone();
        }

        /// <summary>The icon still runs: its held handle, else its pid with the same start time; unknown — yes (no reason to cut the channel).</summary>
        bool ParentAlive()
        {
            if (parent != null)
            {
                try { return !parent.HasExited; }
                catch (Exception) { /* the handle cannot tell: by the pid */ }
            }
            try
            {
                using (Process p = Process.GetProcessById(parentPid))
                {
                    if (p.HasExited) return false;
                    return parentStart == DateTime.MinValue || p.StartTime == parentStart;
                }
            }
            catch (ArgumentException)
            {
                return false; // no such process
            }
            catch (InvalidOperationException)
            {
                return false; // it exited meanwhile
            }
            catch (Exception)
            {
                return true; // no rights to look into it: it runs
            }
        }

        /// <summary>The icon next to the clock is gone (closed, the server stopped, a crash): ssh and the channel go too.</summary>
        void ParentGone()
        {
            if (exiting) return;
            KillCurrent();
            Journal.Write("канал до VPS выключен: " + ParentGoneReason);
            Write("off", ParentGoneReason, false);
            Quit(0);
        }

        void OnAddressChanged(object sender, EventArgs e)
        {
            Ui(OnNetworkChanged);
        }

        void OnAvailabilityChanged(object sender, NetworkAvailabilityEventArgs e)
        {
            Ui(OnNetworkChanged);
        }

        /// <summary>Waiting: the next attempt in 2 s. Up: nothing — VPN and game adapters change addresses all the time.</summary>
        void OnNetworkChanged()
        {
            if (current != null || !retryTimer.Enabled) return;
            DateTime soon = DateTime.UtcNow.AddMilliseconds(NetworkRetryMs);
            if (retryAtUtc <= soon) return;
            retryTimer.Stop();
            retryTimer.Interval = NetworkRetryMs;
            retryTimer.Start();
            retryAtUtc = soon;
            if (networkTold) return;
            networkTold = true;
            Journal.Write("сеть изменилась → повтор канала через " + NetworkRetryMs / 1000 + " с");
        }

        // ---------- helpers -----------------------------------------------------------------------------------

        /// <summary>tunnel.state on a change only; since — when the channel came up (up) or went down (connecting, waiting).</summary>
        void Write(string s, string reason, bool attention)
        {
            state = s;
            DateTime since = s == "up" ? upSinceLocal : (s == "connecting" || s == "waiting" ? downSinceLocal : DateTime.Now);
            string line = s + "|" + reason + "|" + (attention ? "1" : "0") + "|" + since.Ticks.ToString(CultureInfo.InvariantCulture);
            if (line == written) return;
            written = line;
            Remote.WriteState(s, since, reason, attention, pid);
        }

        void Quit(int code)
        {
            if (exiting) return;
            exiting = true;
            exitCode = code;
            retryTimer.Stop();
            upTimer.Stop();
            configTimer.Stop();
            parentTimer.Stop();
            NetworkChange.NetworkAddressChanged -= OnAddressChanged;
            NetworkChange.NetworkAvailabilityChanged -= OnAvailabilityChanged;
            Journal.Write("канал до VPS: закрываюсь, код выхода " + code);
            ExitThread();
        }

        /// <summary>The pauses between attempts, seconds: env QED_TUNNEL_DELAYS «1,1,2» (tests), else 5, 10, 20, 40, 60.</summary>
        static int[] Delays()
        {
            string env = Environment.GetEnvironmentVariable("QED_TUNNEL_DELAYS");
            if (string.IsNullOrEmpty(env)) return DefaultDelays;
            List<int> list = new List<int>();
            foreach (string part in env.Split(','))
            {
                int s;
                if (!int.TryParse(part.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out s) || s <= 0 || s > 3600) return DefaultDelays;
                list.Add(s);
            }
            return list.Count > 0 ? list.ToArray() : DefaultDelays;
        }

        static int ExitCodeOf(Process p)
        {
            try { return p.ExitCode; }
            catch (Exception) { return int.MinValue; }
        }
    }

    /// <summary>
    /// Channel and tray polling intervals, ms: env QED_TUNNEL_TIMERS «upAfterAuth,config,parent,tray» (tests,
    /// each 50..60000 ms), else production defaults (5000, 5000, 2000, 5000).
    /// </summary>
    public static class TunnelTimers
    {
        public static readonly int UpAfterAuthMs;
        public static readonly int ConfigCheckMs;
        public static readonly int ParentCheckMs;
        public static readonly int TrayCheckMs;

        public static int[] Parse(string env)
        {
            int[] values = { 5000, 5000, 2000, 5000 };
            if (!string.IsNullOrEmpty(env))
            {
                string[] parts = env.Split(',');
                if (parts.Length == values.Length)
                {
                    int[] parsed = new int[values.Length];
                    bool ok = true;
                    for (int i = 0; i < parts.Length; i++)
                    {
                        int ms;
                        if (!int.TryParse(parts[i].Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out ms) || ms < 50 || ms > 60000)
                        {
                            ok = false;
                            break;
                        }
                        parsed[i] = ms;
                    }
                    if (ok) return parsed;
                }
            }
            return values;
        }

        static TunnelTimers()
        {
            int[] values = Parse(Environment.GetEnvironmentVariable("QED_TUNNEL_TIMERS"));
            UpAfterAuthMs = values[0];
            ConfigCheckMs = values[1];
            ParentCheckMs = values[2];
            TrayCheckMs = values[3];
        }
    }

    /// <summary>
    /// Backoff pauses before crash-recovery server restarts, ms (T-408): env QED_RESTART_DELAYS «150,300,600»
    /// (tests, each 50..300000 ms), else production defaults (2000, 5000, 10000).
    /// </summary>
    public static class RestartPolicy
    {
        static readonly int[] DefaultDelaysMs = { 2000, 5000, 10000 };
        public static readonly int[] DelaysMs;

        public static int[] ParseDelays(string env)
        {
            if (!string.IsNullOrEmpty(env))
            {
                string[] parts = env.Split(',');
                List<int> parsed = new List<int>();
                bool ok = true;
                for (int i = 0; i < parts.Length; i++)
                {
                    int ms;
                    if (!int.TryParse(parts[i].Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out ms) || ms < 50 || ms > 300000)
                    {
                        ok = false;
                        break;
                    }
                    parsed.Add(ms);
                }
                if (ok && parsed.Count > 0) return parsed.ToArray();
            }
            return (int[])DefaultDelaysMs.Clone();
        }

        public static int DelayForAttempt(int[] delays, int attempt)
        {
            int[] list = delays != null && delays.Length > 0 ? delays : DefaultDelaysMs;
            int idx = attempt <= 1 ? 0 : Math.Min(attempt - 1, list.Length - 1);
            return list[idx];
        }

        public static string FormatDelay(int ms)
        {
            if (ms < 1000) return ms.ToString(CultureInfo.InvariantCulture) + " мс";
            if (ms % 1000 == 0) return (ms / 1000).ToString(CultureInfo.InvariantCulture) + " с";
            return string.Format(CultureInfo.InvariantCulture, "{0:0.#} с", ms / 1000.0);
        }

        static RestartPolicy()
        {
            DelaysMs = ParseDelays(Environment.GetEnvironmentVariable("QED_RESTART_DELAYS"));
        }
    }

    // ---------- how to start the server ------------------------------------------------------------------------

    static class Launch
    {
        public static string ExeDir()
        {
            return Path.GetDirectoryName(Application.ExecutablePath);
        }

        /// <summary>The server's working directory — it opens the project of its cwd (the package root); moved → the exe's folder.</summary>
        public static string Root()
        {
            return Directory.Exists(QedBuild.Root) ? QedBuild.Root : ExeDir();
        }

        /// <summary>node.exe and the CLI from QedBuild; missing → node.exe on PATH / in Program Files, `&lt;exe dir&gt;\dist\cli.js`.</summary>
        public static bool Resolve(out string node, out string[] cli, out string root, out string missing)
        {
            missing = null;
            root = Root();
            node = File.Exists(QedBuild.Node) ? QedBuild.Node : FindNode();
            cli = QedBuild.Cli;
            bool cliOk = cli.Length > 0;
            foreach (string c in cli) if (!File.Exists(c)) cliOk = false;
            if (!cliOk)
            {
                string dist = Path.Combine(ExeDir(), @"dist\cli.js");
                if (File.Exists(dist)) cli = new string[] { dist };
                else
                {
                    string gone = dist;
                    foreach (string c in QedBuild.Cli)
                    {
                        if (File.Exists(c)) continue;
                        gone = c;
                        break;
                    }
                    missing = "нет файла сервера QED " + gone;
                }
            }
            if (node == null) missing = "нет node.exe (Node.js)" + (missing != null ? " и " + missing : "");
            return missing == null;
        }

        static string FindNode()
        {
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string part in path.Split(';'))
            {
                string dir = part.Trim().Trim('"');
                if (dir.Length == 0) continue;
                try
                {
                    string file = Path.Combine(dir, "node.exe");
                    if (File.Exists(file)) return file;
                }
                catch (ArgumentException) { /* a broken PATH entry */ }
            }
            string pf = Environment.GetEnvironmentVariable("ProgramFiles");
            if (!string.IsNullOrEmpty(pf))
            {
                string file = Path.Combine(pf, @"nodejs\node.exe");
                if (File.Exists(file)) return file;
            }
            return null;
        }

        /// <summary>`&lt;cli…&gt; serve --log &lt;journal&gt; --port N`, quoted for the command line.</summary>
        public static string ServeArguments(string[] cli, int port)
        {
            List<string> args = new List<string>(cli);
            args.Add("serve");
            args.Add("--log");
            args.Add(Journal.LogFile);
            args.Add("--port");
            args.Add(port.ToString(CultureInfo.InvariantCulture));
            StringBuilder sb = new StringBuilder();
            foreach (string a in args)
            {
                if (sb.Length > 0) sb.Append(' ');
                sb.Append(Quote(a));
            }
            return sb.ToString();
        }

        /// <summary>One argument by the MSVCRT rules: backslashes before a quote and before the closing quote doubled.</summary>
        public static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
            StringBuilder sb = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\')
                {
                    slashes++;
                    continue;
                }
                if (c == '"')
                {
                    sb.Append('\\', slashes * 2 + 1);
                    sb.Append('"');
                }
                else
                {
                    sb.Append('\\', slashes);
                    sb.Append(c);
                }
                slashes = 0;
            }
            sb.Append('\\', slashes * 2);
            sb.Append('"');
            return sb.ToString();
        }
    }

    // ---------- the journal: the server's own file --------------------------------------------------------------

    static class Journal
    {
        static readonly object gate = new object();
        static readonly Regex Stamp = new Regex(@"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ");
        const string Prefix = "QED.exe: ";

        /// <summary>QED_HOME, else %USERPROFILE%\.qed — then server.log (serverLogPath in src/shared/settings.ts).</summary>
        public static readonly string LogFile = Path.Combine(Home(), "server.log");

        /// <summary>QED_HOME, else %USERPROFILE%\.qed (qedHome in src/shared/settings.ts).</summary>
        public static string Home()
        {
            string home = Environment.GetEnvironmentVariable("QED_HOME");
            if (!string.IsNullOrEmpty(home)) return home;
            string profile = Environment.GetEnvironmentVariable("USERPROFILE");
            if (string.IsNullOrEmpty(profile)) profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return Path.Combine(profile, ".qed");
        }

        /// <summary>`yyyy-MM-dd HH:mm:ss QED.exe: <line>` appended; never throws.</summary>
        public static void Write(string line)
        {
            string text = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " " + Prefix + line.Replace("\r", " ").Replace("\n", " ") + "\n";
            byte[] bytes = new UTF8Encoding(false).GetBytes(text);
            lock (gate)
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(LogFile));
                    // AppendData without WriteData: every write lands at the end of the file, between the server's lines
                    using (FileStream fs = new FileStream(LogFile, FileMode.Append, FileSystemRights.AppendData, FileShare.ReadWrite | FileShare.Delete, 4096, FileOptions.None))
                        fs.Write(bytes, 0, bytes.Length);
                }
                catch (Exception) { /* no journal is no reason to stop */ }
            }
        }

        public static long Length()
        {
            try
            {
                FileInfo fi = new FileInfo(LogFile);
                return fi.Exists ? fi.Length : 0;
            }
            catch (Exception)
            {
                return 0;
            }
        }

        /// <summary>The last non-empty line the server (not QED.exe) wrote after `offset`, its time cut off; null — none.</summary>
        public static string LastServerLine(long offset)
        {
            try
            {
                using (FileStream fs = new FileStream(LogFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    long start = offset <= fs.Length ? offset : 0; // shorter: the server moved the big file to server.old.log
                    if (fs.Length - start > 65536) start = fs.Length - 65536;
                    fs.Seek(start, SeekOrigin.Begin);
                    byte[] buf = new byte[fs.Length - start];
                    int read = 0;
                    while (read < buf.Length)
                    {
                        int n = fs.Read(buf, read, buf.Length - read);
                        if (n <= 0) break;
                        read += n;
                    }
                    string[] lines = Encoding.UTF8.GetString(buf, 0, read).Split('\n');
                    for (int i = lines.Length - 1; i >= 0; i--)
                    {
                        string line = lines[i].Trim();
                        Match m = Stamp.Match(line);
                        string rest = m.Success ? line.Substring(m.Length) : line;
                        if (rest.Length == 0 || rest.StartsWith(Prefix, StringComparison.Ordinal)) continue;
                        return rest;
                    }
                }
            }
            catch (Exception) { /* no journal: no reason */ }
            return null;
        }

        /// <summary>Per-port startup stderr capture file in QED_HOME (truncated on each launch, T-408).</summary>
        public static string StderrFile(int port)
        {
            return Path.Combine(Home(), "server-stderr-" + port.ToString(CultureInfo.InvariantCulture) + ".log");
        }

        /// <summary>Reads the captured startup stderr file and extracts the meaningful failure line; null — empty/unreadable.</summary>
        public static string LastStderrLine(string file)
        {
            if (string.IsNullOrEmpty(file)) return null;
            try
            {
                if (!File.Exists(file)) return null;
                using (FileStream fs = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    if (fs.Length == 0) return null;
                    long start = fs.Length > 65536 ? fs.Length - 65536 : 0;
                    fs.Seek(start, SeekOrigin.Begin);
                    byte[] buf = new byte[fs.Length - start];
                    int read = 0;
                    while (read < buf.Length)
                    {
                        int n = fs.Read(buf, read, buf.Length - read);
                        if (n <= 0) break;
                        read += n;
                    }
                    return ExtractStderrReason(Encoding.UTF8.GetString(buf, 0, read));
                }
            }
            catch (Exception) { return null; }
        }

        /// <summary>Picks the most informative error line from Node/V8 stderr, skipping stack frames and footer noise (T-408).</summary>
        public static string ExtractStderrReason(string text)
        {
            if (string.IsNullOrEmpty(text)) return null;
            string[] rawLines = text.Replace("\r", "").Split('\n');
            List<string> nonEmpty = new List<string>();
            for (int i = 0; i < rawLines.Length; i++)
            {
                string s = rawLines[i].Trim();
                if (s.Length > 0) nonEmpty.Add(s);
            }
            if (nonEmpty.Count == 0) return null;
            // Prefer V8 FATAL ERROR lines (e.g. OOM) before stack/native backtrace frames
            for (int i = nonEmpty.Count - 1; i >= 0; i--)
            {
                if (nonEmpty[i].IndexOf("FATAL ERROR:", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    return Remote.Cut(nonEmpty[i], 240);
                }
            }
            // Otherwise pick the last meaningful non-stack, non-footer line
            for (int i = nonEmpty.Count - 1; i >= 0; i--)
            {
                string line = nonEmpty[i];
                if (IsStderrNoise(line)) continue;
                return Remote.Cut(line, 240);
            }
            return Remote.Cut(nonEmpty[nonEmpty.Count - 1], 240);
        }

        static bool IsStderrNoise(string line)
        {
            if (line.StartsWith("at ", StringComparison.Ordinal)) return true;
            if (line.StartsWith("Node.js v", StringComparison.Ordinal)) return true;
            if (line.StartsWith("(Use `node --", StringComparison.Ordinal)) return true;
            if (Regex.IsMatch(line, @"^\d+:\s+0x[0-9a-fA-F]+")) return true; // V8 native backtrace frame
            if (Regex.IsMatch(line, @"^[\^~\-]+$")) return true;
            return false;
        }

        public static string Describe(Exception e)
        {
            if (e == null) return "неизвестная ошибка";
            string where = "";
            if (e.StackTrace != null)
            {
                string[] frames = e.StackTrace.Split('\n');
                if (frames.Length > 0) where = " · " + frames[0].Trim();
            }
            return e.GetType().Name + ": " + e.Message + where;
        }
    }

    // ---------- message boxes ------------------------------------------------------------------------------------

    static class Dialogs
    {
        /// <summary>env QED_OPEN_DRY=1 (tests, smoke runs): nothing pops up — boxes and notifications become journal lines.</summary>
        public static bool Dry()
        {
            return Environment.GetEnvironmentVariable("QED_OPEN_DRY") == "1";
        }

        public static void Error(string text)
        {
            if (Dry())
            {
                Journal.Write("окно с ошибкой (не показано, QED_OPEN_DRY=1): " + text);
                return;
            }
            Show(text, MessageBoxButtons.OK, MessageBoxIcon.Error, MessageBoxDefaultButton.Button1);
        }

        /// <summary>«Нет» is the default button: the questions are about closing live sessions.</summary>
        public static bool YesNo(string text)
        {
            if (Dry())
            {
                Journal.Write("вопрос (не показан, QED_OPEN_DRY=1, ответ «нет»): " + text);
                return false;
            }
            return Show(text, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
        }

        static DialogResult Show(string text, MessageBoxButtons buttons, MessageBoxIcon kind, MessageBoxDefaultButton button)
        {
            // a hidden topmost owner: QED.exe has no window of its own, and the box must not open behind other programs
            using (Form owner = new Form())
            {
                owner.TopMost = true;
                owner.ShowInTaskbar = false;
                return MessageBox.Show(owner, text, "QED", buttons, kind, button);
            }
        }
    }

    // ---------- Win32 ---------------------------------------------------------------------------------------------

    static class Native
    {
        public const int ASFW_ANY = -1;
        const uint TH32CS_SNAPPROCESS = 0x2;

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("kernel32.dll")]
        public static extern bool SetProcessShutdownParameters(uint dwLevel, uint dwFlags);

        [DllImport("user32.dll")]
        public static extern bool AllowSetForegroundWindow(int dwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool ShutdownBlockReasonCreate(IntPtr hWnd, string pwszReason);

        [DllImport("user32.dll")]
        public static extern bool ShutdownBlockReasonDestroy(IntPtr hWnd);

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct PROCESSENTRY32
        {
            public uint dwSize;
            public uint cntUsage;
            public uint th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID;
            public uint cntThreads;
            public uint th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
            public string szExeFile;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW", SetLastError = true)]
        static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW", SetLastError = true)]
        static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr hObject);

        const uint GENERIC_READ = 0x80000000;
        const uint GENERIC_WRITE = 0x40000000;
        const uint FILE_SHARE_READ = 0x00000001;
        const uint FILE_SHARE_WRITE = 0x00000002;
        const uint FILE_SHARE_DELETE = 0x00000004;
        const uint CREATE_ALWAYS = 2;
        const uint OPEN_EXISTING = 3;
        const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;
        const int STARTF_USESTDHANDLES = 0x00000100;
        const uint CREATE_NO_WINDOW = 0x08000000;
        const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        static readonly IntPtr INVALID_HANDLE_VALUE = new IntPtr(-1);

        [StructLayout(LayoutKind.Sequential)]
        struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public int bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateFile(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            ref SECURITY_ATTRIBUTES lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcess(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        static bool ValidHandle(IntPtr h)
        {
            return h != IntPtr.Zero && h != INVALID_HANDLE_VALUE;
        }

        static byte[] BuildUnicodeEnv(string extraKey, string extraValue)
        {
            SortedDictionary<string, string> map = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
            {
                string k = entry.Key as string;
                string v = entry.Value as string;
                if (!string.IsNullOrEmpty(k) && v != null) map[k] = v;
            }
            map[extraKey] = extraValue;
            StringBuilder sb = new StringBuilder();
            foreach (KeyValuePair<string, string> kv in map)
            {
                sb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
            }
            sb.Append('\0');
            return Encoding.Unicode.GetBytes(sb.ToString());
        }

        /// <summary>
        /// Starts `exe` hidden without a pipe to QED.exe (no EPIPE if QED.exe exits), redirecting stdin/stdout to NUL
        /// and stderr to a shared regular file so early startup crashes (OOM, exit 2 before server.log) are captured (T-408).
        /// Returns null with `error == null` when the process exited before a second Process handle could be opened
        /// (`immediateExitCode` then holds its exit code).
        /// </summary>
        public static Process StartHiddenWithStderr(string exe, string args, string cwd, string stderrFile, out int immediateExitCode, out string error)
        {
            immediateExitCode = int.MinValue;
            error = null;
            IntPtr hIn = INVALID_HANDLE_VALUE;
            IntPtr hOut = INVALID_HANDLE_VALUE;
            IntPtr hErr = INVALID_HANDLE_VALUE;
            PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
            GCHandle envPin = new GCHandle();
            bool envPinned = false;
            try
            {
                SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
                sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
                sa.bInheritHandle = 1;

                hIn = CreateFile("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
                hOut = CreateFile("NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
                try
                {
                    string dir = Path.GetDirectoryName(stderrFile);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    hErr = CreateFile(
                        stderrFile,
                        GENERIC_WRITE,
                        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        ref sa,
                        CREATE_ALWAYS,
                        FILE_ATTRIBUTE_NORMAL,
                        IntPtr.Zero);
                }
                catch (Exception) { hErr = INVALID_HANDLE_VALUE; }
                if (!ValidHandle(hErr))
                {
                    hErr = CreateFile("NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);
                }

                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                if (ValidHandle(hIn) && ValidHandle(hOut) && ValidHandle(hErr))
                {
                    si.dwFlags = STARTF_USESTDHANDLES;
                    si.hStdInput = hIn;
                    si.hStdOutput = hOut;
                    si.hStdError = hErr;
                }

                byte[] envBytes = BuildUnicodeEnv("QED_QUIET_STDERR", "1");
                envPin = GCHandle.Alloc(envBytes, GCHandleType.Pinned);
                envPinned = true;

                StringBuilder cmd = new StringBuilder(Launch.Quote(exe) + " " + args);
                bool ok = CreateProcess(
                    exe,
                    cmd,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    si.dwFlags == STARTF_USESTDHANDLES,
                    CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                    envPin.AddrOfPinnedObject(),
                    cwd,
                    ref si,
                    out pi);
                if (!ok)
                {
                    int winErr = Marshal.GetLastWin32Error();
                    error = new Win32Exception(winErr).Message;
                    return null;
                }
                if (ValidHandle(pi.hThread))
                {
                    CloseHandle(pi.hThread);
                    pi.hThread = IntPtr.Zero;
                }
                try
                {
                    Process p = Process.GetProcessById(pi.dwProcessId);
                    GC.KeepAlive(p.Handle);
                    return p;
                }
                catch (Exception)
                {
                    uint code;
                    if (ValidHandle(pi.hProcess) && GetExitCodeProcess(pi.hProcess, out code))
                    {
                        immediateExitCode = unchecked((int)code);
                    }
                    return null;
                }
            }
            catch (Exception e)
            {
                error = e.Message;
                return null;
            }
            finally
            {
                if (envPinned) envPin.Free();
                if (ValidHandle(hIn)) CloseHandle(hIn);
                if (ValidHandle(hOut)) CloseHandle(hOut);
                if (ValidHandle(hErr)) CloseHandle(hErr);
                if (ValidHandle(pi.hThread)) CloseHandle(pi.hThread);
                if (ValidHandle(pi.hProcess)) CloseHandle(pi.hProcess);
            }
        }

        const int JobObjectExtendedLimitInformation = 9;
        const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr hJob, int jobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        /// <summary>
        /// An unnamed job object whose processes die when its last handle closes — that is, with this process, however it
        /// ends. IntPtr.Zero (and the Win32 error) when Windows refuses.
        /// </summary>
        public static IntPtr KillOnCloseJob(out int error)
        {
            error = 0;
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero)
            {
                error = Marshal.GetLastWin32Error();
                return IntPtr.Zero;
            }
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
            {
                error = Marshal.GetLastWin32Error();
                CloseHandle(job);
                return IntPtr.Zero;
            }
            return job;
        }

        /// <summary>The parent process id of `pid`; -1 — unknown.</summary>
        public static int ParentOf(int pid)
        {
            IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return -1;
            try
            {
                PROCESSENTRY32 e = new PROCESSENTRY32();
                e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
                if (!Process32First(snap, ref e)) return -1;
                do
                {
                    if (e.th32ProcessID == (uint)pid) return (int)e.th32ParentProcessID;
                }
                while (Process32Next(snap, ref e));
                return -1;
            }
            finally
            {
                CloseHandle(snap);
            }
        }
    }
}
