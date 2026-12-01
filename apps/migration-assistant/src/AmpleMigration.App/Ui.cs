using System.Drawing;
using System.Drawing.Drawing2D;

namespace AmpleMigration.App;

/// <summary>The website's look: navy and green on white, soft stone greys, rounded corners.</summary>
public static class Theme
{
    public static readonly Color Navy = Color.FromArgb(0x0B, 0x2E, 0x50);
    public static readonly Color NavyStrong = Color.FromArgb(0x07, 0x22, 0x40);
    public static readonly Color NavySoft = Color.FromArgb(0xEE, 0xF3, 0xF8);
    public static readonly Color Brand = Color.FromArgb(0x13, 0x80, 0x3F);
    public static readonly Color BrandBright = Color.FromArgb(0x21, 0xB5, 0x61);
    public static readonly Color BrandSoft = Color.FromArgb(0xEA, 0xF7, 0xEF);
    public static readonly Color Page = Color.FromArgb(0xFA, 0xFA, 0xF9); // stone-50
    public static readonly Color Line = Color.FromArgb(0xE7, 0xE5, 0xE4); // stone-200
    public static readonly Color Border = Color.FromArgb(0xD6, 0xD3, 0xD1); // stone-300
    public static readonly Color Muted = Color.FromArgb(0x78, 0x71, 0x6C); // stone-500
    public static readonly Color Text = Color.FromArgb(0x1C, 0x19, 0x17); // stone-900
    public static readonly Color Danger = Color.FromArgb(0xB9, 0x1C, 0x1C);

    public const string FontName = "Segoe UI";
    public static readonly Font Body = new(FontName, 11f);
    public static readonly Font Small = new(FontName, 10f);
    public static readonly Font Strong = new(FontName + " Semibold", 11f);
    public static readonly Font Title = new(FontName + " Semibold", 18f);
    public static readonly Font Big = new(FontName + " Semibold", 26f);

    public const int Radius = 8;

    public static GraphicsPath Rounded(Rectangle r, int radius)
    {
        var d = radius * 2;
        var path = new GraphicsPath();
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    public static Label Label(string text, Font? font = null, Color? color = null, int maxWidth = 0) => new()
    {
        Text = text,
        AutoSize = true,
        Font = font ?? Body,
        ForeColor = color ?? Text,
        MaximumSize = maxWidth > 0 ? new Size(maxWidth, 0) : Size.Empty,
        Margin = new Padding(0, 0, 0, 6),
    };
}

/// <summary>A rounded box around a text box, drop-down or date picker, like the website's inputs: grey border, green when focused.</summary>
public sealed class Field : Panel
{
    public Control Inner { get; }
    private bool focused;

    public Field(Control inner, int width)
    {
        Inner = inner;
        DoubleBuffered = true;
        BackColor = Color.White;
        Width = width;
        Height = 44;
        Padding = new Padding(12, 0, 10, 0);
        Margin = new Padding(0, 0, 0, 20);
        inner.Font = Theme.Body;
        inner.BackColor = Color.White;
        inner.ForeColor = Theme.Text;
        if (inner is TextBox t) t.BorderStyle = BorderStyle.None;
        if (inner is ComboBox c) c.FlatStyle = FlatStyle.Flat;
        inner.Width = width - Padding.Horizontal;
        Controls.Add(inner);
        inner.GotFocus += (_, _) => { focused = true; Invalidate(); };
        inner.LostFocus += (_, _) => { focused = false; Invalidate(); };
        Resize += (_, _) => Center();
        Click += (_, _) => inner.Focus();
        Center();
    }

    private void Center()
    {
        Inner.Width = Width - Padding.Horizontal;
        Inner.Left = Padding.Left;
        Inner.Top = Math.Max(0, (Height - Inner.Height) / 2);
    }

    protected override void OnEnabledChanged(EventArgs e)
    {
        base.OnEnabledChanged(e);
        Inner.BackColor = BackColor = Enabled ? Color.White : Theme.Page;
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.Clear(Parent?.BackColor ?? Color.White);
        var r = new Rectangle(1, 1, Width - 3, Height - 3);
        using var path = Theme.Rounded(r, Theme.Radius);
        using var fill = new SolidBrush(Enabled ? Color.White : Theme.Page);
        e.Graphics.FillPath(fill, path);
        if (focused)
        {
            using var ring = new Pen(Color.FromArgb(40, Theme.Brand), 4);
            e.Graphics.DrawPath(ring, path);
        }
        using var pen = new Pen(focused ? Theme.Brand : Theme.Border, 1.2f);
        e.Graphics.DrawPath(pen, path);
    }
}

/// <summary>Rounded buttons: navy (primary) or white with a grey border (secondary), as on the website.</summary>
public sealed class RoundButton : Button
{
    public bool Primary { get; }

