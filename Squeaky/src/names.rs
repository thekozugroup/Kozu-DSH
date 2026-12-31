//! What a file's name says about it. Contents are never read.

use serde::Serialize;

/// Why a file does not belong in Git.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Secret {
    Environment,
    Key,
    SignIn,
    Personal,
    /// A name the user added.
    Own,
}

/// Longer than any key. A Keynote presentation also ends in `.key`.
const LONGEST_KEY: u64 = 64 * 1024;

/// Meant for others, whatever the rest of the name says.
const HARMLESS: &[&str] = &[
    "*.example",
    "*.sample",
    "*.template",
    "*.dist",
    "*.defaults",
    "*.tmpl",
    "*.example.*",
    "*.sample.*",
    "*.template.*",
    "*-example",
    "*-sample",
    "*-template",
    "*_example",
    "*_sample",
    "*_template",
    "*.pub",
    "example.*",
    "sample.*",
    // Nobody can read these without the key.
    "*.enc",
    "*.enc.*",
    "*.sops.*",
    "*.age",
    "*.gpg",
];

/// Code that deals with secrets is work like any other.
const CODE: &[&str] = &[
    "rs", "py", "js", "mjs", "cjs", "jsx", "ts", "mts", "tsx", "go", "rb", "php", "java", "kt", "kts", "swift", "m",
    "mm", "c", "h", "cc", "cpp", "hpp", "cs", "fs", "scala", "clj", "ex", "exs", "erl", "hs", "ml", "lua", "pl", "r",
    "dart", "vue", "svelte", "astro", "sh", "bash", "zsh", "fish", "ps1", "bat", "tf", "nix", "html", "css", "scss",
    "md", "mdx", "rst", "adoc", "ipynb", "tex", "proto", "graphql",
];

const SECRETS: &[(Secret, &[&str])] = &[
    (
        Secret::Environment,
        &[
            ".env",
            ".env.*",
            ".env-*",
            ".env_*",
            "*.env",
            ".envrc",
            ".envrc.*",
            ".dev.vars",
            ".dev.vars.*",
            ".flaskenv",
            "local.settings.json",
            "*.tfvars",
            "*.tfvars.json",
        ],
    ),
    (
        Secret::Key,
        &[
            "*.pem",
            "*.key",
            "*.p8",
            "*.p12",
            "*.pfx",
            "*.pkcs12",
            "*.jks",
            "*.keystore",
            "*.ppk",
            "*.ovpn",
            "id_rsa*",
            "id_dsa*",
            "id_ecdsa*",
            "id_ed25519*",
            "*_rsa",
            "*_dsa",
            "*_ecdsa",
            "*_ed25519",
            "*.mobileprovision",
            "*.provisionprofile",
            "*.certsigningrequest",
            "key.properties",
            "keystore.properties",
        ],
    ),
    (
        Secret::SignIn,
        &[
            "secrets.*",
            "secret.*",
            "*.secret",
            "*.secrets",
            "*.secrets.*",
            "credentials",
            "credentials.*",
            "client_secret*.json",
            "service-account*.json",
            "service_account*.json",
            "serviceaccount*.json",
            "firebase-adminsdk*.json",
            "*-firebase-adminsdk*.json",
            "application_default_credentials.json",
            "token.json",
            "tokens.json",
            ".netrc",
            "_netrc",
            ".npmrc",
            ".pypirc",
            ".yarnrc.yml.local",
            ".git-credentials",
            ".htpasswd",
            ".pgpass",
            ".my.cnf",
            ".dockercfg",
            ".s3cfg",
            ".boto",
            ".vault-token",
            ".vault_pass*",
            "vault_pass*",
            "kubeconfig",
            "*.kubeconfig",
            "*.tfstate",
            "*.tfstate.*",
            ".ssh",
            ".aws",
            ".azure",
            ".gcloud",
            ".gnupg",
            ".kube",
            "cookies.txt",
            "cookies.sqlite",
            "cookies.json",
            "*.kdbx",
            "*.kdb",
            "*.1pux",
            "*.1pif",
            "*.opvault",
            "*.agilekeychain",
            "*.keychain",
            "*.keychain-db",
        ],
    ),
    (
        Secret::Personal,
        &[
            "*.vcf",
            "*.vcard",
            "*.abbu",
            "*.mbox",
            "*.pst",
            "*.ost",
            "*.olm",
            "*.eml",
            "*.emlx",
            "*.har",
            "pii.*",
            "pii_*",
            "pii-*",
            "*_pii.*",
            "*-pii.*",
            ".*_history",
            "*.dump",
            "dump.sql",
            "*.sql.gz",
            "*.sql.zip",
            "dump.rdb",
        ],
    ),
];

