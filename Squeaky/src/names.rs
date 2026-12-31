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

/// Published on purpose, whatever the rest of the name says.
const SAMPLES: &[&str] = &[
    "*.example",
    "*.sample",
    "*.template",
    "*.dist",
    "*.defaults",
    "*.tmpl",
    "*.example.*",
    "*.sample.*",
    "*.template.*",
    "*.pub",
    "example.*",
    "sample.*",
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
            "*-firebase-adminsdk-*.json",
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
            "*.mbox",
            "*.pst",
            "*.ost",
            "*.har",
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
    "*.swp",
    "*.swo",
    "*~",
    ".#*",
];

/// Written by a program about its own work, and written again the next time.
const TRACES: &[&str] = &[
    "*.log",
    "*.log.*",
    "*.pid",
    "*.pid.lock",
    "*.seed",
    "*.pyc",
    "*.pyo",
    "*$py.class",
    "*.class",
    "*.o",
    "*.obj",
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
    "xcuserdata",
    "*.xcuserstate",
];

/// Names of files that people and agents write to try something out.
const SCRATCH: &[&str] = &[
    "tmp_*",
    "tmp-*",
    "tmp.*",
    "temp_*",
    "temp-*",
    "temp.*",
    "_tmp*",
    "_temp*",
    "scratch*",
    "*_tmp.*",
    "*-tmp.*",
    "*.tmp",
    "*_temp.*",
    "*-temp.*",
    "*_scratch.*",
    "debug_*.*",
    "debug-*.*",
    "*_debug.*",
    "quick_*.*",
    "throwaway*",
    "playground.*",
    "*.orig",
    "*.rej",
    "*.bak",
    "nohup.out",
    "output.txt",
    "out.txt",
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
        if code || SAMPLES.iter().any(|sample| fits(sample, name)) {
            return None;
        }
        SECRETS.iter().find(|(_, names)| names.iter().any(|pattern| fits(pattern, name))).map(|(why, _)| *why)
    };
    let name = last(&path);
    // Everything inside a folder such as `.ssh` belongs to it.
    let folder =
        path.split('/').rev().skip(1).find_map(|folder| if folder.starts_with('.') { known(folder) } else { None });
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
    "*-firebase-adminsdk-*.json",
    "*.tfstate",
    "*.kdbx",
];

/// Whether something private seems to be in Git. A key for tests opens nothing.
pub fn exposed(path: &str) -> bool {
    let lower = path.to_lowercase();
    let practice = ["test", "fixture", "mock", "spec", "example", "sample", "docs", "demo", "dummy"]
        .iter()
        .any(|word| lower.contains(word));
    !practice && any(EXPOSED, path)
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
        for name in [".env", ".env.local", "apps/web/.env.production", "prod.env", "infra/main.tfvars"] {
            assert_eq!(why(name), Some(Secret::Environment), "{name}");
        }
        for name in ["server.pem", "certs/tls.key", "AuthKey_ABC.p8", "id_ed25519", "deploy_rsa", "app.KEYSTORE"] {
            assert_eq!(why(name), Some(Secret::Key), "{name}");
        }
        for name in [
            "credentials.json",
            "client_secret_1.json",
            ".npmrc",
            ".aws/config",
            "terraform.tfstate.backup",
            "Vault.kdbx",
        ] {
            assert_eq!(why(name), Some(Secret::SignIn), "{name}");
        }
        assert_eq!(why("contacts.vcf"), Some(Secret::Personal));
        assert_eq!(why(".zsh_history"), Some(Secret::Personal));
    }

    #[test]
    fn samples_and_ordinary_files_belong_in_git() {
        for name in [
            ".env.example",
            ".env.sample",
            ".env.template",
            "id_rsa.pub",
            "terraform.example.tfvars",
            "src/environment.ts",
            "keys.rs",
            "monkey.png",
            "history.md",
            "secretary.md",
            "secrets.py",
            "src/credentials.ts",
            "id_rsa_test.go",
        ] {
            assert_eq!(why(name), None, "{name}");
        }
    }

    #[test]
    fn only_what_is_surely_private_is_exposed() {
        assert!(exposed("server/.env.production") && exposed("certs/live.pem"));
        assert!(
            !exposed("tests/certs/live.pem")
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
