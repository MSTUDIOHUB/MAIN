use base64::Engine;
use futures_util::stream::{FuturesUnordered, StreamExt};
use regex::Regex;
use reqwest::Response;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::time::{Duration, Instant};
use url::Url;

pub(crate) const DEFAULT_BUILTIN_AGGREGATE_ENGINES: [&str; 3] = ["yahoo", "duckduckgo", "bing"];
pub const BRAVE_SEARCH_ENDPOINT: &str = "https://api.search.brave.com/res/v1/web/search";
pub const BRAVE_ADAPTER_ENABLED: bool = true;
pub const SEARXNG_ADAPTER_ENABLED: bool = true;
pub const TEST_SEARCH_QUERY: &str = "MAIN web search test";
const DEFAULT_MAX_RESULTS: usize = 5;
const LEGACY_MAX_SEARCH_RESULTS: usize = 8;
const MAX_SEARCH_RESULTS: usize = 10;
const AGGREGATE_CONCURRENCY_LIMIT: usize = 3;
const AGGREGATE_GROUP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESULT_URL_CHARS: usize = 2048;
const MAX_RESULT_TITLE_CHARS: usize = 160;
const MAX_RESULT_SNIPPET_CHARS: usize = 500;
const DEFAULT_MAX_CHARS: usize = 12_000;
const MAX_FETCH_CHARS: usize = 30_000;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchResultItem {
    pub title: String,
    pub url: String,
    pub snippet: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_providers: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchAttempt {
    pub provider: String,
    pub result_count: usize,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchResponse {
    pub query: String,
    pub provider: String,
    pub results: Vec<WebSearchResultItem>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempts: Option<Vec<WebSearchAttempt>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchErrorPayload {
    pub code: String,
    pub message: String,
    pub user_action_required: bool,
    pub provider: String,
    pub attempts: Vec<WebSearchAttempt>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchPolicyInput {
    #[serde(default)]
    pub version: Option<u32>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub engines: Option<Vec<String>>,
    #[serde(default)]
    pub max_results: Option<usize>,
    #[serde(default)]
    pub binding_revision: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchTestRequest {
    pub provider: String,
    #[serde(default)]
    pub engines: Option<Vec<String>>,
    #[serde(default)]
    pub max_results: Option<usize>,
    #[serde(default)]
    pub brave_api_key: Option<String>,
    #[serde(default)]
    pub searxng_base_url: Option<String>,
    #[serde(default)]
    pub use_saved_credentials: Option<bool>,
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchTestResponse {
    pub ok: bool,
    pub outcome: String,
    pub provider: String,
    pub query: String,
    pub total_results: usize,
    pub elapsed_ms: u64,
    pub attempts: Vec<WebSearchAttempt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub user_action_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidatedSearchPolicy {
    SingleBuiltin {
        engine: &'static str,
        max_results: usize,
        is_legacy_v1: bool,
    },
    Aggregate {
        provider: &'static str,
        engines: Vec<&'static str>,
        max_results: usize,
    },
    Brave {
        max_results: usize,
        binding_revision: String,
    },
    Searxng {
        max_results: usize,
        binding_revision: String,
    },
}

#[derive(Debug, Clone)]
pub struct SearchFetchOutcome {
    pub status: u16,
    pub final_url: String,
    pub content_type: String,
    pub body: String,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct SearchTransportError {
    pub code: String,
    pub message: String,
    pub user_action_required: bool,
}

impl SearchTransportError {
    pub fn new(code: impl Into<String>, message: impl Into<String>, user_action_required: bool) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            user_action_required,
        }
    }
}

pub trait WebSearchTransport: Send + Sync {
    fn fetch_builtin_engine<'a>(
        &'a self,
        engine: &'static str,
        url: &'a str,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>>;

    fn fetch_brave_api<'a>(
        &'a self,
        _api_key: &'a str,
        _query: &'a str,
        _count: usize,
        _timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
        Box::pin(async {
            Err(SearchTransportError::new(
                "adapter_disabled",
                "Brave API transport not implemented",
                true,
            ))
        })
    }

    fn fetch_searxng_api<'a>(
        &'a self,
        _endpoint: &'a crate::web_search_config::NormalizedSearxngEndpoint,
        _query: &'a str,
        _timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
        Box::pin(async {
            Err(SearchTransportError::new(
                "adapter_disabled",
                "SearXNG API transport not implemented",
                true,
            ))
        })
    }
}

pub struct GuardedWebSearchTransport;

fn brave_url_scope(candidate: &Url) -> bool {
    candidate.scheme() == "https"
        && candidate.host_str().is_some_and(|h| h.eq_ignore_ascii_case("api.search.brave.com"))
        && candidate.port_or_known_default() == Some(443)
        && candidate.path() == "/res/v1/web/search"
        && candidate.username().is_empty()
        && candidate.password().is_none()
        && candidate.fragment().is_none()
}

fn classify_brave_http_status(status: u16) -> SearchTransportError {
    match status {
        401 | 403 => SearchTransportError::new(
            "invalid_credentials",
            "Brave Search API authentication failed; check your API key",
            true,
        ),
        402 => SearchTransportError::new(
            "quota_exceeded",
            "Brave Search API quota exhausted; check billing or subscription",
            true,
        ),
        429 => SearchTransportError::new(
            "rate_limited",
            "Brave Search API rate limit reached",
            false,
        ),
        300..=399 => SearchTransportError::new(
            "network_guard_denied",
            "NETWORK_GUARD_DENIED: Brave API redirect rejected",
            false,
        ),
        _ => SearchTransportError::new(
            "provider_unavailable",
            format!("Brave Search API failed with HTTP {status}"),
            false,
        ),
    }
}

fn classify_searxng_http_status(status: u16) -> SearchTransportError {
    match status {
        403 => SearchTransportError::new(
            "invalid_credentials",
            "SearXNG returned HTTP 403; check both instance access permissions and JSON output format configuration",
            true,
        ),
        429 => SearchTransportError::new(
            "rate_limited",
            "SearXNG instance rate limit reached",
            false,
        ),
        300..=399 => SearchTransportError::new(
            "network_guard_denied",
            "NETWORK_GUARD_DENIED: SearXNG redirect rejected",
            false,
        ),
        _ => SearchTransportError::new(
            "provider_unavailable",
            format!("SearXNG instance failed with HTTP {status}"),
            false,
        ),
    }
}

impl WebSearchTransport for GuardedWebSearchTransport {
    fn fetch_builtin_engine<'a>(
        &'a self,
        _engine: &'static str,
        url: &'a str,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
        let url = url.to_string();
        Box::pin(async move {
            let response = crate::send_guarded_public_get(&url, USER_AGENT, timeout)
                .await
                .map_err(classify_network_error)?;
            let status = response.status().as_u16();
            if status == 429 {
                return Err(SearchTransportError::new(
                    "rate_limited",
                    "Search engine rate limit reached",
                    false,
                ));
            }
            if !response.status().is_success() {
                return Err(SearchTransportError::new(
                    "provider_unavailable",
                    format!("Search request failed with HTTP {status}"),
                    false,
                ));
            }
            let final_url = response.url().to_string();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let (bytes, truncated) = read_limited_response(response, MAX_RESPONSE_BYTES, false)
                .await
                .map_err(|e| SearchTransportError::new("provider_unavailable", e, false))?;
            Ok(SearchFetchOutcome {
                status,
                final_url,
                content_type,
                body: String::from_utf8_lossy(&bytes).to_string(),
                truncated,
            })
        })
    }

    fn fetch_brave_api<'a>(
        &'a self,
        api_key: &'a str,
        query: &'a str,
        count: usize,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
        let api_key = api_key.trim().to_string();
        let query = query.to_string();
        Box::pin(async move {
            if api_key.is_empty() {
                return Err(SearchTransportError::new(
                    "missing_key",
                    "Brave API key is not configured",
                    true,
                ));
            }
            let url = format!(
                "{BRAVE_SEARCH_ENDPOINT}?q={}&count={}",
                encode_query(&query),
                count.clamp(1, MAX_SEARCH_RESULTS),
            );
            let grant = crate::network_guard::NetworkGrant::for_user_configured_public_origin(
                BRAVE_SEARCH_ENDPOINT,
                true,
            )
            .map_err(|err| {
                SearchTransportError::new(
                    "network_guard_denied",
                    format!("NETWORK_GUARD_DENIED: {err}"),
                    false,
                )
            })?;
            let headers = std::collections::HashMap::from([
                ("Accept".to_string(), "application/json".to_string()),
                ("X-Subscription-Token".to_string(), api_key),
            ]);
            let response = crate::send_guarded_api_get_no_redirect(
                &url,
                &headers,
                grant,
                &brave_url_scope,
                timeout,
            )
            .await
            .map_err(classify_network_error)?;
            let status = response.status().as_u16();
            if !response.status().is_success() {
                return Err(classify_brave_http_status(status));
            }
            let final_url = response.url().to_string();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let (bytes, truncated) = read_limited_response(response, MAX_RESPONSE_BYTES, false)
                .await
                .map_err(|_| SearchTransportError::new("provider_unavailable", "Failed to read Brave response", false))?;
            if truncated {
                return Err(SearchTransportError::new(
                    "invalid_response",
                    "Brave Search API response exceeded 2 MiB limit",
                    false,
                ));
            }
            Ok(SearchFetchOutcome {
                status,
                final_url,
                content_type,
                body: String::from_utf8_lossy(&bytes).to_string(),
                truncated: false,
            })
        })
    }

    fn fetch_searxng_api<'a>(
        &'a self,
        endpoint: &'a crate::web_search_config::NormalizedSearxngEndpoint,
        query: &'a str,
        timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
        let endpoint = endpoint.clone();
        let query = query.to_string();
        Box::pin(async move {
            let url = format!(
                "{}?q={}&format=json",
                endpoint.search_url_base,
                encode_query(&query),
            );
            let grant = if endpoint.is_explicit_local {
                crate::network_guard::NetworkGrant::for_explicit_local_origin(
                    &endpoint.search_url_base,
                    false,
                )
            } else {
                crate::network_guard::NetworkGrant::for_user_configured_public_origin(
                    &endpoint.search_url_base,
                    false,
                )
            }
            .map_err(|err| {
                SearchTransportError::new(
                    "network_guard_denied",
                    format!("NETWORK_GUARD_DENIED: {err}"),
                    false,
                )
            })?;
            let headers = std::collections::HashMap::from([
                ("Accept".to_string(), "application/json".to_string()),
            ]);
            let response = crate::send_guarded_api_get_no_redirect(
                &url,
                &headers,
                grant,
                &|candidate| endpoint.allows_search_url(candidate),
                timeout,
            )
            .await
            .map_err(classify_network_error)?;
            let status = response.status().as_u16();
            if !response.status().is_success() {
                return Err(classify_searxng_http_status(status));
            }
            let final_url = response.url().to_string();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let (bytes, truncated) = read_limited_response(response, MAX_RESPONSE_BYTES, false)
                .await
                .map_err(|_| SearchTransportError::new("provider_unavailable", "Failed to read SearXNG response", false))?;
            if truncated {
                return Err(SearchTransportError::new(
                    "invalid_response",
                    "SearXNG response exceeded 2 MiB limit",
                    false,
                ));
            }
            Ok(SearchFetchOutcome {
                status,
                final_url,
                content_type,
                body: String::from_utf8_lossy(&bytes).to_string(),
                truncated: false,
            })
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebFetchResponse {
    pub url: String,
    pub final_url: String,
    pub title: String,
    pub content: String,
    pub content_type: String,
    pub char_count: usize,
    pub truncated: bool,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retrieval: Option<WebFetchRetrieval>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebFetchRetrieval {
    pub usable: bool,
    pub direct_error: String,
    pub reader_status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_status: Option<u16>,
}

struct FetchedBody {
    status: u16,
    final_url: String,
    content_type: String,
    text: String,
    truncated: bool,
}

#[cfg(test)]
struct SearchAttempt {
    provider: String,
    source_url: String,
    html: String,
    truncated: bool,
}

fn validate_builtin_engine(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "yahoo" => Some("yahoo"),
        "quark" => Some("quark"),
        "duckduckgo" => Some("duckduckgo"),
        "bing" => Some("bing"),
        "baidu" => Some("baidu"),
        _ => None,
    }
}

fn format_structured_error(payload: &WebSearchErrorPayload) -> String {
    serde_json::to_string(payload).unwrap_or_else(|_| {
        format!("{}: {}", payload.code, payload.message)
    })
}

fn single_error(code: &str, message: impl Into<String>, provider: impl Into<String>, user_action_required: bool) -> String {
    format_structured_error(&WebSearchErrorPayload {
        code: code.to_string(),
        message: message.into(),
        user_action_required,
        provider: provider.into(),
        attempts: Vec::new(),
    })
}

fn classify_network_error(error: String) -> SearchTransportError {
    if error.contains("NETWORK_GUARD_DENIED") {
        return SearchTransportError::new("network_guard_denied", error, false);
    }
    let lower = error.to_ascii_lowercase();
    if lower.contains("timeout") || lower.contains("timed out") {
        return SearchTransportError::new("timeout", "Search request timed out", false);
    }
    if lower.contains("abort") || lower.contains("cancel") {
        return SearchTransportError::new("aborted", "Aborted", false);
    }
    SearchTransportError::new("provider_unavailable", "Search request failed", false)
}

fn normalize_unique_builtin_list(engines: &[String]) -> Result<Vec<&'static str>, String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in engines {
        let Some(engine) = validate_builtin_engine(raw) else {
            return Err(single_error("invalid_policy", "Search policy contains an unsupported engine", "invalid", false));
        };
        if !seen.insert(engine) {
            return Err(single_error("invalid_policy", "Search policy contains duplicate engines", "invalid", false));
        }
        out.push(engine);
    }
    if out.is_empty() {
        return Err(single_error("invalid_policy", "Search policy must include at least one engine", "invalid", false));
    }
    Ok(out)
}

pub fn validate_policy_input(
    policy: &WebSearchPolicyInput,
    requested_max_results: Option<usize>,
) -> Result<ValidatedSearchPolicy, String> {
    match policy.version {
        None => {
            if policy.enabled != Some(true) {
                return Err(single_error("network_read_disabled", "Web search is disabled for this Turn", "disabled", false));
            }
            if policy.engines.is_some() || policy.max_results.is_some() || policy.binding_revision.is_some() {
                return Err(single_error("invalid_policy", "Unversioned search policy contains conflicting v2 fields", "invalid", false));
            }
            let raw_provider = policy.provider.as_deref().unwrap_or("");
            let Some(engine) = validate_builtin_engine(raw_provider) else {
                return Err(single_error("invalid_policy", "Unsupported search provider", raw_provider, false));
            };
            let max_results = requested_max_results
                .unwrap_or(DEFAULT_MAX_RESULTS)
                .clamp(1, LEGACY_MAX_SEARCH_RESULTS);
            Ok(ValidatedSearchPolicy::SingleBuiltin {
                engine,
                max_results,
                is_legacy_v1: true,
            })
        }
        Some(2) => {
            if policy.enabled != Some(true) {
                return Err(single_error("network_read_disabled", "Web search is disabled for this Turn", "disabled", false));
            }
            let raw_provider = policy.provider.as_deref().unwrap_or("").trim();
            let snapshot_max = policy.max_results.ok_or_else(|| {
                single_error("invalid_policy", "Search policy maxResults is required", raw_provider, false)
            })?;
            if !(1..=MAX_SEARCH_RESULTS).contains(&snapshot_max) {
                return Err(single_error("invalid_policy", "Search policy maxResults must be between 1 and 10", raw_provider, false));
            }
            let effective_max = requested_max_results
                .unwrap_or(snapshot_max)
                .clamp(1, snapshot_max.min(MAX_SEARCH_RESULTS));

            if let Some(engine) = validate_builtin_engine(raw_provider) {
                if policy.binding_revision.is_some() {
                    return Err(single_error("invalid_policy", "Built-in engine policy must not carry bindingRevision", raw_provider, false));
                }
                let list = policy.engines.as_deref().ok_or_else(|| {
                    single_error("invalid_policy", "Built-in engine policy requires engines", raw_provider, false)
                })?;
                let validated = normalize_unique_builtin_list(list)?;
                if validated.len() != 1 || validated[0] != engine {
                    return Err(single_error("invalid_policy", "Built-in engine policy engines must match provider", raw_provider, false));
                }
                return Ok(ValidatedSearchPolicy::SingleBuiltin {
                    engine,
                    max_results: effective_max,
                    is_legacy_v1: false,
                });
            }

            match raw_provider {
                "aggregate" | "aggregate_custom" => {
                    if policy.binding_revision.is_some() {
                        return Err(single_error("invalid_policy", "Aggregate policy must not carry bindingRevision", raw_provider, false));
                    }
                    let list = policy.engines.as_deref().ok_or_else(|| {
                        single_error("invalid_policy", "Aggregate policy requires engines", raw_provider, false)
                    })?;
                    let validated = normalize_unique_builtin_list(list)?;
                    Ok(ValidatedSearchPolicy::Aggregate {
                        provider: if raw_provider == "aggregate" { "aggregate" } else { "aggregate_custom" },
                        engines: validated,
                        max_results: effective_max,
                    })
                }
                "brave" => {
                    if !BRAVE_ADAPTER_ENABLED {
                        return Err(single_error("adapter_disabled", "Brave Search adapter is disabled", "brave", true));
                    }
                    if policy.engines.as_ref().is_some_and(|list| !list.is_empty()) {
                        return Err(single_error("invalid_policy", "Brave policy must not carry engines", "brave", false));
                    }
                    let rev = policy.binding_revision.as_deref().map(str::trim).unwrap_or("");
                    if rev.is_empty() {
                        return Err(single_error("missing_key", "Brave bindingRevision is required", "brave", true));
                    }
                    Ok(ValidatedSearchPolicy::Brave {
                        max_results: effective_max,
                        binding_revision: rev.to_string(),
                    })
                }
                "searxng" => {
                    if !SEARXNG_ADAPTER_ENABLED {
                        return Err(single_error("adapter_disabled", "SearXNG adapter is disabled", "searxng", true));
                    }
                    if policy.engines.as_ref().is_some_and(|list| !list.is_empty()) {
                        return Err(single_error("invalid_policy", "SearXNG policy must not carry engines", "searxng", false));
                    }
                    let rev = policy.binding_revision.as_deref().map(str::trim).unwrap_or("");
                    if rev.is_empty() {
                        return Err(single_error("missing_endpoint", "SearXNG bindingRevision is required", "searxng", true));
                    }
                    Ok(ValidatedSearchPolicy::Searxng {
                        max_results: effective_max,
                        binding_revision: rev.to_string(),
                    })
                }
                _ => Err(single_error("invalid_policy", "Unsupported search provider", raw_provider, false)),
            }
        }
        Some(other) => Err(single_error(
            "invalid_policy",
            format!("Unsupported search policy version: {other}"),
            "invalid",
            false,
        )),
    }
}

pub fn resolve_effective_timeout(timeout_ms: Option<u64>) -> Duration {
    match timeout_ms {
        Some(ms) if ms > 0 => AGGREGATE_GROUP_TIMEOUT.min(Duration::from_millis(ms)),
        _ => AGGREGATE_GROUP_TIMEOUT,
    }
}

pub fn canonical_dedup_url(raw: &str) -> String {
    let Ok(mut url) = Url::parse(raw.trim()) else {
        return raw.trim().to_string();
    };
    if let Some(host) = url.host_str().map(|h| h.to_ascii_lowercase()) {
        if (host == "bing.com" || host.ends_with(".bing.com")) && url.path() == "/ck/a" {
            if let Some(unwrapped) = normalize_bing_url(url.as_str()).and_then(|u| Url::parse(&u).ok()) {
                url = unwrapped;
            }
        } else if host == "r.jina.ai" && (url.path().starts_with("/http://") || url.path().starts_with("/https://")) {
            let candidate = format!("{}{}", &url.path()[1..], url.query().map(|q| format!("?{q}")).unwrap_or_default());
            if let Ok(unwrapped) = Url::parse(&candidate) {
                url = unwrapped;
            }
        }
    }
    url.set_fragment(None);
    let mut kept_pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| {
            let lower = key.to_ascii_lowercase();
            !lower.starts_with("utm_") && lower != "fbclid" && lower != "gclid"
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    kept_pairs.sort();
    if kept_pairs.is_empty() {
        url.set_query(None);
    } else {
        let mut serializer = url::form_urlencoded::Serializer::new(String::new());
        for (k, v) in kept_pairs {
            serializer.append_pair(&k, &v);
        }
        url.set_query(Some(&serializer.finish()));
    }
    url.to_string()
}

fn sanitize_unicode_text(raw: &str, max_chars: usize) -> String {
    let cleaned = cleanup_html_fragment(raw);
    let (bounded, _, _) = truncate_chars(&cleaned, max_chars);
    bounded
}

pub fn sanitize_search_result_item(
    item: WebSearchResultItem,
    engine_id: &str,
) -> Option<WebSearchResultItem> {
    let raw_url = item.url.trim();
    if raw_url.is_empty() || raw_url.chars().count() > MAX_RESULT_URL_CHARS {
        return None;
    }
    let validated_url = crate::network_guard::validate_network_url(raw_url).ok()?;
    let url_str = validated_url.to_string();
    if url_str.chars().count() > MAX_RESULT_URL_CHARS {
        return None;
    }
    let title = sanitize_unicode_text(&item.title, MAX_RESULT_TITLE_CHARS);
    if title.is_empty() {
        return None;
    }
    let snippet = sanitize_unicode_text(&item.snippet, MAX_RESULT_SNIPPET_CHARS);
    Some(WebSearchResultItem {
        title,
        url: url_str,
        snippet,
        source: item.source,
        matched_providers: Some(vec![engine_id.to_string()]),
    })
}

fn merge_aggregate_results(
    ordered_results: &[(String, Vec<WebSearchResultItem>, bool)],
    max_results: usize,
) -> (Vec<WebSearchResultItem>, bool) {
    let max_len = ordered_results
        .iter()
        .map(|(_, items, _)| items.len())
        .max()
        .unwrap_or(0);
    let mut merged: Vec<WebSearchResultItem> = Vec::new();
    let mut index_by_key: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for rank in 0..max_len {
        for (engine_id, items, _) in ordered_results {
            let Some(item) = items.get(rank) else {
                continue;
            };
            let key = canonical_dedup_url(&item.url);
            if let Some(&pos) = index_by_key.get(&key) {
                let providers = merged[pos]
                    .matched_providers
                    .get_or_insert_with(Vec::new);
                if !providers.iter().any(|existing| existing == engine_id) {
                    providers.push(engine_id.clone());
                }
            } else {
                let mut entry = item.clone();
                entry.matched_providers = Some(vec![engine_id.clone()]);
                index_by_key.insert(key, merged.len());
                merged.push(entry);
            }
        }
    }
    let any_truncated = ordered_results.iter().any(|(_, _, t)| *t);
    let truncated = any_truncated || merged.len() > max_results;
    merged.truncate(max_results);
    (merged, truncated)
}

fn looks_like_empty_search_page(engine: &str, html: &str) -> bool {
    let lower = html.to_ascii_lowercase();
    if lower.contains("no results")
        || lower.contains("did not match any documents")
        || lower.contains("nothing found")
        || lower.contains("b_no")
        || lower.contains("no-results")
        || html.contains("没有找到")
        || html.contains("未找到")
        || html.contains("暂无相关结果")
    {
        return true;
    }
    match engine {
        "duckduckgo" => lower.contains("result__body") || lower.contains("duckduckgo"),
        "bing" => lower.contains("b_results") || lower.contains("b_content"),
        "yahoo" => lower.contains("searchcentermiddle") || lower.contains("yahoo"),
        "quark" => lower.contains("sm.cn") || lower.contains("quark") || lower.contains("<html"),
        "baidu" => lower.contains("content_left") || lower.contains("baidu"),
        _ => false,
    }
}

struct EngineRunOutcome {
    attempt: WebSearchAttempt,
    results: Vec<WebSearchResultItem>,
    truncated: bool,
    source_url: Option<String>,
    error_message: Option<String>,
    user_action_required: bool,
}

async fn run_single_builtin_engine(
    transport: &dyn WebSearchTransport,
    engine: &'static str,
    query: &str,
    per_request_timeout: Duration,
) -> EngineRunOutcome {
    let started = Instant::now();
    let url = search_url(engine, query);
    match transport.fetch_builtin_engine(engine, &url, per_request_timeout).await {
        Ok(outcome) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            if is_search_challenge(engine, &outcome.final_url, &outcome.body) {
                return EngineRunOutcome {
                    attempt: WebSearchAttempt {
                        provider: engine.to_string(),
                        result_count: 0,
                        status: "error".to_string(),
                        error_code: Some("challenge".to_string()),
                        elapsed_ms,
                    },
                    results: Vec::new(),
                    truncated: false,
                    source_url: Some(outcome.final_url),
                    error_message: Some(format!("{engine} search returned an anti-bot verification page")),
                    user_action_required: false,
                };
            }
            let raw_results = parse_search_results(engine, &outcome.body);
            let sanitized: Vec<WebSearchResultItem> = raw_results
                .into_iter()
                .filter_map(|item| sanitize_search_result_item(item, engine))
                .collect();
            if sanitized.is_empty() {
                let code = if looks_like_empty_search_page(engine, &outcome.body) {
                    "no_results"
                } else {
                    "parse_failed"
                };
                return EngineRunOutcome {
                    attempt: WebSearchAttempt {
                        provider: engine.to_string(),
                        result_count: 0,
                        status: code.to_string(),
                        error_code: Some(code.to_string()),
                        elapsed_ms,
                    },
                    results: Vec::new(),
                    truncated: outcome.truncated,
                    source_url: Some(outcome.final_url),
                    error_message: Some(if code == "no_results" {
                        format!("{engine} returned no matching results")
                    } else {
                        format!("{engine} returned an unrecognized HTML response")
                    }),
                    user_action_required: false,
                };
            }
            EngineRunOutcome {
                attempt: WebSearchAttempt {
                    provider: engine.to_string(),
                    result_count: sanitized.len(),
                    status: "ok".to_string(),
                    error_code: None,
                    elapsed_ms,
                },
                results: sanitized,
                truncated: outcome.truncated,
                source_url: Some(outcome.final_url),
                error_message: None,
                user_action_required: false,
            }
        }
        Err(err) => {
            let elapsed_ms = started.elapsed().as_millis() as u64;
            EngineRunOutcome {
                attempt: WebSearchAttempt {
                    provider: engine.to_string(),
                    result_count: 0,
                    status: if err.code == "timeout" { "timeout".to_string() } else { "error".to_string() },
                    error_code: Some(err.code),
                    elapsed_ms,
                },
                results: Vec::new(),
                truncated: false,
                source_url: None,
                error_message: Some(err.message),
                user_action_required: err.user_action_required,
            }
        }
    }
}

async fn run_indexed_builtin_engine(
    idx: usize,
    transport: &dyn WebSearchTransport,
    engine: &'static str,
    query: &str,
    per_request_timeout: Duration,
) -> (usize, EngineRunOutcome) {
    (idx, run_single_builtin_engine(transport, engine, query, per_request_timeout).await)
}

#[derive(Debug, Clone, Default)]
pub struct ExternalSearchBinding {
    pub brave_api_key: Option<String>,
    pub searxng_endpoint: Option<crate::web_search_config::NormalizedSearxngEndpoint>,
}

pub(crate) fn should_allow_jina_fallback(requested_url: &str, primary_error: &str) -> bool {
    let err_upper = primary_error.to_ascii_uppercase();
    if err_upper.contains("NETWORK_GUARD_DENIED")
        || err_upper.contains("ABORTED")
        || err_upper.contains("CANCELLED")
        || err_upper.contains("CANCELED")
    {
        return false;
    }
    if crate::network_guard::is_explicit_local_network_url(requested_url) {
        return false;
    }
    crate::network_guard::validate_network_url(requested_url).is_ok()
}

fn parse_brave_json_results(body: &str) -> Result<Vec<WebSearchResultItem>, SearchTransportError> {
    let value: Value = serde_json::from_str(body).map_err(|_| {
        SearchTransportError::new("invalid_response", "Brave Search API returned invalid JSON", false)
    })?;
    let Some(web) = value.get("web").and_then(|v| v.as_object()) else {
        if value.is_object() {
            return Ok(Vec::new());
        }
        return Err(SearchTransportError::new(
            "invalid_response",
            "Brave Search API response missing web object",
            false,
        ));
    };
    let Some(results) = web.get("results").and_then(|v| v.as_array()) else {
        return Ok(Vec::new());
    };
    Ok(results
        .iter()
        .filter_map(|entry| {
            let title = entry.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let url = entry.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let snippet = entry
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            sanitize_search_result_item(
                WebSearchResultItem {
                    title: title.to_string(),
                    url: url.to_string(),
                    snippet: snippet.to_string(),
                    source: "Brave Search".to_string(),
                    matched_providers: None,
                },
                "brave",
            )
        })
        .collect())
}

fn parse_searxng_json_results(body: &str) -> Result<Vec<WebSearchResultItem>, SearchTransportError> {
    let value: Value = serde_json::from_str(body).map_err(|_| {
        SearchTransportError::new("invalid_response", "SearXNG instance returned invalid JSON", false)
    })?;
    let Some(results) = value.get("results").and_then(|v| v.as_array()) else {
        return Err(SearchTransportError::new(
            "invalid_response",
            "SearXNG response missing results array; check JSON output format",
            true,
        ));
    };
    Ok(results
        .iter()
        .filter_map(|entry| {
            let title = entry.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let url = entry.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let snippet = entry.get("content").and_then(|v| v.as_str()).unwrap_or("");
            sanitize_search_result_item(
                WebSearchResultItem {
                    title: title.to_string(),
                    url: url.to_string(),
                    snippet: snippet.to_string(),
                    source: "SearXNG".to_string(),
                    matched_providers: None,
                },
                "searxng",
            )
        })
        .collect())
}

pub async fn execute_web_search_with_transport(
    transport: &dyn WebSearchTransport,
    query: &str,
    policy: &ValidatedSearchPolicy,
    group_timeout: Duration,
) -> Result<WebSearchResponse, String> {
    execute_web_search_with_transport_bound(transport, query, policy, group_timeout, None).await
}

pub async fn execute_web_search_with_transport_bound(
    transport: &dyn WebSearchTransport,
    query: &str,
    policy: &ValidatedSearchPolicy,
    group_timeout: Duration,
    external_binding: Option<&ExternalSearchBinding>,
) -> Result<WebSearchResponse, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err(single_error("invalid_query", "web_search query is required", "invalid", false));
    }

    match policy {
        ValidatedSearchPolicy::SingleBuiltin { engine, max_results, .. } => {
            let outcome = match tokio::time::timeout(
                group_timeout,
                run_single_builtin_engine(transport, engine, query, group_timeout),
            )
            .await
            {
                Ok(out) => out,
                Err(_) => EngineRunOutcome {
                    attempt: WebSearchAttempt {
                        provider: (*engine).to_string(),
                        result_count: 0,
                        status: "timeout".to_string(),
                        error_code: Some("timeout".to_string()),
                        elapsed_ms: group_timeout.as_millis() as u64,
                    },
                    results: Vec::new(),
                    truncated: false,
                    source_url: None,
                    error_message: Some(format!("{engine} search timed out")),
                    user_action_required: false,
                },
            };
            if outcome.results.is_empty() {
                let code = outcome.attempt.error_code.clone().unwrap_or_else(|| "no_results".to_string());
                if code == "aborted" {
                    return Err("Aborted".to_string());
                }
                return Err(format_structured_error(&WebSearchErrorPayload {
                    code,
                    message: outcome.error_message.unwrap_or_else(|| format!("{engine} search returned no usable results")),
                    user_action_required: outcome.user_action_required,
                    provider: (*engine).to_string(),
                    attempts: vec![outcome.attempt],
                }));
            }
            let mut results = outcome.results;
            let truncated = outcome.truncated || results.len() > *max_results;
            results.truncate(*max_results);
            Ok(WebSearchResponse {
                query: query.to_string(),
                provider: (*engine).to_string(),
                results,
                truncated,
                source_url: outcome.source_url,
                partial: Some(false),
                attempts: Some(vec![outcome.attempt]),
                fallback_provider: None,
                fallback_reason: None,
            })
        }
        ValidatedSearchPolicy::Aggregate { provider, engines, max_results } => {
            let deadline = tokio::time::Instant::now() + group_timeout;
            let mut outcomes: Vec<Option<EngineRunOutcome>> = (0..engines.len()).map(|_| None).collect();
            let mut in_flight: Vec<bool> = vec![false; engines.len()];
            let mut next_idx: usize = 0;
            let mut tasks = FuturesUnordered::new();

            while next_idx < engines.len() && tasks.len() < AGGREGATE_CONCURRENCY_LIMIT {
                let idx = next_idx;
                let engine = engines[idx];
                next_idx += 1;
                in_flight[idx] = true;
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                tasks.push(run_indexed_builtin_engine(idx, transport, engine, query, remaining));
            }

            while !tasks.is_empty() {
                match tokio::time::timeout_at(deadline, tasks.next()).await {
                    Ok(Some((idx, outcome))) => {
                        in_flight[idx] = false;
                        outcomes[idx] = Some(outcome);
                        if next_idx < engines.len() {
                            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                            if remaining.is_zero() {
                                continue;
                            }
                            let launch_idx = next_idx;
                            let engine = engines[launch_idx];
                            next_idx += 1;
                            in_flight[launch_idx] = true;
                            tasks.push(run_indexed_builtin_engine(launch_idx, transport, engine, query, remaining));
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        drop(tasks);
                        break;
                    }
                }
            }

            let mut attempts = Vec::with_capacity(engines.len());
            let mut ordered_results: Vec<(String, Vec<WebSearchResultItem>, bool)> = Vec::new();
            let mut had_failure = false;
            let mut primary_error_code = None;
            let mut any_user_action = false;

            for (idx, engine) in engines.iter().enumerate() {
                match outcomes[idx].take() {
                    Some(outcome) => {
                        if outcome.attempt.status != "ok" {
                            had_failure = true;
                            if primary_error_code.is_none() {
                                primary_error_code = outcome.attempt.error_code.clone();
                            }
                            any_user_action |= outcome.user_action_required;
                        }
                        if !outcome.results.is_empty() {
                            ordered_results.push(((*engine).to_string(), outcome.results, outcome.truncated));
                        }
                        attempts.push(outcome.attempt);
                    }
                    None => {
                        had_failure = true;
                        let code = if in_flight[idx] { "timeout" } else { "not_started" };
                        if primary_error_code.is_none() {
                            primary_error_code = Some(code.to_string());
                        }
                        attempts.push(WebSearchAttempt {
                            provider: (*engine).to_string(),
                            result_count: 0,
                            status: code.to_string(),
                            error_code: Some(code.to_string()),
                            elapsed_ms: if in_flight[idx] { group_timeout.as_millis() as u64 } else { 0 },
                        });
                    }
                }
            }

            let (results, truncated) = merge_aggregate_results(&ordered_results, *max_results);
            if results.is_empty() {
                let code = if attempts.iter().all(|a| a.error_code.as_deref() == Some("no_results")) {
                    "no_results".to_string()
                } else {
                    primary_error_code.unwrap_or_else(|| "no_results".to_string())
                };
                if code == "aborted" {
                    return Err("Aborted".to_string());
                }
                return Err(format_structured_error(&WebSearchErrorPayload {
                    code,
                    message: format!("No usable results from {provider}"),
                    user_action_required: any_user_action,
                    provider: (*provider).to_string(),
                    attempts,
                }));
            }

            Ok(WebSearchResponse {
                query: query.to_string(),
                provider: (*provider).to_string(),
                results,
                truncated,
                source_url: None,
                partial: Some(had_failure),
                attempts: Some(attempts),
                fallback_provider: None,
                fallback_reason: None,
            })
        }
        ValidatedSearchPolicy::Brave { max_results, .. } => {
            let started = Instant::now();
            let Some(api_key) = external_binding.and_then(|b| b.brave_api_key.as_deref()).filter(|k| !k.trim().is_empty()) else {
                return Err(single_error("missing_key", "Brave API key is not configured", "brave", true));
            };
            let outcome = tokio::time::timeout(
                group_timeout,
                transport.fetch_brave_api(api_key, query, *max_results, group_timeout),
            )
            .await;
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let fetched = match outcome {
                Ok(Ok(f)) => f,
                Ok(Err(err)) => {
                    if err.code == "aborted" {
                        return Err("Aborted".to_string());
                    }
                    let attempt = WebSearchAttempt {
                        provider: "brave".to_string(),
                        result_count: 0,
                        status: if err.code == "timeout" { "timeout" } else { "error" }.to_string(),
                        error_code: Some(err.code.clone()),
                        elapsed_ms,
                    };
                    return Err(format_structured_error(&WebSearchErrorPayload {
                        code: err.code,
                        message: err.message,
                        user_action_required: err.user_action_required,
                        provider: "brave".to_string(),
                        attempts: vec![attempt],
                    }));
                }
                Err(_) => {
                    let attempt = WebSearchAttempt {
                        provider: "brave".to_string(),
                        result_count: 0,
                        status: "timeout".to_string(),
                        error_code: Some("timeout".to_string()),
                        elapsed_ms,
                    };
                    return Err(format_structured_error(&WebSearchErrorPayload {
                        code: "timeout".to_string(),
                        message: "Brave Search API timed out".to_string(),
                        user_action_required: false,
                        provider: "brave".to_string(),
                        attempts: vec![attempt],
                    }));
                }
            };
            if fetched.truncated {
                let attempt = WebSearchAttempt {
                    provider: "brave".to_string(),
                    result_count: 0,
                    status: "error".to_string(),
                    error_code: Some("invalid_response".to_string()),
                    elapsed_ms,
                };
                return Err(format_structured_error(&WebSearchErrorPayload {
                    code: "invalid_response".to_string(),
                    message: "Brave Search API response exceeded 2 MiB limit".to_string(),
                    user_action_required: false,
                    provider: "brave".to_string(),
                    attempts: vec![attempt],
                }));
            }
            let mut results = match parse_brave_json_results(&fetched.body) {
                Ok(items) => items,
                Err(err) => {
                    let attempt = WebSearchAttempt {
                        provider: "brave".to_string(),
                        result_count: 0,
                        status: "error".to_string(),
                        error_code: Some(err.code.clone()),
                        elapsed_ms,
                    };
                    return Err(format_structured_error(&WebSearchErrorPayload {
                        code: err.code,
                        message: err.message,
                        user_action_required: err.user_action_required,
                        provider: "brave".to_string(),
                        attempts: vec![attempt],
                    }));
                }
            };
            if results.is_empty() {
                let attempt = WebSearchAttempt {
                    provider: "brave".to_string(),
                    result_count: 0,
                    status: "no_results".to_string(),
                    error_code: Some("no_results".to_string()),
                    elapsed_ms,
                };
                return Err(format_structured_error(&WebSearchErrorPayload {
                    code: "no_results".to_string(),
                    message: "Brave Search returned no matching results".to_string(),
                    user_action_required: false,
                    provider: "brave".to_string(),
                    attempts: vec![attempt],
                }));
            }
            let truncated = results.len() > *max_results;
            results.truncate(*max_results);
            let attempt = WebSearchAttempt {
                provider: "brave".to_string(),
                result_count: results.len(),
                status: "ok".to_string(),
                error_code: None,
                elapsed_ms,
            };
            Ok(WebSearchResponse {
                query: query.to_string(),
                provider: "brave".to_string(),
                results,
                truncated,
                source_url: None,
                partial: Some(false),
                attempts: Some(vec![attempt]),
                fallback_provider: None,
                fallback_reason: None,
            })
        }
        ValidatedSearchPolicy::Searxng { max_results, .. } => {
            let started = Instant::now();
            let Some(endpoint) = external_binding.and_then(|b| b.searxng_endpoint.as_ref()) else {
                return Err(single_error("missing_endpoint", "SearXNG instance URL is not configured", "searxng", true));
            };
            let outcome = tokio::time::timeout(
                group_timeout,
                transport.fetch_searxng_api(endpoint, query, group_timeout),
            )
            .await;
            let elapsed_ms = started.elapsed().as_millis() as u64;
            let fetched = match outcome {
                Ok(Ok(f)) => f,
                Ok(Err(err)) => {
                    if err.code == "aborted" {
                        return Err("Aborted".to_string());
                    }
                    let attempt = WebSearchAttempt {
                        provider: "searxng".to_string(),
                        result_count: 0,
                        status: if err.code == "timeout" { "timeout" } else { "error" }.to_string(),
                        error_code: Some(err.code.clone()),
                        elapsed_ms,
                    };
                    return Err(format_structured_error(&WebSearchErrorPayload {
                        code: err.code,
                        message: err.message,
                        user_action_required: err.user_action_required,
                        provider: "searxng".to_string(),
                        attempts: vec![attempt],
                    }));
                }
                Err(_) => {
                    let attempt = WebSearchAttempt {
                        provider: "searxng".to_string(),
                        result_count: 0,
                        status: "timeout".to_string(),
                        error_code: Some("timeout".to_string()),
                        elapsed_ms,
                    };
                    return Err(format_structured_error(&WebSearchErrorPayload {
                        code: "timeout".to_string(),
                        message: "SearXNG request timed out".to_string(),
                        user_action_required: false,
                        provider: "searxng".to_string(),
                        attempts: vec![attempt],
                    }));
                }
            };
            if fetched.truncated {
                let attempt = WebSearchAttempt {
                    provider: "searxng".to_string(),
                    result_count: 0,
                    status: "error".to_string(),
                    error_code: Some("invalid_response".to_string()),
                    elapsed_ms,
                };
                return Err(format_structured_error(&WebSearchErrorPayload {
                    code: "invalid_response".to_string(),
                    message: "SearXNG response exceeded 2 MiB limit".to_string(),
                    user_action_required: false,
                    provider: "searxng".to_string(),
                    attempts: vec![attempt],
                }));
            }
            let mut results = match parse_searxng_json_results(&fetched.body) {
                Ok(items) => items,
                Err(err) => {
                    let attempt = WebSearchAttempt {
                        provider: "searxng".to_string(),
                        result_count: 0,
                        status: "error".to_string(),
                        error_code: Some(err.code.clone()),
                        elapsed_ms,
                    };
                    return Err(format_structured_error(&WebSearchErrorPayload {
                        code: err.code,
                        message: err.message,
                        user_action_required: err.user_action_required,
                        provider: "searxng".to_string(),
                        attempts: vec![attempt],
                    }));
                }
            };
            if results.is_empty() {
                let attempt = WebSearchAttempt {
                    provider: "searxng".to_string(),
                    result_count: 0,
                    status: "no_results".to_string(),
                    error_code: Some("no_results".to_string()),
                    elapsed_ms,
                };
                return Err(format_structured_error(&WebSearchErrorPayload {
                    code: "no_results".to_string(),
                    message: "SearXNG returned no matching results".to_string(),
                    user_action_required: false,
                    provider: "searxng".to_string(),
                    attempts: vec![attempt],
                }));
            }
            let truncated = results.len() > *max_results;
            results.truncate(*max_results);
            let attempt = WebSearchAttempt {
                provider: "searxng".to_string(),
                result_count: results.len(),
                status: "ok".to_string(),
                error_code: None,
                elapsed_ms,
            };
            Ok(WebSearchResponse {
                query: query.to_string(),
                provider: "searxng".to_string(),
                results,
                truncated,
                source_url: None,
                partial: Some(false),
                attempts: Some(vec![attempt]),
                fallback_provider: None,
                fallback_reason: None,
            })
        }
    }
}

fn resolve_external_binding(
    policy: &ValidatedSearchPolicy,
    config_dir: Option<&std::path::Path>,
    service_manager: Option<&crate::web_search_config::WebSearchServiceManager>,
) -> Result<Option<ExternalSearchBinding>, String> {
    match policy {
        ValidatedSearchPolicy::Brave { binding_revision, .. } => {
            let (Some(dir), Some(mgr)) = (config_dir, service_manager) else {
                return Err(single_error("missing_key", "Brave API key is not configured", "brave", true));
            };
            let key = mgr
                .resolve_brave_credentials_with_backend(
                    dir,
                    &crate::web_search_config::PlatformSecretBackend,
                    binding_revision,
                )
                .map_err(|(code, message)| single_error(&code, message, "brave", true))?;
            Ok(Some(ExternalSearchBinding {
                brave_api_key: Some(key),
                searxng_endpoint: None,
            }))
        }
        ValidatedSearchPolicy::Searxng { binding_revision, .. } => {
            let (Some(dir), Some(mgr)) = (config_dir, service_manager) else {
                return Err(single_error("missing_endpoint", "SearXNG instance URL is not configured", "searxng", true));
            };
            let endpoint = mgr
                .resolve_searxng_endpoint_with_backend(
                    dir,
                    &crate::web_search_config::PlatformSecretBackend,
                    binding_revision,
                )
                .map_err(|(code, message)| single_error(&code, message, "searxng", true))?;
            Ok(Some(ExternalSearchBinding {
                brave_api_key: None,
                searxng_endpoint: Some(endpoint),
            }))
        }
        _ => Ok(None),
    }
}

pub async fn execute_web_search_for_knowledge(
    query: String,
    policy_input: Option<&WebSearchPolicyInput>,
    legacy_provider: Option<&str>,
    timeout: Duration,
    config_dir: Option<&std::path::Path>,
    service_manager: Option<&crate::web_search_config::WebSearchServiceManager>,
) -> Result<Vec<WebSearchResultItem>, String> {
    let policy = match policy_input {
        Some(input) => validate_policy_input(input, Some(LEGACY_MAX_SEARCH_RESULTS))?,
        None => {
            let raw = legacy_provider.unwrap_or("");
            let Some(engine) = validate_builtin_engine(raw) else {
                return Err("KNOWLEDGE_UNSUPPORTED_SEARCH_PROVIDER".into());
            };
            ValidatedSearchPolicy::SingleBuiltin {
                engine,
                max_results: LEGACY_MAX_SEARCH_RESULTS,
                is_legacy_v1: true,
            }
        }
    };
    let binding = resolve_external_binding(&policy, config_dir, service_manager)?;
    let transport = GuardedWebSearchTransport;
    execute_web_search_with_transport_bound(&transport, &query, &policy, timeout, binding.as_ref())
        .await
        .map(|response| response.results)
}

/// Standalone helper for headless bridges without a Tauri `AppHandle` (e.g. `examples/read_only_web_bridge.rs`).
/// Supports built-in single and aggregate policies; fails closed for external API bindings.
pub async fn web_search_standalone(
    query: String,
    policy: Option<WebSearchPolicyInput>,
    provider: Option<String>,
    max_results: Option<usize>,
    timeout_ms: Option<u64>,
) -> Result<WebSearchResponse, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err(single_error("invalid_query", "web_search query is required", "invalid", false));
    }
    let effective_policy = match policy {
        Some(input) => validate_policy_input(&input, max_results)?,
        None => {
            let raw = provider.as_deref().unwrap_or("");
            let Some(engine) = validate_builtin_engine(raw) else {
                return Err(single_error("invalid_policy", "Missing or unsupported search policy", raw, false));
            };
            ValidatedSearchPolicy::SingleBuiltin {
                engine,
                max_results: max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, LEGACY_MAX_SEARCH_RESULTS),
                is_legacy_v1: true,
            }
        }
    };
    let binding = resolve_external_binding(&effective_policy, None, None)?;
    let group_timeout = resolve_effective_timeout(timeout_ms);
    let transport = GuardedWebSearchTransport;
    execute_web_search_with_transport_bound(&transport, &query, &effective_policy, group_timeout, binding.as_ref()).await
}

