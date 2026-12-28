<div align="center">
  <img src="../Remote/plugin/icon.svg" width="96" height="96" alt="Remote" />
  <h1>Remote</h1>
  <p>Workspaces on your other Macs, inside DeepSeek Harness.</p>
  <a href="#install">Install</a> · <a href="#set-up">Set up</a> · <a href="#use">Use</a> · <a href="#good-to-know">Good to know</a> · <a href="../README.md">All plugins</a>
</div>

<br />

**Remote** runs workspaces on your other Macs and shows them in the sidebar of DeepSeek Harness (DSH) on your main Mac, next to the local ones. The agent, its commands and all files are on the other Mac. Approvals, questions, changes, files and terminals work as they do in a local session.

## What you need

| | |
| --- | --- |
| **Main Mac** | The one you sit at. It has the DSH app and this plugin |
| **Devices** | Your other Macs, with Apple silicon or an Intel processor. You install nothing on them beforehand. A device without the DSH app asks whether to download DSH's command-line version, about 700 MB |
| **Network** | All Macs in the same network, or in the same [Tailscale](https://tailscale.com) network, which works from anywhere |

## Install

Install it on the main Mac only.

In DeepSeek Harness, open **Plugins**, then **Discover**, and choose **Install** beside **Remote**. The first time, [add the address of these plugins](../README.md#install-inside-deepseek-harness) there.

Or quit DSH and paste this into **Terminal**:

```bash
D=$(mktemp -d) && git clone -q --depth 1 -b plugins https://github.com/thekozugroup/Kozu-DSH.git "$D" && sh "$D/install.sh" remote
```

[Before you install](../README.md#before-you-install) lists what your Mac needs.

## Set up

Do this once for each device.

1. On the main Mac, open **Settings**, **Devices**, and choose **Add device**.
2. Copy the command, and run it in **Terminal** on the other Mac. It works once, for 15 minutes.
3. Back in DSH, choose an icon for the device, then **Done**.

The device now connects by itself each time you log in there.

> [!IMPORTANT]
> A connected main Mac can do everything on the device that you can do there. Connect only your own Macs.

## Use

### Add a workspace

Choose **Add workspace**, choose the device, and enter a name. The workspace gets its own folder on the device, for example `~/Developer/DSH/Solar-Tracker`. Then start sessions in it as usual, with the models you set up on the main Mac.

Removing a workspace from the sidebar keeps its folder.

### Keep working while the main Mac is away

A device has no provider keys. Its requests go through the main Mac, so its sessions wait while that Mac sleeps or DSH is closed, and go on by themselves afterwards.

To let a device go on alone, turn on **Keep working while … is offline** for it in **Settings**, **Devices**. This copies your provider keys to a file there that only your account can read. Turn it off to delete them.

Models from a sign-in, such as the Codex and Grok models of [Quota](quota.md), always need the main Mac.

### On the device

These commands are for **Terminal** on the device:

| Command | What it does |
| --- | --- |
| `~/.local/bin/dsh-remote status` | Shows what it is doing, and which main Macs it knows |
| `~/.local/bin/dsh-remote projects` | Lists the project folders with their sizes |
| `~/.local/bin/dsh-remote doctor` | Looks for problems |
| `~/.local/bin/dsh-remote pair` | Shows a code to connect another main Mac |

## Good to know

- **The connection is direct and encrypted.** There is no account and no server in between.
- **A device stays awake** while it is plugged in, and always while a session works. Closing the lid of a laptop still puts it to sleep.
- **Web search** on a device needs `DEEPSEEK_API_KEY` in the login shell there.
- **MCP servers, skills and other plugins** of the main Mac are not on a device.
- **Files of a device** cannot be shown in Finder on the main Mac.
- **Your own rules**, such as `~/.dsh/AGENTS.md`, are sent to each device.

## If something is wrong

| You see | Do this |
| --- | --- |
| **Offline** | Check that the device is on, logged in, and in the same network. Then choose **Connect again** in its **…** menu |
| **This command no longer works** | Choose **New command**. Each one works once, for 15 minutes |
| A session on a device waits | Open DSH on the main Mac, or answer the question or approval that it asks for |
| Anything else | Run `~/.local/bin/dsh-remote doctor` on the device |

## Update and remove

To update the main Mac, choose **Update** beside **Remote** in [Discover](../README.md#updates). Devices, icons and choices are kept. To update a device, run a new command from **Add device** there.

To remove a device, choose **Remove…** in **Settings**, **Devices**, and run `~/.local/bin/dsh-remote uninstall` on it. Its project folders stay. To remove Remote, do this for each device first. Then open **Plugins**, **Remote**, and choose **Uninstall** in the **…** menu.

---

For developers: [how Remote is built, and every option](../Remote/README.md).
