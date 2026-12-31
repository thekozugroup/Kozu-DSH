//! Folders that a project's own tools make again: which ones, and how that is
//! known. A name alone proves nothing, so each needs the file that rebuilds it,
//! and nothing in it may look like a person's own.

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::names::{Own, debris, fits, secret};

/// Where the proof for a folder has to be.
enum Proof {
    /// One of these next to the folder.
    Beside(&'static [&'static str]),
    /// This in the folder, and one of those next to it.
    Inside(&'static str, &'static [&'static str]),
    /// The name says it all: no person makes a folder with it.
    Name,
}

/// What the tool puts into its folder. Anything else there is somebody's own.
#[derive(Clone, Copy)]
enum Holds {
    /// Whatever it likes. Nobody else has a reason to use a folder with this name.
    Anything,
    /// Nothing but these.
    Only(&'static [&'static str]),
    /// A folder for each package.
    Packages,
    /// Neither documents nor data nor code, except in these folders.
    Results(&'static [&'static str]),
}

use Holds::{Anything, Only, Packages, Results};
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

const ENVIRONMENT: Holds = Only(&[
    "pyvenv.cfg",
    "bin",
    "include",
    "lib",
    "lib64",
    "share",
    "etc",
    "man",
    "src",
    "scripts",
    ".gitignore",
    ".lock",
    "cachedir.tag",
]);
const COMPILED: Holds = Results(&[
    "doc",
    "package",
    "tmp",
    "criterion",
    "nextest",
    "wheels",
    // Of Maven and sbt.
    "classes",
    "test-classes",
    "generated*",
    "*-reports",
    "maven-*",
    "site",
    "streams",
    "*resolution-cache",
]);
const BUILT: Holds = Results(&[
    "classes",
    "distributions",
    "docs",
    "dokka",
    "generated",
    "intermediates",
    "libs",
    "outputs",
    "reports",
    "resources",
    "test-results",
    "tmp",
    // Of Flutter.
    "*_assets",
    "web",
]);

const RULES: &[(&str, Proof, Holds)] = &[
    ("node_modules", Beside(SCRIPT), Packages),
    ("bower_components", Beside(&["bower.json"]), Packages),
    (".next", Beside(SCRIPT), Anything),
    (".nuxt", Beside(SCRIPT), Anything),
    (".output", Beside(SCRIPT), Anything),
    (".turbo", Beside(SCRIPT), Anything),
    (".svelte-kit", Beside(SCRIPT), Anything),
    (".astro", Beside(SCRIPT), Anything),
    (".angular", Beside(SCRIPT), Anything),
    (".parcel-cache", Beside(SCRIPT), Anything),
    (".vite", Beside(SCRIPT), Anything),
    (".docusaurus", Beside(SCRIPT), Anything),
    (".expo", Beside(SCRIPT), Anything),
    (".nyc_output", Beside(SCRIPT), Anything),
    ("storybook-static", Beside(SCRIPT), Anything),
    ("coverage", Inside("coverage-final.json", SCRIPT), Anything),
    ("coverage", Inside("lcov.info", SCRIPT), Anything),
    ("target", Inside("CACHEDIR.TAG", &["Cargo.toml"]), COMPILED),
    ("target", Beside(&["pom.xml", "build.sbt"]), COMPILED),
    (".venv", Inside("pyvenv.cfg", PYTHON), ENVIRONMENT),
    ("venv", Inside("pyvenv.cfg", PYTHON), ENVIRONMENT),
    ("env", Inside("pyvenv.cfg", PYTHON), ENVIRONMENT),
    ("__pycache__", Name, Only(&["*.pyc", "*.pyc.*", "*.pyo", "*.nbi", "*.nbc"])),
    (".pytest_cache", Name, Anything),
    (".mypy_cache", Name, Anything),
    (".ruff_cache", Name, Anything),
    (".tox", Name, Anything),
    (".nox", Name, Anything),
    (".gradle", Beside(GRADLE), Anything),
    (".cxx", Beside(GRADLE), Anything),
    ("build", Beside(&["build.gradle", "build.gradle.kts", "pubspec.yaml"]), BUILT),
    ("Pods", Beside(&["Podfile.lock"]), Anything),
    (".build", Beside(&["Package.swift"]), Anything),
    ("DerivedData", Beside(XCODE), Anything),
    (".dart_tool", Beside(&["pubspec.yaml"]), Anything),
    ("_build", Beside(&["mix.exs", "dune-project"]), Anything),
    ("elm-stuff", Beside(&["elm.json"]), Anything),
    (".zig-cache", Beside(&["build.zig"]), Anything),
    ("zig-cache", Beside(&["build.zig"]), Anything),
    ("zig-out", Beside(&["build.zig"]), Results(&["share", "docs", "include"])),
    (".stack-work", Beside(&["stack.yaml"]), Anything),
    ("dist-newstyle", Beside(&["cabal.project", "*.cabal"]), Anything),
    (
        "cmake-build-*",
        Inside("CMakeCache.txt", &["CMakeLists.txt"]),
        Results(&["CMakeFiles", "_deps", "Testing", "vcpkg_installed", "_CPack_Packages"]),
    ),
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
    RULES.iter().filter(|(rule, ..)| fits(rule, name)).any(|(_, proof, _)| match proof {
        Beside(names) => near(names),
        Inside(file, names) => path.join(file).is_file() && near(names),
        Name => true,
    })
}

