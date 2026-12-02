// "Capital Records Setup.exe": a windowed installer -- no terminal.
//   1. What will this PC do? Member PC (the website) or Host PC (also the
//      Discord bot and the public address https://nc-capital.pages.dev).
//   2. Settings: the shared passphrase (unless already set on this PC) and,
//      on the host, the bot token (checked with Discord on the spot) and
//      "keep this PC awake".
//   3. Installs, showing each step: it runs scripts\setup.ps1 (the same
//      tested setup install.bat runs) with these answers and turns its output
//      into the step list -- Node.js and Git when missing, the app from GitHub
//      into "Capital Records", its components, the settings, then starts it
//      hidden with the shortcuts. No Cloudflare sign-in: the host's tunnel
//      proves itself to nc-capital.pages.dev with the bot token.
// Which setup.ps1: the newest from GitHub; offline, the one next to this .exe
// when it sits in a Capital Records folder, else the copy built into the .exe.
// (CAPITAL_SETUP_SCRIPT=<path> runs a local script instead, for testing.) Running it again updates and repairs, keeping the settings.
// Look and flow match the Sovereign app's installer. Rebuild with
// installer\build.bat.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static int Main()
    {
        try { SetProcessDPIAware(); } catch { }
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var form = new SetupForm();
        Application.Run(form);
        return form.ExitCode;
    }
}

static class Theme
{
    public static readonly Color Bg = Color.FromArgb(0x0a, 0x0f, 0x1a);
    public static readonly Color Surface = Color.FromArgb(0x11, 0x18, 0x27);
    public static readonly Color Surface2 = Color.FromArgb(0x1a, 0x23, 0x33);
    public static readonly Color Border = Color.FromArgb(0x33, 0x41, 0x55);
    public static readonly Color Text = Color.FromArgb(0xf1, 0xf5, 0xf9);
    public static readonly Color Text2 = Color.FromArgb(0x94, 0xa3, 0xb8);
    public static readonly Color Muted = Color.FromArgb(0x64, 0x74, 0x8b);
    public static readonly Color Green = Color.FromArgb(0x22, 0xc5, 0x5e);
    public static readonly Color GreenDark = Color.FromArgb(0x16, 0xa3, 0x4a);
    public static readonly Color Gold = Color.FromArgb(0xf2, 0xa9, 0x3c);
    public static readonly Color Red = Color.FromArgb(0xef, 0x44, 0x44);
    public static readonly Font Body = new Font("Segoe UI", 10f);
    public static readonly Font Small = new Font("Segoe UI", 9f);
    public static readonly Font Bold = new Font("Segoe UI Semibold", 10.5f);
    public static readonly Font Heading = new Font("Segoe UI Semibold", 13f);
    public static readonly Font Title = new Font("Georgia", 20f, FontStyle.Bold);
    public static readonly Font Mono = new Font("Consolas", 9f);
    public static readonly Font Glyph = new Font("Segoe UI Symbol", 11f);
}

// A selectable option card (Member PC / Host PC).
class Card : Panel
{
    public bool Selected;
    readonly Label title, desc;
    public event EventHandler Picked;

    public Card(string titleText, string descText)
    {
        BackColor = Theme.Surface;
        Cursor = Cursors.Hand;
        DoubleBuffered = true;
        title = new Label { Text = titleText, Font = Theme.Bold, ForeColor = Theme.Text, AutoSize = false, Location = new Point(44, 14), Size = new Size(560, 24), BackColor = Color.Transparent };
        desc = new Label { Text = descText, Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = false, Location = new Point(44, 40), Size = new Size(600, 40), BackColor = Color.Transparent };
        Controls.Add(title);
        Controls.Add(desc);
        foreach (Control c in new Control[] { this, title, desc }) c.Click += (s, e) => { if (Picked != null) Picked(this, EventArgs.Empty); };
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var pen = new Pen(Selected ? Theme.Gold : Theme.Border, Selected ? 2f : 1f))
            g.DrawRectangle(pen, 1, 1, Width - 3, Height - 3);
        var r = new Rectangle(16, 17, 16, 16);
        using (var pen = new Pen(Selected ? Theme.Gold : Theme.Muted, 2f)) g.DrawEllipse(pen, r);
        if (Selected) using (var b = new SolidBrush(Theme.Gold)) g.FillEllipse(b, 20, 21, 8, 8);
    }
}