/// Written by the system or an editor, and of no use to anybody.
const DEBRIS: &[&str] = &[
    ".ds_store",
    "._*",
    ".localized",
    "icon\r",
    ".spotlight-v100",
    ".trashes",
    ".fseventsd",
    ".apdisk",
    "thumbs.db",
    "ehthumbs.db",
    "desktop.ini",
    "$recycle.bin",
    ".directory",
    ".fuse_hidden*",
    ".nfs*",
    "*~",
    ".#*",
];

/// Written by a program about its own work, and written again the next time.
/// Nobody has to keep these, but whoever removes them is told.
const TRACES: &[&str] = &[
    "*.log",
    "*.log.*",
    "*.pid",
    "*.pid.lock",
    "*.pyc",
    "*.pyo",
    "*$py.class",
    "*.class",
    "*.o",
    "*.tsbuildinfo",
    "next-env.d.ts",
    ".eslintcache",
    ".stylelintcache",
    ".prettiercache",
    ".coverage",
    ".coverage.*",
    "coverage.xml",
    ".lock-wscript",
    "*.tmp",
    "*.temp",
    ".cache",
    ".ipynb_checkpoints",
    "xcuserdata",
    "*.xcuserstate",
];

/// Names of files that people and agents write to try something out. A part of a
/// program is never called this: `temp_sensor.py` measures something, and
/// `debug_panel.tsx` can be on every page.
const SCRATCH: &[&str] = &[
    "tmp_*",
    "tmp-*",
    "tmp.*",
    "_tmp*",
    "*_tmp.*",
    "*-tmp.*",
    "*.tmp",
    "*.temp",
    "temp.py",
    "temp.js",
    "temp.mjs",
    "temp.ts",
    "temp.sh",
    "temp_test*",
    "temp-test*",
    "temp_check*",
    "temp-check*",
    "temp_script*",
    "temp-script*",
    "scratch.*",
    "scratch?.*",
    "*_scratch.*",
    "*-scratch.*",
    "throwaway*",
    "*_throwaway.*",
    "*-throwaway.*",
    "quick_test.*",
    "quick-test.*",
    "quick_check.*",
    "quick-check.*",
    "nohup.out",
    "*.orig",
    "*.rej",
];

/// The names a user added to the ones known here.
#[derive(Clone, Debug, Default)]
pub struct Own(Vec<String>);

impl Own {
    pub fn new<S: AsRef<str>>(names: impl IntoIterator<Item = S>) -> Self {
        let clean = |name: S| name.as_ref().trim().trim_start_matches("./").trim_end_matches('/').to_lowercase();
        // One like `*.*` fits every file, and then nothing would count as work any more.
        let says_something = |name: &String| name.chars().any(|part| !"*?./".contains(part));
        Self(names.into_iter().map(clean).filter(says_something).collect())
    }

    fn holds(&self, path: &str) -> bool {
        let name = last(path);
        self.0
            .iter()
            .any(|own| if own.contains('/') { fits(own.trim_start_matches('/'), path) } else { fits(own, name) })
    }
}

