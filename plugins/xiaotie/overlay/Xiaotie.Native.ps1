#requires -Version 5.1
<#
  小贴（Xiaotie）悬浮贴 · 原生层
  ------------------------------------------------------------
  - 内嵌 C# 源码（Add-Type 运行时编译，零第三方依赖）
  - Win32 互操作：SetWindowLong/SetWindowPos/ShowWindow/RegisterHotKey/EnumWindows
  - OverlayForm：无边框、置顶、不抢焦点（WS_EX_NOACTIVATE + ShowWithoutActivation）、
    自绘圆角深色玻璃底、状态圆点呼吸、审批卡片与按钮、Ctrl+滚轮/热键事件
  由 Xiaotie.ps1 /. (Join-Path $PSScriptRoot 'Xiaotie.Native.ps1') 加载。
#>

Set-StrictMode -Off

$script:XiaotieNativeSource = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace XiaotieNative
{
    public static class Native
    {
        public const int GWL_EXSTYLE = -20;
        public const int WS_EX_TRANSPARENT = 0x00000020;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_LAYERED = 0x00080000;
        public const int WS_EX_NOACTIVATE = 0x08000000;
        public const int WM_HOTKEY = 0x0312;
        public const int WM_MOUSEACTIVATE = 0x0021;
        public const int MA_NOACTIVATE = 3;
        public const int SW_HIDE = 0;
        public const int SW_SHOWNOACTIVATE = 4;
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;
        public const uint MOD_ALT = 0x0001;
        public const uint MOD_CONTROL = 0x0002;
        public const uint MOD_NOREPEAT = 0x4000;
        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", EntryPoint = "GetWindowLongW", SetLastError = true)]
        private static extern int GetWindowLongRaw(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", EntryPoint = "SetWindowLongW", SetLastError = true)]
        private static extern int SetWindowLongRaw(IntPtr hWnd, int nIndex, int dwNewLong);

        [DllImport("user32.dll")]
        public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll")]
        public static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        [DllImport("user32.dll")]
        public static extern bool DestroyIcon(IntPtr hIcon);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumProc proc, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLengthW(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        public static int GetExStyle(IntPtr hWnd) { return GetWindowLongRaw(hWnd, GWL_EXSTYLE); }
        public static void SetExStyle(IntPtr hWnd, int value) { SetWindowLongRaw(hWnd, GWL_EXSTYLE, value); }

        public static bool HasVisibleWindow(string titlePart)
        {
            bool found = false;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                int len = GetWindowTextLengthW(hWnd);
                if (len <= 0) return true;
                StringBuilder sb = new StringBuilder(len + 8);
                GetWindowTextW(hWnd, sb, sb.Capacity);
                if (sb.ToString().IndexOf(titlePart, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    found = true;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static IntPtr FindWindowExact(string title)
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!IsWindowVisible(hWnd)) return true;
                int len = GetWindowTextLengthW(hWnd);
                if (len <= 0) return true;
                StringBuilder sb = new StringBuilder(len + 8);
                GetWindowTextW(hWnd, sb, sb.Capacity);
                if (string.Equals(sb.ToString(), title, StringComparison.Ordinal))
                {
                    found = hWnd;
                    return false;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        public static string[] VisibleWindowTitles()
        {
            List<string> list = new List<string>();
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (IsWindowVisible(hWnd))
                {
                    int len = GetWindowTextLengthW(hWnd);
                    if (len > 0)
                    {
                        StringBuilder sb = new StringBuilder(len + 8);
                        GetWindowTextW(hWnd, sb, sb.Capacity);
                        list.Add(sb.ToString());
                    }
                }
                return true;
            }, IntPtr.Zero);
            return list.ToArray();
        }

        public static bool IsTopMostWindow(IntPtr hWnd)
        {
            int ex = GetExStyle(hWnd);
            return (ex & 0x00000008) != 0; // WS_EX_TOPMOST
        }
    }

    public class OverlayForm : Form
    {
        public event EventHandler ActionRequested;

        public string LastAction = "";

        // ---- 状态（由 PowerShell 侧写入） ----
        public string StateKind = "offline";      // offline | idle | working | approval | processing
        public string TitleText = "DSH 未运行";
        public string ActivityText = "";
        public string MetaText = "";
        public string SessionTitle = "";
        public string StateLabel = "DSH 未运行";
        public string DurationText = "";
        public string[] TaskTitles = new string[0];
        public string[] TaskMetas = new string[0];
        public bool[] TaskRunning = new bool[0];
        public int RunningCount = 0;
        private string toastText = "";
        private DateTime toastUntil = DateTime.MinValue;
        public bool HasApproval = false;
        public string ApprovalTool = "";
        public string ApprovalReason = "";
        public string ApprovalMeta = "";
        public bool ApprovalBusy = false;
        public bool HasQuestion = false;
        public string QuestionId = "";
        public string QuestionText = "";
        public string QuestionHeader = "";
        public string[] QuestionOptions = new string[0];
        public bool QuestionCanAnswer = false;
        public int QuestionCount = 0;
        public bool ClickThrough = false;
        public bool Expanded = false;

        public const int BaseWidth = 340;       // 展开（详情 / 审批）宽度
        public const int CollapsedWidth = 210;  // 收起时的胶囊宽度
        public const int CollapsedHeight = 62;  // 收起时高度
        public const int ExpandedHeight = 248;

        private float S = 1f;
        private Timer anim;
        private DateTime t0 = DateTime.UtcNow;
        private string hover = "";
        private string pressed = "";
        private string dragMode = "";
        private Point dragCursorStart;
        private Point dragFormStart;
        private float opacity = 0.88f;
        private Font fTitle;
        private Font fActivity;
        private Font fMeta;
        private Font fLabel;
        private Font fValue;
        private Font fReason;
        private Font fButton;
        private Font fSmall;
        private readonly bool[] hotkeys = new bool[8];

        public OverlayForm()
        {
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.UserPaint | ControlStyles.ResizeRedraw, true);
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Text = "小贴";
            BackColor = Color.FromArgb(18, 20, 26);
            DoubleBuffered = true;
            try
            {
                using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) { S = Math.Max(1f, g.DpiX / 96f); }
            }
            catch { S = 1f; }
            RebuildFonts();
            Size = new Size(W, HCollapsed);
            ApplyOpacityNow(opacity);
            anim = new Timer();
            anim.Interval = 40;
            anim.Tick += delegate { OnAnimTick(); };
            anim.Start();
        }

        public float DipScale { get { return S; } }
        public int WindowWidth { get { return W; } }
        public int WindowHeight { get { return Expanded ? HExpanded : HCollapsed; } }
        public double CurrentOpacity { get { return opacity; } }

        private int W { get { return (int)Math.Round((Expanded ? BaseWidth : CollapsedWidth) * S); } }
        private int HCollapsed { get { return (int)Math.Round(CollapsedHeight * S); } }
        private int HExpanded { get { return (int)Math.Round(ExpandedHeight * S); } }

        private void RebuildFonts()
        {
            string family = "Microsoft YaHei UI";
            try { using (FontFamily ff = new FontFamily(family)) { } }
            catch
            {
                try { using (FontFamily ff = new FontFamily("Microsoft YaHei")) { } family = "Microsoft YaHei"; }
                catch { family = SystemFonts.MessageBoxFont.FontFamily.Name; }
            }
            fTitle = new Font(family, 11.5f, FontStyle.Bold, GraphicsUnit.Point);
            fActivity = new Font(family, 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            fMeta = new Font(family, 8.25f, FontStyle.Regular, GraphicsUnit.Point);
            fLabel = new Font(family, 8.25f, FontStyle.Regular, GraphicsUnit.Point);
            fValue = new Font(family, 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            fReason = new Font(family, 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            fButton = new Font(family, 9.75f, FontStyle.Bold, GraphicsUnit.Point);
            fSmall = new Font(family, 8.25f, FontStyle.Regular, GraphicsUnit.Point);
        }

        // ---------- 尺寸 / 透明 / 穿透 / 置顶 ----------

        public void SetExpanded(bool value)
        {
            if (Expanded == value) { ApplySize(); return; }
            Expanded = value;
            ApplySize();
            Invalidate();
        }

        private void ApplySize()
        {
            int w = W;
            int h = Expanded ? HExpanded : HCollapsed;
            // 展开/收起时保持右边缘不动，避免卡片贴右边缘时越界
            if (Width > 0 && w != Width) Location = new Point(Location.X - (w - Width), Location.Y);
            if (Size.Width != w || Size.Height != h) { Size = new Size(w, h); }
            UpdateRegionPath();
        }

        private void UpdateRegionPath()
        {
            if (Width <= 0 || Height <= 0) return;
            using (GraphicsPath path = RoundRect(new RectangleF(0, 0, Width, Height), 14f * S))
            {
                Region old = Region;
                Region = new Region(path);
                if (old != null) old.Dispose();
            }
        }

        /** 弹一条「任务完成」提示：卡片临时切成绿色完成态，seconds 秒后自动恢复。 */
        public void ShowToast(string text, int seconds)
        {
            toastText = text == null ? "" : text;
            toastUntil = DateTime.UtcNow.AddSeconds(Math.Max(1, seconds));
            if (!Visible) ShowNoActivate();
            SetTopMostNow();
            Invalidate();
        }

        private bool ToastActive
        {
            get { return toastText.Length > 0 && DateTime.UtcNow < toastUntil; }
        }

        public void ApplyOpacity(double value)
        {
            if (value < 0.35) value = 0.35;
            if (value > 1.0) value = 1.0;
            opacity = (float)value;
            ApplyOpacityNow(opacity);
        }

        private void ApplyOpacityNow(float value)
        {
            try { Opacity = value; } catch { }
        }

        public void ApplyClickThrough(bool value)
        {
            ClickThrough = value;
            ApplyExStyleNow();
        }

        public void ApplyExStyleNow()
        {
            if (!IsHandleCreated) return;
            int ex = Native.GetExStyle(Handle);
            ex |= Native.WS_EX_LAYERED;
            if (ClickThrough) ex |= Native.WS_EX_TRANSPARENT;
            else ex &= ~Native.WS_EX_TRANSPARENT;
            Native.SetExStyle(Handle, ex);
        }

        public int ExStyleNow { get { return IsHandleCreated ? Native.GetExStyle(Handle) : 0; } }

        public void SetTopMostNow()
        {
            if (!IsHandleCreated) return;
            Native.SetWindowPos(Handle, Native.HWND_TOPMOST, 0, 0, 0, 0,
                Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
        }

        public void ShowNoActivate()
        {
            // 必须让 WinForms 的 Visible 为 true，绘制与动画定时器才会工作；
            // 窗体带 WS_EX_NOACTIVATE + ShowWithoutActivation，显示时不会激活、不抢焦点。
            if (!Visible) Visible = true;
            if (!IsHandleCreated) return;
            Native.ShowWindow(Handle, Native.SW_SHOWNOACTIVATE);
            SetTopMostNow();
            ApplyExStyleNow();
            Invalidate();
        }

        public void HideNoActivate()
        {
            if (Visible) Visible = false;
        }

        public bool IsHotkeyRegistered(int id)
        {
            return id >= 0 && id < hotkeys.Length && hotkeys[id];
        }

        // ---------- 生命周期 ----------

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= Native.WS_EX_NOACTIVATE;
                cp.ExStyle |= Native.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            UpdateRegionPath();
            ApplyExStyleNow();
            RegisterHotkeys();
        }

        protected override void OnHandleDestroyed(EventArgs e)
        {
            for (int i = 1; i < hotkeys.Length; i++)
            {
                try { Native.UnregisterHotKey(Handle, i); } catch { }
                hotkeys[i] = false;
            }
            if (anim != null) { try { anim.Stop(); anim.Dispose(); } catch { } anim = null; }
            base.OnHandleDestroyed(e);
        }

        private void RegisterHotkeys()
        {
            if (!IsHandleCreated) return;
            hotkeys[1] = Native.RegisterHotKey(Handle, 1, Native.MOD_CONTROL | Native.MOD_ALT | Native.MOD_NOREPEAT, 0x4C); // Ctrl+Alt+L
            hotkeys[2] = Native.RegisterHotKey(Handle, 2, Native.MOD_ALT | Native.MOD_NOREPEAT, 0x41);                   // Alt+A
            hotkeys[3] = Native.RegisterHotKey(Handle, 3, Native.MOD_ALT | Native.MOD_NOREPEAT, 0x44);                   // Alt+D
            hotkeys[4] = Native.RegisterHotKey(Handle, 4, Native.MOD_CONTROL | Native.MOD_ALT | Native.MOD_NOREPEAT, 0x26); // Ctrl+Alt+↑
            hotkeys[5] = Native.RegisterHotKey(Handle, 5, Native.MOD_CONTROL | Native.MOD_ALT | Native.MOD_NOREPEAT, 0x28); // Ctrl+Alt+↓
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == Native.WM_MOUSEACTIVATE)
            {
                m.Result = (IntPtr)Native.MA_NOACTIVATE;
                return;
            }
            if (m.Msg == Native.WM_HOTKEY)
            {
                int id = m.WParam.ToInt32();
                string action = null;
                if (id == 1) action = "toggle-passthrough";
                else if (id == 2) action = "allow";
                else if (id == 3) action = "deny";
                else if (id == 4) action = "opacity-up";
                else if (id == 5) action = "opacity-down";
                if (action != null) { RaiseAction(action); return; }
            }
            base.WndProc(ref m);
        }

        private void RaiseAction(string action)
        {
            LastAction = action;
            EventHandler handler = ActionRequested;
            if (handler != null) handler(this, EventArgs.Empty);
        }

        private void OnAnimTick()
        {
            if (!IsHandleCreated || !Visible) return;
            if (toastText.Length > 0)
            {
                if (!ToastActive) toastText = "";
                Invalidate();
                return;
            }
            string kind = StateKind;
            if (kind == "working" || kind == "approval" || kind == "processing" || hover.Length > 0) Invalidate();
        }

        // ---------- 鼠标 ----------

        private RectangleF R(float x, float y, float w, float h)
        {
            return new RectangleF(x * S, y * S, w * S, h * S);
        }

        private RectangleF CollapseRect() { return Expanded ? R(276f, 9f, 22f, 22f) : R(166f, 5f, 18f, 18f); }
        private RectangleF MenuRect() { return Expanded ? R(302f, 9f, 22f, 22f) : R(186f, 5f, 18f, 18f); }
        private RectangleF AllowRect() { return R(18f, 196f, 146f, 38f); }
        private RectangleF DenyRect() { return R(176f, 196f, 146f, 38f); }
        private RectangleF OpenDshRect() { return Expanded ? R(238f, 62f, 86f, 26f) : R(40f, 30f, 100f, 20f); }
        private RectangleF QOptionRect(int index) { return R(18f, 88f + index * 36f, 304f, 30f); }
        private RectangleF QReleaseRect() { return R(18f, 198f, 304f, 32f); }

        private string HitTest(Point p)
        {
            if (HasQuestion)
            {
                if (QuestionCanAnswer && QuestionOptions != null)
                {
                    int count = Math.Min(QuestionOptions.Length, 3);
                    for (int i = 0; i < count; i++)
                    {
                        if (QOptionRect(i).Contains(p)) return "qopt:" + i;
                    }
                }
                if (QReleaseRect().Contains(p)) return "q-release";
            }
            if (HasApproval && !ApprovalBusy)
            {
                if (AllowRect().Contains(p)) return "allow";
                if (DenyRect().Contains(p)) return "deny";
            }
            if (CollapseRect().Contains(p)) return "collapse";
            if (MenuRect().Contains(p)) return "menu";
            if (StateKind == "offline" && OpenDshRect().Contains(p)) return "open-dsh";
            return "";
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Right) { RaiseAction("menu"); return; }
            if (e.Button != MouseButtons.Left) return;
            // 完成提示期间点一下只收起提示，不拉起 DSH（避免开出第二个实例）
            if (ToastActive) { toastText = ""; toastUntil = DateTime.MinValue; Invalidate(); return; }
            string hit = HitTest(e.Location);
            if (hit.Length > 0) { pressed = hit; Invalidate(); return; }
            dragMode = "drag";
            dragCursorStart = Cursor.Position;
            dragFormStart = Location;
            Capture = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (dragMode == "drag")
            {
                Point now = Cursor.Position;
                Location = new Point(dragFormStart.X + now.X - dragCursorStart.X,
                                     dragFormStart.Y + now.Y - dragCursorStart.Y);
                return;
            }
            string hit = HitTest(e.Location);
            if (hit != hover)
            {
                hover = hit;
                Cursor = hit.Length > 0 ? Cursors.Hand : Cursors.SizeAll;
                Invalidate();
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (dragMode == "drag")
            {
                dragMode = "";
                Capture = false;
                RaiseAction("moved");
                return;
            }
            string hit = HitTest(e.Location);
            string wasPressed = pressed;
            pressed = "";
            Invalidate();
            if (wasPressed.Length > 0 && hit == wasPressed) RaiseAction(hit);
        }

        protected override void OnMouseWheel(MouseEventArgs e)
        {
            base.OnMouseWheel(e);
            if ((ModifierKeys & Keys.Control) == Keys.Control)
            {
                RaiseAction(e.Delta > 0 ? "opacity-up" : "opacity-down");
            }
        }

        // ---------- 绘制 ----------

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            g.InterpolationMode = InterpolationMode.HighQualityBilinear;
            g.Clear(BackColor);
            DrawGlass(g);
            DrawCornerButtons(g);
            if (ToastActive) { DrawToast(g); return; }
            if (Expanded) DrawExpanded(g);
            else DrawCollapsed(g);
        }

        /** 任务完成提示：卡片临时切成绿色「✓ 任务完成」态。 */
        private void DrawToast(Graphics g)
        {
            bool compact = !Expanded;
            float left = 18f;
            float width = compact ? 174f : 304f;
            float titleY = compact ? 8f : 24f;
            DrawTextLine(g, "✓ 任务完成", fTitle, Color.FromArgb(96, 226, 150),
                R(left, titleY, width, 26f), StringAlignment.Near);
            string body = WrapText(g, toastText, compact ? fSmall : fActivity, width * S, compact ? 2 : 3);
            DrawTextBlock(g, body, compact ? fSmall : fActivity, Color.FromArgb(198, 210, 226),
                R(left, compact ? 34f : 58f, width, compact ? 24f : 120f));
        }

        private static GraphicsPath RoundRect(RectangleF rect, float radius)
        {
            GraphicsPath path = new GraphicsPath();
            float d = radius * 2f;
            if (d < 2f) d = 2f;
            if (d > rect.Width) d = rect.Width;
            if (d > rect.Height) d = rect.Height;
            path.AddArc(rect.X, rect.Y, d, d, 180f, 90f);
            path.AddArc(rect.Right - d, rect.Y, d, d, 270f, 90f);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0f, 90f);
            path.AddArc(rect.X, rect.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }

        private void DrawGlass(Graphics g)
        {
            RectangleF body = new RectangleF(0, 0, Width - 1, Height - 1);
            using (GraphicsPath path = RoundRect(body, 14f * S))
            {
                using (LinearGradientBrush br = new LinearGradientBrush(
                    new RectangleF(0, 0, Width, Height),
                    Color.FromArgb(44, 47, 58),
                    Color.FromArgb(13, 15, 21),
                    LinearGradientMode.Vertical))
                {
                    g.FillPath(br, path);
                }
                RectangleF sheen = new RectangleF(0.5f, 0.5f, Width - 1f, Height * 0.45f);
                using (GraphicsPath path2 = RoundRect(sheen, 13f * S))
                using (LinearGradientBrush br2 = new LinearGradientBrush(
                    new RectangleF(0, 0, Math.Max(1f, Width), Math.Max(1f, Height * 0.5f)),
                    Color.FromArgb(24, 255, 255, 255),
                    Color.FromArgb(0, 255, 255, 255),
                    LinearGradientMode.Vertical))
                {
                    g.FillPath(br2, path2);
                }
                using (Pen pen = new Pen(Color.FromArgb(110, 74, 82, 100), 1f))
                {
                    g.DrawPath(pen, path);
                }
            }
        }

        private Color DotColor()
        {
            switch (StateKind)
            {
                case "working": return Color.FromArgb(61, 220, 132);
                case "question": return Color.FromArgb(96, 165, 250);
                case "approval":
                case "processing": return Color.FromArgb(245, 176, 65);
                case "idle": return Color.FromArgb(154, 166, 182);
                default: return Color.FromArgb(238, 90, 86);
            }
        }

        private void DrawDot(Graphics g, float cx, float cy)
        {
            Color core = DotColor();
            double t = (DateTime.UtcNow - t0).TotalSeconds;
            float breathe = (float)(Math.Sin(t * 2.6) * 0.5 + 0.5);
            float glow;
            if (StateKind == "working") glow = 0.55f + 0.45f * breathe;
            else if (StateKind == "approval" || StateKind == "processing") glow = 0.65f + 0.35f * (float)Math.Abs(Math.Sin(t * 1.8));
            else glow = 0.45f;

            for (int i = 3; i >= 1; i--)
            {
                float r = (5.0f + i * 3.6f) * S * (0.88f + 0.24f * glow);
                int alpha = (int)((9 + i * 8) * glow);
                if (alpha > 118) alpha = 118;
                if (alpha < 1) alpha = 1;
                using (SolidBrush br = new SolidBrush(Color.FromArgb(alpha, core)))
                {
                    g.FillEllipse(br, cx - r, cy - r, r * 2f, r * 2f);
                }
            }
            using (SolidBrush br = new SolidBrush(core))
            {
                g.FillEllipse(br, cx - 5.4f * S, cy - 5.4f * S, 10.8f * S, 10.8f * S);
            }
            using (SolidBrush br = new SolidBrush(Color.FromArgb(110, 255, 255, 255)))
            {
                g.FillEllipse(br, cx - 3.4f * S, cy - 4.0f * S, 4.0f * S, 3.2f * S);
            }
            if (StateKind == "processing")
            {
                using (Pen pen = new Pen(Color.FromArgb(210, core), 2f * S))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    g.DrawArc(pen, cx - 9.5f * S, cy - 9.5f * S, 19f * S, 19f * S,
                        (float)((t * 260.0) % 360.0), 110f);
                }
            }
        }

        private void DrawCornerButtons(Graphics g)
        {
            DrawIconButton(g, CollapseRect(), "collapse");
            DrawIconButton(g, MenuRect(), "menu");
        }

        private void DrawIconButton(Graphics g, RectangleF rect, string name)
        {
            bool isHover = hover == name;
            using (GraphicsPath path = RoundRect(rect, 6f * S))
            using (SolidBrush br = new SolidBrush(isHover ? Color.FromArgb(58, 255, 255, 255) : Color.FromArgb(20, 255, 255, 255)))
            {
                g.FillPath(br, path);
            }
            Color line = Color.FromArgb(isHover ? 236 : 152, 214, 221, 232);
            float cx = rect.X + rect.Width / 2f;
            float cy = rect.Y + rect.Height / 2f;
            using (Pen pen = new Pen(line, 1.6f * S))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                if (name == "collapse")
                {
                    float w = 4.2f * S;
                    float h = 2.4f * S;
                    PointF[] pts;
                    if (Expanded)
                    {
                        pts = new PointF[] { new PointF(cx - w, cy + h), new PointF(cx, cy - h), new PointF(cx + w, cy + h) };
                    }
                    else
                    {
                        pts = new PointF[] { new PointF(cx - w, cy - h), new PointF(cx, cy + h), new PointF(cx + w, cy - h) };
                    }
                    g.DrawLines(pen, pts);
                }
                else
                {
                    float w = 5.2f * S;
                    float gap = 2.8f * S;
                    g.DrawLine(pen, cx - w, cy - gap, cx + w, cy - gap);
                    g.DrawLine(pen, cx - w, cy, cx + w, cy);
                    g.DrawLine(pen, cx - w, cy + gap, cx + w, cy + gap);
                }
            }
        }

        private void DrawTextLine(Graphics g, string text, Font font, Color color, RectangleF rect, StringAlignment align)
        {
            if (string.IsNullOrEmpty(text)) return;
            using (StringFormat sf = new StringFormat())
            {
                sf.Alignment = align;
                sf.LineAlignment = StringAlignment.Center;
                sf.Trimming = StringTrimming.EllipsisCharacter;
                sf.FormatFlags = StringFormatFlags.NoWrap;
                using (SolidBrush br = new SolidBrush(color))
                {
                    g.DrawString(text, font, br, rect, sf);
                }
            }
        }

        private void DrawTextBlock(Graphics g, string text, Font font, Color color, RectangleF rect)
        {
            if (string.IsNullOrEmpty(text)) return;
            using (StringFormat sf = new StringFormat())
            {
                sf.Alignment = StringAlignment.Near;
                sf.LineAlignment = StringAlignment.Near;
                sf.FormatFlags = 0;
                using (SolidBrush br = new SolidBrush(color))
                {
                    g.DrawString(text, font, br, rect, sf);
                }
            }
        }

        private void DrawCollapsed(Graphics g)
        {
            // 收起态只保留「DSH + 状态点 + 一句话状态」，尽量小
            DrawDot(g, 22f * S, 31f * S);
            DrawTextLine(g, "DSH", fTitle, Color.FromArgb(237, 241, 249), R(40f, 5f, 120f, 24f), StringAlignment.Near);
            if (StateKind == "offline")
            {
                DrawOpenDshButton(g);
            }
            else
            {
                string line = StateLabel;
                if ((StateKind == "working" || StateKind == "approval" || StateKind == "processing") && DurationText.Length > 0)
                {
                    line = StateLabel + " · " + DurationText;
                }
                DrawTextLine(g, line, fMeta, Color.FromArgb(150, 162, 182), R(40f, 30f, 158f, 18f), StringAlignment.Near);
            }
        }

        private void DrawOpenDshButton(Graphics g)
        {
            RectangleF rect = OpenDshRect();
            bool isHover = hover == "open-dsh";
            using (GraphicsPath path = RoundRect(rect, 8f * S))
            using (SolidBrush br = new SolidBrush(isHover ? Color.FromArgb(70, 245, 176, 65) : Color.FromArgb(34, 245, 176, 65)))
            {
                g.FillPath(br, path);
            }
            using (Pen pen = new Pen(Color.FromArgb(isHover ? 210 : 150, 245, 176, 65), 1f))
            using (GraphicsPath path = RoundRect(rect, 8f * S))
            {
                g.DrawPath(pen, path);
            }
            using (StringFormat sf = new StringFormat())
            {
                sf.Alignment = StringAlignment.Center;
                sf.LineAlignment = StringAlignment.Center;
                using (SolidBrush br = new SolidBrush(Color.FromArgb(248, 202, 128)))
                {
                    g.DrawString("打开 DSH", fSmall, br, rect, sf);
                }
            }
        }

        private void DrawExpanded(Graphics g)
        {
            if (HasQuestion)
            {
                DrawDot(g, 32f * S, 40f * S);
                DrawQuestionBlock(g);
                return;
            }
            bool approval = HasApproval;
            DrawDot(g, 32f * S, 40f * S);
            string title = approval ? ("审批请求 · " + ApprovalTool) : TitleText;
            DrawTextLine(g, title, fTitle,
                approval ? Color.FromArgb(250, 198, 118) : Color.FromArgb(237, 241, 249),
                R(56f, 11f, 212f, 27f), StringAlignment.Near);
            string act = approval ? "等待你的选择" : ActivityText;
            DrawTextLine(g, act, fActivity, Color.FromArgb(160, 172, 192), R(56f, 38f, 250f, 20f), StringAlignment.Near);
            using (Pen pen = new Pen(Color.FromArgb(40, 255, 255, 255), 1f))
            {
                g.DrawLine(pen, 18f * S, 64f * S, Width - 18f * S, 64f * S);
            }
            if (approval) DrawApprovalBlock(g);
            else DrawDetailBlock(g);
        }

        private void DrawApprovalBlock(Graphics g)
        {
            RectangleF card = R(16f, 70f, 308f, 112f);
            using (GraphicsPath path = RoundRect(card, 10f * S))
            using (SolidBrush br = new SolidBrush(Color.FromArgb(16, 245, 176, 65)))
            {
                g.FillPath(br, path);
            }
            using (Pen pen = new Pen(Color.FromArgb(52, 245, 176, 65), 1f))
            using (GraphicsPath path = RoundRect(card, 10f * S))
            {
                g.DrawPath(pen, path);
            }
            using (SolidBrush br = new SolidBrush(Color.FromArgb(215, 245, 176, 65)))
            {
                g.FillRectangle(br, 16f * S, 82f * S, 3f * S, 62f * S);
            }
            DrawTextLine(g, "原因", fLabel, Color.FromArgb(126, 138, 158), R(30f, 76f, 200f, 14f), StringAlignment.Near);
            string reason = WrapText(g, ApprovalReason, fReason, 280f * S, 3);
            DrawTextBlock(g, reason, fReason, Color.FromArgb(206, 214, 226), R(30f, 91f, 280f, 64f));
            DrawTextLine(g, ApprovalMeta, fSmall, Color.FromArgb(126, 138, 158), R(30f, 158f, 280f, 16f), StringAlignment.Near);
            DrawApprovalButtons(g);
        }

        private void DrawApprovalButtons(Graphics g)
        {
            bool busy = ApprovalBusy;
            bool hoverAllow = hover == "allow";
            bool hoverDeny = hover == "deny";

            Color allowFill = busy ? Color.FromArgb(56, 245, 176, 65)
                              : (hoverAllow ? Color.FromArgb(255, 249, 186, 88) : Color.FromArgb(232, 245, 176, 65));
            Color allowText = busy ? Color.FromArgb(150, 250, 231, 193) : Color.FromArgb(255, 27, 20, 6);
            DrawSolidButton(g, AllowRect(), allowFill,
                busy ? "处理中…" : "允许   Alt+A", allowText, busy);

            Color denyFill = busy ? Color.FromArgb(255, 200, 202, 210)
                             : (hoverDeny ? Color.FromArgb(46, 255, 255, 255) : Color.FromArgb(22, 255, 255, 255));
            Color denyText = busy ? Color.FromArgb(150, 226, 230, 238) : Color.FromArgb(232, 236, 243);
            DrawOutlineButton(g, DenyRect(), denyFill, Color.FromArgb(busy ? 40 : 74, 255, 255, 255),
                busy ? "处理中…" : "拒绝   Alt+D", denyText);
        }

        private void DrawSolidButton(Graphics g, RectangleF rect, Color fill, string text, Color textColor, bool dim)
        {
            using (GraphicsPath path = RoundRect(rect, 9f * S))
            using (SolidBrush br = new SolidBrush(fill))
            {
                g.FillPath(br, path);
            }
            using (StringFormat sf = new StringFormat())
            {
                sf.Alignment = StringAlignment.Center;
                sf.LineAlignment = StringAlignment.Center;
                sf.Trimming = StringTrimming.EllipsisCharacter;
                sf.FormatFlags = StringFormatFlags.NoWrap;
                using (SolidBrush br = new SolidBrush(textColor))
                {
                    g.DrawString(text, fButton, br, rect, sf);
                }
            }
        }

        private void DrawOutlineButton(Graphics g, RectangleF rect, Color fill, Color border, string text, Color textColor)
        {
            using (GraphicsPath path = RoundRect(rect, 9f * S))
            using (SolidBrush br = new SolidBrush(fill))
            {
                g.FillPath(br, path);
            }
            using (GraphicsPath path = RoundRect(rect, 9f * S))
            using (Pen pen = new Pen(border, 1f))
            {
                g.DrawPath(pen, path);
            }
            using (StringFormat sf = new StringFormat())
            {
                sf.Alignment = StringAlignment.Center;
                sf.LineAlignment = StringAlignment.Center;
                sf.Trimming = StringTrimming.EllipsisCharacter;
                sf.FormatFlags = StringFormatFlags.NoWrap;
                using (SolidBrush br = new SolidBrush(textColor))
                {
                    g.DrawString(text, fButton, br, rect, sf);
                }
            }
        }

        private void DrawQuestionBlock(Graphics g)
        {
            string header = string.IsNullOrEmpty(QuestionHeader) ? "请选择" : QuestionHeader;
            string title = QuestionCount > 1 ? ("模型提问（共 " + QuestionCount + " 个）") : ("模型提问 · " + header);
            DrawTextLine(g, title, fTitle, Color.FromArgb(237, 241, 249), R(56f, 11f, 212f, 27f), StringAlignment.Near);
            string body = WrapText(g, QuestionText, fActivity, 266f * S, 2);
            DrawTextBlock(g, body, fActivity, Color.FromArgb(176, 188, 206), R(56f, 38f, 266f, 44f));
            if (QuestionCanAnswer && QuestionOptions != null)
            {
                int count = Math.Min(QuestionOptions.Length, 3);
                for (int i = 0; i < count; i++)
                {
                    DrawQuestionOption(g, i, QuestionOptions[i]);
                }
            }
            DrawQuestionRelease(g);
        }

        private void DrawQuestionOption(Graphics g, int index, string label)
        {
            RectangleF rect = QOptionRect(index);
            bool isHover = hover == ("qopt:" + index);
            DrawOutlineButton(g, rect,
                isHover ? Color.FromArgb(46, 255, 255, 255) : Color.FromArgb(20, 255, 255, 255),
                Color.FromArgb(isHover ? 110 : 64, 255, 255, 255),
                label, Color.FromArgb(232, 236, 243));
        }

        private void DrawQuestionRelease(Graphics g)
        {
            RectangleF rect = QReleaseRect();
            bool isHover = hover == "q-release";
            DrawOutlineButton(g, rect,
                isHover ? Color.FromArgb(40, 255, 255, 255) : Color.FromArgb(10, 255, 255, 255),
                Color.FromArgb(isHover ? 80 : 40, 255, 255, 255),
                "在页面回答", Color.FromArgb(150, 162, 182));
        }

        private void DrawDetailBlock(Graphics g)
        {
            if (TaskTitles != null && TaskTitles.Length > 0)
            {
                DrawTaskList(g);
                return;
            }
            // 活动已在标题下方显示，这里不再重复，避免同一句话出现三次
            DrawDetailRow(g, "状态", StateLabel, 86f);
            DrawDetailRow(g, "会话", string.IsNullOrEmpty(SessionTitle) ? "—" : SessionTitle, 112f);
            DrawDetailRow(g, "已用", string.IsNullOrEmpty(DurationText) ? "—" : DurationText, 138f);
            DrawTextLine(g, "暂无待处理审批 · 右键打开菜单", fSmall, Color.FromArgb(96, 108, 126),
                R(18f, 200f, 304f, 34f), StringAlignment.Center);
        }

        /** 多任务列表：每行 状态点 + 会话标题 + 状态/时长（最多 4 行）。 */
        private void DrawTaskList(Graphics g)
        {
            int count = Math.Min(TaskTitles.Length, 4);
            for (int i = 0; i < count; i++)
            {
                float y = 80f + i * 32f;
                bool running = TaskRunning != null && i < TaskRunning.Length && TaskRunning[i];
                Color dotColor = running ? Color.FromArgb(61, 220, 132) : Color.FromArgb(122, 134, 152);
                using (SolidBrush br = new SolidBrush(dotColor))
                {
                    g.FillEllipse(br, R(18f, y + 7f, 8f, 8f));
                }
                DrawTextLine(g, TaskTitles[i], fValue,
                    running ? Color.FromArgb(228, 234, 244) : Color.FromArgb(166, 176, 192),
                    R(32f, y, 196f, 22f), StringAlignment.Near);
                string meta = TaskMetas != null && i < TaskMetas.Length ? TaskMetas[i] : "";
                DrawTextLine(g, meta, fMeta,
                    running ? Color.FromArgb(118, 204, 150) : Color.FromArgb(116, 128, 146),
                    R(226f, y, 96f, 20f), StringAlignment.Far);
            }
            string footer = TaskTitles.Length + " 个任务运行中 · 右键打开菜单";
            DrawTextLine(g, footer, fSmall, Color.FromArgb(96, 108, 126), R(18f, 206f, 304f, 22f), StringAlignment.Center);
        }

        private void DrawDetailRow(Graphics g, string label, string value, float y)
        {
            DrawTextLine(g, label, fLabel, Color.FromArgb(118, 130, 148), R(18f, y, 62f, 20f), StringAlignment.Near);
            DrawTextLine(g, value, fValue, Color.FromArgb(212, 219, 231), R(84f, y, 238f, 20f), StringAlignment.Near);
        }

        private string WrapText(Graphics g, string text, Font font, float width, int maxLines)
        {
            if (string.IsNullOrEmpty(text)) return "";
            text = text.Replace("\r", "").Replace("\n", " ");
            StringBuilder sb = new StringBuilder();
            StringBuilder line = new StringBuilder();
            int lines = 1;
            foreach (char ch in text)
            {
                string probe = line.ToString() + ch;
                if (line.Length > 0 && g.MeasureString(probe, font).Width > width)
                {
                    if (lines >= maxLines)
                    {
                        string cur = line.ToString().TrimEnd();
                        while (cur.Length > 0 && g.MeasureString(cur + "…", font).Width > width)
                        {
                            cur = cur.Substring(0, cur.Length - 1);
                        }
                        sb.Append(cur).Append("…");
                        return sb.ToString();
                    }
                    sb.Append(line.ToString().TrimEnd()).Append("\n");
                    line.Length = 0;
                    lines++;
                }
                line.Append(ch);
            }
            sb.Append(line.ToString().TrimEnd());
            return sb.ToString();
        }
    }
}
'@

function Initialize-XiaotieNative {
    if ('XiaotieNative.OverlayForm' -as [type]) { return }
    try {
        Add-Type -TypeDefinition $script:XiaotieNativeSource -ReferencedAssemblies @(
            'System.dll',
            'System.Core.dll',
            'System.Drawing.dll',
            'System.Windows.Forms.dll'
        ) -ErrorAction Stop
    } catch {
        if ("$($_.Exception.Message)" -notmatch 'already exists|已存在') { throw }
    }
}

Initialize-XiaotieNative
