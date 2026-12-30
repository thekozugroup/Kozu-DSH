<div align="center">
  <img src="../Remote/plugin/icon.svg" width="96" height="96" alt="Remote" />
  <h1>Remote</h1>
  <p>Workspaces on your other computers, inside DeepSeek Harness.</p>
  <a href="#install">Install</a> · <a href="#set-up">Set up</a> · <a href="#use">Use</a> · <a href="#good-to-know">Good to know</a> · <a href="../README.md">All plugins</a>
</div>

<br />

**Remote** runs workspaces on your other Macs and Linux computers and shows them in the sidebar of DeepSeek Harness (DSH) on your main Mac, next to the local ones. The agent, its commands and all files are on the other computer. Approvals, questions, changes, files and terminals work as they do in a local session.

## What you need

| | |
| --- | --- |
| **Main Mac** | The one you sit at. It has the DSH app and this plugin |
| **Devices** | Your other Macs, with Apple silicon or an Intel processor, and 64-bit Linux computers, for example with Ubuntu, Debian, Fedora or Raspberry Pi OS. You install nothing on them beforehand. A device without the DSH app downloads DSH's command-line version, up to 1 GB |
| **Network** | All computers in the same network, or in the same [Tailscale](https://tailscale.com) network, which works from anywhere |
| **Phone** | Only if you want to work from it: Android 10 or later, with Tailscale |

## Install

Install it on the main Mac only.

In DeepSeek Harness, open **Plugins**, then **Discover**, and choose **Install** beside **Remote**. The first time, [add the address of these plugins](../README.md#install-inside-deepseek-harness) there.

Or quit DSH and paste this into **Terminal**:

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s remote
```

[Before you install](../README.md#before-you-install) lists what your Mac needs.

**Remote** is then in the sidebar of DSH.

## Set up

Do this once for each device.

1. In the sidebar of DSH on the main Mac, open **Remote**, and choose **Add device**.
2. Enter the SSH address of the other computer, for example `name@192.168.1.20`, and choose **Set up**. A name from your `~/.ssh/config` works too, and so does a whole command like `ssh -p 2222 name@host`.
3. Answer what SSH asks, for example for the password. It is not saved. If macOS asks whether DeepSeek Harness may find devices on your local network, allow it.
4. Choose an icon for the device, then **Done**.

The device is now in the list, and connects by itself from now on: a Mac each time you log in there, a Linux computer each time it starts.

A Mac takes SSH once **Remote Login** is on in its System Settings, under **General**, **Sharing**. Without SSH, choose **Use a command instead**, and run that command in a terminal on the other computer. It works once, for 15 minutes.

> [!IMPORTANT]
> A connected main Mac can do everything on the device that you can do there. Connect only your own computers.

## Use

### Add a workspace

Choose **Add workspace**, choose the device, and enter a name. The workspace gets its own folder on the device, for example `~/Developer/DSH/Solar-Tracker`. Then start sessions in it as usual, with the models you set up on the main Mac.

Removing a workspace from the sidebar keeps its folder.

### Use it from your phone

With the app **DSH Remote** for Android, you see all sessions, also those on your devices. You can answer questions and approvals, send messages, start sessions, and attach photos and files.

1. Turn on Tailscale on the phone and on the main Mac, in the same tailnet.
2. Install the app. For now, you [build it yourself](../Remote/README.md#the-android-app).
3. In DSH, open **Remote**. Under **Phones**, choose **Add phone**, and scan the code with the app.

The main Mac has to be awake, with DSH open. The app does not send notifications.

A paired phone can approve commands on your computers. If you lose it, choose **Remove** beside it on the **Remote** page. That locks it out at once.

### Keep working while the main Mac is away

A device has no provider keys. Its requests go through the main Mac, so its sessions wait while that Mac sleeps or DSH is closed, and go on by themselves afterwards.

To let a device go on alone, open **Remote** and turn on **Keep working while … is offline** for it. This copies your provider keys to a file there that only your account can read. Turn it off to delete them.

For the Codex and Grok models of [Quota](quota.md), the device gets a pass that ends by itself, after 5 to 10 days for Codex and 3 to 6 hours for Grok. The page shows until when. Then its sessions wait for the main Mac, because only that can renew a sign-in. If Quota follows the login of the Codex app, the pass may end sooner. Quota does not count what a device uses while it is alone.

This needs Remote 0.4.0 and Quota 0.3.2. The passes are only for the subscriptions that the question named. After you add another one, or if you turned this on with an older version, turn it off and on again.

Models from another sign-in, such as a DeepSeek account, always need the main Mac.

### On the device

These commands are for a terminal on the device:

| Command | What it does |
| --- | --- |
| `~/.local/bin/dsh-remote status` | Shows what it is doing, and which main Macs it knows |
| `~/.local/bin/dsh-remote projects` | Lists the project folders with their sizes |
| `~/.local/bin/dsh-remote doctor` | Looks for problems |
| `~/.local/bin/dsh-remote pair` | Shows a code to connect another main Mac |

## Good to know

- **The connection is direct and encrypted.** There is no account and no server in between.
- **A Mac stays awake** while it is plugged in, and always while a session works. Closing the lid of a laptop still puts it to sleep. A Linux computer follows its own settings.
- **A Linux computer may need a command first**, for example so that sessions go on after you log out there. The **Remote** page then shows it.
- **Web search** on a device needs `DEEPSEEK_API_KEY` in the login shell there.
- **MCP servers, skills and other plugins** of the main Mac are not on a device.
- **Files of a device** cannot be shown in Finder on the main Mac.
- **Your own rules**, such as `~/.dsh/AGENTS.md`, are sent to each device.

## If something is wrong

| You see | Do this |
| --- | --- |
| **Offline** | Check that the device is on, logged in, and in the same network. Then choose **Connect again** in its **…** menu |
| **Could not be set up** | The page shows what SSH said. Check that `ssh name@host` works in Terminal on the main Mac, then choose **Try again** |
| **This command no longer works** | Choose **New command**. Each one works once, for 15 minutes |
| The phone says **Your Mac does not answer** | Check that the Mac is awake, that DSH is open there, and that Tailscale is on, on both |
| A session on a device waits | Open DSH on the main Mac, or answer the question or approval that it asks for |
| Anything else | Run `~/.local/bin/dsh-remote doctor` on the device |

## Update and remove

To update the main Mac, choose **Update** beside **Remote** in [Discover](../README.md#updates). Devices, icons and choices are kept. Each device then updates itself, once no session works there. If one cannot, the **Remote** page says why.

To remove a device, choose **Remove…** in its **…** menu on the **Remote** page, and run `~/.local/bin/dsh-remote uninstall` on it. Its project folders stay. To remove Remote, do this for each device first. Then open **Plugins**, **Remote**, and choose **Uninstall** in the **…** menu.

---

For developers: [how Remote is built, and every option](../Remote/README.md).