class SetupForm : Form
{
    public int ExitCode = 1;

    const string LatestScript = "https://raw.githubusercontent.com/jorsen/capital/main/scripts/setup.ps1";
    const string LocalSite = "http://localhost:3000";
    const string PublicSite = "https://nc-capital.pages.dev";
    const string PortalUrl = "https://discord.com/developers/applications";

    readonly string launcherDir, dir;
    readonly bool inCheckout;
    readonly bool hadDatabase, hadToken;

    Label subtitle;
    Panel body;
    Button backBtn, nextBtn, cancelBtn;
    int page;

    // Page 1.
    Card memberCard, hostCard;
    bool host;

    // Page 2.
    TextBox passBox, tokenBox;
    CheckBox awakeBox;
    Label settingsError;
    string passphrase = "", token = "";
    bool keepAwake = true;

    // Page 3.
    readonly string[] stepNames = {
        "Check this PC (installs Node.js and Git if missing)",
        "Get the Capital Records app from GitHub",
        "Install the app's components",
        "Save and check the settings",
        "Host features",
        "Start Capital Records",
    };
    Label[] glyphs, texts;
    Label stepNow, errorLabel, heading;
    ProgressBar bar;
    TextBox logBox;
    LinkLabel detailsLink;
    readonly StringBuilder log = new StringBuilder();
    int current = -1;
    bool running, failed;
    string failMessage = "";
    readonly List<string> failHelp = new List<string>();