/// Whether a folder with this name can be one of them.
pub fn named(name: &str) -> bool {
    RULES.iter().any(|(rule, ..)| fits(rule, name))
}

/// Endings of what a person makes, and no tool puts at the top of its folder.
const DOCUMENTS: &[&str] = &[
    "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "odt", "ods", "odp", "rtf", "pdf", "psd",
    "ai", "sketch", "fig", "blend", "mov", "heic",
];

/// Endings of what a person writes or collects. Some tools do too, but not everywhere.
const WORK: &[&str] = &[
    // Text.
    "md",
    "mdx",
    "txt",
    "rst",
    "adoc",
    "org",
    "tex",
    "bib",
    "epub", // Data.
    "csv",
    "tsv",
    "sqlite",
    "sqlite3",
    "db",
    "db3",
    "sql",
    "parquet",
    "feather",
    "arrow",
    "h5",
    "hdf5",
    "npy",
    "npz",
    "pkl",
    "pickle",
    "jsonl",
    "ndjson",
    "rds",
    "rdata",
    "mat",
    "pt",
    "pth",
    "ckpt",
    "safetensors",
    "onnx",
    "gguf",
    // Pictures, sound and shapes.
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "tif",
    "tiff",
    "bmp",
    "raw",
    "dng",
    "svg",
    "mp4",
    "m4v",
    "avi",
    "mkv",
    "webm",
    "mp3",
    "wav",
    "m4a",
    "flac",
    "stl",
    "step",
    "3mf",
    "glb",
    "usdz", // Archives.
    "zip",
    "tar",
    "gz",
    "tgz",
    "xz",
    "7z",
    "dmg", // Code.
    "ipynb",
    "py",
    "rs",
    "go",
    "swift",
    "java",
    "kt",
    "rb",
    "php",
    "ts",
    "tsx",
    "jsx",
    "vue",
    "svelte",
    "jl",
    "lua",
];

/// What a tool writes although its ending says something else.
const WRITTEN: &[&str] = &["cmakecache.txt", "install_manifest*.txt", "conan*"];

/// Whether what is in one of these folders shows that a person uses it too.
/// `within` is the folder right in it that these names are from, or nothing for
/// the names at the top.
pub fn used<'a>(name: &str, within: Option<&str>, entries: impl IntoIterator<Item = (&'a str, bool)>) -> bool {
    let holds = RULES.iter().find(|(rule, ..)| fits(rule, name)).map_or_else(
        // Any folder can say that it is a cache, also the one a program was tried out in.
        || if name.starts_with('.') { Anything } else { Results(&[]) },
        |(.., holds)| *holds,
    );
    let mut entries = entries.into_iter().filter(|(name, _)| !debris(name));
    let ends = |name: &str, ends: &[&str]| name.rsplit_once('.').is_some_and(|(_, end)| ends.contains(&end));
    let is_work =
        |name: &str| !name.starts_with('.') && ends(name, WORK) && !WRITTEN.iter().any(|pattern| fits(pattern, name));
    let Some(within) = within else {
        return entries.any(|(name, is_file)| {
            let lower = name.to_lowercase();
            is_file && (ends(&lower, DOCUMENTS) || secret(name, None, &Own::default()).is_some())
                || match holds {
                    Anything => false,
                    Only(names) => !names.iter().any(|pattern| fits(pattern, &lower)),
                    Packages => is_file && !name.starts_with('.'),
                    Results(_) => is_file && is_work(&lower),
                }
        });
    };
    match holds {
        Anything | Only(_) => false,
        // Every package has a list of what it is. The folder of a scope has nothing but folders.
        Packages => {
            let (mut files, mut list) = (false, false);
            for (name, is_file) in entries {
                files |= is_file;
                list |= name == "package.json" || name == ".bower.json" || name == "bower.json";
            }
            files && !list && !within.starts_with('.')
        }
        Results(own) => {
            !own.iter().any(|pattern| fits(pattern, within))
                && entries.any(|(name, is_file)| is_file && is_work(&name.to_lowercase()))
        }
    }
}

