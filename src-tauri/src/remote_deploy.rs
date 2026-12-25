//! Desktop-only Cloudflare provisioning. Nothing supplied by a chat, phone or
//! project can choose the API endpoint, the code to upload, or its bindings.
use super::*;
use base64::engine::general_purpose::STANDARD;
use reqwest::{multipart, Client, RequestBuilder};
use std::collections::BTreeMap;
use zeroize::Zeroizing;

const BUNDLE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/remote_relay.json"));
type ResultCode<T> = Result<T, &'static str>;

#[derive(Deserialize)]
struct Asset {
    hash: String,
    mime: String,
    size: usize,
    content: String,
}

#[derive(Deserialize)]
struct Bundle {
    worker: String,
    assets: BTreeMap<String, Asset>,
}

// Stored alongside the origin's random invitation, never the API token.
// Only an interrupted creation with this exact ID and tag can be resumed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Pending {
    id: String,
    tag: String,
}

struct Target<'a> {
    name: &'a str,
    subdomain: &'a str,
    origin: &'a str,
}

fn target(origin: &str) -> ResultCode<Target<'_>> {
    let valid = |label: &str| {
        (1..=63).contains(&label.len())
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    let (name, subdomain) = origin
        .strip_prefix("https://")
        .and_then(|value| value.strip_suffix(".workers.dev"))
        .and_then(|value| value.split_once('.'))
        .filter(|(name, domain)| valid(name) && valid(domain))
        .ok_or("deploy_address")?;
    Ok(Target {
        name,
        subdomain,
        origin,
    })
}

fn identifier(value: &Value) -> ResultCode<&str> {
    value
        .as_str()
        .filter(|id| {
            (id.len() == 32 || id.len() == 36)
                && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
        })
        .ok_or("deploy_response")
}

struct Cloudflare<'a> {
    client: Client,
    base: &'a str,
    token: Zeroizing<String>,
}