    public SetupForm()
    {
        launcherDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        inCheckout = File.Exists(Path.Combine(launcherDir, "package.json")) && File.Exists(Path.Combine(launcherDir, @"scripts\setup.ps1"));
        dir = inCheckout ? launcherDir : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Capital Records");
        string env = ReadText(Path.Combine(dir, ".env.local"));
        hadDatabase = Regex.IsMatch(env, @"(?m)^DATABASE_URL=\S");
        hadToken = Regex.IsMatch(env, @"(?m)^DISCORD_BOT_TOKEN=\S");
        host = hadToken;

        SuspendLayout();
        AutoScaleDimensions = new SizeF(96f, 96f);
        AutoScaleMode = AutoScaleMode.Dpi;
        Text = "Capital Records setup";
        ClientSize = new Size(720, 580);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Theme.Bg;
        ForeColor = Theme.Text;
        Font = Theme.Body;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        var header = new Panel { Location = new Point(0, 0), Size = new Size(720, 92), BackColor = Theme.Surface };
        var logo = new PictureBox { Location = new Point(28, 22), Size = new Size(48, 48), SizeMode = PictureBoxSizeMode.Zoom, BackColor = Color.Transparent };
        try { logo.Image = new Icon(Icon, 48, 48).ToBitmap(); } catch { }
        header.Controls.Add(logo);
        header.Controls.Add(new Label { Text = "Capital Records", Font = Theme.Title, ForeColor = Theme.Gold, AutoSize = true, Location = new Point(88, 16), BackColor = Color.Transparent });
        subtitle = new Label { Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = false, Size = new Size(600, 20), Location = new Point(91, 56), BackColor = Color.Transparent };
        header.Controls.Add(subtitle);
        header.Controls.Add(new Panel { Location = new Point(0, 91), Size = new Size(720, 1), BackColor = Theme.Border });
        Controls.Add(header);

        body = new Panel { Location = new Point(0, 92), Size = new Size(720, 420), BackColor = Theme.Bg };
        Controls.Add(body);

        Controls.Add(new Panel { Location = new Point(0, 512), Size = new Size(720, 1), BackColor = Theme.Border });
        cancelBtn = MakeButton("Cancel", false, new Point(28, 530));
        backBtn = MakeButton("Back", false, new Point(452, 530));
        nextBtn = MakeButton("Next", true, new Point(580, 530));
        cancelBtn.Click += (s, e) => Close();
        backBtn.Click += (s, e) => OnBack();
        nextBtn.Click += (s, e) => OnNext();
        Controls.AddRange(new Control[] { cancelBtn, backBtn, nextBtn });
        AcceptButton = nextBtn;

        ResumeLayout(false);
        PerformLayout();
        ShowPage(0);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (running && MessageBox.Show(this, "Setup is still running. Stop it and close?", "Capital Records setup", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
            e.Cancel = true;
        base.OnFormClosing(e);
    }

    static string ReadText(string file)
    {
        try { return File.Exists(file) ? File.ReadAllText(file) : ""; } catch { return ""; }
    }

    static Button MakeButton(string text, bool primary, Point at)
    {
        var b = new Button
        {
            Text = text, Location = at, Size = new Size(112, 36), FlatStyle = FlatStyle.Flat, Cursor = Cursors.Hand,
            Font = Theme.Bold, BackColor = primary ? Theme.Green : Theme.Surface2, ForeColor = primary ? Theme.Bg : Theme.Text,
        };
        b.FlatAppearance.BorderColor = primary ? Theme.Green : Theme.Border;
        b.FlatAppearance.MouseOverBackColor = primary ? Theme.GreenDark : Theme.Border;
        return b;
    }

    Label AddLabel(string text, Font font, Color color, int x, int y, int w, int h)
    {
        var l = new Label { Text = text, Font = font, ForeColor = color, AutoSize = false, Location = new Point(x, y), Size = new Size(w, h), BackColor = Color.Transparent };
        body.Controls.Add(l);
        return l;
    }

    LinkLabel AddLink(string text, int x, int y, Action onClick)
    {
        var l = new LinkLabel { Text = text, Font = Theme.Small, AutoSize = true, Location = new Point(x, y), LinkColor = Theme.Gold, ActiveLinkColor = Theme.Text, VisitedLinkColor = Theme.Gold, BackColor = Color.Transparent };
        l.LinkClicked += (s, e) => onClick();
        body.Controls.Add(l);
        return l;
    }

    TextBox AddBox(int x, int y, int w, bool secret)
    {
        var t = new TextBox { Location = new Point(x, y), Width = w, Font = new Font("Segoe UI", 11f), BackColor = Theme.Surface2, ForeColor = Theme.Text, BorderStyle = BorderStyle.FixedSingle, UseSystemPasswordChar = secret };
        body.Controls.Add(t);
        return t;
    }

    Panel AddNote(string text, Color accent, int y, int h)
    {
        var p = new Panel { Location = new Point(28, y), Size = new Size(664, h), BackColor = Theme.Surface };
        p.Controls.Add(new Panel { Location = new Point(0, 0), Size = new Size(3, h), BackColor = accent });
        p.Controls.Add(new Label { Text = text, Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = false, Location = new Point(14, 8), Size = new Size(640, h - 14), BackColor = Color.Transparent });
        body.Controls.Add(p);
        return p;
    }

    static void Open(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    // ---------- Pages ----------

    void ShowPage(int n)
    {
        page = n;
        body.SuspendLayout();
        foreach (Control c in body.Controls) c.Dispose();
        body.Controls.Clear();
        backBtn.Visible = n == 1 || (n == 2 && failed);
        nextBtn.Visible = true;
        nextBtn.Enabled = true;
        cancelBtn.Visible = n < 3;
        if (n == 0) PageRole();
        else if (n == 1) PageSettings();
        else if (n == 2) PageInstall();
        else PageDone();
        body.ResumeLayout();
    }

    void PageRole()
    {
        subtitle.Text = "Setup  ·  step 1 of 3: this PC";
        nextBtn.Text = "Next";
        AddLabel("What will this PC do?", Theme.Heading, Theme.Text, 28, 22, 660, 28);
        AddLabel("Folder: " + dir, Theme.Small, Theme.Muted, 28, 52, 660, 20);

        memberCard = new Card("Member PC", "Runs the website on this PC (" + LocalSite + "). Pick this for every PC except the host.") { Location = new Point(28, 86), Size = new Size(664, 86) };
        hostCard = new Card("Host PC", "Also runs the Discord bot and the public address " + PublicSite + " that anyone can open.\nOnly one PC at a time.") { Location = new Point(28, 184), Size = new Size(664, 86) };
        memberCard.Picked += (s, e) => PickRole(false);
        hostCard.Picked += (s, e) => PickRole(true);
        body.Controls.Add(memberCard);
        body.Controls.Add(hostCard);
        PickRole(host);

        if (hadToken)
            AddNote("This PC is the host right now. Choosing Member PC stops the bot and the public address here -- do that when another PC takes over hosting.", Theme.Gold, 290, 52);
        else
            AddNote("Moving hosting to this PC? Run this setup on the old host first and choose Member PC there, or both bots will answer every Discord post twice.", Theme.Border, 290, 52);
    }

    void PickRole(bool isHost)
    {
        host = isHost;
        memberCard.Selected = !isHost;
        hostCard.Selected = isHost;
        memberCard.Invalidate();
        hostCard.Invalidate();
    }

    void PageSettings()
    {
        subtitle.Text = "Setup  ·  step 2 of 3: settings";
        nextBtn.Text = "Install";
        passBox = null; tokenBox = null; awakeBox = null;
        int y = 22;
        AddLabel("Settings", Theme.Heading, Theme.Text, 28, y, 660, 28);
        y += 40;

        AddLabel("Database", Theme.Bold, Theme.Text, 28, y, 300, 24);
        y += 28;
        if (hadDatabase)
        {
            AddLabel("✓  Already set on this PC.", Theme.Body, Theme.Green, 28, y, 400, 24);
            y += 40;
        }
        else
        {
            AddLabel("Passphrase for the shared settings (ask the admin):", Theme.Small, Theme.Text2, 28, y, 660, 20);
            passBox = AddBox(28, y + 22, 420, false);
            passBox.Text = passphrase;
            y += 70;
        }

        if (host)
        {
            AddLabel("Discord bot token", Theme.Bold, Theme.Text, 28, y, 300, 24);
            y += 28;
            AddLabel(hadToken ? "Already set on this PC -- leave empty to keep it, or paste a new one:" : "Developer Portal -> capital-records -> Bot -> Reset Token, then copy:", Theme.Small, Theme.Text2, 28, y, 660, 20);
            tokenBox = AddBox(28, y + 22, 520, true);
            tokenBox.Text = token;
            var show = new CheckBox { Text = "Show", Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = true, Location = new Point(560, y + 26), BackColor = Color.Transparent };
            show.CheckedChanged += (s, e) => tokenBox.UseSystemPasswordChar = !show.Checked;
            body.Controls.Add(show);
            AddLink("Open the Developer Portal", 28, y + 56, () => Open(PortalUrl));
            y += 84;
            awakeBox = new CheckBox { Text = "Keep this PC awake while plugged in, so the site and bot stay up", Font = Theme.Small, ForeColor = Theme.Text, AutoSize = true, Location = new Point(28, y), Checked = keepAwake, BackColor = Color.Transparent };
            body.Controls.Add(awakeBox);
            y += 32;
            AddNote("The public address " + PublicSite + " starts by itself with the bot -- nothing to sign in to.", Theme.Green, y, 46);
            y += 56;
        }
        else if (hadToken)
        {
            AddNote("Member PC: the bot token is removed from this PC, so the bot and the public address stop here.", Theme.Gold, y, 46);
            y += 56;
        }

        settingsError = AddLabel("", Theme.Small, Theme.Red, 28, Math.Min(y, 380), 664, 36);
        var first = (Control)passBox ?? tokenBox;
        if (first != null) BeginInvoke(new Action(() => first.Focus()));
    }

    void PageInstall()
    {
        subtitle.Text = "Setup  ·  step 3 of 3: installing";
        nextBtn.Text = "Retry";
        nextBtn.Visible = failed;
        heading = AddLabel(failed ? "Setup stopped" : "Installing Capital Records...", Theme.Heading, Theme.Text, 28, 22, 660, 28);

        int y = 62;
        glyphs = new Label[stepNames.Length];
        texts = new Label[stepNames.Length];
        for (int i = 0; i < stepNames.Length; i++)
        {
            glyphs[i] = AddLabel("○", Theme.Glyph, Theme.Muted, 28, y - 2, 26, 24);
            texts[i] = AddLabel(stepNames[i], Theme.Body, Theme.Text, 56, y, 600, 22);
            y += 27;
        }
        y += 6;
        bar = new ProgressBar { Location = new Point(28, y), Size = new Size(664, 8), Style = ProgressBarStyle.Marquee, MarqueeAnimationSpeed = 25 };
        body.Controls.Add(bar);
        stepNow = AddLabel("", Theme.Small, Theme.Text2, 28, y + 14, 664, 20);
        errorLabel = AddLabel("", Theme.Small, Theme.Red, 28, y + 14, 664, 60);
        errorLabel.Visible = false;
        detailsLink = AddLink("Show details", 28, y + 78, () => ToggleDetails());
        logBox = new TextBox
        {
            Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, WordWrap = true, Font = Theme.Mono,
            BackColor = Theme.Surface, ForeColor = Theme.Text2, BorderStyle = BorderStyle.None,
            Location = new Point(28, 50), Size = new Size(664, 356), Visible = false, Text = log.ToString(),
        };
        body.Controls.Add(logBox);
        RenderSteps();
    }

    void ToggleDetails()
    {
        if (logBox.Visible)
        {
            logBox.Visible = false;
            detailsLink.Location = new Point(28, bar.Bottom + 70);
            detailsLink.Text = "Show details";
            return;
        }
        logBox.Visible = true;
        logBox.BringToFront();
        detailsLink.Location = new Point(28, 24);
        detailsLink.Text = "Hide details";
        detailsLink.BringToFront();
        logBox.SelectionStart = logBox.TextLength;
        logBox.ScrollToCaret();
    }

    void RenderSteps()
    {
        if (glyphs == null) return;
        for (int i = 0; i < stepNames.Length; i++)
        {
            bool done = i < current || (!running && !failed && current >= stepNames.Length - 1 && i <= current);
            bool now = i == current && (running || failed);
            glyphs[i].Text = done ? "✓" : now ? (failed ? "✗" : "➜") : "○";
            glyphs[i].ForeColor = done ? Theme.Green : now ? (failed ? Theme.Red : Theme.Gold) : Theme.Muted;
            texts[i].ForeColor = done ? Theme.Text2 : now ? Theme.Text : Theme.Muted;
            texts[i].Font = now ? Theme.Bold : Theme.Body;
        }
        if (bar != null) bar.Visible = running;
        if (failed)
        {
            heading.Text = "Setup stopped";
            stepNow.Visible = false;
            errorLabel.Visible = true;
            errorLabel.Text = failMessage + (failHelp.Count > 0 ? "\n" + string.Join("\n", failHelp) : "");
            nextBtn.Visible = true;
            backBtn.Visible = true;
        }
    }

    void PageDone()
    {
        subtitle.Text = "Setup complete";
        nextBtn.Text = "Finish";
        backBtn.Visible = false;
        AddLabel("✓", new Font("Segoe UI Symbol", 30f), Theme.Green, 28, 18, 60, 56);
        AddLabel("Capital Records is installed and running", Theme.Heading, Theme.Text, 84, 30, 600, 28);
        AddLabel("It runs in the background, starts with Windows and updates itself.", Theme.Small, Theme.Text2, 86, 60, 600, 20);

        int y = 108;
        AddLabel("On this PC", Theme.Bold, Theme.Text, 28, y, 180, 24);
        AddLink(LocalSite, 220, y + 3, () => Open(LocalSite));
        y += 34;
        if (host)
        {
            AddLabel("Public address", Theme.Bold, Theme.Text, 28, y, 180, 24);
            AddLink(PublicSite, 220, y + 3, () => Open(PublicSite));
            AddLabel("Works from any phone or network while this PC is on (give it a minute to connect).", Theme.Small, Theme.Text2, 220, y + 24, 470, 36);
            y += 70;
            AddLabel("Discord bot", Theme.Bold, Theme.Text, 28, y, 180, 24);
            AddLabel("Running on this PC.", Theme.Body, Theme.Text2, 220, y, 470, 24);
            y += 34;
        }
        AddLabel("Shortcut", Theme.Bold, Theme.Text, 28, y, 180, 24);
        AddLabel("\"Capital Records\" on the desktop opens it.", Theme.Body, Theme.Text2, 220, y, 470, 24);
        y += 34;
        AddLabel("Folder", Theme.Bold, Theme.Text, 28, y, 180, 24);
        AddLink(dir, 220, y + 3, () => Open(dir));
        y += 50;
        var openBtn = MakeButton("Open website", false, new Point(28, y));
        openBtn.Width = 150;
        openBtn.Click += (s, e) => Open(host ? PublicSite : LocalSite);
        body.Controls.Add(openBtn);
        AddLabel("To stop it: stop-all.bat in the folder.  To remove it: uninstall.bat.", Theme.Small, Theme.Muted, 28, 380, 664, 20);
    }

    // ---------- Navigation ----------

    void OnBack()
    {
        if (page == 1) { SaveSettingsFields(); ShowPage(0); }
        else if (page == 2 && failed && !running) { failed = false; ShowPage(1); }
    }

    void SaveSettingsFields()
    {
        if (passBox != null) passphrase = passBox.Text.Trim();
        if (tokenBox != null) token = tokenBox.Text.Trim();
        if (awakeBox != null) keepAwake = awakeBox.Checked;
    }

    void OnNext()
    {
        if (page == 0) { ShowPage(1); return; }
        if (page == 1)
        {
            SaveSettingsFields();
            if (!hadDatabase && passphrase.Length == 0) { settingsError.Text = "Enter the passphrase (ask the admin)."; return; }
            if (host && token.Length == 0 && !hadToken) { settingsError.Text = "Paste the bot token -- the host needs it."; return; }
            if (host && token.Length > 0)
            {
                settingsError.ForeColor = Theme.Text2;
                settingsError.Text = "Checking the bot token with Discord...";
                nextBtn.Enabled = false;
                Refresh();
                string who = CheckBotToken(token);
                nextBtn.Enabled = true;
                settingsError.ForeColor = Theme.Red;
                if (who == null) { settingsError.Text = "Discord didn't accept that bot token. Reset it in the Developer Portal and paste the new one."; return; }
            }
            StartInstall();
            return;
        }
        if (page == 2 && failed) { StartInstall(); return; }
        if (page == 3) { ExitCode = 0; Close(); }
    }

    // The bot's name if Discord accepts the token, else null.
    static string CheckBotToken(string t)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("https://discord.com/api/v10/users/@me");
            req.Headers["Authorization"] = "Bot " + t;
            req.UserAgent = "CapitalRecordsSetup";
            req.Timeout = 20000;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var r = new StreamReader(res.GetResponseStream()))
            {
                var m = Regex.Match(r.ReadToEnd(), "\"username\"\\s*:\\s*\"([^\"]*)\"");
                return m.Success ? m.Groups[1].Value : "the bot";
            }
        }
        catch { return null; }
    }

