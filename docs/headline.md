<div align="center">
  <img src="../Headline/icon.svg" width="96" height="96" alt="Headline" />
  <h1>Headline</h1>
  <p>Your own headline in DeepSeek Harness.</p>
  <a href="#install">Install</a> · <a href="#set-up">Set up</a> · <a href="#use">Use</a> · <a href="#good-to-know">Good to know</a> · <a href="../README.md">All plugins</a>
</div>

<br />

**Headline** changes what stands at the top of the sidebar and on the new-chat page of DeepSeek Harness (DSH): a logo, an icon, a few words, the name of the computer, or the date. It is handy for telling several Macs apart. The sidebar also gets a small **New session** button beside it, a tidier footer, and **Spaces** to group your projects.

<div align="center">
  <img src="images/headline.jpg" alt="Headline's settings, with a text badge in the sidebar" width="760" />
</div>

## Install

In DeepSeek Harness, open **Plugins**, then **Discover**, and choose **Install** beside **Headline**. The first time, [add the address of these plugins](../README.md#install-inside-deepseek-harness) there.

Or quit DSH and paste this into **Terminal**:

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s headline
```

[Before you install](../README.md#before-you-install) lists what your Mac needs.

Open DSH again. Until you choose something else, you see the DeepSeek logo.

## Set up

1. Open **Plugins**, then **Headline**.
2. Under **Headline**, choose what to show.
3. Check the **Preview**, then choose **Save**.

| Headline | What to fill in |
| --- | --- |
| **Logo or icon** | The DeepSeek logo, your own SVG file, or one of DSH's icons |
| **Custom text** | Up to 40 characters |
| **Computer name** | Nothing. It is the name of the Mac that runs DSH |
| **Date and time** | The format, such as `YYMMDD` or `YYYY-MM-DD HH:mm` |

## Use

Change it at any time in the same place. **Restore default** brings the DeepSeek logo back and keeps your Spaces.

### The sidebar

| Where | What it does |
| --- | --- |
| Bell, bottom left | Lists finished threads you have not opened, with their number |
| Bottom middle | A house for the main Space, then a dot for each other Space. The open Space shows its icon |
| Gear, bottom right | Opens Settings. Right-click it for your account and feedback |
| **+** beside Workspaces | Adds a new project or a new Space |

Right-click a project, or choose its **…**, then **Move to space** or **Change icon**. Right-click a Space dot to change its icon (a DSH icon or any emoji). A project is in one Space at most, and then shows only there; the others stay in the main Space, marked with a house. Switch Spaces with the dots or the left and right arrow keys. Rename or delete Spaces, or turn them off, under **Plugins**, **Headline**. Deleting a Space keeps its projects.

A thread's spinner or status dot stands on the right of its row, where the time is otherwise.

### Date and time

For the date and time, use these parts in any order:

| Part | Stands for | Part | Stands for |
| --- | --- | --- | --- |
| `YYYY` | Year, 2026 | `HH` | Hour |
| `YY` | Year, 26 | `mm` | Minute |
| `MM` | Month | `ss` | Second |
| `DD` | Day | | |

## Good to know

- **Your own SVG** can be up to 64 KiB. It keeps its colors, so check it in both the light and the dark look. Files with scripts, animations, embedded images or links to other files are refused.
- **Long text** is made narrower to fit the sidebar.
- **The date and time** follow the clock of the device you are looking at.
- If a logo or an icon cannot be shown, you see the DeepSeek logo.
- **Searching** looks through all projects, whichever Space you are in.
- **After a DSH update**, a sidebar change that no longer fits shows DSH's own look instead.

## Update and remove

To update, choose **Update** beside **Headline** in [Discover](../README.md#updates). Your headline is kept.

To remove it, open **Plugins**, **Headline**, and choose **Uninstall** in the **…** menu.

---

For developers: [Headline's source](../Headline).
