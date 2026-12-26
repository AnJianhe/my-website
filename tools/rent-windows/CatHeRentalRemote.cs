using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("CatHe Rental Remote")]
[assembly: System.Reflection.AssemblyVersion("0.1.0.0")]

internal static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--self-test") return SmokeTest();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        Application.Run(new RentalForm());
        return 0;
    }

    internal static string BuildEngineArgs(string id, string password)
    {
        if (String.IsNullOrEmpty(id) || String.IsNullOrEmpty(password) ||
            !Regex.IsMatch(id, @"\A[A-Za-z0-9_][A-Za-z0-9._-]{0,63}\z") ||
            !Regex.IsMatch(password, @"\A[A-Za-z0-9]{8,64}\z"))
            throw new InvalidOperationException("远程连接参数无效。");
        return "--connect " + id + " --password " + password;
    }

    static int SmokeTest()
    {
        if (!Environment.Is64BitProcess || BuildEngineArgs("123456789", "TestOnly001") != "--connect 123456789 --password TestOnly001") return 1;
        foreach (var value in new[] { "abc \" --config", "--password", "abc\n", "a@other.invalid" })
        {
            try { BuildEngineArgs(value, "TestOnly001"); return 2; }
            catch (InvalidOperationException) { }
        }
        try { BuildEngineArgs("123456789", "p\"ayload"); return 3; }
        catch (InvalidOperationException) { }
        return 0;
    }
}

internal sealed class RentalForm : Form
{
    static readonly Uri Api = new Uri("https://mycathe.cn/rent/api/account/");
    static readonly HttpClient Http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }) { Timeout = TimeSpan.FromSeconds(15), MaxResponseContentBufferSize = 32768 };
    readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 32768, RecursionLimit = 12 };
    readonly TextBox email = new TextBox { MaxLength = 120 };
    readonly TextBox password = new TextBox { MaxLength = 128, UseSystemPasswordChar = true };
    readonly TextBox order = new TextBox { MaxLength = 16, CharacterCasing = CharacterCasing.Lower };
    readonly Button connect = new Button { Text = "登录并连接", AutoSize = true };
    readonly Label status = new Label { AutoSize = true, MaximumSize = new Size(430, 0), AccessibleName = "连接状态" };
    readonly LinkLabel help = new LinkLabel { Text = "忘记密码 / 查看订单", AutoSize = true };

    internal RentalForm()
    {
        AutoScaleMode = AutoScaleMode.Font;
        Font = new Font("Microsoft YaHei UI", 10f);
        Text = "CatHe 租赁远程";
        ClientSize = new Size(500, 335);
        MinimumSize = new Size(470, 360);
        StartPosition = FormStartPosition.CenterScreen;
        var panel = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(24), AutoScroll = true, ColumnCount = 1 };
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        AddField(panel, "租赁邮箱", email);
        AddField(panel, "租赁密码", password);
        AddField(panel, "租赁订单号", order);
        panel.Controls.Add(connect);
        panel.Controls.Add(help);
        panel.Controls.Add(status);
        Controls.Add(panel);
        AcceptButton = connect;
        connect.Click += Connect;
        help.LinkClicked += delegate { try { Process.Start("https://mycathe.cn/rent/my/"); } catch { status.Text = "请在浏览器打开 mycathe.cn/rent/my/。"; } };
    }

    static void AddField(TableLayoutPanel panel, string title, TextBox box)
    {
        panel.Controls.Add(new Label { Text = title, AutoSize = true });
        box.AccessibleName = title;
        box.Dock = DockStyle.Top;
        box.Margin = new Padding(3, 3, 3, 10);
        panel.Controls.Add(box);
    }

    static string EnginePath()
    {
        // Only accept installed software from Program Files, not an arbitrary executable on PATH.
        foreach (var folder in new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 })
        {
            var candidate = Path.Combine(Environment.GetFolderPath(folder), "RustDesk", "rustdesk.exe");
            if (Path.IsPathRooted(candidate) && File.Exists(candidate)) return candidate;
        }
        return null;
    }

    async void Connect(object sender, EventArgs args)
    {
        var login = email.Text.Trim();
        var no = order.Text.Trim();
        if (!login.Contains("@") || password.Text.Length == 0 || !Regex.IsMatch(no, @"\A[a-f0-9]{16}\z"))
        {
            status.Text = "请输入租赁邮箱、密码和 16 位订单号。";
            return;
        }
        var engine = EnginePath();
        if (engine == null)
        {
            status.Text = "未找到 RustDesk。请先安装官方 Windows x64 版，再回来连接。";
            return;
        }
        connect.Enabled = email.Enabled = password.Enabled = order.Enabled = false;
        status.Text = "正在登录…";
        string session = null;
        try
        {
            var signedIn = await Post("login", new { email = login, password = password.Text }, null);
            password.Clear();
            session = TextValue(signedIn, "token");
            if (!Regex.IsMatch(session, @"\A[a-f0-9]{64}\z")) throw new InvalidOperationException("未收到有效登录会话。");
            status.Text = "正在查找机器…";
            var target = await Post("connect", new { no = no }, session);
            object raw;
            var remote = target.TryGetValue("remote", out raw) ? raw as Dictionary<string, object> : null;
            if (remote == null || TextValue(remote, "provider") != "rustdesk") throw new InvalidOperationException("此订单未开通 RustDesk 连接。");
            var start = new ProcessStartInfo(engine, Program.BuildEngineArgs(TextValue(remote, "id"), TextValue(remote, "password"))) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(engine) };
            using (var started = Process.Start(start)) { if (started == null) throw new InvalidOperationException("未能打开 RustDesk。"); }
            status.Text = "已启动 RustDesk，连接结果请看远程窗口。";
        }
        catch (InvalidOperationException ex) { status.Text = ex.Message; }
        catch (TaskCanceledException) { status.Text = "请求超时，请重试。"; }
        catch (Exception) { status.Text = "连接请求失败。请检查网络或 RustDesk 安装后重试。"; }
        finally
        {
            if (session != null && Regex.IsMatch(session, @"\A[a-f0-9]{64}\z")) { try { await Post("logout", new { }, session); } catch { } }
            if (!IsDisposed) connect.Enabled = email.Enabled = password.Enabled = order.Enabled = true;
        }
    }

    static string TextValue(Dictionary<string, object> data, string key)
    {
        object value;
        return data.TryGetValue(key, out value) ? (value as string ?? "") : "";
    }

    async Task<Dictionary<string, object>> Post(string path, object payload, string token)
    {
        using (var req = new HttpRequestMessage(HttpMethod.Post, new Uri(Api, path)))
        {
            req.Content = new StringContent(json.Serialize(payload), Encoding.UTF8, "application/json");
            if (token != null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using (var response = await Http.SendAsync(req))
            {
                if (response.Content.Headers.ContentType == null || response.Content.Headers.ContentType.MediaType != "application/json") throw new InvalidOperationException("租赁服务暂不可用，请稍后重试。");
                var data = json.Deserialize<Dictionary<string, object>>(await response.Content.ReadAsStringAsync());
                object ok;
                if (data == null || !response.IsSuccessStatusCode || !data.TryGetValue("ok", out ok) || !(ok is bool) || !(bool)ok)
                {
                    var message = data == null ? "" : TextValue(data, "error");
                    throw new InvalidOperationException(message.Length > 0 && message.Length <= 180 ? message : "租赁服务暂不可用，请稍后重试。");
                }
                return data;
            }
        }
    }
}