    // ---------- Installing ----------

    void StartInstall()
    {
        failed = false;
        failMessage = "";
        failHelp.Clear();
        current = 0;
        running = true;
        ShowPage(2);
        nextBtn.Visible = false;
        backBtn.Visible = false;
        cancelBtn.Visible = false;
        new Thread(RunSetup) { IsBackground = true }.Start();
    }

    string GetSetupScript()
    {
        // For testing the window with a stand-in script.
        string forced = Environment.GetEnvironmentVariable("CAPITAL_SETUP_SCRIPT");
        if (!string.IsNullOrEmpty(forced) && File.Exists(forced)) return forced;
        // Always the latest script from GitHub first, even inside a copy of
        // the app: an old ZIP or clone would otherwise keep running the setup
        // bugs it was downloaded with. Offline: the copy's own script, else
        // the one built into this .exe.
        string local = Path.Combine(launcherDir, @"scripts\setup.ps1");
        string temp = Path.Combine(Path.GetTempPath(), "capital-records-setup.ps1");
        try
        {
            using (var web = new WebClient())
            {
                web.Headers.Add("User-Agent", "CapitalRecordsSetup");
                web.DownloadFile(LatestScript + "?t=" + DateTime.UtcNow.Ticks, temp);
            }
            return temp;
        }
        catch
        {
            if (inCheckout) return local;
            using (var res = Assembly.GetExecutingAssembly().GetManifestResourceStream("setup.ps1"))
            using (var file = File.Create(temp)) res.CopyTo(file);
            return temp;
        }
    }

