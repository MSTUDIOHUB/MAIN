//! Pass only per-run model identities to local tools. No global environment changes or credentials.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LocalModels {
    provider: String,
    port: u16,
    model: String,
    image_model: PathBuf,
}

pub(crate) fn apply(command: &mut Command, models: Option<&LocalModels>) -> Result<(), String> {
    const KEY: &str = "MAIN_LOCAL_MODELS";
    command.env_remove(KEY);
    if let Some(models) = models {
        if models.provider != "OMLX"
            || models.port == 0
            || models.model.trim().is_empty()
            || !models.image_model.is_absolute()
        {
            return Err("Invalid local model selection".into());
        }
        command.env(
            KEY,
            serde_json::to_string(models).map_err(|e| e.to_string())?,
        );
    }
    Ok(())
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalImageModel {
    name: String,
    path: PathBuf,
    complete: bool,
}

fn metadata_json(path: &Path) -> Option<Value> {
    let info = path.metadata().ok()?;
    if !info.is_file() || info.len() > 8 * 1024 * 1024 {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn indexed_component(root: &Path) -> Option<bool> {
    let index = metadata_json(&root.join("model.safetensors.index.json"))?;
    index.get("metadata")?.get("mflux_version")?;
    let map = index.get("weight_map")?.as_object()?;
    let shards = map
        .values()
        .map(Value::as_str)
        .collect::<Option<BTreeSet<_>>>()?;
    Some(
        !shards.is_empty()
            && shards.iter().all(|name| {
                let path = Path::new(name);
                path.file_name().and_then(|s| s.to_str()) == Some(*name)
                    && name.ends_with(".safetensors")
                    && root
                        .join(path)
                        .metadata()
                        .is_ok_and(|m| m.is_file() && m.len() > 8)
            }),
    )
}

// Scan model directories and Hugging Face snapshots, never tensor contents or arbitrary subtrees.
fn inspect(path: &Path) -> Option<LocalImageModel> {
    let transformer = indexed_component(&path.join("transformer"))?;
    let complete = transformer
        && ["text_encoder", "vae"]
            .iter()
            .all(|part| indexed_component(&path.join(part)) == Some(true))
        && [
            "README.md",
            "tokenizer/tokenizer.json",
            "tokenizer/tokenizer_config.json",
        ]
        .iter()
        .all(|file| path.join(file).is_file());
    let name = if path.parent()?.file_name()?.to_str()? == "snapshots" {
        path.parent()?
            .parent()?
            .file_name()?
            .to_str()?
            .strip_prefix("models--")?
            .replace("--", "/")
    } else {
        path.file_name()?.to_str()?.to_owned()
    };
    Some(LocalImageModel {
        name,
        path: path.to_owned(),
        complete,
    })
}

/// Recheck the selected local weights at dispatch, including folders outside the scan roots.
pub(super) fn complete_image_model(path: &Path) -> bool {
    path.is_absolute() && inspect(path).is_some_and(|model| model.complete)
}

fn folders(root: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            !e.file_name().to_string_lossy().starts_with('.')
                && e.file_type().is_ok_and(|t| t.is_dir())
        })
        .take(2048)
        .map(|e| e.path())
}

fn scan(home: &Path, hub: &Path, selected: Option<PathBuf>) -> Vec<LocalImageModel> {
    let omlx = home.join(".omlx");
    let settings = metadata_json(&omlx.join("settings.json")).unwrap_or_default();
    let mut roots = BTreeSet::from([omlx.join("models")]);
    let model = &settings["model"];
    for dir in model["model_dirs"]
        .as_array()
        .into_iter()
        .flatten()
        .chain([&model["model_dir"]])
    {
        if let Some(dir) = dir.as_str() {
            let path = dir
                .strip_prefix("~/")
                .map(|p| home.join(p))
                .unwrap_or_else(|| PathBuf::from(dir));
            if path.is_absolute() {
                roots.insert(path);
            }
        }
    }
    let mut found = BTreeMap::new();
    let mut consider = |path: PathBuf| {
        if let Some(model) = inspect(&path) {
            found.insert(path, model);
        }
    };
    if let Some(path) = selected.filter(|p| p.is_absolute()) {
        consider(path);
    }
    for root in roots {
        for dir in folders(&root) {
            if dir.join("transformer").is_dir() {
                consider(dir);
            } else {
                for candidate in folders(&dir) {
                    consider(candidate);
                }
            }
        }
    }
    for repo in folders(hub) {
        for snapshot in folders(&repo.join("snapshots")) {
            consider(snapshot);
        }
    }
    found.into_values().collect()
}

#[tauri::command]
pub(crate) async fn list_local_image_models(
    selected: Option<PathBuf>,
) -> Result<Vec<LocalImageModel>, String> {
    let home = super::user_home_dir().ok_or("Cannot resolve home directory")?;
    let hub = std::env::var_os("HF_HUB_CACHE")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("HF_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".cache/huggingface"))
                .join("hub")
        });
    tauri::async_runtime::spawn_blocking(move || scan(&home, &hub, selected))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn detects_weights_by_index_and_rechecks_incomplete_downloads() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let hub = root.join("hub");
        let custom = root.join("custom");
        let weights = custom.join("studio/any-directory-q5");
        fs::create_dir_all(root.join(".omlx")).unwrap();
        fs::write(
            root.join(".omlx/settings.json"),
            json!({"model":{"model_dirs":[custom]}}).to_string(),
        )
        .unwrap();
        let snapshot = hub.join("models--org--another-model/snapshots/revision");
        for dir in [&weights, &snapshot] {
            for part in ["transformer", "text_encoder", "vae"] {
                fs::create_dir_all(dir.join(part)).unwrap();
                fs::write(dir.join(part).join("model.safetensors.index.json"),
                    json!({"metadata":{"mflux_version":"test"},"weight_map":{"a":"1.safetensors","b":"2.safetensors"}}).to_string()).unwrap();
                fs::write(dir.join(part).join("1.safetensors"), [1u8; 10]).unwrap();
                if part != "vae" {
                    fs::write(dir.join(part).join("2.safetensors"), [2u8; 10]).unwrap();
                }
            }
            fs::create_dir_all(dir.join("tokenizer")).unwrap();
            for file in [
                "README.md",
                "tokenizer/tokenizer.json",
                "tokenizer/tokenizer_config.json",
            ] {
                fs::write(dir.join(file), "{}").unwrap();
            }
        }
        fs::create_dir_all(custom.join("language")).unwrap();
        fs::write(custom.join("language/model.safetensors"), [1u8; 10]).unwrap();
        let first = scan(root, &hub, Some(weights.clone()));
        assert_eq!(first.len(), 2);
        assert!(first.iter().all(|m| !m.complete));
        assert!(first.iter().any(|m| m.name == "org/another-model"));
        fs::write(weights.join("vae/2.safetensors"), [2u8; 10]).unwrap();
        let next = scan(root, &hub, None);
        assert_eq!(next.iter().filter(|m| m.complete).count(), 1);
        assert_eq!(next.iter().find(|m| m.complete).unwrap().path, weights);
    }

    #[test]
    fn per_command_identity_does_not_leak_or_expand_shell_variables() {
        let model = "my-model $(echo x)";
        let input = json!({"provider":"OMLX","port":8022,"model":model,
            "imageModel":std::env::temp_dir().join("image ' test")});
        let config = serde_json::from_value(input.clone()).unwrap();
        let mut cmd = Command::new("unused");
        apply(&mut cmd, Some(&config)).unwrap();
        let (key, env) = cmd.get_envs().next().unwrap();
        assert_eq!(key, "MAIN_LOCAL_MODELS");
        assert_eq!(
            serde_json::from_str::<Value>(env.unwrap().to_str().unwrap()).unwrap(),
            input
        );
        apply(&mut cmd, None).unwrap();
        assert!(cmd.get_envs().next().unwrap().1.is_none());
        let mut untrusted = input;
        untrusted["apiKey"] = json!("never");
        assert!(serde_json::from_value::<LocalModels>(untrusted).is_err());
    }

    #[test]
    #[ignore = "Read local indexes only, no inference or downloads"]
    fn local_image_model_inventory() {
        let home = super::super::user_home_dir().unwrap();
        let models = scan(&home, &home.join(".cache/huggingface/hub"), None);
        for item in models {
            println!("{} complete={}", item.name, item.complete);
        }
    }
}
