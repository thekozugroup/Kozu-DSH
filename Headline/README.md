# Headline

Customize the logo in the sidebar and on the new-chat page, and tidy the sidebar.

- A compact New session button at the right of the logo row.
- A footer with completed threads (with a count) on the left, Space dots in the middle and Settings on the right. Right-click Settings for the account and feedback menu.
- **Spaces:** group projects. A project in a Space shows only there; the rest stay in the main (house) Space. Use **+** beside Workspaces to add a project or a Space, right-click a project (or its **…**) to move it, and switch with the dots or the left and right arrow keys. Turn this off under **Plugins → Headline**.
- A line from each project's folder down its threads, with each thread's spinner or status dot on the right in place of the time.

The sidebar changes rely on DeepSeek Harness's current markup; after a Harness update, a part that no longer matches falls back to the stock look.

To build the installable `.tgz`, run `npm install --ignore-scripts` and then `npm pack --ignore-scripts` in this folder. Use **Plugins → Add plugin** and enter the package's absolute path. For a source-folder install, run `npm install --ignore-scripts` first, then enter the folder's absolute path in **Add plugin**. The bundle declares its runtime dependency and targets DeepSeek Harness 0.4.0-rc.1 and compatible releases.

## Customize

Open **Plugins → Headline**. Choose exactly one headline: a logo or icon, custom text, the computer name, or a formatted date/time. The logo picker offers the DeepSeek logo, a custom SVG, and the application's searchable native icon collection. Preview the result and select **Save**. **Restore default** clears overrides and restores the inherited settings. With no customization, the built-in DeepSeek logo is used.

The text badge uses the application's native font; the letters are transparent cut-outs in a theme-colored rectangle with the same 28 px height and corner radius as the compact New session button. Custom text is limited to 40 characters. Date/time uses the viewing device's local clock and supports `YYYY`, `YY`, `MM` (month), `DD`, `HH`, `mm` (minute) and `ss`. For example, `YYMMDD` renders `261227` on 27 December 2026; `YYYY-MM-DD HH:mm` includes the time.

The custom image keeps its own colors, so check it in both light and dark themes. SVGs must be no more than 64 KiB and cannot contain scripts, event handlers, embedded images, animations, external references or imported styles. Invalid or unreadable images fall back to the DeepSeek logo. Native icons follow the active Harness theme; the icon picker depends on the application's icon sprite and falls back to the DeepSeek logo if that sprite or a selected icon is unavailable.

Custom SVGs are not bundled. To use a personal logo, upload it under **Custom SVG**. Preferences are stored in the Harness profile and apply to its authenticated owner. Computer name is read from the **Harness host**, not necessarily the device viewing it; authenticated remote owners can see it when this mode is selected. The collapsed sidebar limits the logo's width. Very long badge text is compressed to fit; a future Harness update may require adjustments to the compact sidebar layout. The DeepSeek logo artwork is from DeepSeek Harness, under the accompanying MIT notice; that license does not grant trademark rights.