/// Why this file must stay out of Git, if it must. The path starts at the
/// project and has no slash at its end; `bytes` is the size of a file.
pub fn secret(path: &str, bytes: Option<u64>, own: &Own) -> Option<Secret> {
    let path = path.to_lowercase();
    if own.holds(&path) {
        return Some(Secret::Own);
    }
    let known = |name: &str| {
        let code = name.rsplit_once('.').is_some_and(|(_, end)| CODE.contains(&end));
        if code || HARMLESS.iter().any(|sample| fits(sample, name)) {
            return None;
        }
        SECRETS.iter().find(|(_, names)| names.iter().any(|pattern| fits(pattern, name))).map(|(why, _)| *why)
    };
    let name = last(&path);
    // Everything inside a folder such as `.ssh` or `Login.keychain` belongs to it. A folder
    // that is only called `credentials` has code in it, and a presentation can be a folder too.
    let closed = |folder: &&str| folder.contains('.') && !folder.ends_with(".key");
    let folder = path.split('/').rev().skip(1).filter(closed).find_map(known);
    let why = known(name).or(folder)?;
    let presentation = why == Secret::Key && name.ends_with(".key") && bytes.is_none_or(|bytes| bytes > LONGEST_KEY);
    (!presentation).then_some(why)
}

pub fn debris(path: &str) -> bool {
    any(DEBRIS, path)
}

pub fn trace(path: &str) -> bool {
    any(TRACES, path)
}

pub fn scratch(path: &str) -> bool {
    any(SCRATCH, path)
}

/// Names that never have a reason to be in Git.
const EXPOSED: &[&str] = &[
    ".env",
    ".env.local",
    ".env.*.local",
    ".env.production",
    ".env.prod",
    ".dev.vars",
    "*.pem",
    "*.key",
    "*.p8",
    "*.p12",
    "*.pfx",
    "*.ppk",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    ".netrc",
    ".git-credentials",
    ".pgpass",
    "client_secret*.json",
    "service-account*.json",
    "firebase-adminsdk*.json",
    "*-firebase-adminsdk*.json",
    "*.tfstate",
    "*.kdbx",
];

/// What the folder or the file is called that somebody practises with.
const PRACTICE: &[&str] = &[
    "test", "tests", "testing", "testdata", "fixture", "fixtures", "mock", "mocks", "spec", "specs", "example",
    "examples", "sample", "samples", "doc", "docs", "demo", "demos", "dummy", "e2e", "stub", "stubs",
];

/// Whether something private seems to be in Git. A key for tests opens nothing.
pub fn exposed(path: &str) -> bool {
    any(EXPOSED, path)
        && !path.to_lowercase().split(|part: char| !part.is_ascii_alphanumeric()).any(|word| PRACTICE.contains(&word))
}

fn any(patterns: &[&str], path: &str) -> bool {
    let name = last(path).to_lowercase();
    patterns.iter().any(|pattern| fits(pattern, &name))
}

