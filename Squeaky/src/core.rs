//! Answers the requests of the plugin's host half.

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock, PoisonError};
use std::time::Duration;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::delete::{self, Sweeper};
use crate::git::Git;
use crate::guard::Around;
use crate::names::Own;
use crate::project::{Ask, Options, check};
use crate::report::Answer;
use crate::scratch::{self, Gone, Scratch, Stray};
use crate::{Failure, Result, removal};

/// Nobody asks any more what became of a removal that is longer ago.
const RECEIPTS: Duration = Duration::from_secs(30 * 86_400);

/// Where the engine keeps what it needs for a moment.
#[derive(Clone, Debug)]
pub struct Places {
    /// Its own folder. Nothing in it has to last.
    pub work: PathBuf,
    /// The folder with the folders of threads.
    pub scratch: PathBuf,
}

pub struct Core {
    git: OnceLock<Git>,
    work: PathBuf,
    scratch: Scratch,
    /// Looking at projects is a lot of work for the disk.
    looking: Turns,
    /// Two removals at once could get in each other's way.
    removing: Turns,
    sweeper: Sweeper,
}

/// What a request about a project says.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct About {
    path: PathBuf,
    /// Names the user added to those that stay out of Git.
    #[serde(default)]
    own: Vec<String>,
    /// The folders of all projects.
    #[serde(default)]
    projects: Vec<PathBuf>,
    dsh: Option<PathBuf>,
    /// Those of the last report, unless the servers should be asked in any case.
    answers: Option<Vec<Answer>>,
    /// Servers that did not answer a moment ago, and are not asked again.
    #[serde(default)]
    quiet: Vec<String>,
}

#[derive(Deserialize)]
struct Look {
    #[serde(flatten)]
    about: About,
    #[serde(default)]
    quick: bool,
    /// Only what is on this computer matters, so no server is asked.
    #[serde(default)]
    local: bool,
}

#[derive(Deserialize)]
struct Remove {
    #[serde(flatten)]
    about: About,
    seen: String,
    /// Under this name `outcome` tells later what was done, also after a crash.
    receipt: Option<String>,
}

#[derive(Deserialize)]
struct Receipt {
    receipt: String,
}

#[derive(Deserialize)]
struct Named {
    #[serde(flatten)]
    about: About,
    names: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct Restore {
    from: PathBuf,
    to: PathBuf,
    inode: Option<String>,
}

#[derive(Deserialize)]
struct Threads {
    names: Vec<String>,
}

#[derive(Deserialize)]
struct Strays {
    files: Vec<Stray>,
    roots: Vec<PathBuf>,
}

#[derive(Deserialize)]
struct Leftovers {
    root: PathBuf,
    clear: bool,
}

fn read<T: DeserializeOwned>(params: Value) -> Result<T> {
    serde_json::from_value(params).map_err(|error| Failure::new("invalid", error.to_string()))
}

fn answer(value: impl serde::Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(|error| Failure::new("internal", error.to_string()))
}

/// Write a file in one step, so that nobody finds half of it.
fn write(file: &Path, value: &impl serde::Serialize) -> io::Result<()> {
    if let Some(folder) = file.parent() {
        fs::create_dir_all(folder)?;
    }
    let new = file.with_extension("new");
    let mut writing = fs::File::create(&new)?;
    writing.write_all(&serde_json::to_vec(value)?)?;
    writing.sync_all()?;
    fs::rename(new, file)
}

impl Core {
    pub fn open(places: Places) -> Result<Self> {
        let Places { work, scratch } = places;
        // What is in here tells about projects, which is nobody else's business.
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&work)
            .map_err(|error| Failure::new("internal", format!("Squeaky cannot use {}: {error}", work.display())))?;
        let core = Self {
            git: OnceLock::new(),
            work,
            scratch: Scratch::at(scratch),
            looking: Turns::new(4),
            removing: Turns::new(1),
            sweeper: Sweeper::start(),
        };
        // A large folder takes a while, and DSH waits for the first answer.
        core.rest().into_iter().for_each(|path| core.sweeper.add(path));
        Ok(core)
    }

    /// Whether something is still being deleted that nobody waits for.
    pub fn is_sweeping(&self) -> bool {
        self.sweeper.is_busy()
    }

    /// What an earlier run could not finish, or is of no more use.
    fn rest(&self) -> Vec<PathBuf> {
        let in_folder = |folder: PathBuf| fs::read_dir(folder).into_iter().flatten().flatten();
        let is_old = |entry: &fs::DirEntry| {
            let written = entry.metadata().and_then(|about| about.modified()).ok();
            written.and_then(|time| time.elapsed().ok()).is_some_and(|age| age > RECEIPTS)
        };
        let servers = in_folder(self.workshop()).filter(delete::is_left);
        let receipts = in_folder(self.work.join("receipts")).filter(is_old);
        let mut rest: Vec<_> = servers.chain(receipts).map(|entry| entry.path()).collect();
        rest.extend(delete::rest(&self.aside()));
        rest.extend(self.scratch.rest());
        rest
    }