#[tauri::command]
pub async fn web_search(
    app: tauri::AppHandle,
    service_manager: tauri::State<'_, crate::web_search_config::WebSearchServiceManager>,
    query: String,
    policy: Option<WebSearchPolicyInput>,
    provider: Option<String>,
    max_results: Option<usize>,
    allow_fallback: Option<bool>,
    request_id: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<WebSearchResponse, String> {
    let _ = allow_fallback;
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err(single_error("invalid_query", "web_search query is required", "invalid", false));
    }
    let effective_policy = match policy {
        Some(input) => validate_policy_input(&input, max_results)?,
        None => {
            let raw = provider.as_deref().unwrap_or("");
            let Some(engine) = validate_builtin_engine(raw) else {
                return Err(single_error("invalid_policy", "Missing or unsupported search policy", raw, false));
            };
            ValidatedSearchPolicy::SingleBuiltin {
                engine,
                max_results: max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, LEGACY_MAX_SEARCH_RESULTS),
                is_legacy_v1: true,
            }
        }
    };
    let config_dir = crate::web_search_config::app_config_dir(&app).ok();
    let binding = resolve_external_binding(&effective_policy, config_dir.as_deref(), Some(&service_manager))?;
    let group_timeout = resolve_effective_timeout(timeout_ms);
    let lease = crate::ProxyRequestLease::acquire(crate::normalize_proxy_request_id(request_id))?;
    let transport = GuardedWebSearchTransport;
    let result = crate::await_proxy_abortable_phase(
        &lease,
        group_timeout + Duration::from_secs(1),
        execute_web_search_with_transport_bound(&transport, &query, &effective_policy, group_timeout, binding.as_ref()),
    )
    .await;
    match result {
        Ok(response) => {
            if !lease.try_settle_success() {
                return Err("Aborted".to_string());
            }
            Ok(response)
        }
        Err(crate::ProxyPhaseError::Aborted) => Err("Aborted".to_string()),
        Err(crate::ProxyPhaseError::TimedOut) => Err(single_error(
            "timeout",
            "Search timed out",
            match &effective_policy {
                ValidatedSearchPolicy::SingleBuiltin { engine, .. } => *engine,
                ValidatedSearchPolicy::Aggregate { provider, .. } => *provider,
                ValidatedSearchPolicy::Brave { .. } => "brave",
                ValidatedSearchPolicy::Searxng { .. } => "searxng",
            },
            false,
        )),
        Err(crate::ProxyPhaseError::Inner(error)) => {
            if lease.is_cancelled() {
                return Err("Aborted".to_string());
            }
            Err(error)
        }
    }
}

