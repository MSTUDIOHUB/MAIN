use base64::Engine;
use futures_util::StreamExt;
use regex::Regex;
use reqwest::Response;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;
use url::Url;

const DEFAULT_SEARCH_PROVIDER: &str = "yahoo";
const DEFAULT_MAX_RESULTS: usize = 5;
const MAX_SEARCH_RESULTS: usize = 8;
const DEFAULT_MAX_CHARS: usize = 12_000;
const MAX_FETCH_CHARS: usize = 30_000;
const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchResultItem {
    pub title: String,
    pub url: String,
    pub snippet: String,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchResponse {
    pub query: String,
    pub provider: String,
    pub results: Vec<WebSearchResultItem>,
    pub truncated: bool,
    pub source_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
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

struct SearchAttempt {
    provider: String,
    source_url: String,
    html: String,
    truncated: bool,
}

#[tauri::command]
pub async fn web_search(
    query: String,
    provider: Option<String>,
    max_results: Option<usize>,
    allow_fallback: Option<bool>,
) -> Result<WebSearchResponse, String> {
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err("web_search query is required".to_string());
    }

    let provider = normalize_provider(provider.as_deref());
    let max_results = clamp_search_limit(max_results);
    let mut attempt = search_provider(&provider, &query).await?;
    let mut results = parse_search_results(&attempt.provider, &attempt.html);
    let mut fallback_provider = None;
    let mut fallback_reason = None;

    if allow_fallback != Some(false) && should_fallback_search(&attempt, &results) {
        let reason = build_search_fallback_reason(&attempt, &results);
        let mut last_reason = reason.clone();
        for fallback in fallback_providers(&provider) {
            match search_provider(fallback, &query).await {
                Ok(next_attempt) => {
                    let next_results =
                        parse_search_results(&next_attempt.provider, &next_attempt.html);
                    if !should_fallback_search(&next_attempt, &next_results) {
                        attempt = next_attempt;
                        results = next_results;
                        fallback_provider = Some(fallback.to_string());
                        fallback_reason = Some(last_reason.clone());
                        break;
                    } else {
                        last_reason = format!(
                            "{last_reason}; fallback provider {fallback} also returned no usable results"
                        );
                    }
                }
                Err(error) => {
                    last_reason =
                        format!("{last_reason}; fallback provider {fallback} failed: {error}");
                }
            }
        }
        if fallback_provider.is_none() {
            fallback_reason = Some(last_reason);
        }
    }

    finalize_search_response(
        query,
        provider,
        max_results,
        attempt,
        results,
        fallback_provider,
        fallback_reason,
    )
}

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
        source_url: attempt.source_url,
        fallback_provider,
        fallback_reason,
    })
}

#[tauri::command]
pub async fn web_fetch(url: String, max_chars: Option<usize>) -> Result<WebFetchResponse, String> {
    let requested_url = validate_http_url(&url)?.to_string();
    let max_chars = clamp_fetch_chars(max_chars);
    if let Some(response) = fetch_github_url(&requested_url, max_chars).await? {
        return Ok(response);
    }

    let (fetched, source, retrieval) = match fetch_text(&requested_url, MAX_RESPONSE_BYTES).await {
        Ok(body) => (body, "web", None),
        Err(primary_error) => {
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

fn normalize_provider(provider: Option<&str>) -> String {
    match provider
        .unwrap_or(DEFAULT_SEARCH_PROVIDER)
        .trim()
        .to_lowercase()
        .as_str()
    {
        "quark" => "quark".to_string(),
        "yahoo" => "yahoo".to_string(),
        "duckduckgo" => "duckduckgo".to_string(),
        "bing" => "bing".to_string(),
        "baidu" => "baidu".to_string(),
        _ => DEFAULT_SEARCH_PROVIDER.to_string(),
    }
}

fn clamp_search_limit(value: Option<usize>) -> usize {
    value
        .unwrap_or(DEFAULT_MAX_RESULTS)
        .clamp(1, MAX_SEARCH_RESULTS)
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

async fn fetch_search_page(url: &str) -> Result<(String, String, bool), String> {
    validate_http_url(url)?;
    let fetched = fetch_text(url, MAX_RESPONSE_BYTES).await?;
    Ok((fetched.final_url, fetched.text, fetched.truncated))
}

async fn search_provider(provider: &str, query: &str) -> Result<SearchAttempt, String> {
    let url = search_url(provider, query);
    let (source_url, html, truncated) = fetch_search_page(&url).await?;
    Ok(SearchAttempt {
        provider: provider.to_string(),
        source_url,
        html,
        truncated,
    })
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

fn should_fallback_search(attempt: &SearchAttempt, results: &[WebSearchResultItem]) -> bool {
    is_search_challenge(&attempt.provider, &attempt.source_url, &attempt.html) || results.is_empty()
}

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

pub async fn fetch_page_raw(url: &str) -> Result<WebFetchResponse, String> {
    let requested_url = validate_http_url(url)?.to_string();
    if let Some(response) = fetch_github_url(&requested_url, 1_000_000).await? {
        return Ok(response);
    }

    let (fetched, source) = match fetch_text(&requested_url, MAX_RESPONSE_BYTES).await {
        Ok(body) => (body, "web"),
        Err(primary_error) => {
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
            assert_eq!(response.source_url, search_url("duckduckgo", "query"));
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
}