    void RunSetup()
    {
        int code = 1;
        try
        {
            Status("Getting ready...");
            string script = GetSetupScript();
            var psi = new ProcessStartInfo("powershell.exe",
                "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\" -LauncherDir \"" + launcherDir + "\" -AppDir \"" + dir + "\" -Unattended")
            {
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
            };
            psi.EnvironmentVariables["SETUP_ROLE"] = host ? "host" : "member";
            psi.EnvironmentVariables["SETUP_KEEP_AWAKE"] = keepAwake ? "y" : "n";
            if (passphrase.Length > 0) psi.EnvironmentVariables["ENV_PASSPHRASE"] = passphrase;
            if (host && token.Length > 0) psi.EnvironmentVariables["SETUP_BOT_TOKEN"] = token;
            using (var p = new Process { StartInfo = psi })
            {
                p.OutputDataReceived += (s, e) => { if (e.Data != null) OnLine(e.Data); };
                p.ErrorDataReceived += (s, e) => { if (e.Data != null) OnLine(e.Data); };
                p.Start();
                p.BeginOutputReadLine();
                p.BeginErrorReadLine();
                p.WaitForExit();
                code = p.ExitCode;
            }
        }
        catch (Exception ex)
        {
            OnLine("    [FAIL] " + ex.Message);
        }
        int final = code;
        BeginInvoke(new Action(() => Finished(final)));
    }