impl<'a> Cloudflare<'a> {
    fn new(base: &'a str, token: Zeroizing<String>) -> ResultCode<Self> {
        if token.is_empty() || token.len() > 512 || !token.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("deploy_token");
        }
        install_rustls_provider();
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(45))
            .user_agent(concat!("MAIN-Remote/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|_| "deploy_network")?;
        Ok(Self {
            client,
            base,
            token,
        })
    }

    fn get(&self, path: &str) -> RequestBuilder {
        self.client
            .get(format!("{}{path}", self.base))
            .bearer_auth(self.token.as_str())
    }

    fn post(&self, path: &str, body: Value) -> RequestBuilder {
        self.client
            .post(format!("{}{path}", self.base))
            .bearer_auth(self.token.as_str())
            .header("Content-Type", "application/json")
            .body(body.to_string())
    }

    // Providers and proxies can echo request fields. Return only local codes.
    async fn send(request: RequestBuilder, stage: &'static str) -> ResultCode<Value> {
        Self::send_with_not_found(request, stage, None).await
    }

    async fn send_with_not_found(
        request: RequestBuilder,
        stage: &'static str,
        not_found: Option<&'static str>,
    ) -> ResultCode<Value> {
        let mut response = request.send().await.map_err(|_| "deploy_network")?;
        let status = response.status();
        match status.as_u16() {
            401 | 403 => return Err("deploy_token"),
            404 if not_found.is_some() => return Err(not_found.unwrap()),
            409 | 412 => return Err("deploy_conflict"),
            429 => return Err("deploy_rate"),
            300..=399 => return Err("deploy_network"),
            _ => (),
        }
        let mut buf = Zeroizing::new(Vec::new());
        while let Some(chunk) = response.chunk().await.map_err(|_| "deploy_network")? {
            if buf.len() + chunk.len() > 1024 * 1024 {
                return Err("deploy_response");
            }
            buf.extend_from_slice(&chunk);
        }
        let body: Value = serde_json::from_slice(&buf).map_err(|_| stage)?;
        if !status.is_success() || body["success"] != true || body["result"].is_null() {
            return Err(stage);
        }
        Ok(body)
    }

    async fn account(&self, target: &Target<'_>) -> ResultCode<String> {
        let accounts = Self::send(self.get("/accounts?per_page=2"), "deploy_token").await?;
        let list = accounts["result"].as_array().ok_or("deploy_scope")?;
        if list.len() != 1
            || accounts["result_info"]["total_count"]
                .as_u64()
                .is_some_and(|n| n != 1)
        {
            return Err("deploy_scope");
        }
        let id = identifier(&list[0]["id"])?;
        let path = format!("/accounts/{id}/workers");
        let site = Self::send(self.get(&format!("{path}/subdomain")), "deploy_domain").await?;
        if site["result"]["subdomain"] != target.subdomain {
            return Err("deploy_domain");
        }
        Ok(path)
    }

    async fn upload(&self, account: &str, name: &str, bundle: &Bundle) -> ResultCode<String> {
        let mut manifest = BTreeMap::new();
        let mut available = HashMap::new();
        for (path, asset) in &bundle.assets {
            manifest.insert(path, json!({ "hash": asset.hash, "size": asset.size }));
            available.insert(asset.hash.as_str(), asset);
        }
        let session = Self::send(
            self.post(
                &format!("{account}/scripts/{name}/assets-upload-session"),
                json!({ "manifest": manifest }),
            ),
            "deploy_assets",
        )
        .await?;
        let result = &session["result"];
        let jwt = result["jwt"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or("deploy_assets")?;
        let buckets = result["buckets"].as_array().ok_or("deploy_assets")?;
        if buckets.is_empty() {
            return Ok(jwt.to_owned());
        }
        for (index, bucket) in buckets.iter().enumerate() {
            let mut form = multipart::Form::new();
            for hash in bucket
                .as_array()
                .filter(|b| !b.is_empty())
                .ok_or("deploy_assets")?
            {
                let asset = available
                    .remove(hash.as_str().ok_or("deploy_assets")?)
                    .ok_or("deploy_assets")?;
                let part = multipart::Part::text(asset.content.clone())
                    .file_name(asset.hash.clone())
                    .mime_str(&asset.mime)
                    .map_err(|_| "deploy_bundle")?;
                form = form.part(asset.hash.clone(), part);
            }
            // Upload sessions use their own JWT, never the account credential.
            let request = self
                .client
                .post(format!("{}{account}/assets/upload?base64=true", self.base))
                .bearer_auth(jwt)
                .multipart(form);
            let uploaded = Self::send(request, "deploy_assets").await?;
            if index + 1 == buckets.len() {
                return uploaded["result"]["jwt"]
                    .as_str()
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned)
                    .ok_or("deploy_assets");
            }
        }
        Err("deploy_assets")
    }

    async fn provision(
        &self,
        target: &Target<'_>,
        bundle: &Bundle,
        resume: Option<(Pending, Zeroizing<String>)>,
        save: impl FnOnce(&Pending, &str) -> ResultCode<()>,
        progress: impl Fn(&'static str),
    ) -> ResultCode<()> {
        progress("account");
        let account = self.account(target).await?;
        let name = target.name;
        let workers = format!("{account}/workers");
        let deployments = format!("{account}/scripts/{name}/deployments");
        progress("worker");
        let (pending, invite, retry) = if let Some((pending, invite)) = resume {
            identifier(&Value::String(pending.id.clone()))?;
            let current = Self::send(
                self.get(&format!("{workers}/{}", pending.id)),
                "deploy_conflict",
            )
            .await?;
            let worker = &current["result"];
            if worker["id"] != pending.id
                || worker["name"] != name
                || worker["tags"] != json!([pending.tag])
                || invite.is_empty()
                || worker["subdomain"]["enabled"] != true
                || worker["subdomain"]["url"]
                    .as_str()
                    .is_some_and(|url| url.trim_end_matches('/') != target.origin)
            {
                return Err("deploy_conflict");
            }
            (pending, invite, true)
        } else {
            // POST creates a distinct Worker. A PUT by name would overwrite an
            // existing project even when the user only intended to create one.
            let tag = format!("main-relay-{:016x}", OsRng.next_u64());
            let created = Self::send(
                self.post(
                    &workers,
                    json!({
                        "name": name, "tags": [tag],
                        "subdomain": { "enabled": true, "previews_enabled": false }
                    }),
                ),
                "deploy_create",
            )
            .await?;
            let worker = &created["result"];
            if worker["name"] != name
                || worker["subdomain"]["enabled"] == false
                || worker["subdomain"]["url"]
                    .as_str()
                    .is_some_and(|url| url.trim_end_matches('/') != target.origin)
            {
                return Err("deploy_create");
            }
            let pending = Pending {
                id: identifier(&worker["id"])?.to_owned(),
                tag,
            };
            let invite = Zeroizing::new(random_b64url(32));
            // Make the invitation durable before publishing the secret binding.
            save(&pending, &invite)?;
            (pending, invite, false)
        };
        let versions = format!("{workers}/{}/versions", pending.id);
        let mut version = None;
        if retry {
            let list = Self::send(self.get(&versions), "deploy_version").await?;
            let items = list["result"].as_array().ok_or("deploy_response")?;
            if items.len() > 1
                || list["result_info"]["total_count"]
                    .as_u64()
                    .is_some_and(|n| n > 1)
            {
                return Err("deploy_conflict");
            }
            if let Some(previous) = items.first() {
                if previous["annotations"]["workers/tag"] != pending.tag {
                    return Err("deploy_conflict");
                }
                // A lost deployment acknowledgement must not trigger a second release.
                if previous["migration_tag"] == "v1" {
                    return Ok(());
                }
                version = Some(identifier(&previous["id"])?.to_owned());
            }
        }

        let version = if let Some(version) = version {
            version
        } else {
            progress("assets");
            let jwt = self.upload(&account, name, bundle).await?;
            progress("version");
            let request = self.post(&versions, json!({
                "annotations": { "workers/tag": pending.tag },
                "main_module": "index.js",
                "modules": [{ "name": "index.js", "content_type": "application/javascript+module",
                              "content_base64": STANDARD.encode(&bundle.worker) }],
                "compatibility_date": "2026-01-01",
                "assets": { "jwt": jwt, "config": { "run_worker_first": ["/ws", "/health", "/api/*"] } },
                "bindings": [
                    { "name": "ASSETS", "type": "assets" },
                    { "name": "REMOTE_ROOM", "type": "durable_object_namespace", "class_name": "RemoteRoom" },
                    { "name": "RELAY_INVITE_CODES", "type": "secret_text", "text": invite.as_str() },
                    { "name": "ALLOW_OPEN_REGISTRATION", "type": "plain_text", "text": "false" },
                    { "name": "MAX_PHONES_PER_ROOM", "type": "plain_text", "text": "5" }
                ],
                "migrations": { "new_tag": "v1", "new_sqlite_classes": ["RemoteRoom"] }
            }));
            let created = Self::send(request, "deploy_version").await?;
            identifier(&created["result"]["id"])?.to_owned()
        };
        progress("publish");
        let released = Self::send(self.post(&deployments, json!({
            "strategy": "percentage", "versions": [{ "version_id": version, "percentage": 100 }]
        })), "deploy_publish").await?;
        identifier(&released["result"]["id"])?;
        Ok(())
    }

    async fn update_existing(
        &self,
        target: &Target<'_>,
        bundle: &Bundle,
        progress: impl Fn(&'static str),
    ) -> ResultCode<()> {
        progress("account");
        let account = self.account(target).await?;
        let name = target.name;
        let workers = format!("{account}/workers");
        let deployments = format!("{account}/scripts/{name}/deployments");
        progress("worker");
        let current = Self::send_with_not_found(
            self.get(&format!("{workers}/{name}")),
            "deploy_version",
            Some("deploy_not_found"),
        )
        .await?;
        let worker = &current["result"];
        if worker["name"] != name
            || worker["subdomain"]["enabled"] != true
            || worker["subdomain"]["url"]
                .as_str()
                .is_some_and(|url| url.trim_end_matches('/') != target.origin)
        {
            return Err("deploy_not_main_relay");
        }
        let worker_id = identifier(&worker["id"])?.to_owned();
        let versions = format!("{workers}/{worker_id}/versions");
        let list = Self::send(self.get(&versions), "deploy_version").await?;
        let items = list["result"].as_array().ok_or("deploy_response")?;
        let latest = items.first().ok_or("deploy_not_main_relay")?;
        let latest_id = identifier(&latest["id"])?.to_owned();
        let owned_bindings;
        let existing_bindings = match latest["bindings"].as_array() {
            Some(list) => list,
            None => {
                let detail =
                    Self::send(self.get(&format!("{versions}/{latest_id}")), "deploy_version")
                        .await?;
                owned_bindings = detail["result"]["bindings"]
                    .as_array()
                    .cloned()
                    .ok_or("deploy_not_main_relay")?;
                &owned_bindings
            }
        };
        let has_remote_room = existing_bindings.iter().any(|binding| {
            binding["name"] == "REMOTE_ROOM"
                && binding["type"] == "durable_object_namespace"
                && binding["class_name"] == "RemoteRoom"
        });
        if !has_remote_room {
            return Err("deploy_not_main_relay");
        }
        let plain_var = |key: &str, default: &str| {
            existing_bindings
                .iter()
                .find(|b| b["name"] == key && b["type"] == "plain_text")
                .and_then(|b| b["text"].as_str())
                .unwrap_or(default)
                .to_owned()
        };
        let mut bindings = vec![
            json!({ "name": "ASSETS", "type": "assets" }),
            json!({ "name": "REMOTE_ROOM", "type": "durable_object_namespace", "class_name": "RemoteRoom" }),
            json!({ "name": "ALLOW_OPEN_REGISTRATION", "type": "plain_text", "text": plain_var("ALLOW_OPEN_REGISTRATION", "false") }),
            json!({ "name": "MAX_PHONES_PER_ROOM", "type": "plain_text", "text": plain_var("MAX_PHONES_PER_ROOM", "5") }),
        ];
        let mut has_inherit = false;
        for key in [
            "RELAY_INVITE_CODES",
            "VAPID_PUBLIC_KEY",
            "VAPID_PRIVATE_KEY",
            "VAPID_SUBJECT",
        ] {
            if let Some(existing) = existing_bindings.iter().find(|b| b["name"] == key) {
                match existing["type"].as_str() {
                    Some("secret_text" | "secret_key") => {
                        bindings.push(json!({
                            "name": key,
                            "type": "inherit",
                            "version_id": latest_id
                        }));
                        has_inherit = true;
                    }
                    Some("plain_text") => {
                        if let Some(text) = existing["text"].as_str() {
                            bindings.push(json!({
                                "name": key,
                                "type": "plain_text",
                                "text": text
                            }));
                        }
                    }
                    _ => (),
                }
            }
        }
        progress("assets");
        let jwt = self.upload(&account, name, bundle).await?;
        progress("version");
        let version_url = if has_inherit {
            format!("{versions}?bindings_inherit=strict")
        } else {
            versions
        };
        let created = Self::send(
            self.post(
                &version_url,
                json!({
                    "main_module": "index.js",
                    "modules": [{
                        "name": "index.js",
                        "content_type": "application/javascript+module",
                        "content_base64": STANDARD.encode(&bundle.worker)
                    }],
                    "compatibility_date": "2026-01-01",
                    "assets": { "jwt": jwt, "config": { "run_worker_first": ["/ws", "/health", "/api/*"] } },
                    "bindings": bindings
                }),
            ),
            "deploy_version",
        )
        .await?;
        let version_id = identifier(&created["result"]["id"])?.to_owned();
        progress("publish");
        let released = Self::send(
            self.post(
                &deployments,
                json!({
                    "strategy": "percentage",
                    "versions": [{ "version_id": version_id, "percentage": 100 }]
                }),
            ),
            "deploy_publish",
        )
        .await?;
        identifier(&released["result"]["id"])?;
        Ok(())
    }
}

#[tauri::command]
pub async fn remote_control_deploy_relay(
    window: tauri::WebviewWindow,
    app: AppHandle,
    manager: State<'_, RemoteControlManager>,
    origin: String,
    api_token: Option<String>,
    update_existing: Option<bool>,
    progress: tauri::ipc::Channel<&'static str>,
) -> Result<RemoteStateView, &'static str> {
    let provided = api_token
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if window.label() != "main" {
        return Err("deploy_desktop");
    }
    let _guard = manager.deployment.try_lock().map_err(|_| "deploy_busy")?;
    let target = target(&origin)?;
    let bundle: Bundle = serde_json::from_slice(BUNDLE).map_err(|_| "deploy_bundle")?;
    let updating = update_existing == Some(true);
    let (resume, token, supplied_new_token) = {
        let mut inner = manager.inner.lock().map_err(|_| "deploy_storage")?;
        RemoteControlManager::ensure_loaded(&mut inner, &app).map_err(|_| "deploy_storage")?;
        if inner.enabled() || manager.shutting_down.load(Ordering::SeqCst) {
            return Err("deploy_busy");
        }
        let saved_token = Zeroizing::new(inner.secrets.cloudflare_api_token.trim().to_owned());
        let (resolved_token, supplied) = match provided {
            Some(raw) => (Zeroizing::new(raw), true),
            None if !saved_token.is_empty() => (saved_token, false),
            None => return Err("deploy_token"),
        };
        let resume = if updating {
            None
        } else {
            inner.secrets.relays.get(&origin).and_then(|keys| {
                keys.pending_deployment
                    .clone()
                    .map(|pending| (pending, Zeroizing::new(keys.invite_code.clone())))
            })
        };
        (resume, resolved_token, supplied)
    };
    let token_to_save = supplied_new_token.then(|| token.clone());
    if updating {
        tokio::time::timeout(
            Duration::from_secs(12),
            remote_probe::verify_main_relay(&origin),
        )
        .await
        .map_err(|_| "deploy_network")??;
    }
    let api = Cloudflare::new("https://api.cloudflare.com/client/v4", token)?;
    if updating {
        api.update_existing(&target, &bundle, |stage| {
            let _ = progress.send(stage);
        })
        .await?;
    } else {
        api.provision(
            &target,
            &bundle,
            resume,
            |pending, invite| {
                let mut inner = manager.inner.lock().map_err(|_| "deploy_storage")?;
                let mut keys = inner.secrets.clone();
                keys.relays.insert(
                    origin.clone(),
                    RelayCredentials {
                        desktop_token: random_b64url(32),
                        invite_code: invite.to_owned(),
                        pending_deployment: Some(pending.clone()),
                    },
                );
                save_secrets(&app, &keys).map_err(|_| "deploy_storage")?;
                inner.secrets = keys;
                Ok(())
            },
            |stage| {
                let _ = progress.send(stage);
            },
        )
        .await?;
    }
    drop(api);
    // Remember the published origin while still disabled. The normal anonymous
    // probe must verify the relay before any credential or pairing is sent.
    let mut inner = manager.inner.lock().map_err(|_| "deploy_storage")?;
    if inner.enabled() {
        return Err("deploy_busy");
    }
    let mut state = inner.persisted.clone();
    let mut keys = inner.secrets.clone();
    if updating {
        keys.relays
            .entry(origin.clone())
            .and_modify(|entry| entry.pending_deployment = None)
            .or_insert_with(|| RelayCredentials {
                desktop_token: random_b64url(32),
                invite_code: String::new(),
                pending_deployment: None,
            });
    } else {
        keys.relays
            .get_mut(&origin)
            .ok_or("deploy_storage")?
            .pending_deployment = None;
    }
    if let Some(new_token) = token_to_save {
        keys.cloudflare_api_token.zeroize();
        keys.cloudflare_api_token = new_token.as_str().to_owned();
    }
    state.relay_url = origin;
    inner
        .commit_config(
            state,
            Some(keys),
            |s| save_persisted_state(&app, s),
            |keys| save_secrets(&app, keys),
        )
        .map_err(|_| "deploy_storage")?;
    inner.active_pairing = None;
    inner.pairing_error = None;
    inner.status_message.clear();
    Ok(RemoteControlManager::build_view(&inner))
}

#[cfg(test)]
#[path = "remote_deploy_test.rs"]
mod tests;