    fn receipt(&self, name: &str) -> Result<PathBuf> {
        let good =
            (1..=64).contains(&name.len()) && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
        if !good {
            return Err(Failure::new("invalid", "This is not the name of a receipt"));
        }
        Ok(self.work.join("receipts").join(format!("{name}.json")))
    }

    fn aside(&self) -> PathBuf {
        self.work.join("gone")
    }

    fn workshop(&self) -> PathBuf {
        self.work.join("servers")
    }

    fn git(&self) -> Result<&Git> {
        // Asked again each time without one: somebody may install it now.
        if let Some(git) = self.git.get() { Ok(git) } else { Git::find().map(|git| self.git.get_or_init(|| git)) }
    }

    /// Whether a request removes something, so that it should not be cut off.
    pub fn changes(method: &str) -> bool {
        matches!(method, "remove" | "clear" | "discard" | "restore" | "scratch.close" | "strays" | "leftovers")
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value> {
        match method {
            "check" => {
                let Look { about, quick, local } = read(params)?;
                let _turn = self.looking.take();
                about.with(&self.workshop(), |path, options| {
                    let ask = if local { Ask::Never } else { options.ask.clone() };
                    answer(check(self.git()?, path, &Options { quick, ask, ..*options })?)
                })
            }
            "remove" => {
                let Remove { about, seen, receipt } = read(params)?;
                let receipt = receipt.map(|name| self.receipt(&name)).transpose()?;
                let _turn = self.removing.take();
                about.with(&self.workshop(), |path, options| {
                    let (removed, caches) = removal::remove(self.git()?, path, &seen, options, &self.aside())?;
                    // Without it, only the place in the Trash would be unknown after a crash.
                    let _ = receipt.map_or(Ok(()), |file| write(&file, &removed));
                    caches.into_iter().for_each(|cache| self.sweeper.add(cache));
                    answer(removed)
                })
            }
            // What the answer to `remove` was. Nothing: it was not moved.
            "outcome" => {
                let Receipt { receipt } = read(params)?;
                let file = self.receipt(&receipt)?;
                let _turn = self.removing.take();
                answer(fs::read(file).ok().and_then(|text| serde_json::from_slice::<Value>(&text).ok()))
            }
            "clear" => {
                let Named { about, names } = read(params)?;
                let _turn = self.removing.take();
                about.with(&self.workshop(), |path, options| {
                    answer(removal::clear(self.git()?, path, names.as_deref(), options, &self.aside())?)
                })
            }
            "discard" => {
                let Named { about, names } = read(params)?;
                let _turn = self.removing.take();
                about.with(&self.workshop(), |path, options| {
                    answer(removal::discard(self.git()?, path, &names.unwrap_or_default(), options)?)
                })
            }
            "restore" => {
                let Restore { from, to, inode } = read(params)?;
                let _turn = self.removing.take();
                removal::restore(&from, &to, inode.as_deref()).map(|()| Value::Null)
            }
            "scratch.open" => {
                let Threads { names } = read(params)?;
                answer(names.iter().map(|name| self.scratch.open(name)).collect::<Result<Vec<_>>>()?)
            }
            "scratch.close" => {
                let Threads { names } = read(params)?;
                let mut gone = Gone::default();
                for name in names {
                    let one = self.scratch.close(&name)?;
                    gone.count += one.count;
                    gone.bytes += one.bytes;
                }
                answer(gone)
            }
            "scratch.list" => answer(self.scratch.list()),
            "strays" => {
                let Strays { files, roots } = read(params)?;
                answer(scratch::remove_strays(&files, &roots))
            }
            "leftovers" => {
                let Leftovers { root, clear } = read(params)?;
                answer(scratch::leftovers(&root, clear))
            }
            "about" => Ok(json!({ "version": env!("CARGO_PKG_VERSION"), "git": self.git().is_ok() })),
            _ => Err(Failure::new("invalid", format!("There is no method {method}"))),
        }
    }
}

impl About {
    fn with<T>(self, workshop: &Path, look: impl FnOnce(&Path, &Options) -> Result<T>) -> Result<T> {
        let own = Own::new(&self.own);
        let around = Around { dsh: self.dsh, projects: self.projects };
        let ask = self.answers.map_or(Ask::Always, Ask::Unless);
        look(&self.path, &Options { own: &own, ask, quiet: &self.quiet, around: &around, quick: false, workshop })
    }
}

/// Lets only so many at a time.
struct Turns {
    free: Mutex<usize>,
    given: Condvar,
}

struct Turn<'a>(&'a Turns);

impl Turns {
    fn new(count: usize) -> Self {
        Self { free: Mutex::new(count), given: Condvar::new() }
    }

    fn take(&self) -> Turn<'_> {
        let free = self.free.lock().unwrap_or_else(PoisonError::into_inner);
        let mut free = self.given.wait_while(free, |free| *free == 0).unwrap_or_else(PoisonError::into_inner);
        *free -= 1;
        Turn(self)
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        *self.0.free.lock().unwrap_or_else(PoisonError::into_inner) += 1;
        self.0.given.notify_one();
    }
}