pub async fn run_test_web_search_with_transport(
    transport: &dyn WebSearchTransport,
    request: WebSearchTestRequest,
) -> WebSearchTestResponse {
    run_test_web_search_with_transport_bound(transport, request, None).await
}

pub async fn run_test_web_search_with_transport_bound(
    transport: &dyn WebSearchTransport,
    request: WebSearchTestRequest,
    external_binding: Option<&ExternalSearchBinding>,
) -> WebSearchTestResponse {
    let started = Instant::now();
    let max_results = request.max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, MAX_SEARCH_RESULTS);
    let binding_rev_placeholder = if request.provider == "brave" || request.provider == "searxng" {
        Some("test-draft".to_string())
    } else {
        None
    };
    let policy_input = WebSearchPolicyInput {
        version: Some(2),
        enabled: Some(true),
        provider: Some(request.provider.clone()),
        engines: request.engines.clone().or_else(|| {
            validate_builtin_engine(&request.provider)
                .map(|e| vec![e.to_string()])
                .or_else(|| (request.provider == "aggregate").then(|| DEFAULT_BUILTIN_AGGREGATE_ENGINES.iter().map(|s| s.to_string()).collect()))
        }),
        max_results: Some(max_results),
        binding_revision: binding_rev_placeholder,
    };
    let validated = match validate_policy_input(&policy_input, Some(max_results)) {
        Ok(p) => p,
        Err(err) => {
            let parsed = serde_json::from_str::<WebSearchErrorPayload>(&err).ok();
            return WebSearchTestResponse {
                ok: false,
                outcome: "error".to_string(),
                provider: request.provider,
                query: TEST_SEARCH_QUERY.to_string(),
                total_results: 0,
                elapsed_ms: started.elapsed().as_millis() as u64,
                attempts: Vec::new(),
                error_code: Some(parsed.as_ref().map(|p| p.code.clone()).unwrap_or_else(|| "invalid_policy".to_string())),
                message: Some(parsed.as_ref().map(|p| p.message.clone()).unwrap_or(err)),
                user_action_required: parsed.map(|p| p.user_action_required).unwrap_or(true),
            };
        }
    };
    let timeout = resolve_effective_timeout(request.timeout_ms);
    match execute_web_search_with_transport_bound(transport, TEST_SEARCH_QUERY, &validated, timeout, external_binding).await {
        Ok(resp) => WebSearchTestResponse {
            ok: true,
            outcome: if resp.partial == Some(true) { "partial" } else { "results" }.to_string(),
            provider: resp.provider,
            query: TEST_SEARCH_QUERY.to_string(),
            total_results: resp.results.len(),
            elapsed_ms: started.elapsed().as_millis() as u64,
            attempts: resp.attempts.unwrap_or_default(),
            error_code: None,
            message: None,
            user_action_required: false,
        },
        Err(err) if err == "Aborted" => WebSearchTestResponse {
            ok: false,
            outcome: "cancelled".to_string(),
            provider: request.provider,
            query: TEST_SEARCH_QUERY.to_string(),
            total_results: 0,
            elapsed_ms: started.elapsed().as_millis() as u64,
            attempts: Vec::new(),
            error_code: Some("cancelled".to_string()),
            message: Some("Search test cancelled".to_string()),
            user_action_required: false,
        },
        Err(err) => {
            let parsed = serde_json::from_str::<WebSearchErrorPayload>(&err).ok();
            let code = parsed.as_ref().map(|p| p.code.clone()).unwrap_or_else(|| "provider_unavailable".to_string());
            let is_no_results = code == "no_results";
            WebSearchTestResponse {
                ok: is_no_results,
                outcome: if is_no_results { "no_results" } else { "error" }.to_string(),
                provider: request.provider,
                query: TEST_SEARCH_QUERY.to_string(),
                total_results: 0,
                elapsed_ms: started.elapsed().as_millis() as u64,
                attempts: parsed.as_ref().map(|p| p.attempts.clone()).unwrap_or_default(),
                error_code: Some(code),
                message: Some(parsed.as_ref().map(|p| p.message.clone()).unwrap_or(err)),
                user_action_required: parsed.map(|p| p.user_action_required).unwrap_or(false),
            }
        }
    }
}

#[tauri::command]
pub async fn test_web_search(
    app: tauri::AppHandle,
    service_manager: tauri::State<'_, crate::web_search_config::WebSearchServiceManager>,
    request: WebSearchTestRequest,
) -> Result<WebSearchTestResponse, String> {
    let provider_label = request.provider.clone();
    let timeout = resolve_effective_timeout(request.timeout_ms);
    let binding = match request.provider.as_str() {
        "brave" => {
            let draft_key = request.brave_api_key.as_deref().map(str::trim).filter(|k| !k.is_empty());
            if let Some(k) = draft_key {
                Some(ExternalSearchBinding {
                    brave_api_key: Some(k.to_string()),
                    searxng_endpoint: None,
                })
            } else if request.use_saved_credentials == Some(true) {
                let dir = crate::web_search_config::app_config_dir(&app).ok();
                match dir.as_deref().map(|d| {
                    service_manager.resolve_saved_brave_key_for_test(
                        d,
                        &crate::web_search_config::PlatformSecretBackend,
                    )
                }) {
                    Some(Ok(key)) => Some(ExternalSearchBinding {
                        brave_api_key: Some(key),
                        searxng_endpoint: None,
                    }),
                    Some(Err((code, message))) => {
                        return Ok(WebSearchTestResponse {
                            ok: false,
                            outcome: "error".to_string(),
                            provider: provider_label,
                            query: TEST_SEARCH_QUERY.to_string(),
                            total_results: 0,
                            elapsed_ms: 0,
                            attempts: Vec::new(),
                            error_code: Some(code),
                            message: Some(message),
                            user_action_required: true,
                        });
                    }
                    None => None,
                }
            } else {
                None
            }
        }
        "searxng" => {
            let draft_url = request.searxng_base_url.as_deref().map(str::trim).filter(|u| !u.is_empty());
            if let Some(raw) = draft_url {
                match crate::web_search_config::normalize_searxng_base_url(raw) {
                    Ok(endpoint) => Some(ExternalSearchBinding {
                        brave_api_key: None,
                        searxng_endpoint: Some(endpoint),
                    }),
                    Err(message) => {
                        return Ok(WebSearchTestResponse {
                            ok: false,
                            outcome: "error".to_string(),
                            provider: provider_label,
                            query: TEST_SEARCH_QUERY.to_string(),
                            total_results: 0,
                            elapsed_ms: 0,
                            attempts: Vec::new(),
                            error_code: Some("invalid_policy".to_string()),
                            message: Some(message),
                            user_action_required: true,
                        });
                    }
                }
            } else if request.use_saved_credentials == Some(true) {
                let dir = crate::web_search_config::app_config_dir(&app).ok();
                match dir.as_deref().map(|d| {
                    service_manager.resolve_saved_searxng_for_test(
                        d,
                        &crate::web_search_config::PlatformSecretBackend,
                    )
                }) {
                    Some(Ok(endpoint)) => Some(ExternalSearchBinding {
                        brave_api_key: None,
                        searxng_endpoint: Some(endpoint),
                    }),
                    Some(Err((code, message))) => {
                        return Ok(WebSearchTestResponse {
                            ok: false,
                            outcome: "error".to_string(),
                            provider: provider_label,
                            query: TEST_SEARCH_QUERY.to_string(),
                            total_results: 0,
                            elapsed_ms: 0,
                            attempts: Vec::new(),
                            error_code: Some(code),
                            message: Some(message),
                            user_action_required: true,
                        });
                    }
                    None => None,
                }
            } else {
                None
            }
        }
        _ => None,
    };
    let lease = crate::ProxyRequestLease::acquire(crate::normalize_proxy_request_id(request.request_id.clone()))?;
    let transport = GuardedWebSearchTransport;
    let result = crate::await_proxy_abortable_phase(
        &lease,
        timeout + Duration::from_secs(1),
        async move { Ok::<_, String>(run_test_web_search_with_transport_bound(&transport, request, binding.as_ref()).await) },
    )
    .await;
    match result {
        Ok(response) => {
            if !lease.try_settle_success() {
                return Ok(WebSearchTestResponse {
                    ok: false,
                    outcome: "cancelled".to_string(),
                    provider: provider_label,
                    query: TEST_SEARCH_QUERY.to_string(),
                    total_results: 0,
                    elapsed_ms: 0,
                    attempts: Vec::new(),
                    error_code: Some("cancelled".to_string()),
                    message: Some("Search test cancelled".to_string()),
                    user_action_required: false,
                });
            }
            Ok(response)
        }
        Err(crate::ProxyPhaseError::Aborted) => Ok(WebSearchTestResponse {
            ok: false,
            outcome: "cancelled".to_string(),
            provider: provider_label,
            query: TEST_SEARCH_QUERY.to_string(),
            total_results: 0,
            elapsed_ms: 0,
            attempts: Vec::new(),
            error_code: Some("cancelled".to_string()),
            message: Some("Search test cancelled".to_string()),
            user_action_required: false,
        }),
        Err(crate::ProxyPhaseError::TimedOut) => Ok(WebSearchTestResponse {
            ok: false,
            outcome: "error".to_string(),
            provider: provider_label,
            query: TEST_SEARCH_QUERY.to_string(),
            total_results: 0,
            elapsed_ms: timeout.as_millis() as u64,
            attempts: Vec::new(),
            error_code: Some("timeout".to_string()),
            message: Some("Search test timed out".to_string()),
            user_action_required: false,
        }),
        Err(crate::ProxyPhaseError::Inner(err)) => Err(err),
    }
}