fn last(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Whether a name fits a pattern, in which `*` stands for any characters and
/// `?` for one.
pub fn fits(pattern: &str, name: &str) -> bool {
    let (pattern, name): (Vec<char>, Vec<char>) = (pattern.chars().collect(), name.chars().collect());
    let (mut at, mut of) = (0, 0);
    let mut star = None;
    while of < name.len() {
        match pattern.get(at) {
            Some('*') => {
                star = Some((at, of));
                at += 1;
            }
            Some(&wanted) if wanted == '?' || wanted == name[of] => {
                at += 1;
                of += 1;
            }
            // Let the last star take one character more.
            _ => match star {
                Some((back, taken)) => {
                    star = Some((back, taken + 1));
                    at = back + 1;
                    of = taken + 1;
                }
                None => return false,
            },
        }
    }
    pattern[at..].iter().all(|rest| *rest == '*')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn why(path: &str) -> Option<Secret> {
        secret(path, Some(100), &Own::default())
    }

    #[test]
    fn keys_and_environment_files_stay_out_of_git() {
        for name in [
            ".env",
            ".env.local",
            ".env-staging",
            ".env_prod",
            "apps/web/.env.production",
            "prod.env",
            "infra/main.tfvars",
        ] {
            assert_eq!(why(name), Some(Secret::Environment), "{name}");
        }
        for name in ["server.pem", "certs/tls.key", "AuthKey_ABC.p8", "id_ed25519", "deploy_rsa", "app.KEYSTORE"] {
            assert_eq!(why(name), Some(Secret::Key), "{name}");
        }
        for name in [
            "credentials.json",
            "client_secret_1.json",
            "solar-firebase-adminsdk-x1y2.json",
            "firebase-adminsdk.json",
            ".npmrc",
            ".aws/config",
            "terraform.tfstate.backup",
            "Vault.kdbx",
            "Login.keychain/data",
        ] {
            assert_eq!(why(name), Some(Secret::SignIn), "{name}");
        }
        for name in
            ["contacts.vcf", ".zsh_history", "export/customers_pii.csv", "re-invoice.eml", "Contacts.abbu/Info.plist"]
        {
            assert_eq!(why(name), Some(Secret::Personal), "{name}");
        }
    }

    #[test]
    fn samples_and_ordinary_files_belong_in_git() {
        for name in [
            ".env.example",
            ".env.sample",
            ".env.template",
            ".env-example",
            ".env_sample",
            "id_rsa.pub",
            // Rails, Ansible and others keep these in Git: nobody can read them.
            "config/credentials.yml.enc",
            "secrets.enc.yaml",
            "secrets.sops.yaml",
            "terraform.example.tfvars",
            "src/environment.ts",
            "keys.rs",
            "monkey.png",
            "history.md",
            "secretary.md",
            "secrets.py",
            "src/credentials.ts",
            "id_rsa_test.go",
            "credentials/reader.txt",
            "Pitch.key/Data/photo.jpg",
        ] {
            assert_eq!(why(name), None, "{name}");
        }
    }

    #[test]
    fn only_what_nobody_would_name_so_is_throwaway() {
        for name in ["tmp_check.py", "src/tmp.json", "_tmp1", "scratch.js", "scratch2.py", "temp-test.sh", "a.rs.orig"]
        {
            assert!(scratch(name), "{name}");
        }
        for name in [
            "temp_sensor.py",
            "temp-controller.ino",
            "quick_start.md",
            "quick_sort.py",
            "scratch-card.tsx",
            "scratch_card.dart",
            "playground.tsx",
            "debug_panel.tsx",
            "debug_utils.py",
            "output.txt",
            "thesis.bak",
            "template.html",
            "attempt.md",
        ] {
            assert!(!scratch(name), "{name}");
        }
    }

    #[test]
    fn what_may_be_somebodys_work_is_no_leftover() {
        assert!(trace("npm-debug.log") && trace("web/.cache") && debris("a/.DS_Store") && debris("notes.md~"));
        for name in ["ship.obj", "plants.seed", ".notes.md.swp", "catalog"] {
            assert!(!trace(name) && !debris(name), "{name}");
        }
    }

    #[test]
    fn only_what_is_surely_private_is_exposed() {
        for name in ["server/.env.production", "certs/live.pem", "latest/.env", "inspector/id_rsa", "contest/a.p8"] {
            assert!(exposed(name), "{name}");
        }
        assert!(
            !exposed("tests/certs/live.pem")
                && !exposed("certs/test-key.pem")
                && !exposed("demo.example/live.pem")
                && !exposed(".npmrc")
                && !exposed(".env.development")
                && !exposed("src/keys.rs")
        );
    }

    #[test]
    fn a_presentation_is_not_a_key() {
        assert_eq!(secret("Pitch.key", Some(4_000_000), &Own::default()), None);
        // A presentation can also be a folder.
        assert_eq!(secret("Pitch.key", None, &Own::default()), None);
        assert_eq!(secret("tls.key", Some(1700), &Own::default()), Some(Secret::Key));
    }

    #[test]
    fn the_user_can_add_names() {
        let own = Own::new([" *.numbers ", "clients.csv", "exports/", "data/*.xlsx", ""]);
        for name in ["Budget.numbers", "a/b/Clients.CSV", "exports", "data/may.xlsx"] {
            assert_eq!(secret(name, Some(1), &own), Some(Secret::Own), "{name}");
        }
        assert_eq!(secret("may.xlsx", Some(1), &own), None);
        assert_eq!(secret("main.rs", Some(1), &Own::new(["*", "*.*", "**/*", "??*"])), None);
    }

    #[test]
    fn patterns_fit_whole_names() {
        assert!(
            fits("*.log.*", "npm.log.1")
                && fits("a?c", "abc")
                && fits("*", "")
                && fits("*a*b", "xxaxxb")
                && fits("", "")
        );
        assert!(!fits("*.log", "catalog") && !fits("a?c", "ac") && !fits("*a*b", "xxaxx") && !fits("a", ""));
    }
}