    /// <summary>Green (the "go" action, such as Import everything) instead of navy, while enabled.</summary>
    public bool Green { get; set; }

    private bool hover;

    public RoundButton(string text, bool primary = true)
    {
        Primary = primary;
        Text = text;
        Font = Theme.Strong;
        FlatStyle = FlatStyle.Flat;
        FlatAppearance.BorderSize = 0;
        Height = 44;
        AutoSize = false;
        Width = Math.Max(110, TextRenderer.MeasureText(text, Theme.Strong).Width + 40);
        Cursor = Cursors.Hand;
        Margin = new Padding(0, 0, 10, 0);
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
        MouseEnter += (_, _) => { hover = true; Invalidate(); };
        MouseLeave += (_, _) => { hover = false; Invalidate(); };
    }

    protected override void OnTextChanged(EventArgs e)
    {
        base.OnTextChanged(e);
        Width = Math.Max(110, TextRenderer.MeasureText(Text, Theme.Strong).Width + 40);
    }

    protected override void OnEnabledChanged(EventArgs e)
    {
        base.OnEnabledChanged(e);
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Parent?.BackColor ?? Color.White);
        var r = new Rectangle(1, 1, Width - 3, Height - 3);
        using var path = Theme.Rounded(r, Theme.Radius);
        Color fill, text, border;
        if (!Enabled)
        {
            // Unavailable reads as unavailable: flat grey, whatever kind of button it is.
            fill = Theme.Line;
            text = Color.FromArgb(0xA8, 0xA2, 0x9E);
            border = Theme.Line;
        }
        else if (Green)
        {
            fill = hover ? Color.FromArgb(0x0F, 0x6E, 0x37) : Theme.Brand;
            text = Color.White;
            border = fill;
        }
        else if (Primary)
        {
            fill = hover ? Theme.NavyStrong : Theme.Navy;
            text = Color.White;
            border = fill;
        }
        else
        {
            fill = hover ? Theme.Page : Color.White;
            text = Theme.Text;
            border = hover ? Color.FromArgb(0xA8, 0xA2, 0x9E) : Theme.Border;
        }
        using (var b = new SolidBrush(fill)) g.FillPath(b, path);
        using (var p = new Pen(border, 1.2f)) g.DrawPath(p, path);
        TextRenderer.DrawText(g, Text, Font, ClientRectangle, text, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
    }
}

/// <summary>A white card with a soft border and rounded corners, like the website's cards.</summary>
public sealed class Card : Panel
{
    public Card()
    {
        DoubleBuffered = true;
        BackColor = Color.White;
        Padding = new Padding(28, 24, 28, 24);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.Clear(Parent?.BackColor ?? Theme.Page);
        using var path = Theme.Rounded(new Rectangle(0, 0, Width - 1, Height - 1), 16);
        using (var b = new SolidBrush(Color.White)) e.Graphics.FillPath(b, path);
        using (var p = new Pen(Theme.Line)) e.Graphics.DrawPath(p, path);
    }
}

/// <summary>
/// "1 Connect — 2 QuickBooks POS — 3 Choose — 4 Import". The step you're on stands out: a filled
/// navy circle, bold navy text and a green bar under it. Steps before it show a green check;
/// steps after it are grey.
/// </summary>
public sealed class StepBar : Control
{
    private readonly string[] steps;
    private int current;
    private readonly HashSet<int> finished = new();

    public StepBar(params string[] steps)
    {
        this.steps = steps;
        DoubleBuffered = true;
        Height = 44;
        BackColor = Theme.Page;
    }

    public int Current
    {
        get => current;
        set { current = value; Invalidate(); }
    }

    /// <summary>How wide the bar draws, so it can be centered.</summary>
    public int PreferredWidth
    {
        get
        {
            var w = 0;
            for (var i = 0; i < steps.Length; i++)
            {
                w += 38 + TextRenderer.MeasureText(steps[i], i == current ? Theme.Strong : Theme.Body).Width + 14;
                if (i < steps.Length - 1) w += 54;
            }
            return w;
        }
    }