#[cfg(test)]
fn finalize_search_response(
    query: String,
    provider: String,
    max_results: usize,
    attempt: SearchAttempt,
    mut results: Vec<WebSearchResultItem>,
    fallback_provider: Option<String>,
    fallback_reason: Option<String>,
) -> Result<WebSearchResponse, String> {
    if results.is_empty() {
        return Err(
            fallback_reason.unwrap_or_else(|| build_search_fallback_reason(&attempt, &results))
        );
    }

    let truncated = attempt.truncated || results.len() > max_results;
    results.truncate(max_results);

    Ok(WebSearchResponse {
        query,
        provider,
        results,
        truncated,
        source_url: Some(attempt.source_url),
        partial: None,
        attempts: None,
        fallback_provider,
        fallback_reason,
    })
}

#[tauri::command]
pub async fn web_fetch(url: String, max_chars: Option<usize>) -> Result<WebFetchResponse, String> {
    let requested_url = validate_http_url(&url)?.to_string();
    crate::network_guard::validate_network_url(&requested_url)
        .map_err(|err| format!("NETWORK_GUARD_DENIED: {err}"))?;
    let max_chars = clamp_fetch_chars(max_chars);
    if let Some(response) = fetch_github_url(&requested_url, max_chars).await? {
        return Ok(response);
    }

    let (fetched, source, retrieval) = match fetch_text(&requested_url, MAX_RESPONSE_BYTES).await {
        Ok(body) => (body, "web", None),
        Err(primary_error) => {
            if !should_allow_jina_fallback(&requested_url, &primary_error) {
                return Err(primary_error);
            }
            let reader_url = jina_reader_url(&requested_url);
            match fetch_text(&reader_url, MAX_RESPONSE_BYTES).await {
                Ok(body) => {
                    let retrieval = reader_retrieval(&body.text, body.status, primary_error);
                    (body, "jina_reader", Some(retrieval))
                }
                Err(reader_error) => {
                    return Err(format!(
                        "Direct fetch failed: {primary_error}; Jina Reader fallback failed: {reader_error}"
                    ));
                }
            }
        }
    };
    let (title, content) = if looks_like_html(&fetched.content_type, &fetched.text) {
        (
            extract_html_title(&fetched.text),
            html_to_text(&fetched.text),
        )
    } else {
        (
            if source == "jina_reader" {
                extract_jina_title(&fetched.text)
            } else {
                "".to_string()
            },
            normalize_plain_text(&fetched.text),
        )
    };
    let (content, char_count, char_truncated) = truncate_chars(&content, max_chars);
    let truncated = fetched.truncated || char_truncated;

    Ok(WebFetchResponse {
        final_url: if source == "jina_reader" {
            reader_source_url(&fetched.text).unwrap_or_else(|| requested_url.clone())
        } else {
            fetched.final_url
        },
        url: requested_url,
        title,
        content,
        content_type: fetched.content_type,
        char_count,
        truncated,
        source: source.to_string(),
        retrieval,
    })
}

#[cfg(test)]
fn normalize_provider(provider: Option<&str>) -> String {
    provider
        .and_then(validate_builtin_engine)
        .unwrap_or("yahoo")
        .to_string()
}

fn clamp_fetch_chars(value: Option<usize>) -> usize {
    value
        .unwrap_or(DEFAULT_MAX_CHARS)
        .clamp(1_000, MAX_FETCH_CHARS)
}

fn encode_query(query: &str) -> String {
    url::form_urlencoded::byte_serialize(query.as_bytes()).collect()
}

fn jina_reader_url(target_url: &str) -> String {
    format!("https://r.jina.ai/{target_url}")
}

fn validate_http_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL is required".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        _ => Err("Only http and https URLs are allowed".to_string()),
    }
}

fn search_url(provider: &str, query: &str) -> String {
    match provider {
        "quark" => format!("https://quark.sm.cn/s?q={}", encode_query(query)),
        "yahoo" => format!("https://search.yahoo.com/search?p={}", encode_query(query)),
        "bing" => format!("https://www.bing.com/search?q={}", encode_query(query)),
        "baidu" => format!("https://www.baidu.com/s?wd={}", encode_query(query)),
        _ => format!(
            "https://html.duckduckgo.com/html/?q={}",
            encode_query(query)
        ),
    }
}

fn parse_search_results(provider: &str, html: &str) -> Vec<WebSearchResultItem> {
    match provider {
        "quark" => parse_quark_results(html),
        "yahoo" => parse_yahoo_results(html),
        "duckduckgo" => parse_duckduckgo_results(html),
        "bing" => parse_bing_results(html),
        "baidu" => parse_baidu_results(html),
        _ => Vec::new(),
    }
}

#[cfg(test)]
fn fallback_providers(provider: &str) -> Vec<&'static str> {
    match provider {
        "quark" => vec!["yahoo", "duckduckgo", "bing"],
        "yahoo" => vec!["quark", "duckduckgo", "bing"],
        "baidu" => vec!["duckduckgo", "bing"],
        "duckduckgo" => vec!["bing"],
        "bing" => vec!["duckduckgo"],
        _ => vec!["duckduckgo", "bing"],
    }
}

#[cfg(test)]
fn should_fallback_search(attempt: &SearchAttempt, results: &[WebSearchResultItem]) -> bool {
    is_search_challenge(&attempt.provider, &attempt.source_url, &attempt.html) || results.is_empty()
}

#[cfg(test)]
fn build_search_fallback_reason(
    attempt: &SearchAttempt,
    results: &[WebSearchResultItem],
) -> String {
    if is_search_challenge(&attempt.provider, &attempt.source_url, &attempt.html) {
        format!(
            "{} search returned an anti-bot verification page: {}",
            attempt.provider, attempt.source_url
        )
    } else if results.is_empty() {
        format!(
            "{} search returned no parseable results: {}",
            attempt.provider, attempt.source_url
        )
    } else {
        format!("{} search needed fallback", attempt.provider)
    }
}

fn is_search_challenge(provider: &str, source_url: &str, html: &str) -> bool {
    let source = source_url.to_ascii_lowercase();
    let body = html.to_ascii_lowercase();
    if provider == "baidu" && (source.contains("wappass.baidu.com") || source.contains("captcha")) {
        return true;
    }
    if provider == "baidu"
        && (html.contains("百度安全验证")
            || html.contains("网络不给力")
            || body.contains("wappass")
            || body.contains("captcha"))
    {
        return true;
    }
    if provider == "duckduckgo"
        && (body.contains("anomaly-modal")
            || body.contains("anomaly.js")
            || body.contains("challenge-form")
            || body.contains("bots use duckduckgo")
            || body.contains("confirm this search was made by a human"))
    {
        return true;
    }
    if body.contains("challenge-form")
        || body.contains("verify you are human")
        || body.contains("human verification")
        || body.contains("confirm this search was made by a human")
        || body.contains("unusual traffic")
    {
        return true;
    }
    body.contains("captcha") && (body.contains("verify") || body.contains("verification"))
}

async fn fetch_text(url: &str, max_bytes: usize) -> Result<FetchedBody, String> {
    let response = crate::send_guarded_public_get(url, USER_AGENT, Duration::from_secs(15))
        .await
        .map_err(|error| format!("Network request failed: {error}"))?;
    read_fetched_body(response, max_bytes, false).await
}

async fn read_fetched_body(
    response: Response,
    max_bytes: usize,
    publisher_pages_only: bool,
) -> Result<FetchedBody, String> {
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP request failed with status {status}"));
    }
    let final_url = response.url().to_string();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let (bytes, truncated) = read_limited_response(response, max_bytes, publisher_pages_only).await?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    Ok(FetchedBody {
        status: status.as_u16(),
        final_url,
        content_type,
        text,
        truncated,
    })
}

async fn read_limited_response(
    response: Response,
    max_bytes: usize,
    publisher_pages_only: bool,
) -> Result<(Vec<u8>, bool), String> {
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    const PAGE_PROBE_INTERVAL: usize = 128 * 1024;
    let mut next_page_probe = PAGE_PROBE_INTERVAL;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Failed to read response body: {e}"))?;
        let received = chunk.len().min(max_bytes.saturating_sub(bytes.len()));
        bytes.extend_from_slice(&chunk[..received]);
        let truncated = received < chunk.len();
        if publisher_pages_only && (bytes.len() >= next_page_probe || truncated) {
            if let Some(pages) = complete_publisher_pages(&bytes) {
                return Ok((pages, false));
            }
            next_page_probe = bytes.len() + PAGE_PROBE_INTERVAL;
        }
        if truncated {
            return Ok((bytes, true));
        }
    }
    Ok((bytes, false))
}

