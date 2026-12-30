# DSH Remote

A plugin for DeepSeek Harness (DSH). It runs workspaces on your other Macs and Linux computers and shows them in the sidebar of the DSH app on your main Mac, next to the local ones.

- The agent, its commands and all files are on the device. The main Mac only shows them. It may even be offline while they work, if you let the device keep a copy of your provider keys.
- Sessions on a device work like local ones: approvals, questions, changes, files, terminals, search, schedules, archive.
- You choose the provider and the model on the main Mac.
- Every workspace gets its own folder on the device, and threads are told to keep it in order.
- Every device has an icon, which you pick in DSH. The device remembers it.
- With the app DSH Remote for Android, you work with all of these sessions from your phone, through Tailscale.

The package has two parts: the plugin for the main Mac, and `dsh-remote`, a small program for each device that runs DSH there without a window. The Android app is separate, in `android`.

## Requirements

- **Main Mac:** the DSH app, 0.4.0-rc.1 or a later 0.4 version.
- **Devices:** a Mac with Apple silicon or an Intel processor, or a 64-bit Linux computer with systemd and glibc 2.28 or later, such as Ubuntu 20.04, Debian 10, Fedora or Raspberry Pi OS. A device uses the DSH that it has. If it has none, it downloads DSH's command-line version from nodejs.org and npmjs.com, up to 1 GB. Set up from a terminal, it asks first.
- **Network:** both computers in the same network, or in the same tailnet (Tailscale), which works from anywhere.
- **Phone:** Android 10 or later with Tailscale, in the same tailnet as the main Mac.
- **To build the package:** npm, [Zig](https://ziglang.org/download/), [cargo-zigbuild](https://github.com/rust-cross/cargo-zigbuild), and Rust with the targets `aarch64-apple-darwin`, `x86_64-apple-darwin`, `aarch64-unknown-linux-musl` and `x86_64-unknown-linux-musl`.

## Install

To install the published version, follow the [guide](https://github.com/thekozugroup/Kozu-DSH/blob/main/docs/remote.md). To build it yourself:

1. On the main Mac, run `./pack.sh`. It makes `dist/kozu-dsh-remote-0.5.0.tgz`.
2. In DSH, open **Plugins**, **Add plugin**. Enter the full path of that file, then choose **Install** and **Enable now**. Leave the file where it is: DSH reads it again when it repairs its plugins, for example after another one failed to install.
3. Open **Remote** in the sidebar, choose **Add device**, and enter the SSH address of the other computer, for example `name@192.168.1.20`. A name from your `~/.ssh/config` works too, and so does a whole command like `ssh -p 2222 name@host`.
4. Choose **Set up**, and answer what SSH asks, for example for the password. It is not saved.
5. Pick an icon.

A Mac takes SSH once **Remote Login** is on in its System Settings, under **General**, **Sharing**. Without SSH, choose **Use a command instead**, and run that command in a terminal on the other computer. It works once, for 15 minutes.

Either way, the main Mac hands over `dsh-remote`. It goes into `~/.local/bin`, connects, and starts now and at every login.

## Use

Choose **Add workspace**, then the device, and enter a name. "Solar Tracker" gets the folder `~/Developer/DSH/Solar-Tracker` on the device. If there is such a folder already, you can open it. If another of your computers has a workspace at the same path, the new folder gets a number, for example `Solar-Tracker-2`. Removing a workspace from the sidebar leaves its folder alone.

Files that you attach to a session are copied to its device.

You choose models on the main Mac. A new session on a device starts with the model, the agent preset and the teamwork setting that you chose there. Titles, subagents, and tasks that start on a device by themselves follow the main Mac's settings too. If a device has several main Macs, the latest change counts.

### From your phone

1. Turn on Tailscale on the phone and on the main Mac, in the same tailnet.
2. Install DSH Remote on the phone. [Development](#the-android-app) says how to build it.
3. On the **Remote** page, under **Phones**, choose **Add phone**. Scan the code with the app, or paste it. It works once, for 15 minutes, and only while the dialog is open.

The app shows the sessions of the main Mac and of all devices. You can start, stop, rename, pin and archive sessions, choose their model, queue messages, answer questions, approvals and plans, and attach photos, pictures and files, also from the share menu of other apps. A message can have 10 attachments, and a file 50 MB.

The phone talks to the main Mac only, so that Mac has to be awake, with DSH open. The app does not notify you: it shows what happens while it is open.

**Remove** on the **Remote** page locks a phone out at once. Do that if you lose it.

### When one of the computers is away

| What happens | Result |
| --- | --- |
| The main Mac sleeps, is offline, or DSH is closed | Threads that need the model wait, and go on by themselves once it is back. |
| The same, with **Keep working while … is offline** turned on | Threads go on. The device has a copy of your provider keys and reaches the providers by itself. |
| A thread needs an approval or an answer | It waits for you. |
| The device is offline | Its workspaces stay in the sidebar and say so. |
| The device restarted | Its threads go on once somebody has logged in there, on Linux right away. If it restarts again within seconds, they wait for a word from you. |

A provider that you signed in to, such as a DeepSeek account, and one that another plugin adds, work only inside DSH on the main Mac. Devices use them through there, so sessions with their models wait while the main Mac is away.

The subscriptions of [Quota](../Quota/README.md) are an exception. With **Keep working while … is offline**, the device gets a pass for them, and sessions go on: with Codex for 5 to 10 days, with Grok for 3 to 6 hours. A login that Quota follows in the Codex app may end sooner. The Remote page shows until when. Then the sessions wait, because only the main Mac can renew a sign-in: that works once, so a second computer that did it would end the sign-in on both. Quota does not count what a device uses alone. A device only gets passes for the subscriptions that the question named: after you add one, or if you agreed before 0.4.0, turn it off and on again.

A provider at a `localhost` address, such as a local proxy, runs on the main Mac only. To keep working without the main Mac, a device needs that program too, at the same address.

A provider at another private address, such as `192.168.1.50`, is asked through the main Mac as long as that can reach it, because the device may be in another network.

When the main Mac cannot help, a device uses such an address itself, if it recognizes a provider there. For that it asks for `/models` or `/v1/models` without a key, and expects a list, or an error 401 or 403 in JSON.

A Mac stays awake while it is plugged in, and always while a thread works. Closing the lid of a laptop still puts it to sleep. A Linux computer follows its own settings: turn off that it suspends by itself.

## On the device

The program is `~/.local/bin/dsh-remote`. If Terminal does not find `dsh-remote`, use the full path. `dsh-remote setup` shows the line that changes this for good.

| Command | Purpose |
| --- | --- |
| `dsh-remote status` | What it is doing, and which main Macs it knows |
| `dsh-remote projects` | The project folders with their sizes, and anything else that lies among them |
| `dsh-remote clean [--apply]` | How much the downloads of threads take, and delete them |
| `dsh-remote doctor` | Look for problems |
| `dsh-remote logs [-f]` | The logs |
| `dsh-remote pair` | A new code, to connect another main Mac |
| `dsh-remote unpair [NAME]` | Forget a main Mac, and delete what it sent |
| `dsh-remote stop`, `start` | Stop until the next login (on Linux until the next restart), and start again |
| `dsh-remote setup [OPTIONS]` | Change the name, the projects folder, the port or the sleep behavior. After a change of the port, enter the code it shows under **Add device** |
| `dsh-remote uninstall [--purge]` | Remove it. Project folders always stay; `--purge` also deletes threads and settings |

### Order

Threads on a device follow these rules, which DSH gives them at the start:

- Everything of a project is in its folder, and nothing else is. No second project inside, no backup copies, no leftover logs.
- Scratch work goes outside, into a folder that CleanOS tracks. Without CleanOS it goes to `/tmp/ai-development/<project>-<purpose>`, on Linux to `~/.cache/dsh-remote/scratch/<project>-<purpose>`, and is deleted at the end.
- Servers, containers and simulators are stopped before the thread finishes, except a server that you should look at.

Your own `~/.dsh/AGENTS.md`, `~/.agents/AGENTS.md` and `~/.config/ai-development/maintenance-policy.md` are sent from the main Mac, so the same rules apply there. Changes follow within a minute. A policy that the device has already comes first.

Package downloads of all threads (npm, Cargo, pip and others) share one folder, `~/Library/Caches/dsh-remote`, or `~/.cache/dsh-remote` on Linux, instead of filling the home folder. Your settings and sign-ins for Cargo and Gradle still apply.

Everything else is in `~/Library/Application Support/dsh-remote`, or `~/.local/state/dsh-remote` on Linux.

## Security

- A paired main Mac can do everything on the device that you can do there. Pair only your own computers.
- To set a device up over SSH, the main Mac runs its own `ssh`, with your keys and your `~/.ssh/config`. What you enter goes to `ssh` and nowhere else.
- A main Mac can replace `dsh-remote` on a device, with a newer version only.
- The connection is direct, without an account or a server in between. It uses TLS 1.3, and each end accepts only the key it saw while pairing. A code works once, for 15 minutes.
- A device does not get your provider keys. Its requests go through the main Mac, which adds them. Only **Keep working while … is offline** copies the keys, and passes for the subscriptions of Quota that end by themselves, to a file that only your account can read. What renews a sign-in never leaves the main Mac. Turning it off, or removing the device, deletes them there. A device that is away does so once it connects again or, if you removed it, once you run the command there that DSH shows you.
- Threads run in DSH's sandbox. They can write to their workspace, to the shared downloads and to the temporary folders of the system. Anything else needs your approval, as usual.
- A paired phone sees every session, can send messages in it, and can approve what its agent asks for. So whoever holds the unlocked phone can have commands run on your computers. It cannot read provider keys, change settings, or open terminals: the main Mac passes on only the calls that the app needs.
- For phones, the main Mac listens on port 47801, or another free one, on its Tailscale address only, and only while a phone is paired or being added. It uses TLS 1.3, and each end accepts only the key it saw while pairing. The phone's key is made in Android's key store and cannot be copied from there.
- A device listens on port 47800, or the next free one, in every network it is in. `dsh-remote setup --listen ADDRESS` limits that to one address, for example the one in your tailnet.

## Limits

- A workspace on a device has one folder. You can add more folders only to a workspace of the main Mac.
- MCP servers, skills, your own agent presets and other plugins of the main Mac are not on a device, and a plugin that counts requests may not see those of a device. Its DSH has a home of its own, `~/Library/Application Support/dsh-remote/child/dsh`.
- Web search on a device needs `DEEPSEEK_API_KEY` in the login shell there.
- An HTTP proxy that you set up for DSH, for example with `HTTPS_PROXY`, is not used for the AI requests of devices. They go out directly.
- A `localhost` address of a device does not open on the main Mac. Threads are told to give you one that does.
- Files of a device cannot be shown in Finder or opened in an app on the main Mac.
- DSH's experimental plugins that show a timeline, translate reasoning, read aloud or work with Git forges leave out the sessions of a device.

## Update and remove

To update the main Mac, choose **Update** in DSH's **Discover**. For a package that you built, uninstall the plugin, then install the new package. Devices, icons and choices are kept.

Devices then update themselves: the main Mac sends each one the new `dsh-remote`, and the device installs it once no session works there. Where that is not possible, for example because the firewall of a Mac would ask on its screen first, the **Remote** page says so. Set such a device up again with **Add device**. It keeps everything.

To remove a device, choose **Remove…** in its menu on the **Remote** page, and run `~/.local/bin/dsh-remote uninstall` on it.

## Linux

`dsh-remote` is a service of your account in systemd, `dsh-remote.service`. If something is missing on a Linux computer, the **Remote** page and `dsh-remote doctor` show the command to enter:

- **After you log out.** systemd ends the services of an account with its last login, also one over SSH. Setup allows `dsh-remote` to go on. Where that needs an administrator, enter `sudo loginctl enable-linger` with the number that is shown.
- **Commands of threads.** DSH confines them with Landlock, which is part of most kernels, or with bubblewrap. Raspberry Pi OS needs the second one: `sudo apt install bubblewrap`.

A firewall on the device has to let the main Mac in, for example with `sudo ufw allow 47800/tcp`.

A Linux without systemd cannot be set up over SSH. Run the command from **Add device** there, and keep `dsh-remote serve` running. Alpine does not work, because DSH needs glibc.

## Development

| Path | Contents |
| --- | --- |
| `src/child` | The service on a device: pairing, projects, rules for threads, the way to the providers |
| `src/dsh` | Finds, starts and talks to DSH |
| `src/hub` | The main Mac's end of the connections. The plugin starts it |
| `src/child/hosted.mjs` | A plugin for the DSH of a device: the providers that work only on the main Mac, and what they lend through the service `quotaLoans` |
| `plugin/lib/index.js` | Host half of the plugin. It merges the devices into the DSH of the main Mac |
| `plugin/lib/client.js` | Page half: icons, dialogs, the Remote page |
| `src/hub/phone.rs` | The way in for phones: pairing and the connection |
| `plugin/lib/phones.js` | Which calls phones may make |
| `android` | The app DSH Remote for Android |
| `tests/e2e` | Whole days with real DSH hosts, in a temporary folder, with a model that belongs to the tests |

```sh
cargo test
(cd plugin && npm test)
cargo build && DSH_REMOTE_PROGRAM="$PWD/target/debug/dsh-remote" node --test tests/e2e/*.test.mjs
```

The end-to-end tests need the DSH app. `install.test.mjs` starts a login service for about a minute, and refuses to run on a Mac where `dsh-remote` is installed. It tests updates only if `DSH_REMOTE_OLDER` names a build with a lower version number. `linux.test.mjs` needs a real Linux computer, and says at its top how to name one.

### The Android app

It needs JDK 21 and the Android SDK. Name the SDK in `ANDROID_HOME`.

```sh
cd android
./gradlew :app:testDebugUnitTest
./gradlew :app:assembleRelease
```

Android installs only signed apps, and updates an app only with the key that signed it before. Keep that key outside this repository, and keep a copy: without it, the app has to be uninstalled before a new version can be installed. `keytool -genkeypair -keystore FILE -alias dsh-remote -keyalg EC -groupname secp256r1 -validity 10000` makes one. Name the file in `DSH_REMOTE_ANDROID_KEY` and its password in `DSH_REMOTE_ANDROID_KEY_PASSWORD`, and the build signs `android/app/build/outputs/apk/release/app-release.apk`. Raise `versionCode` for every version that you install.

DSH has no public interface for this, so a new version of DSH can break it. After an update, run the end-to-end tests: they use the installed app. The versions that the plugin accepts are in `plugin/package.json` under `engines`, and the oldest one for devices, which is also the one they download, is in `src/dsh/runtime.rs`.