    /// <summary>Marks a step finished even when it's the current one (the import, at the end).</summary>
    public void SetDone(int step, bool isDone)
    {
        if (isDone) finished.Add(step);
        else finished.Remove(step);
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(BackColor);
        var x = 0;
        for (var i = 0; i < steps.Length; i++)
        {
            var isCurrent = i == current && !finished.Contains(i);
            var isDone = i < current || finished.Contains(i);
            var circle = new Rectangle(x, 4, 30, 30);
            if (isCurrent)
            {
                using var b = new SolidBrush(Theme.Navy);
                g.FillEllipse(b, circle);
            }
            else
            {
                using var b = new SolidBrush(Color.White);
                g.FillEllipse(b, circle);
                using var p = new Pen(isDone ? Theme.Brand : Theme.Border, 1.5f);
                g.DrawEllipse(p, circle);
            }
            TextRenderer.DrawText(g, isDone && !isCurrent ? "✓" : (i + 1).ToString(), Theme.Strong, circle,
                isCurrent ? Color.White : isDone ? Theme.Brand : Theme.Muted, TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            x += 38;
            var font = isCurrent ? Theme.Strong : Theme.Body;
            var size = TextRenderer.MeasureText(steps[i], font);
            var textTop = 4 + (30 - size.Height) / 2;
            TextRenderer.DrawText(g, steps[i], font, new Point(x, textTop), isCurrent ? Theme.Navy : isDone ? Theme.Text : Theme.Muted);
            if (isCurrent)
            {
                using var underline = new SolidBrush(Theme.BrandBright);
                g.FillRectangle(underline, x, textTop + size.Height + 2, size.Width - 4, 3);
            }
            x += size.Width + 14;
            if (i < steps.Length - 1)
            {
                using var line = new Pen(i < current ? Theme.Brand : Theme.Border, 1.5f);
                g.DrawLine(line, x, 19, x + 40, 19);
                x += 54;
            }
        }
    }
}

/// <summary>
/// A plug and a socket. Apart and grey while not connected; when connected they slide
/// together and turn green.
/// </summary>
public sealed class ConnectionIcon : Control
{
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 15 };
    private double position; // 0 = apart, 1 = joined
    private double target;

    public ConnectionIcon()
    {
        DoubleBuffered = true;
        Size = new Size(220, 110);
        BackColor = Color.White;
        timer.Tick += (_, _) =>
        {
            position += Math.Sign(target - position) * 0.06;
            if (Math.Abs(target - position) < 0.06)
            {
                position = target;
                timer.Stop();
            }
            Invalidate();
        };
    }

    public bool Connected
    {
        get => target >= 1;
        set
        {
            target = value ? 1 : 0;
            if (!IsHandleCreated || !Visible) position = target;
            else timer.Start();
            Invalidate();
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(BackColor);
        var color = position >= 1 ? Theme.BrandBright : Color.FromArgb(0xA8, 0xA2, 0x9E);
        var mid = Width / 2;
        var cy = Height / 2;
        var gap = (int)(36 * (1 - position)); // half the space between plug and socket
        using var brush = new SolidBrush(color);
        using var cable = new Pen(color, 6) { StartCap = LineCap.Round, EndCap = LineCap.Round };

        // Plug (left): cable, body, two prongs pointing right.
        var plugRight = mid - gap;
        g.DrawLine(cable, 8, cy, plugRight - 40, cy);
        using (var body = Theme.Rounded(new Rectangle(plugRight - 44, cy - 22, 36, 44), 8)) g.FillPath(brush, body);
        g.FillRectangle(brush, plugRight - 10, cy - 14, 12, 6);
        g.FillRectangle(brush, plugRight - 10, cy + 8, 12, 6);

        // Socket (right): body with two holes facing left, cable out the right.
        var socketLeft = mid + gap;
        using (var body = Theme.Rounded(new Rectangle(socketLeft, cy - 22, 36, 44), 8)) g.FillPath(brush, body);
        using (var hole = new SolidBrush(BackColor))
        {
            g.FillRectangle(hole, socketLeft, cy - 14, 10, 6);
            g.FillRectangle(hole, socketLeft, cy + 8, 10, 6);
        }
        g.DrawLine(cable, socketLeft + 40, cy, Width - 8, cy);

        // Not connected: a small break mark between them.
        if (position <= 0)
        {
            using var mark = new Pen(Theme.Danger, 3) { StartCap = LineCap.Round, EndCap = LineCap.Round };
            g.DrawLine(mark, mid - 6, cy - 12, mid + 6, cy + 12);
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) timer.Dispose();
        base.Dispose(disposing);
    }
}