    static readonly Regex StepLine = new Regex(@"STEP (\d+) of \d+");
    static readonly Regex TagLine = new Regex(@"^\s*\[\s*(OK|!!|FAIL)\s*\]\s*(.*)$");

    // One line of setup.ps1's output -> the step list.
    void OnLine(string line)
    {
        BeginInvoke(new Action(() =>
        {
            log.AppendLine(line);
            if (logBox != null && !logBox.IsDisposed) logBox.AppendText(line + Environment.NewLine);
            var step = StepLine.Match(line);
            var tag = TagLine.Match(line);
            if (step.Success)
            {
                current = Math.Min(int.Parse(step.Groups[1].Value) - 1, stepNames.Length - 1);
                Status("");
            }
            else if (tag.Success)
            {
                string kind = tag.Groups[1].Value, text = tag.Groups[2].Value.Trim();
                if (kind == "FAIL") { failed = true; failMessage = text; }
                else Status(text);
            }
            else if (failed)
            {
                string t = line.Trim();
                if (t.Length > 0 && !t.StartsWith("A full log") && !t.StartsWith("Fix the problem")) failHelp.Add(t);
            }
            else if (line.StartsWith("           ") && line.Trim().Length > 0 && !line.StartsWith("            "))
            {
                Status(line.Trim()); // an Info line
            }
            RenderSteps();
        }));
    }

    void Status(string text)
    {
        if (InvokeRequired) { BeginInvoke(new Action(() => Status(text))); return; }
        if (stepNow != null && !stepNow.IsDisposed) stepNow.Text = text.Length > 110 ? text.Substring(0, 107) + "..." : text;
    }

    void Finished(int code)
    {
        running = false;
        if (code == 0 && !failed)
        {
            current = stepNames.Length - 1;
            ExitCode = 0;
            ShowPage(3);
            return;
        }
        failed = true;
        if (failMessage.Length == 0) failMessage = "Setup stopped unexpectedly (exit code " + code + "). Show details for the full log.";
        if (page == 2) RenderSteps();
        cancelBtn.Visible = true;
        cancelBtn.Text = "Close";
    }
}