fn complete_publisher_pages(bytes: &[u8]) -> Option<Vec<u8>> {
    static PAGE_START: std::sync::OnceLock<regex::bytes::Regex> = std::sync::OnceLock::new();
    let page_start = PAGE_START.get_or_init(|| regex::bytes::Regex::new(r#"^\s*\{\s*"pages"\s*:\s*"#).unwrap());
    let array = &bytes[page_start.find(bytes)?.end()..];
    let mut parser = serde_json::Deserializer::from_slice(array).into_iter::<Vec<(String, String)>>();
    if parser.next()?.ok()?.is_empty() {
        return None;
    }
    // The complete publisher page list arrives before the site's large search dictionaries.
    let mut catalog = b"{\"pages\":".to_vec();
    catalog.extend_from_slice(&array[..parser.byte_offset()]);
    catalog.push(b'}');
    Some(catalog)
}

fn looks_like_html(content_type: &str, body: &str) -> bool {
    content_type.to_ascii_lowercase().contains("html")
        || body.contains("<html")
        || body.contains("<!DOCTYPE")
}

fn extract_html_title(html: &str) -> String {
    let re = Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap();
    re.captures(html)
        .and_then(|caps| {
            caps.get(1)
                .map(|m| decode_html_entities(&strip_tags(m.as_str())))
        })
        .map(|s| normalize_whitespace(&s))
        .unwrap_or_default()
}

fn html_to_text(html: &str) -> String {
    let mut text = html.to_string();
    for pattern in [
        r"(?is)<script[^>]*>.*?</script>",
        r"(?is)<style[^>]*>.*?</style>",
        r"(?is)<noscript[^>]*>.*?</noscript>",
        r"(?is)<svg[^>]*>.*?</svg>",
        r"(?is)<!--.*?-->",
    ] {
        text = Regex::new(pattern)
            .unwrap()
            .replace_all(&text, " ")
            .to_string();
    }
    text = Regex::new(r"(?is)<(br|p|div|li|tr|h[1-6])\b[^>]*>")
        .unwrap()
        .replace_all(&text, "\n")
        .to_string();
    let text = strip_tags(&text);
    normalize_whitespace(&decode_html_entities(&text))
}

fn strip_tags(value: &str) -> String {
    Regex::new(r"(?is)<[^>]+>")
        .unwrap()
        .replace_all(value, " ")
        .to_string()
}

fn normalize_whitespace(value: &str) -> String {
    value
        .replace('\u{00a0}', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn normalize_plain_text(value: &str) -> String {
    value
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn extract_jina_title(value: &str) -> String {
    value
        .lines()
        .find_map(|line| line.trim().strip_prefix("Title:").map(str::trim))
        .unwrap_or("")
        .to_string()
}

fn reader_source_url(body: &str) -> Option<String> {
    body.split("Markdown Content:")
        .next()?
        .lines()
        .find_map(|line| {
            validate_http_url(line.trim().strip_prefix("URL Source:")?.trim())
                .ok()
                .map(|url| url.to_string())
        })
}

fn reader_retrieval(body: &str, reader_status: u16, direct_error: String) -> WebFetchRetrieval {
    let metadata = body.split("Markdown Content:").next().unwrap_or("");
    let status = Regex::new(r"(?im)^Warning: Target URL returned error ([0-9]{3})\b").unwrap();
    let origin_status = status
        .captures(metadata)
        .and_then(|caps| caps[1].parse::<u16>().ok());
    let content = body.split("Markdown Content:").nth(1).unwrap_or("").trim();
    let has_origin_error = origin_status.map_or(false, |code| code >= 400);
    let usable = reader_status == 200 && !has_origin_error && content.len() >= 80;
    WebFetchRetrieval {
        usable,
        direct_error,
        reader_status,
        origin_status,
    }
}

fn decode_html_entities(value: &str) -> String {
    let numeric = Regex::new(r"&#(x?[0-9A-Fa-f]+);").unwrap();
    let decoded = numeric.replace_all(value, |caps: &regex::Captures| {
        let raw = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let parsed = if let Some(hex) = raw.strip_prefix('x').or_else(|| raw.strip_prefix('X')) {
            u32::from_str_radix(hex, 16).ok()
        } else {
            raw.parse::<u32>().ok()
        };
        parsed
            .and_then(char::from_u32)
            .map(|ch| ch.to_string())
            .unwrap_or_else(|| caps.get(0).map(|m| m.as_str()).unwrap_or("").to_string())
    });
    decoded
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

fn truncate_chars(value: &str, max_chars: usize) -> (String, usize, bool) {
    let total = value.chars().count();
    if total <= max_chars {
        return (value.to_string(), total, false);
    }
    let truncated = value.chars().take(max_chars).collect::<String>();
    (truncated, total, true)
}

fn parse_duckduckgo_results(html: &str) -> Vec<WebSearchResultItem> {
    let link_re = Regex::new(
        r#"(?is)<a[^>]+class=["'][^"']*result__a[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>"#,
    )
    .unwrap();
    let snippets = Regex::new(r#"(?is)<a[^>]+class=["'][^"']*result__snippet[^"']*["'][^>]*>(.*?)</a>|<div[^>]+class=["'][^"']*result__snippet[^"']*["'][^>]*>(.*?)</div>"#)
        .unwrap()
        .captures_iter(html)
        .map(|caps| {
            caps.get(1)
                .or_else(|| caps.get(2))
                .map(|m| cleanup_html_fragment(m.as_str()))
                .unwrap_or_default()
        })
        .collect::<Vec<_>>();
    link_re
        .captures_iter(html)
        .enumerate()
        .filter_map(|(index, caps)| {
            let title = cleanup_html_fragment(caps.get(2)?.as_str());
            let url = normalize_duckduckgo_url(caps.get(1)?.as_str());
            if title.is_empty() || url.is_empty() {
                return None;
            }
            Some(WebSearchResultItem {
                title,
                url,
                snippet: snippets.get(index).cloned().unwrap_or_default(),
                source: "DuckDuckGo".to_string(),
                matched_providers: None,
            })
        })
        .collect()
}

fn parse_bing_results(html: &str) -> Vec<WebSearchResultItem> {
    let block_re =
        Regex::new(r#"(?is)<li[^>]+class=["'][^"']*b_algo[^"']*["'][^>]*>(.*?)</li>"#).unwrap();
    let heading_re = Regex::new(r"(?is)<h2\b[^>]*>(.*?)</h2>").unwrap();
    let link_re = Regex::new(r#"(?is)<a[^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>"#).unwrap();
    let snippet_re = Regex::new(r#"(?is)<p[^>]*>(.*?)</p>"#).unwrap();
    block_re
        .captures_iter(html)
        .filter_map(|caps| {
            let block = caps.get(1)?.as_str();
            let heading = heading_re.captures(block)?;
            let link = link_re.captures(heading.get(1)?.as_str())?;
            let url = normalize_bing_url(link.get(1)?.as_str())?;
            let title = cleanup_html_fragment(link.get(2)?.as_str());
            if title.is_empty() || url.is_empty() {
                return None;
            }
            let snippet = snippet_re
                .captures(block)
                .and_then(|m| m.get(1).map(|v| cleanup_html_fragment(v.as_str())))
                .unwrap_or_default();
            Some(WebSearchResultItem {
                title,
                url,
                snippet,
                source: "Bing".to_string(),
                matched_providers: None,
            })
        })
        .collect()
}

fn normalize_bing_url(raw: &str) -> Option<String> {
    let mut url = validate_http_url(&cleanup_url(raw)).ok()?;
    let host = url.host_str().unwrap_or("");
    if (host == "bing.com" || host.ends_with(".bing.com")) && url.path() == "/ck/a" {
        let encoded = url
            .query_pairs()
            .find(|(key, _)| key == "u")?
            .1
            .into_owned();
        let target = encoded.strip_prefix("a1").unwrap_or(&encoded);
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(target.trim_end_matches('='))
            .ok()?;
        url = validate_http_url(&String::from_utf8(bytes).ok()?).ok()?;
    }
    Some(url.to_string())
}

fn parse_yahoo_results(html: &str) -> Vec<WebSearchResultItem> {
    let block_re = Regex::new(r"(?is)<li\b[^>]*>(.*?)</li>").unwrap();
    let organic_re = Regex::new(r#"(?is)class=["'][^"']*\balgo-sr\b[^"']*["']"#).unwrap();
    let link_re = Regex::new(r#"(?is)<a[^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>"#).unwrap();
    let heading_re = Regex::new(r"(?is)<h3\b[^>]*>(.*?)</h3>").unwrap();
    let snippet_re =
        Regex::new(r#"(?is)<div[^>]+class=["'][^"']*\bcompText\b[^"']*["'][^>]*>(.*?)</div>"#)
            .unwrap();
    block_re
        .captures_iter(html)
        .filter_map(|caps| {
            let block = caps.get(1)?.as_str();
            if !organic_re.is_match(block) {
                return None;
            }
            // The title anchor also contains the site's name and breadcrumb.
            // Extract its h3 rather than treating the entire anchor as a title.
            let (url, heading) = link_re.captures_iter(block).find_map(|link| {
                let heading = heading_re.captures(link.get(2)?.as_str())?;
                Some((
                    normalize_yahoo_url(link.get(1)?.as_str())?,
                    cleanup_html_fragment(heading.get(1)?.as_str()),
                ))
            })?;
            if heading.is_empty() {
                return None;
            }
            let snippet = snippet_re
                .captures(block)
                .and_then(|m| m.get(1).map(|v| cleanup_html_fragment(v.as_str())))
                .unwrap_or_default();
            Some(WebSearchResultItem {
                title: heading,
                url,
                snippet,
                source: "Yahoo".to_string(),
                matched_providers: None,
            })
        })
        .collect()
}

fn normalize_yahoo_url(raw: &str) -> Option<String> {
    let mut url = validate_http_url(&cleanup_url(raw)).ok()?;
    if url.host_str() == Some("r.search.yahoo.com") {
        let encoded = url
            .path_segments()?
            .find_map(|segment| segment.strip_prefix("RU="))?;
        // RU is a percent-encoded path segment, not form data. Preserve any
        // literal plus and decode exactly once so target query escapes survive.
        let form = format!("url={}", encoded.replace('+', "%2B"));
        let target = url::form_urlencoded::parse(form.as_bytes())
            .next()?
            .1
            .into_owned();
        url = validate_http_url(&target).ok()?;
    }
    Some(url.to_string())
}

fn parse_quark_results(html: &str) -> Vec<WebSearchResultItem> {
    let link_re = Regex::new(r#"(?is)<a\b[^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>"#).unwrap();
    let title_re = Regex::new(r#"(?is)<(?:div|span)\b[^>]+class=["'](?:[^"']*\s)?qk-title-text(?:\s[^"']*)?["'][^>]*>(.*?)</(?:div|span)>"#).unwrap();
    let summary_re = Regex::new(r#"(?is)<(?:div|span)\b[^>]+class=["'](?:[^"']*\s)?qk-paragraph-text(?:\s[^"']*)?["'][^>]*>(.*?)</(?:div|span)>"#).unwrap();
    let links = link_re.captures_iter(html).collect::<Vec<_>>();
    let mut seen = std::collections::HashSet::new();
    links
        .iter()
        .enumerate()
        .filter_map(|(index, link)| {
            let body = link.get(2)?.as_str();
            let title = cleanup_html_fragment(title_re.captures(body)?.get(1)?.as_str());
            let url = normalize_quark_url(link.get(1)?.as_str())?;
            if title.is_empty() || !seen.insert(url.clone()) {
                return None;
            }
            // Some SSR cards put the title and summary in separate anchors.
            // Only accept a summary with the same destination before the next title.
            let snippet = links[index..]
                .iter()
                .enumerate()
                .take_while(|(offset, next)| {
                    *offset == 0 || !title_re.is_match(next.get(2).unwrap().as_str())
                })
                .find_map(|(_, next)| {
                    if normalize_quark_url(next.get(1)?.as_str()).as_deref() != Some(url.as_str()) {
                        return None;
                    }
                    summary_re
                        .captures(next.get(2)?.as_str())
                        .and_then(|summary| summary.get(1))
                        .map(|summary| cleanup_html_fragment(summary.as_str()))
                })
                .unwrap_or_default();
            Some(WebSearchResultItem {
                title,
                url,
                snippet,
                source: "Quark".to_string(),
                matched_providers: None,
            })
        })
        .collect()
}

fn normalize_quark_url(raw: &str) -> Option<String> {
    let url = validate_http_url(&cleanup_url(raw)).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    if host == "sm.cn" || host.ends_with(".sm.cn") || host == "so.quark.cn" {
        return None;
    }
    Some(url.to_string())
}

fn parse_baidu_results(html: &str) -> Vec<WebSearchResultItem> {
    let heading_re = Regex::new(r"(?is)<h3\b[^>]*>(.*?)</h3>").unwrap();
    let link_re = Regex::new(r#"(?is)<a[^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>"#).unwrap();
    let content_re = Regex::new(r#"(?is)<div[^>]+class=["'][^"']*(?:c-abstract|content-right|result-desc)[^"']*["'][^>]*>(.*?)</div>"#).unwrap();
    let summary_re =
        Regex::new(r#"(?is)<span[^>]+class=["'][^"']*summary-text[^"']*["'][^>]*>(.*?)</span>"#)
            .unwrap();
    // Result cards contain nested divs, while navigation also uses `result-*`
    // classes. Start at the result's heading rather than its first div/anchor.
    let headings = heading_re.captures_iter(html).collect::<Vec<_>>();
    headings
        .iter()
        .enumerate()
        .filter_map(|(index, caps)| {
            let heading = caps.get(0)?;
            let link = link_re.captures(caps.get(1)?.as_str())?;
            let url = validate_http_url(&cleanup_url(link.get(1)?.as_str()))
                .ok()?
                .to_string();
            let title = cleanup_html_fragment(link.get(2)?.as_str());
            if title.is_empty() {
                return None;
            }
            let end = headings
                .get(index + 1)
                .and_then(|next| next.get(0))
                .map_or(html.len(), |next| next.start());
            let body = &html[heading.end()..end];
            let snippet = summary_re
                .captures(body)
                .or_else(|| content_re.captures(body))
                .and_then(|m| m.get(1).map(|v| cleanup_html_fragment(v.as_str())))
                .unwrap_or_default();
            Some(WebSearchResultItem {
                title,
                url,
                snippet,
                source: "Baidu".to_string(),
                matched_providers: None,
            })
        })
        .collect()
}

fn cleanup_html_fragment(fragment: &str) -> String {
    normalize_whitespace(&decode_html_entities(&strip_tags(fragment)))
}

fn cleanup_url(raw: &str) -> String {
    let trimmed = decode_html_entities(raw).trim().to_string();
    if trimmed.starts_with("//") {
        return format!("https:{trimmed}");
    }
    trimmed
}

fn normalize_duckduckgo_url(raw: &str) -> String {
    let cleaned = cleanup_url(raw);
    if let Ok(parsed) = Url::parse(&cleaned) {
        if parsed
            .host_str()
            .is_some_and(|host| host.contains("duckduckgo.com"))
        {
            for (key, value) in parsed.query_pairs() {
                if key == "uddg" && !value.is_empty() {
                    return value.to_string();
                }
            }
        }
    }
    cleaned
}

async fn fetch_github_url(
    requested_url: &str,
    max_chars: usize,
) -> Result<Option<WebFetchResponse>, String> {
    let parsed = validate_http_url(requested_url)?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host == "raw.githubusercontent.com" {
        let fetched = fetch_text(requested_url, MAX_RESPONSE_BYTES).await?;
        let (content, char_count, char_truncated) = truncate_chars(&fetched.text, max_chars);
        return Ok(Some(WebFetchResponse {
            url: requested_url.to_string(),
            final_url: fetched.final_url,
            title: github_title_from_url(&parsed),
            content,
            content_type: fetched.content_type,
            char_count,
            truncated: fetched.truncated || char_truncated,
            source: "github_raw".to_string(),
            retrieval: None,
        }));
    }
    if host != "github.com" {
        return Ok(None);
    }

    let segments = parsed
        .path_segments()
        .map(|segments| segments.collect::<Vec<_>>())
        .unwrap_or_default();
    if segments.len() < 2 {
        return Ok(None);
    }
    let owner = segments[0];
    let repo = segments[1];
    if owner.is_empty() || repo.is_empty() {
        return Ok(None);
    }

    if segments.len() >= 5 && segments[2] == "blob" {
        let reference = segments[3];
        let path = segments[4..].join("/");
        let raw_url = format!(
            "https://raw.githubusercontent.com/{}/{}/{}/{}",
            owner, repo, reference, path
        );
        let fetched = fetch_text(&raw_url, MAX_RESPONSE_BYTES).await?;
        let (content, char_count, char_truncated) = truncate_chars(&fetched.text, max_chars);
        return Ok(Some(WebFetchResponse {
            url: requested_url.to_string(),
            final_url: raw_url,
            title: path,
            content,
            content_type: fetched.content_type,
            char_count,
            truncated: fetched.truncated || char_truncated,
            source: "github_blob".to_string(),
            retrieval: None,
        }));
    }

    if segments.len() >= 4 && segments[2] == "tree" {
        let reference = segments[3];
        let prefix = if segments.len() > 4 {
            Some(segments[4..].join("/"))
        } else {
            None
        };
        let response =
            fetch_github_tree(owner, repo, reference, prefix.as_deref(), max_chars).await?;
        return Ok(Some(WebFetchResponse {
            url: requested_url.to_string(),
            ..response
        }));
    }

    if segments.len() == 2 {
        let repo_info = fetch_github_repo_info(owner, repo).await?;
        let branch = repo_info
            .get("default_branch")
            .and_then(Value::as_str)
            .unwrap_or("main");
        let mut response = fetch_github_tree(owner, repo, branch, None, max_chars).await?;
        response.url = requested_url.to_string();
        if let Some(description) = repo_info.get("description").and_then(Value::as_str) {
            if !description.trim().is_empty() {
                response.content = format!(
                    "Repository: {owner}/{repo}\nDescription: {description}\n\n{}",
                    response.content
                );
            }
        }
        return Ok(Some(response));
    }

    Ok(None)
}

async fn fetch_github_repo_info(owner: &str, repo: &str) -> Result<Value, String> {
    let api_url = format!("https://api.github.com/repos/{owner}/{repo}");
    let fetched = fetch_text(&api_url, MAX_RESPONSE_BYTES).await?;
    serde_json::from_str(&fetched.text)
        .map_err(|e| format!("Failed to parse GitHub repository metadata: {e}"))
}

async fn fetch_github_tree(
    owner: &str,
    repo: &str,
    reference: &str,
    prefix: Option<&str>,
    max_chars: usize,
) -> Result<WebFetchResponse, String> {
    let api_url = format!(
        "https://api.github.com/repos/{owner}/{repo}/git/trees/{}?recursive=1",
        encode_query(reference)
    );
    let fetched = fetch_text(&api_url, MAX_RESPONSE_BYTES).await?;
    let json: Value = serde_json::from_str(&fetched.text)
        .map_err(|e| format!("Failed to parse GitHub tree response: {e}"))?;
    let tree = json
        .get("tree")
        .and_then(Value::as_array)
        .ok_or_else(|| "GitHub tree response did not include a file tree".to_string())?;
    let mut lines = Vec::new();
    for item in tree {
        let path = item.get("path").and_then(Value::as_str).unwrap_or("");
        if path.is_empty() {
            continue;
        }
        if let Some(prefix) = prefix {
            if !path.starts_with(prefix) {
                continue;
            }
        }
        let kind = item.get("type").and_then(Value::as_str).unwrap_or("file");
        let size = item.get("size").and_then(Value::as_u64);
        let line = match size {
            Some(size) if kind == "blob" => format!("file {path} ({size} bytes)"),
            _ => format!("{kind} {path}"),
        };
        lines.push(line);
        if lines.len() >= 500 {
            break;
        }
    }
    let header = format!("Repository tree for {owner}/{repo}@{reference}");
    let content = if lines.is_empty() {
        format!("{header}\nNo files matched.")
    } else {
        format!("{header}\n{}", lines.join("\n"))
    };
    let (content, char_count, char_truncated) = truncate_chars(&content, max_chars);
    Ok(WebFetchResponse {
        url: format!("https://github.com/{owner}/{repo}"),
        final_url: api_url,
        title: format!("{owner}/{repo}"),
        content,
        content_type: "application/json".to_string(),
        char_count,
        truncated: fetched.truncated || char_truncated || tree.len() > lines.len(),
        source: "github_tree".to_string(),
        retrieval: None,
    })
}

fn github_title_from_url(url: &Url) -> String {
    url.path_segments()
        .and_then(|segments| segments.last().map(|s| s.to_string()))
        .unwrap_or_default()
}

fn is_unity_member_index(url: &str, preserve_markup: bool) -> bool {
    preserve_markup && Url::parse(url).is_ok_and(|url| {
        url.path().ends_with("/ScriptReference/docdata/index.json")
            && (url.host_str() == Some("docs.unity3d.com")
                || url.host_str() == Some("docs.unity.cn") && url.path().starts_with("/cn/tuanjiemanual/"))
    })
}

pub(crate) fn official_document_timeout(url: &str, preserve_markup: bool) -> Duration {
    Duration::from_secs(if is_unity_member_index(url, preserve_markup) { 32 } else { 15 })
}

pub(crate) async fn fetch_official_document(
    url: &str,
    preserve_markup: bool,
    allows_url: &(dyn Fn(&Url) -> bool + Sync),
) -> Result<WebFetchResponse, String> {
    let response = crate::send_guarded_public_get_scoped(
        url, USER_AGENT, official_document_timeout(url, preserve_markup), Some(allows_url),
    )
    .await?;
    use crate::knowledge::presets::{decode_godot_inventory, godot_docs_version, godot_inventory_version};
    let response_url = response.url().clone();
    if let Some(version) = godot_inventory_version(&response_url).filter(|_| preserve_markup) {
        if !response.status().is_success() {
            return Err(format!("HTTP request failed with status {}", response.status()));
        }
        let (bytes, truncated) = read_limited_response(response, MAX_RESPONSE_BYTES, false).await?;
        if truncated {
            return Err("KNOWLEDGE_GODOT_INVENTORY_TOO_LARGE".into());
        }
        let content = decode_godot_inventory(&bytes, version)?;
        return Ok(WebFetchResponse {
            url: url.to_string(),
            final_url: response_url.to_string(),
            title: format!("Godot {version} official Sphinx inventory"),
            char_count: content.chars().count(),
            content,
            content_type: "text/plain".into(),
            truncated: false,
            source: "official_document".into(),
            retrieval: None,
        });
    }
    // Unity publishes its member list inside a larger, version-scoped search index.
    let max_bytes = if preserve_markup && response.url().path().ends_with("/docdata/index.json") {
        16 * 1024 * 1024
    } else if godot_docs_version(&response_url).is_some() {
        // Sphinx includes the class navigation before the official article.
        8 * 1024 * 1024
    } else {
        MAX_RESPONSE_BYTES
    };
    let publisher_pages_only = is_unity_member_index(response.url().as_str(), preserve_markup);
    let mut body = read_fetched_body(response, max_bytes, publisher_pages_only).await?;
    if let Some((requested_page, _)) = url.split_once('#').filter(|_| {
        Url::parse(url).is_ok_and(|url| godot_docs_version(&url).is_some())
    }) {
        if body.final_url.split('#').next() != Some(requested_page) {
            return Err("KNOWLEDGE_GODOT_ANCHOR_REDIRECTED".into());
        }
        body.final_url = url.to_string();
    }
    let html = looks_like_html(&body.content_type, &body.text);
    let title = if html { extract_html_title(&body.text) } else { String::new() };
    let content = if preserve_markup || !html {
        body.text
    } else {
        official_article_text(&body.text, &body.final_url)?
    };
    Ok(WebFetchResponse {
        url: url.to_string(),
        final_url: body.final_url,
        title,
        char_count: content.chars().count(),
        content,
        content_type: body.content_type,
        truncated: body.truncated,
        source: "official_document".into(),
        retrieval: None,
    })
}

fn official_article_text(html: &str, final_url: &str) -> Result<String, String> {
    if Url::parse(final_url).is_ok_and(|url| crate::knowledge::presets::godot_docs_version(&url).is_some()) {
        return godot_article_text(html, final_url);
    }
    let article = Regex::new(r"(?is)<article\b[^>]*>(.*?)</article>").unwrap();
    let heading = Regex::new(r"(?is)<h1\b[^>]*>(.*?)</h1>").unwrap();
    let epic = final_url.starts_with("https://dev.epicgames.com/");
    let legacy_content;
    let source = match article.captures(html).and_then(|capture| capture.get(1)) {
        Some(article) => article.as_str(),
        None if epic || final_url.starts_with("https://docs.unity.com/") => {
            return Err("KNOWLEDGE_OFFICIAL_ARTICLE_MISSING".into());
        }
        None => {
            legacy_content = legacy_unity_content(html);
            legacy_content.as_deref().unwrap_or(html)
        }
    };
    let inner_heading = heading.captures(source);
    let page_title = inner_heading.as_ref().map(|capture| capture[1].to_owned())
        .or_else(|| epic.then(|| heading.captures(html)).flatten().map(|capture| capture[1].to_owned()))
        .map(|title| normalize_whitespace(&decode_html_entities(&strip_tags(&title))));
    let Some(page_title) = page_title.filter(|title| {
        !title.is_empty() && !title.to_ascii_lowercase().contains("page not found")
    }) else {
        return Err("KNOWLEDGE_OFFICIAL_ARTICLE_MISSING".into());
    };
    let text = official_markup_text(source, false);
    use crate::knowledge::tuanjie_releases;
    if let Some(expected) = tuanjie_releases::exact_release_from_url(final_url) {
        if tuanjie_releases::published_release(html) != Some(expected) {
            return Err("KNOWLEDGE_TUANJIE_DOCUMENT_VERSION_MISMATCH".into());
        }
    }
    let tuanjie_version = final_url.starts_with(tuanjie_releases::TUANJIE_DOCS_ROOT)
        .then(|| tuanjie_releases::published_version(html)).flatten();
    Ok(tuanjie_version.into_iter().map(|version| format!("Tuanjie documentation version: {version}"))
        .chain(inner_heading.is_none().then_some(page_title))
        .chain(std::iter::once(text))
        .collect::<Vec<_>>().join("\n"))
}

fn official_markup_text(source: &str, preserve_code: bool) -> String {
    let ignored = Regex::new(
        r#"(?is)<(?:script|style|noscript|svg|nav|header|footer|aside)\b[^>]*>.*?</(?:script|style|noscript|svg|nav|header|footer|aside)>|<a\b[^>]*\bclass=["'][^"']*\bswitch-link\b[^"']*["'][^>]*>.*?</a>|<!--.*?-->"#,
    ).unwrap();
    let blocks = Regex::new(r"(?is)</?(?:br|p|div|li|tr|pre|h[1-6])\b[^>]*>").unwrap();
    let cell_separators = Regex::new(r"(?is)</(?:th|td)\s*>\s*<(?:th|td)\b[^>]*>").unwrap();
    let cells = Regex::new(r"(?is)</(?:th|td)\b[^>]*>").unwrap();
    let tags = Regex::new(r"(?is)<[^>]+>").unwrap();
    let text = ignored.replace_all(source, " ");
    let plain_text = |markup: &str| {
        let markup = blocks.replace_all(markup, "\n");
        let markup = cell_separators.replace_all(&markup, " | ");
        let markup = cells.replace_all(&markup, " ");
        decode_html_entities(&tags.replace_all(&markup, ""))
            .lines().map(normalize_whitespace).filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
    };
    if !preserve_code {
        return plain_text(&text);
    }
    let pre = Regex::new(r"(?is)<pre\b[^>]*>(.*?)</pre>").unwrap();
    let mut pieces = Vec::new();
    let mut start = 0;
    for capture in pre.captures_iter(&text) {
        let block = capture.get(0).unwrap();
        pieces.push(plain_text(&text[start..block.start()]));
        let code = decode_html_entities(&tags.replace_all(&capture[1], ""));
        pieces.push(format!("```\n{}\n```", code.trim_matches('\n')));
        start = block.end();
    }
    pieces.push(plain_text(&text[start..]));
    pieces.into_iter().filter(|piece| !piece.is_empty()).collect::<Vec<_>>().join("\n")
}

fn godot_article_text(html: &str, final_url: &str) -> Result<String, String> {
    let missing = "KNOWLEDGE_OFFICIAL_ARTICLE_MISSING";
    let div = Regex::new(r"(?is)</?div\b[^>]*>").unwrap();
    let article = Regex::new(r#"(?is)<div\b[^>]*\bitemprop=["']articleBody["'][^>]*>"#).unwrap();
    let article = &html[article.find(html).ok_or(missing)?.end()..];
    let (_, closing_start) = enclosing_html_end(article, &div).ok_or(missing)?;
    let article = &article[..closing_start];
    let heading = Regex::new(r"(?is)<h1\b[^>]*>.*?</h1>").unwrap();
    let heading = heading.find(article).ok_or(missing)?.as_str();
    let url = Url::parse(final_url).map_err(|error| error.to_string())?;
    if let Some(fragment) = url.fragment() {
        let anchor = Regex::new(&format!(r#"(?is)<(section|p|span)\b[^>]*\bid=["']{}["'][^>]*>"#, regex::escape(fragment)))
            .map_err(|error| error.to_string())?;
        let capture = anchor.captures(article).ok_or("KNOWLEDGE_GODOT_ANCHOR_NOT_FOUND")?;
        let start = capture.get(0).unwrap();
        let remaining = &article[start.end()..];
        let end = if &capture[1] == "section" {
            let section = Regex::new(r"(?is)</?section\b[^>]*>").unwrap();
            let (end, _) = enclosing_html_end(remaining, &section).ok_or(missing)?;
            start.end() + end
        } else {
            let separator = Regex::new(r#"(?is)<hr\b[^>]*classref-item-separator|</section>"#).unwrap();
            separator.find(remaining).map_or(article.len(), |item| start.end() + item.start())
        };
        let content = official_markup_text(&article[start.start()..end], true);
        let title = official_markup_text(heading, false);
        return Ok(format!("{title}\n{content}"));
    }
    Ok(official_markup_text(article, true))
}

fn legacy_unity_content(html: &str) -> Option<String> {
    let wrapper = Regex::new(r#"(?is)<div\b[^>]*\bid=["']content-wrap["'][^>]*>"#).unwrap();
    let contents = &html[wrapper.find(html)?.end()..];
    let tags = Regex::new(r"(?is)</?div\b[^>]*>").unwrap();
    let (_, closing_start) = enclosing_html_end(contents, &tags)?;
    let content = &contents[..closing_start];
    let chrome = Regex::new(
        r#"(?is)<div\b[^>]*\bclass=["'](?:scrollToFeedback|suggest|footer-wrapper)["'][^>]*>"#,
    ).unwrap();
    let mut clean = String::new();
    let mut start = 0;
    for component in chrome.find_iter(content) {
        if component.start() < start {
            continue;
        }
        if let Some((end, _)) = enclosing_html_end(&content[component.end()..], &tags) {
            clean.push_str(&content[start..component.start()]);
            start = component.end() + end;
        }
    }
    clean.push_str(&content[start..]);
    Some(clean)
}

fn enclosing_html_end(contents: &str, tags: &Regex) -> Option<(usize, usize)> {
    let mut depth = 1usize;
    for tag in tags.find_iter(contents) {
        if tag.as_str().starts_with("</") {
            depth -= 1;
            if depth == 0 {
                return Some((tag.end(), tag.start()));
            }
        } else {
            depth += 1;
        }
    }
    None
}

pub struct RawFetchedBytes {
    pub final_url: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
    pub truncated: bool,
}

pub async fn fetch_url_raw_bytes(url: &str, max_bytes: usize) -> Result<RawFetchedBytes, String> {
    let requested_url = validate_http_url(url)?.to_string();
    crate::network_guard::validate_network_url(&requested_url)
        .map_err(|err| format!("NETWORK_GUARD_DENIED: {err}"))?;
    let response = crate::send_guarded_public_get(&requested_url, USER_AGENT, Duration::from_secs(30))
        .await
        .map_err(|error| format!("Network request failed: {error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP request failed with status {status}"));
    }
    let final_url = response.url().to_string();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let (bytes, truncated) = read_limited_response(response, max_bytes, false).await?;
    Ok(RawFetchedBytes {
        final_url,
        content_type,
        bytes,
        truncated,
    })
}

pub async fn fetch_page_raw(url: &str) -> Result<WebFetchResponse, String> {
    let requested_url = validate_http_url(url)?.to_string();
    crate::network_guard::validate_network_url(&requested_url)
        .map_err(|err| format!("NETWORK_GUARD_DENIED: {err}"))?;
    if let Some(response) = fetch_github_url(&requested_url, 1_000_000).await? {
        return Ok(response);
    }

    let (fetched, source) = match fetch_text(&requested_url, MAX_RESPONSE_BYTES).await {
        Ok(body) => (body, "web"),
        Err(primary_error) => {
            if !should_allow_jina_fallback(&requested_url, &primary_error) {
                return Err(primary_error);
            }
            let reader_url = jina_reader_url(&requested_url);
            match fetch_text(&reader_url, MAX_RESPONSE_BYTES).await {
                Ok(body) => (body, "jina_reader"),
                Err(reader_error) => {
                    return Err(format!(
                        "Direct fetch failed: {primary_error}; Jina Reader fallback failed: {reader_error}"
                    ));
                }
            }
        }
    };

    let (title, content) = if looks_like_html(&fetched.content_type, &fetched.text) {
        (
            extract_html_title(&fetched.text),
            html_to_text(&fetched.text),
        )
    } else {
        (
            if source == "jina_reader" {
                extract_jina_title(&fetched.text)
            } else {
                "".to_string()
            },
            normalize_plain_text(&fetched.text),
        )
    };

    let char_count = content.chars().count();
    Ok(WebFetchResponse {
        url: requested_url,
        final_url: fetched.final_url,
        title,
        content,
        content_type: fetched.content_type,
        char_count,
        truncated: fetched.truncated,
        source: source.to_string(),
        retrieval: None,
    })
}

pub fn extract_links(text: &str, base_url: &Url, prefix: &str) -> Vec<Url> {
    let html_re = Regex::new(r#"(?is)<a\b[^>]*href=["']([^"']+)["']"#).unwrap();
    let md_re = Regex::new(r#"\[[^\]]*\]\(([^)]+)\)"#).unwrap();
    let mut links = Vec::new();

    let mut process_href = |href: &str| {
        let href = href.trim();
        if href.is_empty() || href.starts_with('#') || href.starts_with("javascript:") {
            return;
        }
        if let Ok(mut resolved) = base_url.join(href) {
            resolved.set_fragment(None);
            if resolved.as_str().starts_with(prefix) {
                links.push(resolved);
            }
        }
    };

    for caps in html_re.captures_iter(text) {
        if let Some(href_match) = caps.get(1) {
            process_href(href_match.as_str());
        }
    }

    for caps in md_re.captures_iter(text) {
        if let Some(url_match) = caps.get(1) {
            process_href(url_match.as_str());
        }
    }

    links.sort();
    links.dedup();
    links
}

pub fn is_crawlable_url(url: &Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    let static_extensions = [
        ".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".css", ".js", ".zip", ".tar", ".gz",
        ".rar", ".7z", ".pdf", ".epub", ".mp3", ".wav", ".mp4", ".avi", ".mov", ".woff", ".woff2",
        ".ttf", ".eot",
    ];
    !static_extensions.iter().any(|ext| path.ends_with(ext))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bing_uses_title_anchor_and_real_destination_not_tracking_breadcrumbs() {
        let html = r#"<li class="b_algo"><a href="https://www.bing.com/ck/a?p=crumb">example.com breadcrumb</a><h2><a href="https://www.bing.com/ck/a?p=one&amp;u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9zb3VyY2U&amp;ntb=1">Actual title</a></h2><p>Actual source snippet</p></li>"#;
        let results = parse_bing_results(html);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "Actual title");
        assert_eq!(results[0].url, "https://example.com/source");
        assert_eq!(results[0].snippet, "Actual source snippet");
        assert!(normalize_bing_url("javascript:alert(1)").is_none());
        assert!(normalize_bing_url("https://www.bing.com/ck/a?p=unresolved").is_none());
    }

    #[test]
    fn reader_http_success_does_not_promote_error_or_unknown_origin_pages() {
        let hard_error = "Title: Example\nURL Source: https://example.com/missing\nWarning: Target URL returned error 404: Not Found\nMarkdown Content:\nerror body";
        let result = reader_retrieval(hard_error, 200, "direct HTTP failure".into());
        assert!(!result.usable);
        assert_eq!(result.origin_status, Some(404));
        assert_eq!(result.direct_error, "direct HTTP failure");
        assert_eq!(
            reader_source_url(hard_error).as_deref(),
            Some("https://example.com/missing")
        );
        // Incident shape: no origin status in the reader envelope. No model,
        // website or language keyword may turn this into verified evidence.
        let soft_error = "Title: Some page\nURL Source: https://example.com/missing\nMarkdown Content:\nanything";
        assert!(!reader_retrieval(soft_error, 200, "direct failed".into()).usable);
        assert!(reader_retrieval(soft_error, 200, "direct failed".into())
            .origin_status
            .is_none());
    }

    #[test]
    fn reader_retrieval_marks_usable_when_success_and_sufficient_content() {
        let content = "This is a legitimate article body fetched via Jina Reader. It has sufficient length and complete information for the reader.";
        let valid = format!("Title: Valid Page\nURL Source: https://example.com/ok\nMarkdown Content:\n{content}");
        let result = reader_retrieval(&valid, 200, "direct failed".into());
        assert!(result.usable);
        assert_eq!(result.origin_status, None);
        assert_eq!(result.reader_status, 200);

        // Reader status not 200 is not usable
        let failed_reader = reader_retrieval(&valid, 500, "direct failed".into());
        assert!(!failed_reader.usable);

        // Origin error 500 is not usable
        let origin_error = format!("Title: Page\nURL Source: https://example.com/err\nWarning: Target URL returned error 500: Server Error\nMarkdown Content:\n{content}");
        let result_500 = reader_retrieval(&origin_error, 200, "direct failed".into());
        assert!(!result_500.usable);
        assert_eq!(result_500.origin_status, Some(500));
    }

    #[test]
    fn validates_only_http_urls() {
        assert!(validate_http_url("https://example.com/path").is_ok());
        assert!(validate_http_url("http://example.com/path").is_ok());
        assert!(validate_http_url("file:///tmp/a").is_err());
        assert!(validate_http_url("ftp://example.com/a").is_err());
    }

    #[test]
    fn extracts_readable_html_text() {
        let html = r#"
          <html><head><title>A &amp; B</title><style>.x{}</style></head>
          <body><h1>Hello&nbsp;world</h1><script>alert(1)</script><p>One<br>Two</p></body></html>
        "#;
        assert_eq!(extract_html_title(html), "A & B");
        let text = html_to_text(html);
        assert!(text.contains("Hello world"));
        assert!(text.contains("One Two"));
        assert!(!text.contains("alert"));
    }

    #[test]
    fn unity_catalog_stops_only_after_a_complete_member_list() {
        let prefix = br#"{ "pages": [["Vector3", "Vector3 [type]"],["Rigidbody-linearVelocity","Rigidbody.linearVelocity"]],"searchIndex":{"#;
        let catalog: Value = serde_json::from_slice(&complete_publisher_pages(prefix).unwrap()).unwrap();
        assert_eq!(catalog["pages"].as_array().unwrap().len(), 2);
        let partial = br#"{ "pages": [["Vector3", "Vector3"],["Rigidbody-linearVelocity","Rigidbody.linearVelocity"]"#;
        assert!(complete_publisher_pages(partial).is_none());
        assert!(complete_publisher_pages(br#"{"pages":[[]]}"#).is_none());
        assert_eq!(official_document_timeout("https://docs.unity3d.com/6000.6/Documentation/ScriptReference/docdata/index.json", true), Duration::from_secs(32));
        assert_eq!(official_document_timeout("https://docs.unity3d.com/6000.6/Documentation/ScriptReference/Transform.html", false), Duration::from_secs(15));
    }

    #[test]
    fn official_article_keeps_api_declarations_and_omits_site_navigation() {
        let url = "https://docs.unity.com/en-us/engine/6000.0/script-reference/unityengine/pool/objectpool1/get";
        let html = r#"<header>Version selector</header><aside>Unrelated API names</aside>
          <article><nav>Breadcrumbs</nav><h1>Get</h1><pre><span>public T </span><span>Get</span><span>();</span></pre>
          <h2>Description</h2><p>Returns an instance from the pool.</p></article>"#;
        let content = official_article_text(html, url).unwrap();
        assert_eq!(content, "Get\npublic T Get();\nDescription\nReturns an instance from the pool.");
        assert!(official_article_text("<h1>Browser challenge</h1>", url).is_err());
    }

    #[test]
    fn official_article_accepts_epic_header_and_scopes_tuanjie_legacy_content() {
        let epic = "https://dev.epicgames.com/documentation/fortnite/verse-api/fortnitedotcom/devices/button_device";
        let html = r#"<main><div><h1>button_device class</h1></div>
          <article><h2>Data Members</h2><table><tr><td><code>InteractedWithEvent</code></td>
          <td><code>listenable(payload)</code></td></tr></table></article></main>"#;
        assert_eq!(official_article_text(html, epic).unwrap(),
            "button_device class\nData Members\nInteractedWithEvent | listenable(payload)");
        assert!(official_article_text("<h1><!-- blank --></h1>", epic).is_err());

        let tuanjie = "https://docs.unity.cn/cn/tuanjiemanual/ScriptReference/GameObject.SetActive.html";
        let html = r#"<div>Site menu</div><div id="VersionNumber">Version: <b>1.11 </b></div>
          <div id="content-wrap"><div class="content-block">
          <h1><a href="GameObject.html">GameObject</a>.SetActive</h1>
          <div class="scrollToFeedback"><a>Leave feedback</a></div>
          <div class="suggest"><div><p>Suggest a change</p></div></div>
          <a class="switch-link gray-btn">Switch to Manual</a>
          <p>public void SetActive(bool value);</p></div></div><div>Page feedback</div>"#;
        assert_eq!(official_article_text(html, tuanjie).unwrap(),
            "Tuanjie documentation version: 1.11\nGameObject.SetActive\npublic void SetActive(bool value);");
        let exact = "https://docs.unity.cn/cn/tuanjiemanual/1.11/ScriptReference/GameObject.SetActive.html";
        assert!(official_article_text(html, exact).unwrap().contains("Tuanjie documentation version: 1.11"));
        let wrong = "https://docs.unity.cn/cn/tuanjiemanual/1.10/ScriptReference/GameObject.SetActive.html";
        assert_eq!(official_article_text(html, wrong).unwrap_err(), "KNOWLEDGE_TUANJIE_DOCUMENT_VERSION_MISMATCH");
    }

    #[test]
    fn godot_article_uses_exact_member_and_keeps_gdscript_indentation() {
        let url = "https://docs.godotengine.org/en/4.7/classes/class_characterbody2d.html";
        let html = r#"<nav>Version selector</nav><div itemprop="articleBody">
          <section id="class-characterbody2d"><h1>CharacterBody2D</h1>
          <section id="method-descriptions"><h2>Methods</h2>
          <p id="class-characterbody2d-method-move-and-slide">bool <b>move_and_slide</b>()</p>
          <p>Moves the body based on velocity.</p>
          <pre><span>func _physics_process(delta):</span>
    <span>move_and_slide()</span></pre>
          <hr class="classref-item-separator docutils" />
          <p id="class-characterbody2d-method-unrelated">void unrelated()</p>
          </section></section></div>"#;
        let content = official_article_text(html, &format!("{url}#class-characterbody2d-method-move-and-slide")).unwrap();
        assert!(content.starts_with("CharacterBody2D\nbool move_and_slide()"));
        assert!(content.contains("\n    move_and_slide()\n"));
        assert!(!content.contains("unrelated"));
        assert!(!content.contains("Version selector"));
        let content = official_article_text(html, &format!("{url}#method-descriptions")).unwrap();
        assert!(content.contains("unrelated"));
        assert!(official_article_text(html, &format!("{url}#missing")).is_err());
    }

    #[test]
    fn parses_duckduckgo_result_links() {
        let html = r#"
          <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Example &amp; Result</a>
          <a class="result__snippet">Short <b>summary</b></a>
        "#;
        let results = parse_duckduckgo_results(html);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].title, "Example & Result");
        assert_eq!(results[0].url, "https://example.com/a");
        assert_eq!(results[0].snippet, "Short summary");
    }

    #[test]
    fn quark_parses_ssr_titles_and_matching_summaries_without_ads_or_navigation() {
        let html = r#"
          <a href="https://quark.sm.cn/s?q=fund"><div class="qk-title-text">Search navigation</div></a>
          <a href="https://quark.sm.cn/adclick?disguise_click_url=ad"><div class="qk-title-text">Advertisement</div></a>
          <a class="qk-link-wrapper" href="https://example.com/fund" data-log="1">
            <div class="qk-title-text-wrapper"><div class="qk-title-text qk-font-bold">Fund <em>020629</em></div></div>
            <div class="qk-paragraph-text">Current <em>fund</em> value</div>
          </a>
          <a class="qk-link-wrapper" href="https://example.com/fund">Example source</a>
          <a href="https://example.com/history"><div class="qk-title-text">Historical values</div></a>
          <a href="https://example.com/unrelated"><div class="qk-paragraph-text">Wrong source summary</div></a>
          <a href="https://example.com/history"><div class="qk-paragraph-text">Previous values</div></a>
          <a href="https://www.quark.cn/documents/help/get-started"><div class="qk-title-text">Official product documentation</div></a>
          <a href="javascript:alert(1)"><div class="qk-title-text">Invalid link</div></a>
          <a href="https://example.com/empty"><div class="qk-title-text-wrapper">Only a wrapper</div></a>
        "#;
        let results = parse_search_results("quark", html);
        assert_eq!(results.len(), 3);
        assert_eq!(results[0].title, "Fund 020629");
        assert_eq!(results[0].url, "https://example.com/fund");
        assert_eq!(results[0].snippet, "Current fund value");
        assert_eq!(results[0].source, "Quark");
        assert_eq!(results[1].title, "Historical values");
        assert_eq!(results[1].snippet, "Previous values");
        assert_eq!(
            results[2].url,
            "https://www.quark.cn/documents/help/get-started"
        );
    }

    #[test]
    fn baidu_uses_result_headings_and_excludes_navigation_and_logo_links() {
        let html = r#"
          <div class="result-tabs"><a href="https://chat.baidu.com/search">Chat</a></div>
          <div class="result c-container">
            <a href="https://example.com/logo">Example logo</a>
            <div class="title-wrapper"><h3 class="t"><a href="https://example.com/fund">Fund <em>020629</em></a></h3></div>
            <div data-module="abstract"><div><span class="summary-text_abc">Current <em>fund</em> value</span></div></div>
          </div>
          <div class="result c-container"><h3><a href="javascript:alert(1)">Invalid link</a></h3></div>
          <div class="result c-container"><h3><a href="https://example.com/history">Historical values</a></h3>
            <div class="c-abstract">Previous values</div>
          </div>
          <div class="result-pagination"><a href="/s?pn=10">Next page</a></div>
        "#;
        let results = parse_baidu_results(html);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].title, "Fund 020629");
        assert_eq!(results[0].url, "https://example.com/fund");
        assert_eq!(results[0].snippet, "Current fund value");
        assert_eq!(results[1].title, "Historical values");
        assert_eq!(results[1].snippet, "Previous values");
    }

    #[test]
    fn empty_selected_provider_pages_return_failure_without_fallback() {
        let html = r#"<html><head><title>Search results</title></head><body><main><p>No matching documents.</p></main></body></html>"#;
        for provider in ["quark", "yahoo", "bing", "duckduckgo", "baidu"] {
            let attempt = SearchAttempt {
                provider: provider.to_string(),
                source_url: search_url(provider, "missing result"),
                html: html.to_string(),
                truncated: false,
            };
            let results = parse_search_results(provider, &attempt.html);
            assert!(results.is_empty());
            assert!(!is_search_challenge(
                provider,
                &attempt.source_url,
                &attempt.html
            ));
            let source_url = attempt.source_url.clone();
            let error = finalize_search_response(
                "missing result".to_string(),
                provider.to_string(),
                5,
                attempt,
                results,
                None,
                None,
            )
            .expect_err("an empty selected-provider page is failed search evidence");
            assert!(error.contains("no parseable results"));
            assert!(error.contains(provider));
            assert!(error.contains(&source_url));
        }
    }

    #[test]
    fn search_finalization_keeps_challenge_and_exhausted_fallback_reasons() {
        let challenge = SearchAttempt {
            provider: "duckduckgo".to_string(),
            source_url: search_url("duckduckgo", "query"),
            html: "<form class=\"challenge-form\">Verify you are human</form>".to_string(),
            truncated: false,
        };
        let results = parse_search_results(&challenge.provider, &challenge.html);
        let error = finalize_search_response(
            "query".to_string(),
            "duckduckgo".to_string(),
            5,
            challenge,
            results,
            None,
            None,
        )
        .unwrap_err();
        assert!(error.contains("anti-bot verification"));

        let empty = SearchAttempt {
            provider: "bing".to_string(),
            source_url: search_url("bing", "query"),
            html: "<main><p>No results</p></main>".to_string(),
            truncated: false,
        };
        let results = parse_search_results(&empty.provider, &empty.html);
        let reason = "bing returned no parseable results; fallback provider duckduckgo failed";
        let error = finalize_search_response(
            "query".to_string(),
            "bing".to_string(),
            5,
            empty,
            results,
            None,
            Some(reason.to_string()),
        )
        .unwrap_err();
        assert_eq!(error, reason);
    }

    #[test]
    fn search_finalization_keeps_selected_provider_and_explicit_fallback_metadata() {
        let html = r#"
          <a class="result__a" href="https://example.com/first">First result</a>
          <a class="result__snippet">First snippet</a>
          <a class="result__a" href="https://example.com/second">Second result</a>
        "#;
        for fallback_provider in [None, Some("duckduckgo".to_string())] {
            let selected_provider = if fallback_provider.is_some() {
                "bing"
            } else {
                "duckduckgo"
            };
            let fallback_reason = fallback_provider
                .as_ref()
                .map(|_| "bing returned no parseable results".to_string());
            let attempt = SearchAttempt {
                provider: "duckduckgo".to_string(),
                source_url: search_url("duckduckgo", "query"),
                html: html.to_string(),
                truncated: false,
            };
            let results = parse_search_results(&attempt.provider, &attempt.html);
            let response = finalize_search_response(
                "query".to_string(),
                selected_provider.to_string(),
                1,
                attempt,
                results,
                fallback_provider.clone(),
                fallback_reason.clone(),
            )
            .unwrap();
            assert_eq!(response.provider, selected_provider);
            assert_eq!(response.fallback_provider, fallback_provider);
            assert_eq!(response.fallback_reason, fallback_reason);
            assert_eq!(response.source_url.as_deref(), Some(search_url("duckduckgo", "query").as_str()));
            assert_eq!(response.results.len(), 1);
            assert_eq!(response.results[0].url, "https://example.com/first");
            assert!(response.truncated);
        }
    }

    #[test]
    fn detects_baidu_captcha_as_fallback_condition() {
        let attempt = SearchAttempt {
            provider: "baidu".to_string(),
            source_url: "https://wappass.baidu.com/static/captcha/tuxing_v2.html".to_string(),
            html: "百度安全验证 captcha".to_string(),
            truncated: false,
        };
        let results = Vec::new();

        assert!(is_search_challenge(
            &attempt.provider,
            &attempt.source_url,
            &attempt.html
        ));
        assert!(should_fallback_search(&attempt, &results));
        assert!(build_search_fallback_reason(&attempt, &results).contains("anti-bot"));
    }

    #[test]
    fn detects_duckduckgo_anomaly_as_fallback_condition() {
        let attempt = SearchAttempt {
            provider: "duckduckgo".to_string(),
            source_url: "https://html.duckduckgo.com/html/?q=test".to_string(),
            html: "Unfortunately, bots use DuckDuckGo too. confirm this search was made by a human"
                .to_string(),
            truncated: false,
        };
        let results = Vec::new();

        assert!(is_search_challenge(
            &attempt.provider,
            &attempt.source_url,
            &attempt.html
        ));
        assert!(should_fallback_search(&attempt, &results));
    }

    #[test]
    fn truncates_by_chars() {
        let (value, count, truncated) = truncate_chars("abcdef", 3);
        assert_eq!(value, "abc");
        assert_eq!(count, 6);
        assert!(truncated);
    }

    #[test]
    fn builds_jina_reader_url_and_extracts_title() {
        assert_eq!(
            jina_reader_url("https://example.com/a"),
            "https://r.jina.ai/https://example.com/a"
        );
        assert_eq!(
            extract_jina_title("Title: Example page\nURL Source: https://example.com\nBody"),
            "Example page"
        );
    }

    #[test]
    fn normalizes_search_provider() {
        assert_eq!(normalize_provider(None), "yahoo");
        assert_eq!(normalize_provider(Some("QUARK")), "quark");
        assert_eq!(normalize_provider(Some("yahoo")), "yahoo");
        assert_eq!(normalize_provider(Some("duckduckgo")), "duckduckgo");
        assert_eq!(normalize_provider(Some("BING")), "bing");
        assert_eq!(normalize_provider(Some("reader")), "yahoo");
        assert_eq!(normalize_provider(Some("jina")), "yahoo");
        assert_eq!(normalize_provider(Some("google")), "yahoo");
    }

    #[test]
    fn baidu_falls_back_through_free_search_sources() {
        assert_eq!(fallback_providers("baidu"), vec!["duckduckgo", "bing"]);
    }

    #[test]
    fn extracts_links_html_and_markdown() {
        let base_url = Url::parse("https://docs.unity3d.com/ScriptReference/index.html").unwrap();
        let prefix = "https://docs.unity3d.com/ScriptReference/";

        let text = "
            HTML link: <a href=\"Transform.html\">Transform</a>
            Markdown link: [GameObject](GameObject.html)
            External HTML: <a href=\"https://google.com\">Google</a>
            External Markdown: [Microsoft](https://microsoft.com)
            Anchor HTML: <a href=\"#top\">Anchor</a>
        ";

        let links = extract_links(text, &base_url, prefix);
        assert_eq!(links.len(), 2);
        assert!(links.contains(
            &Url::parse("https://docs.unity3d.com/ScriptReference/Transform.html").unwrap()
        ));
        assert!(links.contains(
            &Url::parse("https://docs.unity3d.com/ScriptReference/GameObject.html").unwrap()
        ));
    }

    #[test]
    fn yahoo_extracts_organic_titles_snippets_and_decoded_destinations() {
        let html = r#"
          <li><a href="https://search.yahoo.com/news"><h3>Navigation</h3></a></li>
          <li><div class="dd fst algo algo-sr relsrch Sr">
            <a href="https://example.com/logo">Site logo</a>
            <div class="compTitle options-toggle"><a href="https://r.search.yahoo.com/_ylt=tracking/RV=2/RU=https%3a%2f%2ffund.eastmoney.com%2f020629.html/RK=2/RS=tracking">
              <div>Eastmoney fund.eastmoney.com &gt; 020629</div>
              <h3 class="title"><span>汇添富科创芯片ETF联接C <b>(020629)</b></span></h3>
            </a></div>
            <div class="compText aAbs"><p>Current <b>fund</b> value &amp; history</p></div>
          </div></li>
          <li><div class="dd lst algo algo-sr relsrch Sr">
            <div class="compTitle"><a href="https://docs.rs/tokio/latest/tokio/time/fn.timeout.html"><h3>timeout in tokio::time - Rust</h3></a></div>
            <div class="compText aAbs"><p>Requires a Future to complete before the deadline.</p></div>
          </div></li>
          <li><div class="algo-sr"><a href="javascript:alert(1)"><h3>Invalid target</h3></a></div></li>
          <li><div class="algo-sr"><a href="https://r.search.yahoo.com/RV=2/RK=2"><h3>Unresolved tracking</h3></a></div></li>
        "#;
        let results = parse_yahoo_results(html);
        assert_eq!(results.len(), 2);
        assert_eq!(results[0].title, "汇添富科创芯片ETF联接C (020629)");
        assert_eq!(results[0].url, "https://fund.eastmoney.com/020629.html");
        assert_eq!(results[0].snippet, "Current fund value & history");
        assert_eq!(results[0].source, "Yahoo");
        assert_eq!(results[1].title, "timeout in tokio::time - Rust");
        assert_eq!(
            results[1].url,
            "https://docs.rs/tokio/latest/tokio/time/fn.timeout.html"
        );
        assert_eq!(
            results[1].snippet,
            "Requires a Future to complete before the deadline."
        );
    }

    #[test]
    fn yahoo_decodes_redirects_once_without_corrupting_target_queries() {
        assert_eq!(
            normalize_yahoo_url("https://r.search.yahoo.com/RU=https%3A%2F%2Fexample.com%2Fpath%2Ba%3Fq%3Da%252Fb%26x%3D1/RK=2").as_deref(),
            Some("https://example.com/path+a?q=a%2Fb&x=1")
        );
        assert_eq!(
            normalize_yahoo_url("https://example.com/path?a=1&amp;b=2").as_deref(),
            Some("https://example.com/path?a=1&b=2")
        );
        assert!(normalize_yahoo_url(
            "https://r.search.yahoo.com/RU=javascript%3Aalert%281%29/RK=2"
        )
        .is_none());
        assert!(normalize_yahoo_url("https://r.search.yahoo.com/RU=/RK=2").is_none());
    }

    #[test]
    fn detects_static_crawlable_urls() {
        assert!(is_crawlable_url(
            &Url::parse("https://example.com/page.html").unwrap()
        ));
        assert!(is_crawlable_url(
            &Url::parse("https://example.com/directory/").unwrap()
        ));
        assert!(!is_crawlable_url(
            &Url::parse("https://example.com/logo.PNG").unwrap()
        ));
        assert!(!is_crawlable_url(
            &Url::parse("https://example.com/manual.pdf").unwrap()
        ));
    }

    struct MockSearchTransport {
        responses: std::collections::HashMap<
            &'static str,
            (u64, Result<SearchFetchOutcome, SearchTransportError>),
        >,
        called: std::sync::Mutex<Vec<String>>,
    }

    impl MockSearchTransport {
        fn new(
            entries: Vec<(&'static str, u64, Result<SearchFetchOutcome, SearchTransportError>)>,
        ) -> Self {
            Self {
                responses: entries.into_iter().map(|(k, d, r)| (k, (d, r))).collect(),
                called: std::sync::Mutex::new(Vec::new()),
            }
        }
        fn calls(&self) -> Vec<String> {
            self.called.lock().unwrap().clone()
        }
    }

    impl WebSearchTransport for MockSearchTransport {
        fn fetch_builtin_engine<'a>(
            &'a self,
            engine: &'static str,
            _url: &'a str,
            _timeout: Duration,
        ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
            self.called.lock().unwrap().push(engine.to_string());
            let entry = self.responses.get(engine).cloned().unwrap_or_else(|| {
                (
                    0,
                    Err(SearchTransportError::new(
                        "provider_unavailable",
                        "unmocked engine",
                        false,
                    )),
                )
            });
            Box::pin(async move {
                if entry.0 > 0 {
                    tokio::time::sleep(Duration::from_millis(entry.0)).await;
                }
                entry.1
            })
        }
    }

    fn html_outcome(url: &str, body: &str) -> Result<SearchFetchOutcome, SearchTransportError> {
        Ok(SearchFetchOutcome {
            status: 200,
            final_url: url.to_string(),
            content_type: "text/html".to_string(),
            body: body.to_string(),
            truncated: false,
        })
    }

    fn bing_card(url: &str, title: &str, snippet: &str) -> String {
        format!(
            r#"<li class="b_algo"><h2><a href="{url}">{title}</a></h2><p>{snippet}</p></li>"#
        )
    }

    fn quark_card(url: &str, title: &str, snippet: &str) -> String {
        format!(
            r#"<a href="{url}"><span class="qk-title-text">{title}</span></a><a href="{url}"><span class="qk-paragraph-text">{snippet}</span></a>"#
        )
    }

    #[tokio::test]
    async fn aggregate_merges_abc_deterministically_regardless_of_arrival_order() {
        let quark_html = format!(
            "<html>{} {}</html>",
            quark_card("https://example.org/a", "Page A", "From Quark A"),
            quark_card("https://example.org/b", "Page B", "From Quark B"),
        );
        let bing_html = format!(
            "<html><ul id=\"b_results\">{} {}</ul></html>",
            bing_card("https://example.org/a?utm_source=bing", "Page A Bing", "From Bing A"),
            bing_card("https://example.org/c", "Page C", "From Bing C"),
        );
        let policy = ValidatedSearchPolicy::Aggregate {
            provider: "aggregate_custom",
            engines: vec!["quark", "bing", "baidu"],
            max_results: 3,
        };

        let t1 = MockSearchTransport::new(vec![
            ("quark", 10, html_outcome("https://quark.sm.cn/s?q=test", &quark_html)),
            ("bing", 50, html_outcome("https://www.bing.com/search?q=test", &bing_html)),
            ("baidu", 10, Err(SearchTransportError::new("timeout", "Baidu timed out", false))),
        ]);
        let r1 = execute_web_search_with_transport(&t1, "abc query", &policy, Duration::from_secs(2))
            .await
            .unwrap();

        let t2 = MockSearchTransport::new(vec![
            ("quark", 50, html_outcome("https://quark.sm.cn/s?q=test", &quark_html)),
            ("bing", 10, html_outcome("https://www.bing.com/search?q=test", &bing_html)),
            ("baidu", 5, Err(SearchTransportError::new("timeout", "Baidu timed out", false))),
        ]);
        let r2 = execute_web_search_with_transport(&t2, "abc query", &policy, Duration::from_secs(2))
            .await
            .unwrap();

        assert_eq!(r1.partial, Some(true));
        assert_eq!(r2.partial, Some(true));
        let urls1: Vec<_> = r1.results.iter().map(|i| i.url.as_str()).collect();
        let urls2: Vec<_> = r2.results.iter().map(|i| i.url.as_str()).collect();
        assert_eq!(urls1, vec!["https://example.org/a", "https://example.org/b", "https://example.org/c"]);
        assert_eq!(urls1, urls2);
        assert_eq!(
            r1.results[0].matched_providers.as_deref(),
            Some(&["quark".to_string(), "bing".to_string()][..])
        );
        assert_eq!(r1.results[0].matched_providers, r2.results[0].matched_providers);
        assert_eq!(r1.source_url, None);
        assert_eq!(r1.results[0].source, "Quark");
        assert!(!t1.calls().contains(&"yahoo".to_string()));
    }

    #[test]
    fn dedup_preserves_distinct_meaningful_query_params() {
        let items = vec![
            (
                "bing".to_string(),
                vec![
                    WebSearchResultItem {
                        title: "Docs".into(),
                        url: "https://example.org/doc?v=1".into(),
                        snippet: "v1".into(),
                        source: "Bing".into(),
                        matched_providers: None,
                    },
                    WebSearchResultItem {
                        title: "Docs".into(),
                        url: "https://example.org/doc?v=2".into(),
                        snippet: "v2".into(),
                        source: "Bing".into(),
                        matched_providers: None,
                    },
                ],
                false,
            ),
        ];
        let (merged, truncated) = merge_aggregate_results(&items, 5);
        assert_eq!(merged.len(), 2);
        assert!(!truncated);
    }

    #[tokio::test]
    async fn validate_policy_caps_model_max_results_and_single_source_never_falls_back() {
        let p_input = WebSearchPolicyInput {
            version: Some(2),
            enabled: Some(true),
            provider: Some("bing".into()),
            engines: Some(vec!["bing".into()]),
            max_results: Some(3),
            binding_revision: None,
        };
        let policy = validate_policy_input(&p_input, Some(10)).unwrap();
        assert_eq!(
            policy,
            ValidatedSearchPolicy::SingleBuiltin {
                engine: "bing",
                max_results: 3,
                is_legacy_v1: false,
            }
        );
        let t = MockSearchTransport::new(vec![(
            "bing",
            0,
            Err(SearchTransportError::new("provider_unavailable", "down", false)),
        )]);
        let err = execute_web_search_with_transport(&t, "query", &policy, Duration::from_secs(2))
            .await
            .unwrap_err();
        let parsed: WebSearchErrorPayload = serde_json::from_str(&err).unwrap();
        assert_eq!(parsed.code, "provider_unavailable");
        assert_eq!(t.calls(), vec!["bing".to_string()]);
    }

    #[test]
    fn validate_policy_fails_closed_for_legacy_missing_enabled_and_unknown_providers() {
        let missing_enabled = WebSearchPolicyInput {
            version: None,
            enabled: None,
            provider: Some("bing".into()),
            engines: None,
            max_results: None,
            binding_revision: None,
        };
        assert!(validate_policy_input(&missing_enabled, None).is_err());

        let unknown = WebSearchPolicyInput {
            version: Some(2),
            enabled: Some(true),
            provider: Some("google".into()),
            engines: Some(vec!["google".into()]),
            max_results: Some(5),
            binding_revision: None,
        };
        assert!(validate_policy_input(&unknown, None).is_err());
    }

    #[tokio::test]
    async fn aggregate_marks_in_flight_timeout_separately_from_not_started() {
        let bing_html = format!(
            "<html><ul id=\"b_results\">{}</ul></html>",
            bing_card("https://example.org/fast", "Fast", "Done"),
        );
        let policy = ValidatedSearchPolicy::Aggregate {
            provider: "aggregate_custom",
            engines: vec!["bing", "yahoo", "quark", "duckduckgo", "baidu"],
            max_results: 5,
        };
        let t = MockSearchTransport::new(vec![
            ("bing", 5, html_outcome("https://www.bing.com/search?q=t", &bing_html)),
            ("yahoo", 500, html_outcome("https://search.yahoo.com/search?p=t", "<html></html>")),
            ("quark", 500, html_outcome("https://quark.sm.cn/s?q=t", "<html></html>")),
            ("duckduckgo", 500, html_outcome("https://html.duckduckgo.com/html/?q=t", "<html></html>")),
            ("baidu", 500, html_outcome("https://www.baidu.com/s?wd=t", "<html></html>")),
        ]);
        let resp = execute_web_search_with_transport(&t, "timeout test", &policy, Duration::from_millis(80))
            .await
            .unwrap();
        assert_eq!(resp.partial, Some(true));
        let attempts = resp.attempts.unwrap();
        assert_eq!(attempts[0].status, "ok");
        assert!(attempts.iter().any(|a| a.status == "timeout"));
        assert!(attempts.iter().any(|a| a.status == "not_started"));
    }

    #[tokio::test]
    async fn challenge_page_with_links_and_unrecognized_html_yield_no_results() {
        let challenge_html = format!(
            "<html>verify you are human challenge-form <ul id=\"b_results\">{}</ul></html>",
            bing_card("https://example.org/leak", "Trap", "Must drop"),
        );
        let t_challenge = MockSearchTransport::new(vec![(
            "bing",
            0,
            html_outcome("https://www.bing.com/search?q=x", &challenge_html),
        )]);
        let policy = ValidatedSearchPolicy::SingleBuiltin {
            engine: "bing",
            max_results: 5,
            is_legacy_v1: false,
        };
        let err = execute_web_search_with_transport(&t_challenge, "x", &policy, Duration::from_secs(2))
            .await
            .unwrap_err();
        let parsed: WebSearchErrorPayload = serde_json::from_str(&err).unwrap();
        assert_eq!(parsed.code, "challenge");

        let t_empty = MockSearchTransport::new(vec![(
            "bing",
            0,
            html_outcome("https://www.bing.com/search?q=x", "<html><div class=\"b_no\">No results</div></html>"),
        )]);
        let err_empty = execute_web_search_with_transport(&t_empty, "x", &policy, Duration::from_secs(2))
            .await
            .unwrap_err();
        let parsed_empty: WebSearchErrorPayload = serde_json::from_str(&err_empty).unwrap();
        assert_eq!(parsed_empty.code, "no_results");

        let t_bad = MockSearchTransport::new(vec![(
            "bing",
            0,
            html_outcome("https://www.bing.com/search?q=x", "not html at all"),
        )]);
        let err_bad = execute_web_search_with_transport(&t_bad, "x", &policy, Duration::from_secs(2))
            .await
            .unwrap_err();
        let parsed_bad: WebSearchErrorPayload = serde_json::from_str(&err_bad).unwrap();
        assert_eq!(parsed_bad.code, "parse_failed");
    }

    #[test]
    fn sanitize_filters_long_private_credential_urls_and_bounds_unicode_text() {
        let long_url = format!("https://example.org/{}", "a".repeat(2050));
        for bad in [
            long_url.as_str(),
            "http://127.0.0.1:8080/admin",
            "http://169.254.169.254/latest/meta-data",
            "https://user:pass@example.org/secret",
            "javascript:alert(1)",
        ] {
            assert!(
                sanitize_search_result_item(
                    WebSearchResultItem {
                        title: "Title".into(),
                        url: bad.into(),
                        snippet: "Snippet".into(),
                        source: "Bing".into(),
                        matched_providers: None,
                    },
                    "bing"
                )
                .is_none(),
                "expected drop for {bad}"
            );
        }
        let item = sanitize_search_result_item(
            WebSearchResultItem {
                title: "你".repeat(200),
                url: "https://example.org/ok".into(),
                snippet: "好".repeat(600),
                source: "Bing".into(),
                matched_providers: None,
            },
            "bing",
        )
        .unwrap();
        assert_eq!(item.title.chars().count(), MAX_RESULT_TITLE_CHARS);
        assert_eq!(item.snippet.chars().count(), MAX_RESULT_SNIPPET_CHARS);
    }

    #[tokio::test]
    async fn concurrent_identical_queries_cancel_independently() {
        let lease_a = crate::ProxyRequestLease::acquire("ws-cancel-a".into()).unwrap();
        let lease_b = crate::ProxyRequestLease::acquire("ws-cancel-b".into()).unwrap();
        let t_a = MockSearchTransport::new(vec![(
            "bing",
            300,
            html_outcome("https://www.bing.com/search?q=same", &bing_card("https://example.org/a", "A", "S")),
        )]);
        let t_b = MockSearchTransport::new(vec![(
            "bing",
            30,
            html_outcome("https://www.bing.com/search?q=same", &bing_card("https://example.org/b", "B", "S")),
        )]);
        let policy = ValidatedSearchPolicy::SingleBuiltin {
            engine: "bing",
            max_results: 5,
            is_legacy_v1: false,
        };
        let fut_a = crate::await_proxy_abortable_phase(
            &lease_a,
            Duration::from_secs(2),
            execute_web_search_with_transport(&t_a, "same", &policy, Duration::from_secs(2)),
        );
        let fut_b = crate::await_proxy_abortable_phase(
            &lease_b,
            Duration::from_secs(2),
            execute_web_search_with_transport(&t_b, "same", &policy, Duration::from_secs(2)),
        );
        let cancel_handle = tokio::spawn(async {
            tokio::time::sleep(Duration::from_millis(15)).await;
            let _ = crate::cancel_proxy_request(Some("ws-cancel-a".into()));
        });
        let (res_a, res_b) = tokio::join!(fut_a, fut_b);
        cancel_handle.await.unwrap();
        assert!(matches!(res_a, Err(crate::ProxyPhaseError::Aborted)));
        assert!(res_b.is_ok());
    }

    #[tokio::test]
    async fn test_web_search_uses_fixed_query_and_distinguishes_no_results() {
        let t_empty = MockSearchTransport::new(vec![(
            "bing",
            0,
            html_outcome("https://www.bing.com/search?q=x", "<html><div class=\"b_no\">No results</div></html>"),
        )]);
        let resp = run_test_web_search_with_transport(
            &t_empty,
            WebSearchTestRequest {
                provider: "bing".into(),
                engines: None,
                max_results: Some(3),
                brave_api_key: None,
                searxng_base_url: None,
                use_saved_credentials: None,
                request_id: None,
                timeout_ms: Some(1000),
            },
        )
        .await;
        assert!(resp.ok);
        assert_eq!(resp.outcome, "no_results");
        assert_eq!(resp.query, TEST_SEARCH_QUERY);
        assert_eq!(resp.total_results, 0);
    }

    async fn spawn_http_once_server(
        status_line: &str,
        extra_headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> (
        u16,
        std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        std::sync::Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let hits = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let reqs_clone = requests.clone();
        let hits_clone = hits.clone();
        let status_line = status_line.to_string();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { break };
                hits_clone.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                if n > 0 {
                    let text = String::from_utf8_lossy(&buf[..n]);
                    if let Some(first_line) = text.lines().next() {
                        reqs_clone.lock().unwrap().push(first_line.to_string());
                    }
                }
                let mut head = format!(
                    "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len()
                );
                for (k, v) in &extra_headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            }
        });
        (port, requests, hits, handle)
    }

    #[tokio::test]
    async fn searxng_rejects_301_and_302_redirects_without_contacting_target() {
        let (target_port, _target_reqs, target_hits, target_handle) = spawn_http_once_server(
            "200 OK",
            vec![("Content-Type".into(), "application/json".into())],
            br#"{"results":[]}"#.to_vec(),
        )
        .await;

        for status_line in ["301 Moved Permanently", "302 Found"] {
            let (redir_port, _redir_reqs, _redir_hits, redir_handle) = spawn_http_once_server(
                status_line,
                vec![(
                    "Location".into(),
                    format!("http://127.0.0.1:{target_port}/search?q=x&format=json"),
                )],
                Vec::new(),
            )
            .await;

            let endpoint = crate::web_search_config::normalize_searxng_base_url(&format!(
                "http://127.0.0.1:{redir_port}"
            ))
            .unwrap();
            let transport = GuardedWebSearchTransport;
            let err = transport
                .fetch_searxng_api(&endpoint, "redirect check", Duration::from_secs(3))
                .await
                .unwrap_err();
            assert_eq!(err.code, "network_guard_denied");
            assert!(err.message.contains("NETWORK_GUARD_DENIED"));
            redir_handle.abort();
        }

        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            target_hits.load(std::sync::atomic::Ordering::SeqCst),
            0,
            "redirect destination must receive zero connections"
        );
        target_handle.abort();
    }

    #[tokio::test]
    async fn searxng_preserves_subpath_encodes_query_and_caps_results() {
        let body = serde_json::json!({
            "results": [
                { "title": "One", "url": "https://example.org/1", "content": "first" },
                { "title": "Two", "url": "https://example.org/2", "content": "second" },
                { "title": "Three", "url": "https://example.org/3", "content": "third" }
            ]
        })
        .to_string()
        .into_bytes();
        let (port, reqs, _hits, handle) = spawn_http_once_server(
            "200 OK",
            vec![("Content-Type".into(), "application/json".into())],
            body,
        )
        .await;

        let ep_slash = crate::web_search_config::normalize_searxng_base_url(&format!(
            "http://127.0.0.1:{port}/searx/"
        ))
        .unwrap();
        let ep_search = crate::web_search_config::normalize_searxng_base_url(&format!(
            "http://127.0.0.1:{port}/searx/search"
        ))
        .unwrap();
        assert_eq!(ep_slash.search_path, "/searx/search");
        assert_eq!(ep_search.search_path, "/searx/search");

        let policy = ValidatedSearchPolicy::Searxng {
            max_results: 2,
            binding_revision: "rev-1".into(),
        };
        let binding = ExternalSearchBinding {
            brave_api_key: None,
            searxng_endpoint: Some(ep_slash),
        };
        let resp = execute_web_search_with_transport_bound(
            &GuardedWebSearchTransport,
            "rust async",
            &policy,
            Duration::from_secs(3),
            Some(&binding),
        )
        .await
        .unwrap();
        assert_eq!(resp.provider, "searxng");
        assert_eq!(resp.results.len(), 2);
        assert!(resp.truncated);

        let recorded = reqs.lock().unwrap().clone();
        assert_eq!(recorded.len(), 1);
        assert!(recorded[0].starts_with("GET /searx/search?"));
        assert!(!recorded[0].contains("/searx/search/search"));
        assert!(recorded[0].contains("q=rust+async"));
        assert!(recorded[0].contains("format=json"));
        handle.abort();
    }

    #[tokio::test]
    async fn searxng_http_403_mentions_permissions_and_json_format() {
        let (port, _reqs, _hits, handle) = spawn_http_once_server(
            "403 Forbidden",
            vec![("Content-Type".into(), "text/plain".into())],
            b"Forbidden".to_vec(),
        )
        .await;
        let endpoint = crate::web_search_config::normalize_searxng_base_url(&format!(
            "http://127.0.0.1:{port}"
        ))
        .unwrap();
        let err = GuardedWebSearchTransport
            .fetch_searxng_api(&endpoint, "test", Duration::from_secs(3))
            .await
            .unwrap_err();
        assert_eq!(err.code, "invalid_credentials");
        assert!(err.user_action_required);
        let lower = err.message.to_ascii_lowercase();
        assert!(lower.contains("permission"), "expected permissions hint: {}", err.message);
        assert!(lower.contains("json"), "expected JSON format hint: {}", err.message);
        handle.abort();
    }

    #[tokio::test]
    async fn searxng_malformed_json_and_oversized_body_fail_without_partial_parse() {
        // Malformed JSON
        let (bad_port, _reqs, _hits, bad_handle) = spawn_http_once_server(
            "200 OK",
            vec![("Content-Type".into(), "application/json".into())],
            b"not-json".to_vec(),
        )
        .await;
        let bad_ep = crate::web_search_config::normalize_searxng_base_url(&format!(
            "http://127.0.0.1:{bad_port}"
        ))
        .unwrap();
        let policy = ValidatedSearchPolicy::Searxng {
            max_results: 5,
            binding_revision: "rev-1".into(),
        };
        let bad_err = execute_web_search_with_transport_bound(
            &GuardedWebSearchTransport,
            "q",
            &policy,
            Duration::from_secs(3),
            Some(&ExternalSearchBinding {
                brave_api_key: None,
                searxng_endpoint: Some(bad_ep),
            }),
        )
        .await
        .unwrap_err();
        let bad_payload: WebSearchErrorPayload = serde_json::from_str(&bad_err).unwrap();
        assert_eq!(bad_payload.code, "invalid_response");
        bad_handle.abort();

        // Oversized (>2 MiB) body
        let mut big_body = br#"{"results":[{"title":"Keep","url":"https://example.org/keep","content":""#.to_vec();
        big_body.resize(MAX_RESPONSE_BYTES + 1024, b'a');
        let (big_port, _reqs2, _hits2, big_handle) = spawn_http_once_server(
            "200 OK",
            vec![("Content-Type".into(), "application/json".into())],
            big_body,
        )
        .await;
        let big_ep = crate::web_search_config::normalize_searxng_base_url(&format!(
            "http://127.0.0.1:{big_port}"
        ))
        .unwrap();
        let big_err = execute_web_search_with_transport_bound(
            &GuardedWebSearchTransport,
            "q",
            &policy,
            Duration::from_secs(5),
            Some(&ExternalSearchBinding {
                brave_api_key: None,
                searxng_endpoint: Some(big_ep),
            }),
        )
        .await
        .unwrap_err();
        let big_payload: WebSearchErrorPayload = serde_json::from_str(&big_err).unwrap();
        assert_eq!(big_payload.code, "invalid_response");
        big_handle.abort();
    }

    #[tokio::test]
    async fn searxng_filters_private_local_metadata_and_credentialed_result_urls() {
        let body = serde_json::json!({
            "results": [
                { "title": "Loopback", "url": "http://127.0.0.1/admin", "content": "x" },
                { "title": "LAN", "url": "http://192.168.1.1/status", "content": "x" },
                { "title": "Metadata", "url": "http://169.254.169.254/latest/meta-data", "content": "x" },
                { "title": "Creds", "url": "https://user:pass@example.com/a", "content": "x" },
                { "title": "Public", "url": "https://example.org/valid", "content": "ok" }
            ]
        })
        .to_string()
        .into_bytes();
        let (port, _reqs, _hits, handle) = spawn_http_once_server(
            "200 OK",
            vec![("Content-Type".into(), "application/json".into())],
            body,
        )
        .await;
        let ep = crate::web_search_config::normalize_searxng_base_url(&format!(
            "http://127.0.0.1:{port}"
        ))
        .unwrap();
        let policy = ValidatedSearchPolicy::Searxng {
            max_results: 5,
            binding_revision: "rev-1".into(),
        };
        let resp = execute_web_search_with_transport_bound(
            &GuardedWebSearchTransport,
            "q",
            &policy,
            Duration::from_secs(3),
            Some(&ExternalSearchBinding {
                brave_api_key: None,
                searxng_endpoint: Some(ep),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.results.len(), 1);
        assert_eq!(resp.results[0].url, "https://example.org/valid");
        handle.abort();
    }

    #[test]
    fn searxng_scope_rejects_other_port_path_credentials_and_fragment() {
        let ep = crate::web_search_config::normalize_searxng_base_url("http://127.0.0.1:8080/searx").unwrap();
        assert!(ep.allows_search_url(&Url::parse("http://127.0.0.1:8080/searx/search?q=a&format=json").unwrap()));
        assert!(!ep.allows_search_url(&Url::parse("http://127.0.0.1:9090/searx/search?q=a").unwrap()));
        assert!(!ep.allows_search_url(&Url::parse("http://127.0.0.1:8080/other/search?q=a").unwrap()));
        assert!(!ep.allows_search_url(&Url::parse("http://user:pass@127.0.0.1:8080/searx/search?q=a").unwrap()));
        assert!(!ep.allows_search_url(&Url::parse("http://127.0.0.1:8080/searx/search?q=a#frag").unwrap()));
        assert!(crate::web_search_config::normalize_searxng_base_url("http://169.254.169.254").is_err());
        assert!(crate::web_search_config::normalize_searxng_base_url("http://example.com").is_err());
    }

    struct MockBraveTransport {
        status: u16,
        calls: std::sync::atomic::AtomicUsize,
    }

    impl WebSearchTransport for MockBraveTransport {
        fn fetch_builtin_engine<'a>(
            &'a self,
            _engine: &'static str,
            _url: &'a str,
            _timeout: Duration,
        ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
            Box::pin(async { Err(SearchTransportError::new("adapter_disabled", "unused", false)) })
        }

        fn fetch_brave_api<'a>(
            &'a self,
            api_key: &'a str,
            _query: &'a str,
            _count: usize,
            _timeout: Duration,
        ) -> Pin<Box<dyn Future<Output = Result<SearchFetchOutcome, SearchTransportError>> + Send + 'a>> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let status = self.status;
            let _key_present = !api_key.is_empty();
            Box::pin(async move {
                if status == 200 {
                    Ok(SearchFetchOutcome {
                        status: 200,
                        final_url: BRAVE_SEARCH_ENDPOINT.to_string(),
                        content_type: "application/json".to_string(),
                        body: r#"{"web":{"results":[{"title":"B","url":"https://example.org/b","description":"desc"}]}}"#.to_string(),
                        truncated: false,
                    })
                } else {
                    Err(classify_brave_http_status(status))
                }
            })
        }
    }

    #[tokio::test]
    async fn brave_missing_key_error_mapping_revision_and_sentinel_never_leak() {
        const SENTINEL: &str = "SENTINEL_BRAVE_KEY_99999";
        let policy = ValidatedSearchPolicy::Brave {
            max_results: 3,
            binding_revision: "rev-brave-1".into(),
        };

        // Missing key -> zero transport calls
        let transport_missing = MockBraveTransport {
            status: 200,
            calls: std::sync::atomic::AtomicUsize::new(0),
        };
        let missing_err = execute_web_search_with_transport_bound(
            &transport_missing,
            "q",
            &policy,
            Duration::from_secs(2),
            None,
        )
        .await
        .unwrap_err();
        let missing_payload: WebSearchErrorPayload = serde_json::from_str(&missing_err).unwrap();
        assert_eq!(missing_payload.code, "missing_key");
        assert!(missing_payload.user_action_required);
        assert_eq!(transport_missing.calls.load(std::sync::atomic::Ordering::SeqCst), 0);

        // Status mapping & sentinel non-leak
        for (status, expected_code, expected_action) in [
            (401, "invalid_credentials", true),
            (403, "invalid_credentials", true),
            (402, "quota_exceeded", true),
            (429, "rate_limited", false),
        ] {
            let t = MockBraveTransport {
                status,
                calls: std::sync::atomic::AtomicUsize::new(0),
            };
            let err = execute_web_search_with_transport_bound(
                &t,
                "q",
                &policy,
                Duration::from_secs(2),
                Some(&ExternalSearchBinding {
                    brave_api_key: Some(SENTINEL.into()),
                    searxng_endpoint: None,
                }),
            )
            .await
            .unwrap_err();
            assert!(!err.contains(SENTINEL), "sentinel leaked in error for status {status}");
            let payload: WebSearchErrorPayload = serde_json::from_str(&err).unwrap();
            assert_eq!(payload.code, expected_code);
            assert_eq!(payload.user_action_required, expected_action);
        }

        // Binding revision mismatch -> configuration_changed with 0 calls
        let dir = tempfile::tempdir().unwrap();
        let mgr = crate::web_search_config::WebSearchServiceManager::default();
        let saved = mgr
            .save_with_backend(
                dir.path(),
                &crate::web_search_config::PlatformSecretBackend,
                crate::web_search_config::SaveWebSearchServiceConfigRequest {
                    brave_action: "replace".into(),
                    brave_api_key: Some(SENTINEL.into()),
                    memory_only_brave: Some(true),
                    searxng_action: "replace".into(),
                    searxng_base_url: Some("http://127.0.0.1:8888/searx".into()),
                },
            )
            .unwrap();
        let brave_err = mgr
            .resolve_brave_credentials_with_backend(
                dir.path(),
                &crate::web_search_config::PlatformSecretBackend,
                "stale-rev",
            )
            .unwrap_err();
        assert_eq!(brave_err.0, "configuration_changed");
        assert!(!brave_err.1.contains(SENTINEL));
        let searx_err = mgr
            .resolve_searxng_endpoint_with_backend(
                dir.path(),
                &crate::web_search_config::PlatformSecretBackend,
                "stale-rev",
            )
            .unwrap_err();
        assert_eq!(searx_err.0, "configuration_changed");
        assert!(saved.brave_binding_revision.is_some());
    }

    #[tokio::test]
    async fn knowledge_v2_policy_caps_max_results_and_rejects_mismatched_binding() {
        let dir = tempfile::tempdir().unwrap();
        let mgr = crate::web_search_config::WebSearchServiceManager::default();
        let policy_input = WebSearchPolicyInput {
            version: Some(2),
            enabled: Some(true),
            provider: Some("bing".into()),
            engines: Some(vec!["bing".into()]),
            max_results: Some(10),
            binding_revision: None,
        };
        let validated = validate_policy_input(&policy_input, Some(LEGACY_MAX_SEARCH_RESULTS)).unwrap();
        assert_eq!(
            validated,
            ValidatedSearchPolicy::SingleBuiltin {
                engine: "bing",
                max_results: 8,
                is_legacy_v1: false,
            }
        );
        let policy_small = WebSearchPolicyInput {
            version: Some(2),
            enabled: Some(true),
            provider: Some("bing".into()),
            engines: Some(vec!["bing".into()]),
            max_results: Some(3),
            binding_revision: None,
        };
        let validated_small = validate_policy_input(&policy_small, Some(LEGACY_MAX_SEARCH_RESULTS)).unwrap();
        assert_eq!(
            validated_small,
            ValidatedSearchPolicy::SingleBuiltin {
                engine: "bing",
                max_results: 3,
                is_legacy_v1: false,
            }
        );
        let brave_input = WebSearchPolicyInput {
            version: Some(2),
            enabled: Some(true),
            provider: Some("brave".into()),
            engines: None,
            max_results: Some(5),
            binding_revision: Some("rev-old".into()),
        };
        let err = execute_web_search_for_knowledge(
            "docs".into(),
            Some(&brave_input),
            None,
            Duration::from_secs(2),
            Some(dir.path()),
            Some(&mgr),
        )
        .await
        .unwrap_err();
        let payload: WebSearchErrorPayload = serde_json::from_str(&err).unwrap();
        assert!(matches!(payload.code.as_str(), "missing_key" | "configuration_changed"));
    }

    #[tokio::test]
    async fn jina_fallback_guard_blocks_denied_cancelled_and_local_targets() {
        assert!(!should_allow_jina_fallback("https://example.org/a", "NETWORK_GUARD_DENIED: blocked"));
        assert!(!should_allow_jina_fallback("https://example.org/a", "Aborted"));
        assert!(!should_allow_jina_fallback("https://example.org/a", "Request cancelled by user"));
        assert!(!should_allow_jina_fallback("http://127.0.0.1:8080/a", "HTTP 503"));
        assert!(!should_allow_jina_fallback("http://localhost/a", "HTTP 503"));
        assert!(!should_allow_jina_fallback("http://192.168.1.1/a", "HTTP 503"));
        assert!(!should_allow_jina_fallback("http://169.254.169.254/latest/meta-data", "HTTP 503"));
        assert!(!should_allow_jina_fallback("https://user:pass@example.com/a", "HTTP 503"));
        assert!(should_allow_jina_fallback("https://example.org/page", "HTTP 503 Service Unavailable"));

        let wf_err = web_fetch("http://127.0.0.1:1/secret".into(), None)
            .await
            .unwrap_err();
        assert!(wf_err.contains("NETWORK_GUARD_DENIED"));
        let raw_err = fetch_page_raw("http://169.254.169.254/latest/meta-data")
            .await
            .unwrap_err();
        assert!(raw_err.contains("NETWORK_GUARD_DENIED"));
    }
}