/// Whether the folders in this one are packages.
pub fn has_packages(name: &str) -> bool {
    RULES.iter().any(|(rule, _, holds)| fits(rule, name) && matches!(holds, Packages))
}

/// Whether `within`, a folder in one that tools make, has packages in it: a
/// scope, or what `pip` keeps of the repositories it installs from.
pub fn is_collection(name: &str, within: &str) -> bool {
    has_packages(name) && within.starts_with('@') || within == "src" && name.ends_with("env")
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
    fn what_a_person_put_there_shows() {
        let at_top = |folder: &str, names: &[(&'static str, bool)]| used(folder, None, names.iter().copied());
        let (file, folder) = (true, false);
        // As the tools leave them.
        for (name, entries) in [
            ("node_modules", &[(".bin", folder), (".package-lock.json", file), ("left-pad", folder)][..]),
            ("venv", &[("bin", folder), ("lib", folder), ("pyvenv.cfg", file), (".DS_Store", file)]),
            ("__pycache__", &[("app.cpython-312.pyc", file)]),
            ("target", &[("CACHEDIR.TAG", file), (".rustc_info.json", file), ("debug", folder)]),
            ("cmake-build-debug", &[("CMakeCache.txt", file), ("build.ninja", file), ("app", file)]),
            (".pytest_cache", &[("README.md", file), ("CACHEDIR.TAG", file)]),
            ("Pods", &[("Manifest.lock", file), ("Kit", folder)]),
            ("coverage", &[("index.html", file), ("sort-arrow-sprite.png", file)]),
        ] {
            assert!(!at_top(name, entries), "{name}");
        }
        for (name, entry) in [
            ("node_modules", ("notes.txt", file)),
            ("venv", ("main.py", file)),
            ("venv", ("orders.db", file)),
            ("venv", ("data", folder)),
            ("env", ("prod.pem", file)),
            ("__pycache__", ("notes.txt", file)),
            ("target", ("notes.md", file)),
            ("cmake-build-debug", ("results.csv", file)),
            ("build", ("Plan.PDF", file)),
            (".next", ("plan.docx", file)),
            // Meson says that its folder is a cache.
            ("builddir", ("results.csv", file)),
        ] {
            assert!(at_top(name, &[entry]), "{name}/{}", entry.0);
        }
    }

    #[test]
    fn what_a_person_put_a_little_deeper_shows_too() {
        let within = |folder: &str, inner: &str, names: &[&'static str]| {
            used(folder, Some(inner), names.iter().map(|name| (*name, true)))
        };
        assert!(!within("node_modules", "left-pad", &["index.js", "package.json"]));
        assert!(within("node_modules", "mine", &["index.js"]));
        assert!(!within("node_modules", ".cache", &["data.bin"]));
        assert!(!within("target", "debug", &["solar", "solar.d", "libsolar.rlib"]));
        assert!(within("target", "results", &["run-1.csv"]));
        assert!(!within("target", "criterion", &["report.svg"]));
        assert!(!within("target", "surefire-reports", &["TEST-Solar.txt"]));
        assert!(within("zig-out", "bin", &["save.db"]));
        assert!(!within("build", "web", &["favicon.png"]) && within("build", "sketches", &["plan.png"]));
        assert!(!within("Pods", "Kit", &["README.md"]));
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
