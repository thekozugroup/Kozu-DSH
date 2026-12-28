//! Keeps every thread inside a project folder.
//!
//! A paired Parent may do anything a person at this device could do in DSH, so
//! this is about order, not permission: DSH itself would happily create a
//! thread, or a project, in any folder it is told.

use anyhow::{Result, bail};
use serde::Deserialize;
use serde_json::value::RawValue;

use crate::proto::Failure;

pub fn check(endpoint: &str, payload: &RawValue) -> Result<()> {
    match endpoint {
        "session/create" => {
            #[derive(Deserialize)]
            struct Payload {
                args: Args,
            }
            #[derive(Deserialize)]
            struct Args {
                request: Create,
            }
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Create {
                #[serde(default)]
                workspace_id: Option<String>,
                #[serde(default)]
                cwd: Option<String>,
            }
            let request = serde_json::from_str::<Payload>(payload.get())
                .map_err(|_| Failure::new("gateway/bad-request", "This request for a new thread is not readable"))?
                .args
                .request;
            if request.workspace_id.is_none() || request.cwd.is_some() {
                bail!(Failure::new("dshRemote/needs-project", "A thread on this device needs a project"));
            }
            Ok(())
        }
        "workspace/create" | "workspace/initializeDefault" | "workspace/updateEnvironment" => {
            bail!(Failure::new("dshRemote/needs-project", "Create projects on this device with New Project"))
        }
        _ if endpoint.starts_with("directoryPicker/") => {
            bail!(Failure::new("dshRemote/needs-project", "This device chooses the folder of a project by itself"))
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn allowed(endpoint: &str, payload: &str) -> bool {
        check(endpoint, &RawValue::from_string(payload.to_owned()).unwrap()).is_ok()
    }

    #[test]
    fn threads_start_only_in_projects() {
        assert!(allowed("session/create", r#"{"args":{"request":{"workspaceId":"w","agentPreset":"chat"}}}"#));
        assert!(!allowed("session/create", r#"{"args":{"request":{}}}"#));
        assert!(!allowed("session/create", r#"{"args":{"request":{"cwd":"/"}}}"#));
        assert!(!allowed("session/create", r#"{"args":{"request":{"workspaceId":"w","cwd":"/"}}}"#));
        assert!(!allowed("session/create", r#"{"args":{}}"#));
    }

    #[test]
    fn projects_come_only_from_this_program() {
        for endpoint in ["workspace/create", "workspace/initializeDefault", "workspace/updateEnvironment", "directoryPicker/pick"] {
            assert!(!allowed(endpoint, "{}"), "{endpoint}");
        }
        for endpoint in ["workspace/rename", "session/prompt"] {
            assert!(allowed(endpoint, "{}"), "{endpoint}");
        }
    }
}
