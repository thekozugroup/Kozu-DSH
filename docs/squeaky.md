<div align="center">
  <img src="../Squeaky/plugin/icon.svg" width="96" height="96" alt="Squeaky" />
  <h1>Squeaky</h1>
  <p>A tidy computer without lost work, from inside DeepSeek Harness.</p>
  <a href="#install">Install</a> · <a href="#set-up">Set up</a> · <a href="#use">Use</a> · <a href="#good-to-know">Good to know</a> · <a href="../README.md">All plugins</a>
</div>

<br />

**Squeaky** shows which of your projects in DeepSeek Harness (DSH) are fully committed and pushed, and lets you remove the ones you no longer need on this Mac. It also keeps the temporary files of threads out of your projects, clears caches, and can remove old archived threads and projects at regular times.

<div align="center">
  <img src="images/squeaky-projects.png" alt="Squeaky's list of projects in Settings, with sample data" width="760" />
</div>

## What counts as backed up

| Part of a project | It counts as backed up when |
| --- | --- |
| **Files** | Nothing is changed or new, also in projects inside it |
| **Commits** | Every commit of every branch and tag is on a server such as GitHub, and nothing is stashed. Squeaky asks the server itself |
| **Private files** | Always. Keys, passwords, `.env` files, address books, mailboxes and database dumps never belong in Git. Squeaky lists them, because they are only on this Mac |
| **Ignored files** | Always. They are what `.gitignore` leaves out. Squeaky lists them too, except caches |

What cannot be checked, for example while you are offline, does not count as backed up.

## Install

In DeepSeek Harness, open **Plugins**, then **Discover**, and choose **Install** beside **Squeaky**. The first time, [add the address of these plugins](../README.md#install-inside-deepseek-harness) there.

Or quit DSH and paste this into **Terminal**:

```bash
curl -fsSL https://raw.githubusercontent.com/thekozugroup/Kozu-DSH/plugins/install.sh | sh -s squeaky
```

[Before you install](../README.md#before-you-install) lists what your Mac needs.

**Squeaky** is then in DSH's **Settings**. It gives every thread a temporary folder, and deletes that folder with the thread. It removes nothing else until you ask for it or turn on regular cleanup.

## Set up

### 1. Turn on Scrub mode

1. Open **Settings**, then **Squeaky**.
2. Switch on **Scrub mode**.

Squeaky then looks at every project. A check mark appears beside each thread whose project is fully backed up. Rest the pointer on a thread to read more.

<div align="center">
  <img src="images/squeaky-sidebar.png" alt="Check marks beside threads in the sidebar, with sample data" width="380" />
</div>

### 2. Add private names of your own

Squeaky knows the usual names of private files. If you have others that must never go into Git, choose **Edit…** beside **Private names**. For example, `customers-*.csv` stands for every file with a name that starts and ends like this.

### 3. Choose what is cleaned up by itself

Open the **Cleanup** tab, and choose how often under **Clean up**. It is set to **Never** until you change it.

| Setting | What goes |
| --- | --- |
| **Delete archived threads** | Threads you archived that long ago. They are deleted for good |
| **Remove archived projects** | Projects whose threads were all archived that long ago. They go to the Trash, but only if they are fully backed up and no file is only on this Mac |
| **Clear caches** | Caches of projects you have not used for that long, such as `node_modules`. Your tools make them again |

**Clean up…** shows what would go now, and asks before it does anything.

<div align="center">
  <img src="images/squeaky-cleanup.png" alt="The Cleanup tab, with sample data" width="760" />
</div>

## Use

### Projects

- **See what is missing.** The line under a project's name says what is only on this Mac. The arrow beside it opens the last commit, the last push, and what the server has.
- **Back a project up.** Open its **…** menu and choose **Back up in a new thread…**. The message to the agent is written for you. Read it, then send it.
- **Tell Squeaky that a new file is private.** Open the details of the project and choose **Count as private…** beside **New files**.
- **Remove projects.** Select them under **Backed up** and choose **Move to Trash…**, or press **Command-Delete**. Squeaky checks them once more before they go. Their threads are archived, and their caches are deleted right away.
- **Bring one back.** Choose **Undo** in the message, or press **Command-Z** while you see it. Later, choose **Put back** under **Recently removed**. Its threads come back too.
- **Bring one back after you emptied the Trash.** Under **Recently removed**, open its **…** menu, choose **Copy clone command**, and paste the command into **Terminal**. Then choose **Put back**, and its threads return.

### Temporary files and caches

- **Temporary folders.** Every thread has one, and the agent is asked to keep its scratch files there. The folder is deleted ten minutes after you archive the thread. **Clear** beside **Temporary files of threads** on the **Cleanup** tab empties those of all threads that are not working.
- **Throwaway scripts.** Switch on **Clear away throwaway scripts**. When you archive a thread, files that it made in the system's temporary folder then go to the Trash. So do files that it made in a project, if they are not in Git and their names look like a test, such as `tmp_check.py`.
- **Caches.** Choose **Clear…** beside **Caches of projects** on the **Cleanup** tab, and pick the projects. For a single one, open its **…** menu and choose **Clear caches**.

## Good to know

- **Save private files first.** Before a project goes, Squeaky names what is only on this Mac, such as `.env` files and tags you never pushed. It goes to the Trash with the project, and a clone does not bring it back.
- **Deleted threads do not come back.** Only regular cleanup deletes threads. Removing a project archives them.
- **The space is free once you empty the Trash.** Squeaky never does that.
- **macOS can keep the Trash to itself.** Then only Finder may take a project out again. Squeaky opens Finder and shows you the folder. Drag it back to where it was, and its threads return by themselves.
- **Files are recognized by their names.** Squeaky does not read what is in them.
- **Some projects always stay:** your home folder and its main folders, whole disks, folders that hold another project, and any project in which a program or a thread is working.
- **Projects on other computers** that you added with [Remote](remote.md) are not checked.

## If something is wrong

| You see | Do this |
| --- | --- |
| … **cannot be reached** | Check your connection, then choose **Check again** |
| … **did not let Git in** | Run `git fetch` in the project's folder in **Terminal**, and sign in there. Then choose **Check again** |
| **Git is missing on this Mac** | Run `xcode-select --install` in **Terminal** |
| **It is in use by** … | Quit that program. For a shell such as `zsh`, close the Terminal window that is open in the folder |
| **Squeaky's helper is not running** | Quit DSH and open it again |

## Update and remove

To update, choose **Update** beside **Squeaky** in [Discover](../README.md#updates). Settings and the list of removed projects are kept.

To remove Squeaky:

1. Under **Recently removed**, choose **Put back** for each project you still want. The others stay in the Trash.
2. On the **Cleanup** tab, choose **Clear** beside **Temporary files of threads**.
3. Open **Plugins**, **Squeaky**, and choose **Uninstall** in the **…** menu.
4. What Squeaky wrote down stays in `~/.dsh/data/squeaky` and `~/.dsh/cache/squeaky`. You can delete both folders.

---

For developers: [how Squeaky is built](../Squeaky/README.md).
