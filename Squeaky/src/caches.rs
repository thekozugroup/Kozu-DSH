//! Folders that a project's own tools make again: which ones, and how that is
//! known. A name alone proves nothing, so each needs the file that rebuilds it.

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::names::{Own, fits, secret};

/// Where the proof for a folder has to be.
enum Proof {
    /// One of these next to the folder.
    Beside(&'static [&'static str]),
    /// This in the folder, and one of those next to it.
    Inside(&'static str, &'static [&'static str]),
    /// The name says it all: no person makes a folder with it.
    Name,
}

use Proof::{Beside, Inside, Name};

const SCRIPT: &[&str] = &["package.json"];
const GRADLE: &[&str] = &["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"];
const PYTHON: &[&str] = &[
    "pyproject.toml",
    "requirements.txt",
    "requirements*.txt",
    "Pipfile",
    "Pipfile.lock",
    "setup.py",
    "setup.cfg",
    "environment.yml",
    "poetry.lock",
    "uv.lock",
];
const XCODE: &[&str] = &["Package.swift", "*.xcodeproj", "*.xcworkspace", "Podfile"];

const RULES: &[(&str, Proof)] = &[
    ("node_modules", Beside(SCRIPT)),
    ("bower_components", Beside(&["bower.json"])),
    (".next", Beside(SCRIPT)),
    (".nuxt", Beside(SCRIPT)),
    (".output", Beside(SCRIPT)),
    (".turbo", Beside(SCRIPT)),
    (".svelte-kit", Beside(SCRIPT)),
    (".astro", Beside(SCRIPT)),
    (".angular", Beside(SCRIPT)),
    (".parcel-cache", Beside(SCRIPT)),
    (".vite", Beside(SCRIPT)),
    (".docusaurus", Beside(SCRIPT)),
    (".expo", Beside(SCRIPT)),
    (".nyc_output", Beside(SCRIPT)),
    ("storybook-static", Beside(SCRIPT)),
    ("coverage", Inside("coverage-final.json", SCRIPT)),
    ("coverage", Inside("lcov.info", SCRIPT)),
    ("target", Inside("CACHEDIR.TAG", &["Cargo.toml"])),
    ("target", Beside(&["pom.xml", "build.sbt"])),
    (".venv", Inside("pyvenv.cfg", PYTHON)),
    ("venv", Inside("pyvenv.cfg", PYTHON)),
    ("env", Inside("pyvenv.cfg", PYTHON)),
    ("__pycache__", Name),
    (".pytest_cache", Name),
    (".mypy_cache", Name),
    (".ruff_cache", Name),
    (".ipynb_checkpoints", Name),
    (".tox", Name),
    (".nox", Name),
    (".gradle", Beside(GRADLE)),
    (".cxx", Beside(GRADLE)),
    ("build", Beside(&["build.gradle", "build.gradle.kts", "pubspec.yaml"])),
    ("Pods", Beside(&["Podfile.lock"])),
    (".build", Beside(&["Package.swift"])),
    ("DerivedData", Beside(XCODE)),
    (".dart_tool", Beside(&["pubspec.yaml"])),
    ("_build", Beside(&["mix.exs", "dune-project"])),
    ("elm-stuff", Beside(&["elm.json"])),
    (".zig-cache", Beside(&["build.zig"])),
    ("zig-cache", Beside(&["build.zig"])),
    ("zig-out", Beside(&["build.zig"])),
    (".stack-work", Beside(&["stack.yaml"])),
    ("dist-newstyle", Beside(&["cabal.project", "*.cabal"])),
    ("cmake-build-*", Inside("CMakeCache.txt", &["CMakeLists.txt"])),
];

/// Whether `name`, a folder at `path`, is made by the tools of the project. The
/// other names in the same folder are the proof. Git has to ignore it as well,
/// which is asked elsewhere.
pub fn rebuildable(name: &str, path: &Path, beside: &HashSet<String>) -> bool {
    let near = |names: &[&str]| {
        names.iter().any(|name| {
            if name.contains('*') { beside.iter().any(|other| fits(name, other)) } else { beside.contains(*name) }
        })
    };
    RULES.iter().filter(|(rule, _)| fits(rule, name)).any(|(_, proof)| match proof {
        Beside(names) => near(names),
        Inside(file, names) => path.join(file).is_file() && near(names),
        Name => true,
    })
}

/// Whether a folder with this name can be one of them.
pub fn named(name: &str) -> bool {
    RULES.iter().any(|(rule, _)| fits(rule, name))
}

/// Files that a person makes, and no tool puts at the top of its folder.
const FOREIGN: &[&str] = &[
    "*.doc",
    "*.docx",
    "*.xls",
    "*.xlsx",
    "*.ppt",
    "*.pptx",
    "*.pages",
    "*.numbers",
    "*.key",
    "*.odt",
    "*.ods",
    "*.odp",
    "*.rtf",
    "*.pdf",
    "*.psd",
    "*.ai",
    "*.sketch",
    "*.fig",
    "*.blend",
    "*.mov",
    "*.heic",
];

/// Whether a file right in one of these folders shows that a person used it.
pub fn foreign(name: &str) -> bool {
    let lower = name.to_lowercase();
    FOREIGN.iter().any(|pattern| fits(pattern, &lower)) || secret(name, None, &Own::default()).is_some()
}

/// Whether a repository, by its path in the project, is a copy that a package
/// manager keeps for itself.
pub fn managed(path: &Path) -> bool {
    let mut names = path.iter().rev().skip(1);
    names.next().is_some_and(|name| name == "checkouts" || name == "repositories")
        && names.next().is_some_and(|name| name == ".build")
}

/// Whether the tool that made a folder says itself that it is a cache.
/// See <https://bford.info/cachedir/>.
pub fn tagged(folder: &Path) -> bool {
    const SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";
    let tag = folder.join("CACHEDIR.TAG");
    if !tag.symlink_metadata().is_ok_and(|file| file.is_file()) {
        return false;
    }
    let mut start = [0; SIGNATURE.len()];
    fs::File::open(tag).and_then(|mut file| file.read_exact(&mut start)).is_ok() && start == SIGNATURE
}

/// The folders in which Xcode keeps what it builds from a project, outside of
/// it. Each has a file that says which project it is for.
pub fn xcode(project: &Path) -> Vec<PathBuf> {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from).filter(|home| home.is_absolute()) else {
        return Vec::new();
    };
    let folders = fs::read_dir(home.join("Library/Developer/Xcode/DerivedData"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path());
    let mut found: Vec<_> = folders
        .filter(|folder| fs::symlink_metadata(folder).is_ok_and(|about| about.is_dir()))
        .filter(|folder| {
            fs::read_to_string(folder.join("info.plist"))
                .is_ok_and(|text| workspace(&text).is_some_and(|path| Path::new(&path).starts_with(project)))
        })
        .collect();
    found.sort();
    found
}

fn workspace(plist: &str) -> Option<String> {
    let rest = plist.split_once("<key>WorkspacePath</key>")?.1.trim_start().strip_prefix("<string>")?;
    let path = rest.split_once("</string>")?.0;
    Some(
        path.replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&amp;", "&"),
    )
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn names(names: &[&str]) -> HashSet<String> {
        names.iter().map(|name| (*name).to_owned()).collect()
    }

    #[test]
    fn a_name_needs_its_proof() {
        let folder = tempfile::tempdir().unwrap();
        let at = folder.path();
        assert!(rebuildable("node_modules", at, &names(&["package.json"])));
        assert!(!rebuildable("node_modules", at, &names(&["README.md"])));
        assert!(rebuildable("target", at, &names(&["pom.xml"])));
        assert!(!rebuildable("target", at, &names(&["Cargo.toml"])));
        assert!(!rebuildable("target", at, &names(&["package.json"])));
        assert!(rebuildable("DerivedData", at, &names(&["App.xcodeproj"])));
        assert!(rebuildable("__pycache__", at, &names(&[])));
        for own in ["dist", "data", "out", "vendor", "bin", "Target"] {
            assert!(!rebuildable(own, at, &names(&["package.json", "Cargo.toml"])), "{own}");
        }
    }

    #[test]
    fn an_environment_needs_the_list_of_what_was_in_it() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("pyvenv.cfg"), "").unwrap();
        assert!(rebuildable(".venv", folder.path(), &names(&["requirements-dev.txt"])));
        assert!(!rebuildable(".venv", folder.path(), &names(&["main.py"])));
        assert!(!rebuildable("env", &folder.path().join("missing"), &names(&["pyproject.toml"])));
    }

    #[test]
    fn xcode_says_which_project_a_folder_is_for() {
        let plist = "<dict>\n\t<key>LastAccessedDate</key>\n\t<date>2026-10-04T07:49:39Z</date>\n\t<key>WorkspacePath</key>\n\t<string>/Users/alex/dev/Salt &amp; Sea/App.xcodeproj</string>\n</dict>";
        assert_eq!(workspace(plist).as_deref(), Some("/Users/alex/dev/Salt & Sea/App.xcodeproj"));
        assert_eq!(workspace("<dict><key>LastAccessedDate</key></dict>"), None);
    }

    #[test]
    fn a_folder_can_say_that_it_is_a_cache() {
        let folder = tempfile::tempdir().unwrap();
        assert!(!tagged(folder.path()));
        fs::write(folder.path().join("CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n# made by a test")
            .unwrap();
        assert!(tagged(folder.path()));
        fs::write(folder.path().join("CACHEDIR.TAG"), "Signature: something else entirely, and long enough to read")
            .unwrap();
        assert!(!tagged(folder.path()));
    }
}
