//! Answers the requests of the plugin's host half.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock, PoisonError};

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::git::Git;
use crate::guard::Around;
use crate::names::Own;
use crate::project::{Answer, Ask, Options, check};
use crate::scratch::{self, Gone, Scratch, Stray};
use crate::{Failure, Result, delete, removal};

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
}

#[derive(Deserialize)]
struct Look {
    #[serde(flatten)]
    about: About,
    #[serde(default)]
    quick: bool,
}

#[derive(Deserialize)]
struct Remove {
    #[serde(flatten)]
    about: About,
    seen: String,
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

impl Core {
    pub fn open(places: Places) -> Result<Self> {
        let Places { work, scratch } = places;
        fs::create_dir_all(&work)
            .map_err(|error| Failure::new("internal", format!("Squeaky cannot use {}: {error}", work.display())))?;
        let core = Self {
            git: OnceLock::new(),
            work,
            scratch: Scratch::at(scratch),
            looking: Turns::new(4),
            removing: Turns::new(1),
        };
        core.tidy();
        Ok(core)
    }

    /// Delete what an earlier run could not finish.
    fn tidy(&self) {
        delete::finish(&self.aside());
        self.scratch.finish();
        for entry in fs::read_dir(self.workshop()).into_iter().flatten().flatten() {
            // The number in the name is the program that made it.
            let maker = entry.file_name().to_string_lossy().split('-').nth(1).and_then(|number| number.parse().ok());
            if maker.is_some_and(scratch::ended) {
                let _ = delete::delete(&entry.path());
            }
        }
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
                let Look { about, quick } = read(params)?;
                let _turn = self.looking.take();
                about.with(&self.workshop(), |path, options| {
                    answer(check(self.git()?, path, &Options { quick, ask: options.ask.clone(), ..*options })?)
                })
            }
            "remove" => {
                let Remove { about, seen } = read(params)?;
                let _turn = self.removing.take();
                about.with(&self.workshop(), |path, options| {
                    answer(removal::remove(self.git()?, path, &seen, options, &self.aside())?)
                })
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
        look(&self.path, &Options { own: &own, ask, around: &around, quick: false, workshop })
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
