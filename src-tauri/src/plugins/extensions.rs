//! Extensions: unified 3-tier catalog & webnovel extension system for Lorelei.
//!
//! Supports three source tiers behind one interface:
//!   1. Universal OPDS 1.2 (Atom XML) & OPDS 2.0 (JSON) catalogs (Calibre, Kavita, Komga,
//!      Standard Ebooks, Gutenberg, any OPDS URL).
//!   2. Declarative JSON sources (zero-code URL templates + CSS/JSON selectors executed in
//!      pure Rust with `scraper` + `reqwest`, safe across desktop & Android).
//!   3. LNReader `plugins.min.json` JS repositories: plugin bundles are cached locally and run
//!      in an isolated sandboxed Web Worker whose only network path is our host-scoped,
//!      SSRF-protected `/api/extensions/proxy` endpoint.
//!
//! Lorelei-native TTS features built directly into the novel lifecycle:
//!   * Lazy chapter streaming (stores the full TOC in SQLite and loads chapters in small
//!     batches, appending seamlessly via `Store::update_doc_body` without interrupting play).
//!   * TTS-first webnovel cleaner (strips translator/Patreon/watermark clutter and optionally
//!     marks LitRPG stat-box blocks `skip = true` so TTS glides past them).
//!   * Optional per-novel on-the-fly chapter translation (Private WTR-Lab mode) via `translate`.
//!   * TOC update sync with unread `new_chapters` tracking & optional auto-enqueue.
//!   * Batch offline pre-voicing (`/prevoice`) caching segment audio locally in SQLite.
//!   * Cross-source novel migration preserving progress, bookmarks, notes and voice cast.
//!   * Per-host session cookies for login- or challenge-gated sites.

use super::kit::{BoxFuture, Kit, Plugin, Reply, Request};
use crate::import::{self, clean, net, Block, BlockKind, Chapter, Doc, DocKind};
use crate::segment::{self, Body, ChapterSpan, Para, Segment};
use quick_xml::events::Event as XmlEvent;
use quick_xml::Reader as XmlReader;
use regex::Regex;
use rusqlite::OptionalExtension;
use scraper::{ElementRef, Html, Selector};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};
#[cfg(test)]
use std::sync::Mutex;
use std::time::Duration;
use url::Url;

pub fn plugin() -> Plugin {
    Plugin { name: "extensions", title: "Webnovels", web: true, css: true, schema: SCHEMA, handle }
}

pub const SCHEMA: &str = "\
create table if not exists extensions_repos (
  id text primary key,
  url text not null unique,
  name text not null default '',
  kind text not null default 'auto',
  enabled integer not null default 1,
  fetched real not null default 0,
  added real not null,
  manifest text not null default '[]'
);
create table if not exists extensions_sources (
  id text primary key,
  repo_id text not null default '',
  kind text not null,
  name text not null,
  site text not null default '',
  lang text not null default 'en',
  version text not null default '1.0.0',
  icon text not null default '',
  enabled integer not null default 1,
  spec text not null,
  installed real not null
);
create table if not exists extensions_novels (
  doc_id text primary key references docs(id) on delete cascade,
  source_id text not null,
  novel_url text not null,
  title text not null default '',
  author text not null default '',
  cover text not null default '',
  status text not null default '',
  chapters_json text not null default '[]',
  loaded_count integer not null default 0,
  total_count integer not null default 0,
  tts_strip_tl integer not null default 1,
  tts_strip_stats integer not null default 0,
  auto_queue integer not null default 1,
  last_checked real not null default 0,
  updated real not null
);
create table if not exists extensions_cookies (
  host text primary key,
  cookie text not null,
  user_agent text not null default '',
  updated real not null
);
";

const INITIAL_CHAPTERS: usize = 5;
const MAX_BATCH_CHAPTERS: usize = 50;
const MAX_PLUGIN_JS_BYTES: usize = 2 * 1024 * 1024;
const MAX_COVER_BYTES: usize = 4 * 1024 * 1024;
const CHAPTER_PAUSE: Duration = Duration::from_millis(450);

// ---------------------------------------------------------------- HTTP transport

#[derive(Debug, Clone)]
pub struct HttpReq {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub max_bytes: usize,
}

#[derive(Debug, Clone)]
pub struct HttpRes {
    pub status: u16,
    pub url: String,
    pub content_type: String,
    pub body: Vec<u8>,
}

impl HttpRes {
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

pub trait Http: Send + Sync {
    fn send<'a>(&'a self, req: HttpReq) -> BoxFuture<'a, Result<HttpRes, String>>;
}

struct RealHttp {
    client: reqwest::Client,
}

impl RealHttp {
    fn new() -> Self {
        let client = reqwest::Client::builder()
            .redirect(net::safe_redirect_policy())
            .timeout(Duration::from_secs(25))
            .build()
            .expect("extensions http client");
        Self { client }
    }
}

impl Http for RealHttp {
    fn send<'a>(&'a self, req: HttpReq) -> BoxFuture<'a, Result<HttpRes, String>> {
        let client = self.client.clone();
        Box::pin(async move {
            let parsed = net::check_url(&req.url)?;
            net::check_url_dns(&parsed).await?;
            let method = match req.method.to_uppercase().as_str() {
                "POST" => reqwest::Method::POST,
                _ => reqwest::Method::GET,
            };
            let mut builder = client.request(method, &req.url);
            let mut has_ua = false;
            for (k, v) in &req.headers {
                if k.eq_ignore_ascii_case("user-agent") {
                    has_ua = true;
                }
                if let (Ok(name), Ok(val)) = (
                    reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                    reqwest::header::HeaderValue::from_str(v),
                ) {
                    builder = builder.header(name, val);
                }
            }
            if !has_ua {
                builder = builder.header(reqwest::header::USER_AGENT, import::web::UA);
            }
            if let Some(body) = req.body {
                builder = builder.body(body);
            }
            let resp = builder
                .send()
                .await
                .map_err(|e| format!("Could not reach that site ({}).", e.without_url()))?;
            let status = resp.status().as_u16();
            let url = resp.url().to_string();
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            let body = net::read_bytes_limited(resp, req.max_bytes).await?;
            Ok(HttpRes { status, url, content_type, body })
        })
    }
}

static REAL_HTTP: LazyLock<Arc<dyn Http>> = LazyLock::new(|| Arc::new(RealHttp::new()));

#[cfg(test)]
static TEST_HTTP: LazyLock<Mutex<Option<Arc<dyn Http>>>> = LazyLock::new(|| Mutex::new(None));

fn http() -> Arc<dyn Http> {
    #[cfg(test)]
    if let Some(h) = TEST_HTTP.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return h;
    }
    REAL_HTTP.clone()
}

fn cookie_for_url(kit: &Kit, url: &str) -> Option<(String, String)> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str()?.to_lowercase();
    let base = base_domain(&host);
    kit.with_db(|c| {
        let mut st = c.prepare("select host, cookie, user_agent from extensions_cookies")?;
        let rows = st.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        })?;
        let mut exact = None;
        let mut parent = None;
        for row in rows.flatten() {
            let h = row.0.trim().to_lowercase();
            if h == host {
                exact = Some((row.1, row.2));
                break;
            } else if !base.is_empty() && net::is_host_or_sub(&host, &h) {
                parent = Some((row.1, row.2));
            }
        }
        Ok(exact.or(parent))
    })
    .ok()
    .flatten()
}

async fn fetch_with_cookies(
    kit: &Kit,
    url: &str,
    method: &str,
    extra_headers: &[(String, String)],
    body: Option<String>,
    max_bytes: usize,
) -> Result<HttpRes, String> {
    let mut headers: Vec<(String, String)> = extra_headers.to_vec();
    if let Some((cookie, ua)) = cookie_for_url(kit, url) {
        if !cookie.trim().is_empty() && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("cookie")) {
            headers.push(("Cookie".into(), cookie));
        }
        if !ua.trim().is_empty() && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("user-agent")) {
            headers.push(("User-Agent".into(), ua));
        }
    }
    http()
        .send(HttpReq { url: url.to_string(), method: method.to_string(), headers, body, max_bytes })
        .await
}

fn is_bot_wall(res: &HttpRes) -> bool {
    if matches!(res.status, 403 | 429 | 503) {
        let low = res.text().to_lowercase();
        if low.contains("just a moment")
            || low.contains("cf-browser-verification")
            || low.contains("cloudflare")
            || low.contains("attention required")
            || low.contains("captcha")
            || low.contains("access denied")
        {
            return true;
        }
    }
    false
}

/// Extract the registrable domain (simple eTLD+1) for host-scoping LNReader plugins.
pub fn base_domain(host: &str) -> String {
    let h = host.trim().trim_end_matches('.').to_lowercase();
    let parts: Vec<&str> = h.split('.').filter(|s| !s.is_empty()).collect();
    if parts.len() <= 2 {
        return h;
    }
    const MULTI_TLDS: &[&str] = &[
        "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "com.br", "co.jp", "ne.jp", "or.jp",
        "co.kr", "com.cn", "com.tw", "com.hk", "co.in", "co.nz", "com.sg", "com.mx",
    ];
    let tail2 = format!("{}.{}", parts[parts.len() - 2], parts[parts.len() - 1]);
    if MULTI_TLDS.contains(&tail2.as_str()) && parts.len() >= 3 {
        format!("{}.{tail2}", parts[parts.len() - 3])
    } else {
        tail2
    }
}

fn host_allowed_for_site(target_url: &str, plugin_site: &str) -> bool {
    let (Ok(tu), Ok(su)) = (Url::parse(target_url), Url::parse(plugin_site)) else {
        return false;
    };
    let (Some(th), Some(sh)) = (tu.host_str(), su.host_str()) else {
        return false;
    };
    let th = th.to_lowercase();
    let sh = sh.to_lowercase();
    if net::is_host_or_sub(&th, &sh) {
        return true;
    }
    let tb = base_domain(&th);
    let sb = base_domain(&sh);
    !sb.is_empty() && tb == sb
}

fn short_hash(s: &str) -> String {
    let mut h = Sha256::new();
    h.update(s.as_bytes());
    hex::encode(h.finalize())[..12].to_string()
}

fn safe_id(raw: &str) -> String {
    let mut out = String::new();
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '.');
    if trimmed.is_empty() {
        short_hash(raw)
    } else {
        trimmed.to_string()
    }
}

// ---------------------------------------------------------------- Models

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonListRule {
    pub url: String,
    pub item: String,
    pub title: String,
    #[serde(default)]
    pub url_sel: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub next_sel: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonNovelRule {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub status: String,
    pub chapter_item: String,
    #[serde(default)]
    pub chapter_title: String,
    #[serde(default)]
    pub chapter_url: String,
    #[serde(default)]
    pub reverse_chapters: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonChapterRule {
    pub content: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub remove: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeclarativeSpec {
    pub id: String,
    pub name: String,
    pub site: String,
    #[serde(default = "default_lang")]
    pub lang: String,
    #[serde(default = "default_ver")]
    pub version: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub popular: Option<JsonListRule>,
    #[serde(default)]
    pub search: Option<JsonListRule>,
    pub novel: JsonNovelRule,
    pub chapter: JsonChapterRule,
}

fn default_lang() -> String {
    "en".into()
}
fn default_ver() -> String {
    "1.0.0".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogItem {
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub acquisition_url: String,
    #[serde(default)]
    pub acquisition_type: String,
    #[serde(default)]
    pub is_nav: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TocChapter {
    pub index: usize,
    pub title: String,
    pub url: String,
    #[serde(default)]
    pub loaded: bool,
    #[serde(default)]
    pub doc_chap: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NovelDetail {
    pub title: String,
    pub url: String,
    pub author: String,
    pub cover: String,
    pub summary: String,
    pub status: String,
    pub chapters: Vec<TocChapter>,
}

#[derive(Debug, Clone)]
struct SourceRecord {
    id: String,
    repo_id: String,
    kind: String, // "json" | "lnreader" | "opds"
    name: String,
    site: String,
    lang: String,
    version: String,
    icon: String,
    enabled: bool,
    builtin: bool,
    spec: String,
}

impl SourceRecord {
    fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "repo_id": self.repo_id,
            "kind": self.kind,
            "name": self.name,
            "site": self.site,
            "lang": self.lang,
            "version": self.version,
            "icon": self.icon,
            "enabled": self.enabled,
            "builtin": self.builtin,
        })
    }
}

// ---------------------------------------------------------------- Built-in open sources

fn builtin_sources() -> Vec<SourceRecord> {
    let royalroad = DeclarativeSpec {
        id: "royalroad".into(),
        name: "Royal Road".into(),
        site: "https://www.royalroad.com".into(),
        lang: "en".into(),
        version: "1.0.0".into(),
        icon: String::new(),
        headers: HashMap::new(),
        popular: Some(JsonListRule {
            url: "https://www.royalroad.com/fictions/best-rated?page={page}".into(),
            item: ".fiction-list-item".into(),
            title: ".fiction-title a".into(),
            url_sel: ".fiction-title a".into(),
            cover: "img".into(),
            author: ".author a".into(),
            summary: ".fiction-description".into(),
            next_sel: ".pagination .next a, ul.pagination li:last-child a".into(),
        }),
        search: Some(JsonListRule {
            url: "https://www.royalroad.com/fictions/search?title={query}&page={page}".into(),
            item: ".fiction-list-item".into(),
            title: ".fiction-title a".into(),
            url_sel: ".fiction-title a".into(),
            cover: "img".into(),
            author: ".author a".into(),
            summary: ".fiction-description".into(),
            next_sel: ".pagination .next a, ul.pagination li:last-child a".into(),
        }),
        novel: JsonNovelRule {
            title: "h1".into(),
            author: ".fic-title h4 a, h4 a[href*='/profile/']".into(),
            cover: ".cover-art-container img, .thumbnail img".into(),
            summary: ".description .hidden-content, .description".into(),
            status: ".label-default".into(),
            chapter_item: "table#chapters tbody tr".into(),
            chapter_title: "td:first-child a, a".into(),
            chapter_url: "td:first-child a, a".into(),
            reverse_chapters: false,
        },
        chapter: JsonChapterRule {
            content: ".chapter-content".into(),
            title: "h1, .fic-header h1".into(),
            remove: vec![
                ".author-note-portlet".into(),
                "script".into(),
                "style".into(),
                "noscript".into(),
                ".portlet-title".into(),
            ],
        },
    };

    let scribblehub = DeclarativeSpec {
        id: "scribblehub".into(),
        name: "Scribble Hub".into(),
        site: "https://www.scribblehub.com".into(),
        lang: "en".into(),
        version: "1.0.0".into(),
        icon: String::new(),
        headers: HashMap::new(),
        popular: Some(JsonListRule {
            url: "https://www.scribblehub.com/series-ranking/?sort=1&order=4&pg={page}".into(),
            item: ".search_main_box".into(),
            title: ".search_title a".into(),
            url_sel: ".search_title a".into(),
            cover: ".search_img img".into(),
            author: ".search_stats a".into(),
            summary: ".search_body".into(),
            next_sel: ".page-link.next".into(),
        }),
        search: Some(JsonListRule {
            url: "https://www.scribblehub.com/?s={query}&post_type=fictionposts&paged={page}".into(),
            item: ".search_main_box".into(),
            title: ".search_title a".into(),
            url_sel: ".search_title a".into(),
            cover: ".search_img img".into(),
            author: ".search_stats a".into(),
            summary: ".search_body".into(),
            next_sel: ".page-link.next".into(),
        }),
        novel: JsonNovelRule {
            title: ".fic_title, h1".into(),
            author: ".auth_name_fic".into(),
            cover: ".fic_image img".into(),
            summary: ".wi_fic_desc".into(),
            status: ".rnd_stats .st_item".into(),
            chapter_item: "li.toc_w, .toc_ol li".into(),
            chapter_title: "a.toc_a, a".into(),
            chapter_url: "a.toc_a, a".into(),
            reverse_chapters: true,
        },
        chapter: JsonChapterRule {
            content: "#chp_raw, .chp_raw".into(),
            title: ".chapter-title, h1".into(),
            remove: vec![".wi_authornotes".into(), "script".into(), "style".into(), ".sp-wrap".into()],
        },
    };

    let se_opds = json!({
        "url": "https://standardebooks.org/feeds/opds",
        "search_url": "https://standardebooks.org/feeds/opds/all?query={query}"
    });

    vec![
        SourceRecord {
            id: "builtin:royalroad".into(),
            repo_id: "builtin".into(),
            kind: "json".into(),
            name: royalroad.name.clone(),
            site: royalroad.site.clone(),
            lang: royalroad.lang.clone(),
            version: royalroad.version.clone(),
            icon: String::new(),
            enabled: true,
            builtin: true,
            spec: serde_json::to_string(&royalroad).unwrap_or_default(),
        },
        SourceRecord {
            id: "builtin:scribblehub".into(),
            repo_id: "builtin".into(),
            kind: "json".into(),
            name: scribblehub.name.clone(),
            site: scribblehub.site.clone(),
            lang: scribblehub.lang.clone(),
            version: scribblehub.version.clone(),
            icon: String::new(),
            enabled: true,
            builtin: true,
            spec: serde_json::to_string(&scribblehub).unwrap_or_default(),
        },
        SourceRecord {
            id: "builtin:standardebooks-opds".into(),
            repo_id: "builtin".into(),
            kind: "opds".into(),
            name: "Standard Ebooks (OPDS)".into(),
            site: "https://standardebooks.org".into(),
            lang: "en".into(),
            version: "1.0.0".into(),
            icon: String::new(),
            enabled: true,
            builtin: true,
            spec: se_opds.to_string(),
        },
    ]
}

fn all_sources(kit: &Kit) -> Vec<SourceRecord> {
    let mut disabled_builtins: HashSet<String> = HashSet::new();
    if let Some(Value::Array(arr)) = kit.kv_get("extensions", "disabled_builtins") {
        for v in arr {
            if let Some(s) = v.as_str() {
                disabled_builtins.insert(s.to_string());
            }
        }
    }
    let mut out = builtin_sources();
    for b in &mut out {
        if disabled_builtins.contains(&b.id) {
            b.enabled = false;
        }
    }
    if let Ok(rows) = kit.with_db(|c| {
        let mut st = c.prepare(
            "select id, repo_id, kind, name, site, lang, version, icon, enabled, spec \
             from extensions_sources order by installed desc",
        )?;
        let it = st.query_map([], |r| {
            Ok(SourceRecord {
                id: r.get(0)?,
                repo_id: r.get(1)?,
                kind: r.get(2)?,
                name: r.get(3)?,
                site: r.get(4)?,
                lang: r.get(5)?,
                version: r.get(6)?,
                icon: r.get(7)?,
                enabled: r.get::<_, i64>(8)? != 0,
                builtin: false,
                spec: r.get(9)?,
            })
        })?;
        let mut v = Vec::new();
        for r in it {
            v.push(r?);
        }
        Ok(v)
    }) {
        out.extend(rows);
    }
    out
}

fn find_source(kit: &Kit, id: &str) -> Option<SourceRecord> {
    all_sources(kit).into_iter().find(|s| s.id == id)
}

// ---------------------------------------------------------------- TTS-first Webnovel Cleaner

static TL_CLUTTER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:(?:translator|editor|proofreader|tlc|tl|pr|ed)\s*[:\-]|support\s+(?:us|me|the\s+translator)\s+on\s+(?:patreon|ko-fi|buymeacoffee)|read\s+(?:the\s+)?latest\s+chapters?\s+(?:at|on)\b|this\s+chapter\s+(?:is\s+)?(?:updated|hosted|published)\s+(?:by|on|at)\b|visit\s+[a-z0-9.\-]+\.(?:com|net|org|io|me|vip|co)\b|join\s+(?:our|my)\s+discord\b|previous\s+chapter\s*[\|\-•/]*\s*(?:table\s+of\s+contents|index|home)?\s*[\|\-•/]*\s*next\s+chapter|(?:prev|previous)\s+chapter$|next\s+chapter$|table\s+of\s+contents$|advertisement$|sponsored\s+content$|https?://\S+$)",
    )
    .unwrap()
});

static STAT_HEADER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:\[?\s*(?:status|system|character\s+sheet|attributes|stats|skills|notifications?)\s*(?:window|screen|panel)?\s*\]?\s*:?$|[╔═║╚╗╝┌─│└┐┘━┃┏┓┗┛=\-*]{4,})").unwrap()
});

static STAT_LINE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\b(?:hp|mp|sp|xp|exp|lvl|level|str|strength|agi|agility|dex|dexterity|vit|vitality|end|endurance|int|intelligence|wis|wisdom|luk|luck|cha|charisma|def|defense|atk|attack|mana|stamina|health|class|title|rank)\s*[:=]\s*[\+\-]?\d",
    )
    .unwrap()
});

/// Clean webnovel chapter HTML into narration-ready Lorelei blocks.
pub fn clean_chapter_html(
    html: &str,
    chapter_title: &str,
    remove_selectors: &[String],
    strip_tl: bool,
    strip_stats: bool,
) -> Vec<Block> {
    let cleaned_html = if remove_selectors.is_empty() {
        html.to_string()
    } else {
        strip_selectors_from_html(html, remove_selectors)
    };
    let wrapped = format!(
        "<!doctype html><html><head><title>{}</title></head><body><article>{}</article></body></html>",
        chapter_title.replace('<', "&lt;").replace('>', "&gt;"),
        cleaned_html
    );
    let mut doc = match import::from_html(wrapped.as_bytes(), chapter_title) {
        Ok(d) => d,
        Err(_) => {
            let plain = clean(&strip_tags_fallback(&cleaned_html));
            if plain.is_empty() {
                return Vec::new();
            }
            Doc::new(chapter_title, DocKind::Html, vec![Chapter::new(chapter_title, vec![Block::p(plain)])])
        }
    };
    import::tidy_web(&mut doc);

    let mut blocks: Vec<Block> = Vec::new();
    let title_norm = clean(chapter_title).to_lowercase();
    for ch in doc.chapters {
        for mut b in ch.blocks {
            let t = clean(&b.text);
            if t.is_empty() {
                continue;
            }
            // Drop duplicate chapter title already emitted as heading.
            if blocks.is_empty() && b.kind == BlockKind::H && t.to_lowercase() == title_norm {
                continue;
            }
            if strip_tl && is_tl_clutter(&t) {
                continue;
            }
            if strip_stats && is_stat_block(&t) {
                b.skip = true;
            }
            b.text = t;
            blocks.push(b);
        }
    }
    blocks
}

fn is_tl_clutter(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() {
        return true;
    }
    if TL_CLUTTER_RE.is_match(t) {
        return true;
    }
    let low = t.to_lowercase();
    if t.chars().count() < 160
        && (low.contains("patreon.com/")
            || low.contains("ko-fi.com/")
            || low.contains("discord.gg/")
            || low.contains("novelfull")
            || low.contains("novelbin")
            || low.contains("freewebnovel")
            || low.contains("lightnovelpub")
            || low.contains("readnovel"))
    {
        return true;
    }
    false
}

fn is_stat_block(text: &str) -> bool {
    let t = text.trim();
    if STAT_HEADER_RE.is_match(t) {
        return true;
    }
    let stat_hits = STAT_LINE_RE.find_iter(t).count();
    if stat_hits >= 2 {
        return true;
    }
    if stat_hits == 1 && t.chars().count() < 80 && !t.contains(". ") {
        return true;
    }
    // Box-drawn or bracketed system notification lines
    let box_chars = t.chars().filter(|c| matches!(c, '╔' | '═' | '║' | '╚' | '┌' | '─' | '│' | '└')).count();
    box_chars >= 4
}

fn strip_selectors_from_html(html: &str, selectors: &[String]) -> String {
    let mut parsed_sels = Vec::new();
    for s in selectors {
        if let Ok(sel) = Selector::parse(s) {
            parsed_sels.push(sel);
        }
    }
    if parsed_sels.is_empty() {
        return html.to_string();
    }
    let doc = Html::parse_fragment(html);
    let mut remove_ids = HashSet::new();
    for sel in &parsed_sels {
        for el in doc.select(sel) {
            remove_ids.insert(el.id());
        }
    }
    if remove_ids.is_empty() {
        return html.to_string();
    }
    // Re-serialize skipping matched subtrees.
    let mut out = String::with_capacity(html.len());
    fn render_node(node: ego_tree::NodeRef<'_, scraper::Node>, skip: &HashSet<ego_tree::NodeId>, out: &mut String) {
        if skip.contains(&node.id()) {
            return;
        }
        match node.value() {
            scraper::Node::Text(t) => {
                out.push_str(&t.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"));
            }
            scraper::Node::Element(el) => {
                let tag = el.name();
                out.push('<');
                out.push_str(tag);
                for (k, v) in el.attrs() {
                    out.push(' ');
                    out.push_str(k);
                    out.push_str("=\"");
                    out.push_str(&v.replace('&', "&amp;").replace('"', "&quot;"));
                    out.push('"');
                }
                out.push('>');
                for child in node.children() {
                    render_node(child, skip, out);
                }
                if !matches!(tag, "br" | "hr" | "img" | "meta" | "link" | "input") {
                    out.push_str("</");
                    out.push_str(tag);
                    out.push('>');
                }
            }
            _ => {
                for child in node.children() {
                    render_node(child, skip, out);
                }
            }
        }
    }
    for child in doc.tree.root().children() {
        render_node(child, &remove_ids, &mut out);
    }
    out
}

fn strip_tags_fallback(html: &str) -> String {
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
    TAG.replace_all(html, " ").into_owned()
}

// ---------------------------------------------------------------- Declarative JSON Engine (Tier 2)

fn parse_sel(s: &str) -> Result<Selector, String> {
    Selector::parse(s).map_err(|_| format!("Invalid CSS selector: {s}"))
}

fn resolve_url(base: &str, raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return String::new();
    }
    if raw.starts_with("http://") || raw.starts_with("https://") {
        return raw.to_string();
    }
    Url::parse(base)
        .ok()
        .and_then(|b| b.join(raw).ok())
        .map(|u| u.to_string())
        .unwrap_or_else(|| raw.to_string())
}

fn extract_img(el: &ElementRef<'_>, base: &str) -> String {
    for attr in ["data-src", "data-lazy-src", "data-original", "src"] {
        if let Some(v) = el.value().attr(attr) {
            let v = v.trim();
            if !v.is_empty() && !v.starts_with("data:") {
                return resolve_url(base, v);
            }
        }
    }
    String::new()
}

fn first_text(root: &ElementRef<'_>, sel: &str) -> String {
    if sel.trim().is_empty() {
        return String::new();
    }
    let Ok(s) = Selector::parse(sel) else { return String::new() };
    root.select(&s)
        .next()
        .map(|e| clean(&e.text().collect::<String>()))
        .unwrap_or_default()
}

fn first_doc_text(doc: &Html, sel: &str) -> String {
    if sel.trim().is_empty() {
        return String::new();
    }
    let Ok(s) = Selector::parse(sel) else { return String::new() };
    doc.select(&s)
        .next()
        .map(|e| clean(&e.text().collect::<String>()))
        .unwrap_or_default()
}

pub fn parse_json_list_html(html: &str, page_url: &str, rule: &JsonListRule) -> Result<(Vec<CatalogItem>, bool), String> {
    let doc = Html::parse_document(html);
    let item_sel = parse_sel(&rule.item)?;
    let title_sel = parse_sel(&rule.title)?;
    let url_sel = if rule.url_sel.trim().is_empty() {
        title_sel.clone()
    } else {
        parse_sel(&rule.url_sel)?
    };
    let cover_sel = if rule.cover.trim().is_empty() { None } else { Selector::parse(&rule.cover).ok() };
    let mut items = Vec::new();
    let mut seen = HashSet::new();
    for node in doc.select(&item_sel) {
        let title = node
            .select(&title_sel)
            .next()
            .map(|e| clean(&e.text().collect::<String>()))
            .unwrap_or_default();
        let href = node
            .select(&url_sel)
            .next()
            .and_then(|e| e.value().attr("href"))
            .map(|u| resolve_url(page_url, u))
            .unwrap_or_default();
        if title.is_empty() || href.is_empty() || !seen.insert(href.clone()) {
            continue;
        }
        let cover = cover_sel
            .as_ref()
            .and_then(|s| node.select(s).next())
            .map(|e| extract_img(&e, page_url))
            .unwrap_or_default();
        let author = first_text(&node, &rule.author);
        let summary = first_text(&node, &rule.summary).chars().take(280).collect();
        items.push(CatalogItem {
            title,
            url: href,
            author,
            cover,
            summary,
            acquisition_url: String::new(),
            acquisition_type: String::new(),
            is_nav: false,
        });
    }
    let has_next = if !rule.next_sel.trim().is_empty() {
        Selector::parse(&rule.next_sel)
            .ok()
            .map(|s| doc.select(&s).next().is_some())
            .unwrap_or(false)
    } else {
        items.len() >= 10
    };
    Ok((items, has_next))
}

pub fn parse_json_novel_html(html: &str, novel_url: &str, rule: &JsonNovelRule) -> Result<NovelDetail, String> {
    let doc = Html::parse_document(html);
    let title = first_doc_text(&doc, &rule.title);
    let author = first_doc_text(&doc, &rule.author);
    let summary = first_doc_text(&doc, &rule.summary).chars().take(1200).collect();
    let status = first_doc_text(&doc, &rule.status);
    let cover = if rule.cover.trim().is_empty() {
        String::new()
    } else {
        Selector::parse(&rule.cover)
            .ok()
            .and_then(|s| doc.select(&s).next())
            .map(|e| extract_img(&e, novel_url))
            .unwrap_or_default()
    };

    let ch_item_sel = parse_sel(&rule.chapter_item)?;
    let ch_title_sel = if rule.chapter_title.trim().is_empty() {
        None
    } else {
        Selector::parse(&rule.chapter_title).ok()
    };
    let ch_url_sel = if rule.chapter_url.trim().is_empty() {
        None
    } else {
        Selector::parse(&rule.chapter_url).ok()
    };

    let mut chapters = Vec::new();
    let mut seen = HashSet::new();
    for node in doc.select(&ch_item_sel) {
        let link = ch_url_sel
            .as_ref()
            .and_then(|s| node.select(s).next())
            .and_then(|e| e.value().attr("href"))
            .or_else(|| node.value().attr("href"))
            .map(|u| resolve_url(novel_url, u))
            .unwrap_or_default();
        if link.is_empty() || !seen.insert(link.clone()) {
            continue;
        }
        let ch_title = ch_title_sel
            .as_ref()
            .and_then(|s| node.select(s).next())
            .map(|e| clean(&e.text().collect::<String>()))
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| clean(&node.text().collect::<String>()));
        let ch_title = if ch_title.is_empty() {
            format!("Chapter {}", chapters.len() + 1)
        } else {
            ch_title
        };
        chapters.push(TocChapter {
            index: 0,
            title: ch_title,
            url: link,
            loaded: false,
            doc_chap: None,
        });
    }
    if rule.reverse_chapters {
        chapters.reverse();
    }
    for (i, ch) in chapters.iter_mut().enumerate() {
        ch.index = i;
    }
    Ok(NovelDetail {
        title: if title.is_empty() { "Untitled".into() } else { title },
        url: novel_url.to_string(),
        author,
        cover,
        summary,
        status,
        chapters,
    })
}

pub fn parse_json_chapter_html(
    html: &str,
    fallback_title: &str,
    rule: &JsonChapterRule,
    strip_tl: bool,
    strip_stats: bool,
) -> Result<(String, Vec<Block>), String> {
    let doc = Html::parse_document(html);
    let content_sel = parse_sel(&rule.content)?;
    let title = if !rule.title.trim().is_empty() {
        let t = first_doc_text(&doc, &rule.title);
        if t.is_empty() { fallback_title.to_string() } else { t }
    } else {
        fallback_title.to_string()
    };
    let mut inner = String::new();
    for el in doc.select(&content_sel) {
        inner.push_str(&el.inner_html());
        inner.push('\n');
    }
    if inner.trim().is_empty() {
        return Err("That chapter page had no readable body.".into());
    }
    let blocks = clean_chapter_html(&inner, &title, &rule.remove, strip_tl, strip_stats);
    Ok((title, blocks))
}

fn encode_query_param(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

// ---------------------------------------------------------------- OPDS 1.2 & 2.0 Engine (Tier 1)

#[derive(Debug, Clone)]
pub struct OpdsFeed {
    pub title: String,
    pub items: Vec<CatalogItem>,
    pub next_url: String,
    pub search_url: String,
}

pub fn parse_opds(raw: &[u8], base_url: &str) -> Result<OpdsFeed, String> {
    let trimmed = raw.iter().copied().skip_while(|b| b.is_ascii_whitespace()).next();
    if trimmed == Some(b'{') {
        return parse_opds2_json(raw, base_url);
    }
    parse_opds1_atom(raw, base_url)
}

fn parse_opds2_json(raw: &[u8], base_url: &str) -> Result<OpdsFeed, String> {
    let v: Value = serde_json::from_slice(raw).map_err(|_| "That OPDS 2.0 feed was not valid JSON.".to_string())?;
    let title = v
        .pointer("/metadata/title")
        .and_then(|x| x.as_str())
        .map(clean)
        .unwrap_or_else(|| "OPDS Catalog".into());
    let mut next_url = String::new();
    let mut search_url = String::new();
    if let Some(links) = v.get("links").and_then(|l| l.as_array()) {
        for l in links {
            let rel = l.get("rel").and_then(|x| x.as_str()).unwrap_or("");
            let href = l.get("href").and_then(|x| x.as_str()).unwrap_or("");
            if rel == "next" && !href.is_empty() {
                next_url = resolve_url(base_url, href);
            } else if rel == "search" && !href.is_empty() {
                search_url = resolve_url(base_url, href).replace("{?query}", "?query={query}");
            }
        }
    }
    let mut items = Vec::new();
    if let Some(pubs) = v.get("publications").and_then(|p| p.as_array()) {
        for p in pubs {
            let t = p.pointer("/metadata/title").and_then(|x| x.as_str()).map(clean).unwrap_or_default();
            if t.is_empty() {
                continue;
            }
            let author = match p.pointer("/metadata/author") {
                Some(Value::String(s)) => clean(s),
                Some(Value::Object(o)) => o.get("name").and_then(|x| x.as_str()).map(clean).unwrap_or_default(),
                Some(Value::Array(a)) => a
                    .iter()
                    .filter_map(|x| x.as_str().or_else(|| x.get("name").and_then(|n| n.as_str())))
                    .map(clean)
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join(", "),
                _ => String::new(),
            };
            let summary = p.pointer("/metadata/description").and_then(|x| x.as_str()).map(clean).unwrap_or_default();
            let cover = p
                .get("images")
                .and_then(|a| a.as_array())
                .and_then(|a| a.first())
                .and_then(|i| i.get("href").and_then(|x| x.as_str()))
                .map(|u| resolve_url(base_url, u))
                .unwrap_or_default();
            let mut acq_url = String::new();
            let mut acq_type = String::new();
            if let Some(links) = p.get("links").and_then(|l| l.as_array()) {
                for l in links {
                    let href = l.get("href").and_then(|x| x.as_str()).unwrap_or("");
                    let typ = l.get("type").and_then(|x| x.as_str()).unwrap_or("");
                    let rel = l.get("rel").and_then(|x| x.as_str()).unwrap_or("");
                    if href.is_empty() {
                        continue;
                    }
                    if typ.contains("epub") || rel.contains("acquisition") {
                        acq_url = resolve_url(base_url, href);
                        acq_type = typ.to_string();
                        if typ.contains("epub") {
                            break;
                        }
                    }
                }
            }
            if !acq_url.is_empty() {
                items.push(CatalogItem {
                    title: t,
                    url: acq_url.clone(),
                    author,
                    cover,
                    summary: summary.chars().take(280).collect(),
                    acquisition_url: acq_url,
                    acquisition_type: acq_type,
                    is_nav: false,
                });
            }
        }
    }
    if items.is_empty() {
        if let Some(nav) = v.get("navigation").and_then(|n| n.as_array()) {
            for n in nav {
                let t = n.get("title").and_then(|x| x.as_str()).map(clean).unwrap_or_default();
                let href = n.get("href").and_then(|x| x.as_str()).unwrap_or("");
                if !t.is_empty() && !href.is_empty() {
                    items.push(CatalogItem {
                        title: t,
                        url: resolve_url(base_url, href),
                        author: String::new(),
                        cover: String::new(),
                        summary: String::new(),
                        acquisition_url: String::new(),
                        acquisition_type: String::new(),
                        is_nav: true,
                    });
                }
            }
        }
    }
    Ok(OpdsFeed { title, items, next_url, search_url })
}

fn parse_opds1_atom(raw: &[u8], base_url: &str) -> Result<OpdsFeed, String> {
    let mut reader = XmlReader::from_reader(raw);
    reader.config_mut().trim_text(true);
    let mut buf = Vec::new();

    let mut feed_title = String::new();
    let mut next_url = String::new();
    let mut search_url = String::new();
    let mut items = Vec::new();

    let mut in_entry = false;
    let mut in_author = false;
    let mut cur_tag = String::new();
    let mut e_title = String::new();
    let mut e_author = String::new();
    let mut e_summary = String::new();
    let mut e_cover = String::new();
    let mut e_acq_url = String::new();
    let mut e_acq_type = String::new();
    let mut e_nav_url = String::new();

    let handle_link = |attrs: quick_xml::events::attributes::Attributes<'_>| -> (String, String, String) {
        let (mut rel, mut href, mut typ) = (String::new(), String::new(), String::new());
        for a in attrs.flatten() {
            let k = String::from_utf8_lossy(a.key.as_ref()).to_lowercase();
            let v = a.unescape_value().map(|s| s.into_owned()).unwrap_or_default();
            match k.as_str() {
                "rel" => rel = v,
                "href" => href = v,
                "type" => typ = v,
                _ => {}
            }
        }
        (rel, href, typ)
    };

    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(XmlEvent::Start(ref e)) => {
                let name = local_name(e.name().as_ref());
                if name == "entry" {
                    in_entry = true;
                    e_title.clear();
                    e_author.clear();
                    e_summary.clear();
                    e_cover.clear();
                    e_acq_url.clear();
                    e_acq_type.clear();
                    e_nav_url.clear();
                } else if name == "author" && in_entry {
                    in_author = true;
                } else if name == "link" {
                    let (rel, href, typ) = handle_link(e.attributes());
                    apply_opds_link(
                        in_entry, base_url, &rel, &href, &typ,
                        &mut next_url, &mut search_url,
                        &mut e_cover, &mut e_acq_url, &mut e_acq_type, &mut e_nav_url,
                    );
                }
                cur_tag = name;
            }
            Ok(XmlEvent::Empty(ref e)) => {
                let name = local_name(e.name().as_ref());
                if name == "link" {
                    let (rel, href, typ) = handle_link(e.attributes());
                    apply_opds_link(
                        in_entry, base_url, &rel, &href, &typ,
                        &mut next_url, &mut search_url,
                        &mut e_cover, &mut e_acq_url, &mut e_acq_type, &mut e_nav_url,
                    );
                }
            }
            Ok(XmlEvent::Text(ref e)) => {
                let txt = match e.decode() {
                    Ok(cow) => quick_xml::escape::unescape(&cow).map(|c| c.into_owned()).unwrap_or_else(|_| cow.into_owned()),
                    Err(_) => String::new(),
                };
                if !in_entry {
                    if cur_tag == "title" && feed_title.is_empty() {
                        feed_title = clean(&txt);
                    }
                } else if in_author && cur_tag == "name" {
                    if !e_author.is_empty() {
                        e_author.push_str(", ");
                    }
                    e_author.push_str(&clean(&txt));
                } else {
                    match cur_tag.as_str() {
                        "title" if e_title.is_empty() => e_title = clean(&txt),
                        "summary" | "content" if e_summary.is_empty() => {
                            e_summary = clean(&strip_tags_fallback(&txt));
                        }
                        _ => {}
                    }
                }
            }
            Ok(XmlEvent::End(ref e)) => {
                let name = local_name(e.name().as_ref());
                if name == "author" {
                    in_author = false;
                } else if name == "entry" && in_entry {
                    in_entry = false;
                    if !e_title.is_empty() {
                        if !e_acq_url.is_empty() {
                            items.push(CatalogItem {
                                title: e_title.clone(),
                                url: e_acq_url.clone(),
                                author: e_author.clone(),
                                cover: e_cover.clone(),
                                summary: e_summary.chars().take(280).collect(),
                                acquisition_url: e_acq_url.clone(),
                                acquisition_type: e_acq_type.clone(),
                                is_nav: false,
                            });
                        } else if !e_nav_url.is_empty() {
                            items.push(CatalogItem {
                                title: e_title.clone(),
                                url: e_nav_url.clone(),
                                author: e_author.clone(),
                                cover: e_cover.clone(),
                                summary: e_summary.chars().take(280).collect(),
                                acquisition_url: String::new(),
                                acquisition_type: String::new(),
                                is_nav: true,
                            });
                        }
                    }
                }
                cur_tag.clear();
            }
            Ok(XmlEvent::Eof) => break,
            Err(e) => return Err(format!("Could not parse OPDS XML ({e}).")),
            _ => {}
        }
    }
    Ok(OpdsFeed {
        title: if feed_title.is_empty() { "OPDS Catalog".into() } else { feed_title },
        items,
        next_url,
        search_url,
    })
}

#[allow(clippy::too_many_arguments)]
fn apply_opds_link(
    in_entry: bool,
    base_url: &str,
    rel: &str,
    href: &str,
    typ: &str,
    next_url: &mut String,
    search_url: &mut String,
    e_cover: &mut String,
    e_acq_url: &mut String,
    e_acq_type: &mut String,
    e_nav_url: &mut String,
) {
    if href.is_empty() {
        return;
    }
    let resolved = resolve_url(base_url, href);
    if !in_entry {
        if rel == "next" && next_url.is_empty() {
            *next_url = resolved;
        } else if rel == "search" && search_url.is_empty() {
            *search_url = resolved;
        }
        return;
    }
    if rel.contains("image") && (e_cover.is_empty() || rel.ends_with("/image")) {
        *e_cover = resolved;
        return;
    }
    if rel.contains("acquisition") || typ.contains("epub") {
        let better = e_acq_url.is_empty() || (typ.contains("epub") && !e_acq_type.contains("epub"));
        if better {
            *e_acq_url = resolved;
            *e_acq_type = typ.to_string();
        }
        return;
    }
    if (rel == "subsection" || typ.contains("atom+xml") || typ.contains("opds")) && e_nav_url.is_empty() {
        *e_nav_url = resolved;
    }
}

fn local_name(raw: &[u8]) -> String {
    let s = String::from_utf8_lossy(raw);
    s.rsplit(':').next().unwrap_or(&s).to_lowercase()
}

// ---------------------------------------------------------------- Repo Manifest Parsing

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RepoEntry {
    id: String,
    kind: String, // "json" | "lnreader" | "opds"
    name: String,
    site: String,
    lang: String,
    version: String,
    icon: String,
    /// Download URL for an `lnreader` JS bundle, or inline JSON spec for `json` / `opds`.
    #[serde(default)]
    script_url: String,
    #[serde(default)]
    spec: Value,
}

fn parse_repo_manifest(raw: &[u8], repo_url: &str, requested_kind: &str) -> Result<(String, String, Vec<RepoEntry>), String> {
    let trimmed = raw.iter().copied().skip_while(|b| b.is_ascii_whitespace()).next();
    // OPDS 1.2 Atom XML
    if trimmed == Some(b'<') || requested_kind == "opds" {
        if trimmed == Some(b'<') {
            let feed = parse_opds1_atom(raw, repo_url)?;
            let id = safe_id(&feed.title);
            let entry = RepoEntry {
                id,
                kind: "opds".into(),
                name: feed.title.clone(),
                site: Url::parse(repo_url).ok().map(|u| u.origin().ascii_serialization()).unwrap_or_default(),
                lang: "en".into(),
                version: "1.0.0".into(),
                icon: String::new(),
                script_url: String::new(),
                spec: json!({ "url": repo_url, "search_url": feed.search_url }),
            };
            return Ok((feed.title, "opds".into(), vec![entry]));
        }
    }

    let val: Value = serde_json::from_slice(raw).map_err(|_| "That repository URL did not return valid JSON or OPDS XML.".to_string())?;

    // OPDS 2.0 JSON feed?
    if val.get("publications").is_some() || val.get("navigation").is_some() {
        let feed = parse_opds2_json(raw, repo_url)?;
        let id = safe_id(&feed.title);
        let entry = RepoEntry {
            id,
            kind: "opds".into(),
            name: feed.title.clone(),
            site: Url::parse(repo_url).ok().map(|u| u.origin().ascii_serialization()).unwrap_or_default(),
            lang: "en".into(),
            version: "1.0.0".into(),
            icon: String::new(),
            script_url: String::new(),
            spec: json!({ "url": repo_url, "search_url": feed.search_url }),
        };
        return Ok((feed.title, "opds".into(), vec![entry]));
    }

    // Lorelei declarative repo: { name, sources: [ DeclarativeSpec... ] }
    if let Some(arr) = val.get("sources").and_then(|s| s.as_array()) {
        let repo_name = val
            .get("name")
            .and_then(|x| x.as_str())
            .map(clean)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| host_label(repo_url));
        let mut entries = Vec::new();
        for item in arr {
            if let Ok(spec) = serde_json::from_value::<DeclarativeSpec>(item.clone()) {
                entries.push(RepoEntry {
                    id: safe_id(&spec.id),
                    kind: "json".into(),
                    name: spec.name.clone(),
                    site: spec.site.clone(),
                    lang: spec.lang.clone(),
                    version: spec.version.clone(),
                    icon: spec.icon.clone(),
                    script_url: String::new(),
                    spec: item.clone(),
                });
            }
        }
        return Ok((repo_name, "lorelei".into(), entries));
    }

    // LNReader `plugins.min.json` (array of {id, name, site, lang, version, url, iconUrl})
    // OR flat array of Lorelei DeclarativeSpecs!
    if let Some(arr) = val.as_array() {
        let mut entries = Vec::new();
        let mut is_lnreader = false;
        for item in arr {
            if let Ok(spec) = serde_json::from_value::<DeclarativeSpec>(item.clone()) {
                entries.push(RepoEntry {
                    id: safe_id(&spec.id),
                    kind: "json".into(),
                    name: spec.name.clone(),
                    site: spec.site.clone(),
                    lang: spec.lang.clone(),
                    version: spec.version.clone(),
                    icon: spec.icon.clone(),
                    script_url: String::new(),
                    spec: item.clone(),
                });
                continue;
            }
            let id = item.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
            let name = item.get("name").and_then(|x| x.as_str()).unwrap_or("").trim();
            let site = item.get("site").and_then(|x| x.as_str()).unwrap_or("").trim();
            let script = item
                .get("url")
                .or_else(|| item.get("path"))
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim();
            if id.is_empty() || name.is_empty() || script.is_empty() {
                continue;
            }
            is_lnreader = true;
            let script_url = resolve_url(repo_url, script);
            let icon = item
                .get("iconUrl")
                .or_else(|| item.get("icon"))
                .and_then(|x| x.as_str())
                .map(|u| resolve_url(repo_url, u))
                .unwrap_or_default();
            let lang = item.get("lang").and_then(|x| x.as_str()).unwrap_or("en").trim().to_string();
            let version = item.get("version").and_then(|x| x.as_str()).unwrap_or("1.0.0").trim().to_string();
            entries.push(RepoEntry {
                id: safe_id(id),
                kind: "lnreader".into(),
                name: name.to_string(),
                site: site.to_string(),
                lang,
                version,
                icon,
                script_url,
                spec: json!({
                    "id": id,
                    "name": name,
                    "site": site,
                    "lang": item.get("lang").and_then(|x| x.as_str()).unwrap_or("en"),
                    "version": item.get("version").and_then(|x| x.as_str()).unwrap_or("1.0.0"),
                }),
            });
        }
        if entries.is_empty() {
            return Err("No valid sources were found in that repository.".into());
        }
        let kind = if is_lnreader { "lnreader" } else { "lorelei" };
        return Ok((host_label(repo_url), kind.into(), entries));
    }

    Err("Unrecognised repository format. Provide an LNReader plugins.min.json, a Lorelei JSON catalog, or an OPDS feed.".into())
}

fn host_label(url: &str) -> String {
    Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_else(|| "Repository".into())
}

// ---------------------------------------------------------------- Document & Chapter helpers

fn to_segment_doc(doc: &Doc) -> segment::Doc {
    segment::Doc {
        title: doc.title.clone(),
        author: doc.author.clone(),
        kind: doc.kind.as_str().to_string(),
        source: doc.source.clone(),
        chapters: doc
            .chapters
            .iter()
            .map(|c| segment::Chapter {
                title: c.title.clone(),
                blocks: c
                    .blocks
                    .iter()
                    .map(|b| segment::Block {
                        kind: b.kind.as_str().to_string(),
                        text: b.text.clone(),
                        skip: b.skip,
                        role: b.role.map(|r| r as i64),
                        cue: b.cue.clone(),
                    })
                    .collect(),
            })
            .collect(),
    }
}

/// Append newly fetched chapters onto an existing Lorelei document body without disturbing
/// earlier paragraph/segment indices (preserving progress, bookmarks, notes and voice cast).
pub fn append_chapters_to_body(body: &mut Body, chapters: &[(String, Vec<Block>)]) -> Vec<usize> {
    let mut added_chap_indices = Vec::new();
    for (title, blocks) in chapters {
        if blocks.is_empty() {
            continue;
        }
        let start_para = body.paras.len();
        let start_seg = body.segments.len();
        // Prepend a heading paragraph for the chapter.
        let mut all_blocks = Vec::with_capacity(blocks.len() + 1);
        all_blocks.push(Block::h(title.clone()));
        all_blocks.extend(blocks.iter().cloned());

        for b in &all_blocks {
            let para_idx = body.paras.len();
            body.paras.push(Para {
                kind: b.kind.as_str().to_string(),
                text: b.text.clone(),
                skip: b.skip,
                role: b.role.map(|r| r as i64),
            });
            if b.skip {
                continue;
            }
            for (o, e) in segment::split_paragraph(&b.text, crate::commands::SEGMENT_CHARS) {
                let text = segment::char_slice(&b.text, o, e);
                if text.trim().is_empty() {
                    continue;
                }
                let seg_idx = body.segments.len();
                body.segments.push(Segment {
                    i: seg_idx,
                    para: para_idx,
                    o,
                    n: e - o,
                    text,
                    kind: b.kind.as_str().to_string(),
                    role: b.role.map(|r| r as i64),
                    cue: b.cue.clone(),
                });
            }
        }
        let chap_idx = body.chapters.len();
        body.chapters.push(ChapterSpan { title: title.clone(), para: start_para, seg: start_seg });
        added_chap_indices.push(chap_idx);
    }
    let chars: usize = body.segments.iter().map(|s| s.text.chars().count()).sum();
    body.chars = chars;
    body.minutes = ((chars as f64 / 15.0 / 60.0) * 10.0).round() / 10.0;
    added_chap_indices
}

fn enqueue_doc_in_up_next(kit: &Kit, doc_id: &str) {
    let mut items: Vec<Value> = match kit.kv_get("queue", "items") {
        Some(Value::Array(a)) => a,
        _ => Vec::new(),
    };
    let already = items.iter().any(|it| it.get("doc").and_then(|v| v.as_str()) == Some(doc_id));
    if !already {
        items.push(json!({ "doc": doc_id, "added": crate::store::now() }));
        let _ = kit.kv_set("queue", "items", &Value::Array(items));
    }
}

fn get_translate_lang(kit: &Kit, doc_id: &str) -> String {
    kit.kv_get("extensions", &format!("tr:{doc_id}"))
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn set_translate_lang(kit: &Kit, doc_id: &str, code: &str) {
    let _ = kit.kv_set("extensions", &format!("tr:{doc_id}"), &json!(code));
}

fn parse_translate_lang(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("off") || trimmed.eq_ignore_ascii_case("none") {
        return Ok(String::new());
    }
    let (code, _) = crate::plugins::translate::resolve_lang_code(trimmed)?;
    Ok(code)
}

fn get_new_chapters(kit: &Kit, doc_id: &str) -> usize {
    kit.kv_get("extensions", &format!("new:{doc_id}"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize
}

fn set_new_chapters(kit: &Kit, doc_id: &str, count: usize) {
    let _ = kit.kv_set("extensions", &format!("new:{doc_id}"), &json!(count));
}

/// Optional on-the-fly chapter translation (Private WTR-Lab mode).
/// Early-returns untouched when disabled or when no AI model is configured, and falls back
/// gracefully to the original chapter on any translation error so playback never stalls.
async fn maybe_translate_chapter(
    kit: &Kit,
    title: String,
    mut blocks: Vec<Block>,
    target_lang: &str,
) -> (String, Vec<Block>) {
    let code = target_lang.trim();
    if code.is_empty() || !kit.has_llm() {
        return (title, blocks);
    }
    let Ok((_, lang_name)) = crate::plugins::translate::resolve_lang_code(code) else {
        return (title, blocks);
    };
    let mut title = title;
    let mut items: Vec<String> = Vec::new();
    let has_title = !title.trim().is_empty();
    if has_title {
        items.push(title.clone());
    }
    let mut block_indices: Vec<usize> = Vec::new();
    for (idx, b) in blocks.iter().enumerate() {
        if !b.skip && !b.text.trim().is_empty() {
            items.push(b.text.clone());
            block_indices.push(idx);
        }
    }
    if items.is_empty() {
        return (title, blocks);
    }
    let expected = items.len();
    match crate::plugins::translate::translate_strings(kit, items, &lang_name).await {
        Ok(translated) if translated.len() == expected => {
            let mut it = translated.into_iter();
            if has_title {
                if let Some(t) = it.next() {
                    title = t;
                }
            }
            for idx in block_indices {
                if let Some(t) = it.next() {
                    blocks[idx].text = t;
                }
            }
            (title, blocks)
        }
        _ => (title, blocks),
    }
}

#[allow(clippy::too_many_arguments)]
fn initial_doc_extra(
    source_id: &str,
    novel_url: &str,
    loaded: usize,
    total: usize,
    strip_tl: bool,
    strip_stats: bool,
    auto_queue: bool,
    translate_lang: &str,
) -> Value {
    let mut m = Map::new();
    m.insert(
        "extensions".into(),
        json!({
            "source_id": source_id,
            "novel_url": novel_url,
            "loaded": loaded,
            "total": total,
            "tts_strip_tl": strip_tl,
            "tts_strip_stats": strip_stats,
            "auto_queue": auto_queue,
            "translate_lang": translate_lang,
            "new_chapters": 0,
        }),
    );
    if !translate_lang.is_empty() {
        m.insert("lang".into(), json!(translate_lang));
    }
    Value::Object(m)
}

#[allow(clippy::too_many_arguments)]
fn sync_doc_extra(
    kit: &Kit,
    doc_id: &str,
    source_id: &str,
    novel_url: &str,
    loaded: usize,
    total: usize,
    strip_tl: bool,
    strip_stats: bool,
    auto_queue: bool,
) {
    let translate_lang = get_translate_lang(kit, doc_id);
    let new_chapters = get_new_chapters(kit, doc_id);
    let mut m = Map::new();
    m.insert(
        "extensions".into(),
        json!({
            "source_id": source_id,
            "novel_url": novel_url,
            "loaded": loaded,
            "total": total,
            "tts_strip_tl": strip_tl,
            "tts_strip_stats": strip_stats,
            "auto_queue": auto_queue,
            "translate_lang": translate_lang,
            "new_chapters": new_chapters,
        }),
    );
    if !translate_lang.is_empty() {
        m.insert("lang".into(), json!(translate_lang));
    }
    let _ = kit.set_doc_extra(doc_id, m);
}

// ---------------------------------------------------------------- Router

fn handle<'a>(kit: &'a Kit, req: Request<'a>) -> BoxFuture<'a, Reply> {
    Box::pin(async move {
        match (req.method, req.parts.as_slice()) {
            // Repositories
            ("GET", ["repos"]) => list_repos(kit),
            ("POST", ["repos"]) => add_repo(kit, &req).await,
            ("POST", ["repos", id, "refresh"]) => refresh_repo(kit, id).await,
            ("DELETE", ["repos", id]) => delete_repo(kit, id),
            ("GET", ["repos", id, "catalog"]) => repo_catalog(kit, id, &req),

            // Installed sources
            ("GET", ["sources"]) => Reply::ok(json!({
                "sources": all_sources(kit).into_iter().map(|s| s.to_json()).collect::<Vec<_>>()
            })),
            ("POST", ["sources", "install"]) => install_source(kit, &req).await,
            ("POST", ["sources", "install-batch"]) => install_sources_batch(kit, &req).await,
            ("PATCH", ["sources", id]) => patch_source(kit, id, &req),
            ("DELETE", ["sources", id]) => delete_source(kit, id),
            ("GET", ["sources", id, "script"]) => source_script(kit, id),

            // Browse / search / novel / resolve / proxy / cover
            ("GET", ["browse", source_id]) => browse_source(kit, source_id, &req).await,
            ("GET", ["search"]) => global_search(kit, &req).await,
            ("GET", ["novel", source_id]) => novel_detail(kit, source_id, &req).await,
            ("POST", ["resolve-url"]) => resolve_url_handler(kit, &req),
            ("POST", ["proxy"]) => proxy_request(kit, &req).await,
            ("GET", ["cover"]) => cached_cover(kit, &req).await,

            // Webnovels (library, lazy load-more, sync, seen, prevoice, migrate, settings)
            ("GET", ["novels"]) => list_novels(kit),
            ("POST", ["novels", "add"]) => add_novel(kit, &req).await,
            ("GET", ["novels", doc_id]) => get_novel(kit, doc_id),
            ("PATCH", ["novels", doc_id]) => patch_novel(kit, doc_id, &req),
            ("POST", ["novels", doc_id, "load-more"]) => load_more_chapters(kit, doc_id, &req).await,
            ("POST", ["novels", doc_id, "sync"]) => sync_novel(kit, doc_id, &req).await,
            ("POST", ["novels", doc_id, "seen"]) => mark_novel_seen(kit, doc_id),
            ("POST", ["novels", doc_id, "prevoice"]) => prevoice_novel(kit, doc_id, &req),
            ("POST", ["novels", doc_id, "migrate"]) => migrate_novel(kit, doc_id, &req).await,

            // Cookies
            ("GET", ["cookies"]) => list_cookies(kit),
            ("PUT", ["cookies"]) => put_cookie(kit, &req),
            ("DELETE", ["cookies"]) => delete_cookie(kit, &req),

            _ => Reply::not_found(),
        }
    })
}

// ---------------------------------------------------------------- Handlers: Repos

fn list_repos(kit: &Kit) -> Reply {
    let rows = match kit.with_db(|c| {
        let mut st = c.prepare(
            "select id, url, name, kind, enabled, fetched, added, manifest from extensions_repos order by added desc",
        )?;
        let it = st.query_map([], |r| {
            let manifest_raw: String = r.get(7)?;
            let count = serde_json::from_str::<Vec<Value>>(&manifest_raw).map(|v| v.len()).unwrap_or(0);
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "url": r.get::<_, String>(1)?,
                "name": r.get::<_, String>(2)?,
                "kind": r.get::<_, String>(3)?,
                "enabled": r.get::<_, i64>(4)? != 0,
                "fetched": r.get::<_, f64>(5)?,
                "added": r.get::<_, f64>(6)?,
                "count": count,
            }))
        })?;
        let mut v = Vec::new();
        for x in it {
            v.push(x?);
        }
        Ok(v)
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    Reply::ok(json!({ "repos": rows }))
}

async fn add_repo(kit: &Kit, req: &Request<'_>) -> Reply {
    let url = req.str("url").trim().to_string();
    if url.is_empty() {
        return Reply::err(400, "Enter a repository or OPDS URL.");
    }
    let req_kind = req.str("kind").trim().to_lowercase();
    let custom_name = req.str("name").trim().to_string();

    let res = match fetch_with_cookies(kit, &url, "GET", &[], None, net::MAX_WEB_BYTES).await {
        Ok(r) => r,
        Err(e) => return Reply::err(502, e),
    };
    if res.status >= 400 {
        return Reply::err(502, format!("That repository answered HTTP {}.", res.status));
    }
    let (detected_name, kind, entries) = match parse_repo_manifest(&res.body, &res.url, &req_kind) {
        Ok(v) => v,
        Err(e) => return Reply::err(422, e),
    };
    let name = if custom_name.is_empty() { detected_name } else { custom_name };
    let id = format!("repo-{}", short_hash(&url));
    let manifest = serde_json::to_string(&entries).unwrap_or_else(|_| "[]".into());
    let ts = crate::store::now();

    if let Err(e) = kit.with_db(|c| {
        c.execute(
            "insert or replace into extensions_repos (id, url, name, kind, enabled, fetched, added, manifest) \
             values (?1, ?2, ?3, ?4, 1, ?5, coalesce((select added from extensions_repos where id = ?1), ?5), ?6)",
            rusqlite::params![id, url, name, kind, ts, manifest],
        )
        .map(|_| ())
    }) {
        return Reply::err(500, e);
    }

    // Convenience: adding an OPDS feed URL also installs it immediately so it appears under Browse.
    if kind == "opds" {
        if let Some(first) = entries.first() {
            let sid = format!("{id}:{}", first.id);
            let _ = kit.with_db(|c| {
                c.execute(
                    "insert or replace into extensions_sources \
                     (id, repo_id, kind, name, site, lang, version, icon, enabled, spec, installed) \
                     values (?1, ?2, 'opds', ?3, ?4, ?5, ?6, ?7, 1, ?8, ?9)",
                    rusqlite::params![
                        sid, id, first.name, first.site, first.lang, first.version, first.icon,
                        first.spec.to_string(), ts
                    ],
                )
                .map(|_| ())
            });
        }
    }

    Reply::ok(json!({
        "repo": { "id": id, "url": url, "name": name, "kind": kind, "count": entries.len(), "fetched": ts }
    }))
}

async fn refresh_repo(kit: &Kit, id: &str) -> Reply {
    let row: Option<(String, String, String)> = match kit.with_db(|c| {
        c.query_row("select url, name, kind from extensions_repos where id = ?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })
        .optional()
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    let Some((url, old_name, old_kind)) = row else {
        return Reply::err(404, "No such repository.");
    };
    let res = match fetch_with_cookies(kit, &url, "GET", &[], None, net::MAX_WEB_BYTES).await {
        Ok(r) => r,
        Err(e) => return Reply::err(502, e),
    };
    if res.status >= 400 {
        return Reply::err(502, format!("That repository answered HTTP {}.", res.status));
    }
    let (name, kind, entries) = match parse_repo_manifest(&res.body, &res.url, &old_kind) {
        Ok(v) => v,
        Err(e) => return Reply::err(422, e),
    };
    let final_name = if old_name.is_empty() { name } else { old_name };
    let manifest = serde_json::to_string(&entries).unwrap_or_else(|_| "[]".into());
    let ts = crate::store::now();
    if let Err(e) = kit.with_db(|c| {
        c.execute(
            "update extensions_repos set name = ?1, kind = ?2, fetched = ?3, manifest = ?4 where id = ?5",
            rusqlite::params![final_name, kind, ts, manifest, id],
        )
        .map(|_| ())
    }) {
        return Reply::err(500, e);
    }
    Reply::ok(json!({ "id": id, "count": entries.len(), "fetched": ts }))
}

fn delete_repo(kit: &Kit, id: &str) -> Reply {
    if let Err(e) = kit.with_db(|c| c.execute("delete from extensions_repos where id = ?1", [id]).map(|_| ())) {
        return Reply::err(500, e);
    }
    Reply::ok(json!({ "ok": true }))
}

fn norm_lang_key(lang: &str) -> String {
    let l = lang.trim().to_lowercase();
    match l.as_str() {
        "" | "en" | "english" | "en-us" | "en-gb" => "en".into(),
        "ja" | "jp" | "japanese" => "ja".into(),
        "zh" | "cn" | "chinese" | "zh-cn" | "zh-tw" => "zh".into(),
        "ko" | "kr" | "korean" => "ko".into(),
        "es" | "spanish" => "es".into(),
        "fr" | "french" => "fr".into(),
        "pt" | "portuguese" | "pt-br" => "pt".into(),
        "ru" | "russian" => "ru".into(),
        "id" | "indonesian" => "id".into(),
        "ar" | "arabic" => "ar".into(),
        "vi" | "vietnamese" => "vi".into(),
        "de" | "german" => "de".into(),
        "tr" | "turkish" => "tr".into(),
        other => other.to_string(),
    }
}

fn repo_catalog(kit: &Kit, id: &str, req: &Request<'_>) -> Reply {
    let manifest_raw: Option<String> = match kit.with_db(|c| {
        c.query_row("select manifest from extensions_repos where id = ?1", [id], |r| r.get(0)).optional()
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    let Some(raw) = manifest_raw else {
        return Reply::err(404, "No such repository.");
    };
    let entries: Vec<RepoEntry> = serde_json::from_str(&raw).unwrap_or_default();
    let installed: HashMap<String, String> = all_sources(kit)
        .into_iter()
        .map(|s| (s.id, s.version))
        .collect();
    let q = req.q("q").trim().to_lowercase();
    let lang = req.q("lang").trim().to_lowercase();
    let lang_key = if lang.is_empty() || lang == "all" { String::new() } else { norm_lang_key(&lang) };

    let mut lang_counts: HashMap<String, usize> = HashMap::new();
    for e in &entries {
        *lang_counts.entry(norm_lang_key(&e.lang)).or_insert(0) += 1;
    }
    let mut langs: Vec<(String, usize)> = lang_counts.into_iter().collect();
    langs.sort_by(|a, b| {
        (a.0 != "en").cmp(&(b.0 != "en")).then_with(|| b.1.cmp(&a.1)).then_with(|| a.0.cmp(&b.0))
    });

    let mut out = Vec::new();
    for e in entries {
        if !q.is_empty()
            && !e.name.to_lowercase().contains(&q)
            && !e.site.to_lowercase().contains(&q)
            && !e.id.to_lowercase().contains(&q)
        {
            continue;
        }
        let ek = norm_lang_key(&e.lang);
        if !lang_key.is_empty() && ek != lang_key && !e.lang.to_lowercase().starts_with(&lang) {
            continue;
        }
        let full_id = format!("{id}:{}", e.id);
        let inst_ver = installed.get(&full_id);
        out.push(json!({
            "id": e.id,
            "full_id": full_id,
            "repo_id": id,
            "kind": e.kind,
            "name": e.name,
            "site": e.site,
            "lang": e.lang,
            "lang_key": ek,
            "version": e.version,
            "icon": e.icon,
            "installed": inst_ver.is_some(),
            "update_available": inst_ver.map(|v| v != &e.version).unwrap_or(false),
        }));
    }
    let langs_json: Vec<Value> = langs.into_iter().map(|(code, count)| json!({ "code": code, "count": count })).collect();
    Reply::ok(json!({ "items": out, "langs": langs_json }))
}

// ---------------------------------------------------------------- Handlers: Sources

async fn install_source(kit: &Kit, req: &Request<'_>) -> Reply {
    let ts = crate::store::now();

    // Case A: Direct declarative JSON spec paste
    if let Some(spec_val) = req.body.get("spec").filter(|v| v.is_object()) {
        let spec: DeclarativeSpec = match serde_json::from_value(spec_val.clone()) {
            Ok(s) => s,
            Err(e) => return Reply::err(400, format!("Invalid source JSON: {e}")),
        };
        if let Err(e) = net::check_url(&spec.site) {
            return Reply::err(400, e);
        }
        if let Err(e) = parse_sel(&spec.novel.chapter_item).and_then(|_| parse_sel(&spec.chapter.content)) {
            return Reply::err(400, e);
        }
        let sid = format!("custom:{}", safe_id(&spec.id));
        let spec_str = serde_json::to_string(&spec).unwrap_or_default();
        if let Err(e) = kit.with_db(|c| {
            c.execute(
                "insert or replace into extensions_sources \
                 (id, repo_id, kind, name, site, lang, version, icon, enabled, spec, installed) \
                 values (?1, 'custom', 'json', ?2, ?3, ?4, ?5, ?6, 1, ?7, ?8)",
                rusqlite::params![sid, spec.name, spec.site, spec.lang, spec.version, spec.icon, spec_str, ts],
            )
            .map(|_| ())
        }) {
            return Reply::err(500, e);
        }
        return Reply::ok(json!({ "source": find_source(kit, &sid).map(|s| s.to_json()) }));
    }

    // Case B: Direct OPDS catalog URL
    let opds_url = req.str("opds_url").trim().to_string();
    if !opds_url.is_empty() {
        let res = match fetch_with_cookies(kit, &opds_url, "GET", &[], None, net::MAX_WEB_BYTES).await {
            Ok(r) => r,
            Err(e) => return Reply::err(502, e),
        };
        if res.status >= 400 {
            return Reply::err(502, format!("That OPDS server answered HTTP {}.", res.status));
        }
        let feed = match parse_opds(&res.body, &res.url) {
            Ok(f) => f,
            Err(e) => return Reply::err(422, e),
        };
        let custom_name = req.str("name").trim().to_string();
        let name = if custom_name.is_empty() { feed.title } else { custom_name };
        let sid = format!("opds:{}", short_hash(&opds_url));
        let site = Url::parse(&opds_url).ok().map(|u| u.origin().ascii_serialization()).unwrap_or_default();
        let spec_str = json!({ "url": opds_url, "search_url": feed.search_url }).to_string();
        if let Err(e) = kit.with_db(|c| {
            c.execute(
                "insert or replace into extensions_sources \
                 (id, repo_id, kind, name, site, lang, version, icon, enabled, spec, installed) \
                 values (?1, 'opds', 'opds', ?2, ?3, 'en', '1.0.0', '', 1, ?4, ?5)",
                rusqlite::params![sid, name, site, spec_str, ts],
            )
            .map(|_| ())
        }) {
            return Reply::err(500, e);
        }
        return Reply::ok(json!({ "source": find_source(kit, &sid).map(|s| s.to_json()) }));
    }

    // Case C: Install from an added repository
    let repo_id = req.str("repo_id").trim().to_string();
    let source_id = req.str("source_id").trim().to_string();
    if repo_id.is_empty() || source_id.is_empty() {
        return Reply::err(400, "Provide repo_id + source_id, a JSON spec, or an opds_url.");
    }
    let manifest_raw: Option<String> = match kit.with_db(|c| {
        c.query_row("select manifest from extensions_repos where id = ?1", [&repo_id], |r| r.get(0)).optional()
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    let Some(raw) = manifest_raw else {
        return Reply::err(404, "No such repository.");
    };
    let entries: Vec<RepoEntry> = serde_json::from_str(&raw).unwrap_or_default();
    let Some(entry) = entries.into_iter().find(|e| e.id == source_id) else {
        return Reply::err(404, "That source was not found in the repository.");
    };
    match install_repo_entry(kit, &repo_id, &entry).await {
        Ok(source) => Reply::ok(json!({ "source": source })),
        Err((code, msg)) => Reply::err(code, msg),
    }
}

async fn install_repo_entry(kit: &Kit, repo_id: &str, entry: &RepoEntry) -> Result<Value, (u16, String)> {
    let ts = crate::store::now();
    let full_id = format!("{repo_id}:{}", entry.id);
    let spec_str = if entry.kind == "lnreader" {
        if entry.script_url.is_empty() {
            return Err((422, "That plugin entry has no script URL.".into()));
        }
        let res = fetch_with_cookies(kit, &entry.script_url, "GET", &[], None, MAX_PLUGIN_JS_BYTES)
            .await
            .map_err(|e| (502, e))?;
        if res.status >= 400 {
            return Err((502, format!("Could not download plugin script (HTTP {}).", res.status)));
        }
        let js_dir = kit.feature_dir("extensions").join("js");
        let _ = std::fs::create_dir_all(&js_dir);
        let file_name = format!("{}.js", safe_id(&full_id));
        let path = js_dir.join(&file_name);
        let tmp = js_dir.join(format!("{file_name}.{}.part", std::process::id()));
        if let Err(e) = std::fs::write(&tmp, &res.body).and_then(|_| std::fs::rename(&tmp, &path)) {
            let _ = std::fs::remove_file(&tmp);
            return Err((500, format!("Could not store plugin script ({e}).")));
        }
        json!({
            "script_file": file_name,
            "script_url": entry.script_url,
            "site": entry.site,
            "id": entry.id,
        })
        .to_string()
    } else {
        entry.spec.to_string()
    };

    kit.with_db(|c| {
        c.execute(
            "insert or replace into extensions_sources \
             (id, repo_id, kind, name, site, lang, version, icon, enabled, spec, installed) \
             values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10)",
            rusqlite::params![
                full_id, repo_id, entry.kind, entry.name, entry.site, entry.lang, entry.version,
                entry.icon, spec_str, ts
            ],
        )
        .map(|_| ())
    })
    .map_err(|e| (500, e))?;

    Ok(find_source(kit, &full_id).map(|s| s.to_json()).unwrap_or(Value::Null))
}

async fn install_sources_batch(kit: &Kit, req: &Request<'_>) -> Reply {
    let repo_id = req.str("repo_id").trim().to_string();
    let ids: Vec<String> = req
        .body
        .get("source_ids")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(15)
                .collect()
        })
        .unwrap_or_default();
    if repo_id.is_empty() || ids.is_empty() {
        return Reply::err(400, "Provide repo_id and a non-empty source_ids list.");
    }
    let manifest_raw: Option<String> = match kit.with_db(|c| {
        c.query_row("select manifest from extensions_repos where id = ?1", [&repo_id], |r| r.get(0)).optional()
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    let Some(raw) = manifest_raw else {
        return Reply::err(404, "No such repository.");
    };
    let entries: HashMap<String, RepoEntry> = serde_json::from_str::<Vec<RepoEntry>>(&raw)
        .unwrap_or_default()
        .into_iter()
        .map(|e| (e.id.clone(), e))
        .collect();

    let mut installed = Vec::new();
    let mut failed = Vec::new();
    for chunk in ids.chunks(4) {
        let mut futs = Vec::new();
        for sid in chunk {
            let sid_c = sid.clone();
            let repo_c = repo_id.clone();
            let entry_opt = entries.get(sid).cloned();
            let kit_c = kit.clone();
            futs.push(async move {
                let Some(entry) = entry_opt else {
                    return (sid_c, Err((404, "Not found in repository.".to_string())));
                };
                let r = install_repo_entry(&kit_c, &repo_c, &entry).await;
                (sid_c, r)
            });
        }
        for (sid, res) in futures::future::join_all(futs).await {
            match res {
                Ok(src) => installed.push(src),
                Err((_, msg)) => failed.push(json!({ "id": sid, "error": msg })),
            }
        }
    }
    Reply::ok(json!({ "installed": installed, "failed": failed }))
}

fn patch_source(kit: &Kit, id: &str, req: &Request<'_>) -> Reply {
    let Some(src) = find_source(kit, id) else {
        return Reply::err(404, "No such source.");
    };
    let enabled = req.body.get("enabled").and_then(|v| v.as_bool()).unwrap_or(src.enabled);
    if src.builtin {
        let mut disabled: HashSet<String> = match kit.kv_get("extensions", "disabled_builtins") {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
            _ => HashSet::new(),
        };
        if enabled {
            disabled.remove(id);
        } else {
            disabled.insert(id.to_string());
        }
        let arr: Vec<Value> = disabled.into_iter().map(Value::String).collect();
        let _ = kit.kv_set("extensions", "disabled_builtins", &Value::Array(arr));
    } else if let Err(e) = kit.with_db(|c| {
        c.execute("update extensions_sources set enabled = ?1 where id = ?2", rusqlite::params![if enabled { 1 } else { 0 }, id])
            .map(|_| ())
    }) {
        return Reply::err(500, e);
    }
    Reply::ok(json!({ "source": find_source(kit, id).map(|s| s.to_json()) }))
}

fn delete_source(kit: &Kit, id: &str) -> Reply {
    let Some(src) = find_source(kit, id) else {
        return Reply::err(404, "No such source.");
    };
    if src.builtin {
        return Reply::err(400, "Built-in sources cannot be removed; disable them instead.");
    }
    if src.kind == "lnreader" {
        if let Ok(v) = serde_json::from_str::<Value>(&src.spec) {
            if let Some(f) = v.get("script_file").and_then(|x| x.as_str()) {
                if !f.contains('/') && !f.contains('\\') && !f.contains("..") {
                    let _ = std::fs::remove_file(kit.feature_dir("extensions").join("js").join(f));
                }
            }
        }
    }
    if let Err(e) = kit.with_db(|c| c.execute("delete from extensions_sources where id = ?1", [id]).map(|_| ())) {
        return Reply::err(500, e);
    }
    Reply::ok(json!({ "ok": true }))
}

fn source_script(kit: &Kit, id: &str) -> Reply {
    let Some(src) = find_source(kit, id) else {
        return Reply::err(404, "No such source.");
    };
    if src.kind != "lnreader" {
        return Reply::err(400, "That source does not run a JS plugin script.");
    }
    let v: Value = serde_json::from_str(&src.spec).unwrap_or_default();
    let Some(file) = v.get("script_file").and_then(|x| x.as_str()) else {
        return Reply::err(404, "Plugin script file is missing.");
    };
    if file.contains('/') || file.contains('\\') || file.contains("..") {
        return Reply::err(400, "Invalid script path.");
    }
    let path = kit.feature_dir("extensions").join("js").join(file);
    let Ok(code) = std::fs::read_to_string(&path) else {
        return Reply::err(404, "Plugin script is missing on disk; reinstall it.");
    };
    Reply::ok(json!({
        "source_id": src.id,
        "name": src.name,
        "site": src.site,
        "version": src.version,
        "code": code,
    }))
}

// ---------------------------------------------------------------- Handlers: Browse / Search / Novel / Proxy / Cover

async fn browse_source(kit: &Kit, source_id: &str, req: &Request<'_>) -> Reply {
    let Some(src) = find_source(kit, source_id) else {
        return Reply::err(404, "No such source.");
    };
    let mode = req.q("mode").trim().to_lowercase();
    let q = req.q("q").trim().to_string();
    let page = req.q("page").parse::<u32>().unwrap_or(1).max(1);
    let nav_url = req.q("url").trim().to_string();

    match src.kind.as_str() {
        "opds" => {
            let cfg: Value = serde_json::from_str(&src.spec).unwrap_or_default();
            let base = cfg.get("url").and_then(|x| x.as_str()).unwrap_or("");
            let search_tpl = cfg.get("search_url").and_then(|x| x.as_str()).unwrap_or("");
            let target = if !nav_url.is_empty() {
                if !host_allowed_for_site(&nav_url, base) {
                    return Reply::err(403, "That OPDS link points outside this catalog's host.");
                }
                nav_url
            } else if !q.is_empty() && !search_tpl.is_empty() {
                search_tpl
                    .replace("{query}", &encode_query_param(&q))
                    .replace("{searchTerms}", &encode_query_param(&q))
            } else {
                base.to_string()
            };
            let res = match fetch_with_cookies(kit, &target, "GET", &[], None, net::MAX_WEB_BYTES).await {
                Ok(r) => r,
                Err(e) => return Reply::err(502, e),
            };
            if res.status >= 400 {
                return Reply::err(502, format!("OPDS server answered HTTP {}.", res.status));
            }
            let feed = match parse_opds(&res.body, &res.url) {
                Ok(f) => f,
                Err(e) => return Reply::err(422, e),
            };
            // Client-side filter fallback if OPDS feed had no OpenSearch template.
            let items: Vec<CatalogItem> = if !q.is_empty() && search_tpl.is_empty() {
                let ql = q.to_lowercase();
                feed.items
                    .into_iter()
                    .filter(|it| it.title.to_lowercase().contains(&ql) || it.author.to_lowercase().contains(&ql))
                    .collect()
            } else {
                feed.items
            };
            Reply::ok(json!({
                "source": src.to_json(),
                "title": feed.title,
                "items": items,
                "next_url": feed.next_url,
                "has_next": !feed.next_url.is_empty(),
            }))
        }
        "json" => {
            let spec: DeclarativeSpec = match serde_json::from_str(&src.spec) {
                Ok(s) => s,
                Err(e) => return Reply::err(500, format!("Corrupt source spec: {e}")),
            };
            let rule = if mode == "search" || !q.is_empty() {
                spec.search.as_ref().or(spec.popular.as_ref())
            } else {
                spec.popular.as_ref().or(spec.search.as_ref())
            };
            let Some(rule) = rule else {
                return Reply::err(422, "This source does not define a browse or search rule.");
            };
            let target = rule
                .url
                .replace("{page}", &page.to_string())
                .replace("{query}", &encode_query_param(&q));
            let hdrs: Vec<(String, String)> = spec.headers.into_iter().collect();
            let res = match fetch_with_cookies(kit, &target, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
                Ok(r) => r,
                Err(e) => return Reply::err(502, e),
            };
            if is_bot_wall(&res) {
                return Reply::err(
                    403,
                    format!(
                        "{} showed a bot/login check (HTTP {}). Open the site or add session cookies in Extensions → Cookies.",
                        src.name, res.status
                    ),
                );
            }
            if res.status >= 400 {
                return Reply::err(502, format!("{} answered HTTP {}.", src.name, res.status));
            }
            match parse_json_list_html(&res.text(), &res.url, rule) {
                Ok((items, has_next)) => Reply::ok(json!({
                    "source": src.to_json(),
                    "items": items,
                    "has_next": has_next,
                    "page": page,
                })),
                Err(e) => Reply::err(422, e),
            }
        }
        "lnreader" => Reply::ok(json!({
            "source": src.to_json(),
            "runtime": "worker",
            "items": [],
        })),
        _ => Reply::err(400, "Unknown source kind."),
    }
}

async fn global_search(kit: &Kit, req: &Request<'_>) -> Reply {
    let q = req.q("q").trim().to_string();
    if q.is_empty() {
        return Reply::err(400, "Enter a search term.");
    }
    let sources: Vec<SourceRecord> = all_sources(kit)
        .into_iter()
        .filter(|s| s.enabled && (s.kind == "json" || s.kind == "opds"))
        .collect();

    let mut futs = Vec::new();
    for src in sources {
        let kit_c = kit.clone();
        let q_c = q.clone();
        futs.push(async move {
            let mut qmap = HashMap::new();
            qmap.insert("mode".into(), "search".into());
            qmap.insert("q".into(), q_c);
            qmap.insert("page".into(), "1".into());
            let sub_req = Request { method: "GET", parts: vec![], query: &qmap, body: &Value::Null, files: Vec::new() };
            let reply = browse_source(&kit_c, &src.id, &sub_req).await;
            if reply.status == 200 {
                let items = reply.json.get("items").cloned().unwrap_or_else(|| json!([]));
                json!({ "source": src.to_json(), "items": items, "error": Value::Null })
            } else {
                let err = reply.json.get("detail").and_then(|v| v.as_str()).unwrap_or("Search failed.");
                json!({ "source": src.to_json(), "items": [], "error": err })
            }
        });
    }
    let groups = futures::future::join_all(futs).await;
    Reply::ok(json!({ "query": q, "groups": groups }))
}

async fn novel_detail(kit: &Kit, source_id: &str, req: &Request<'_>) -> Reply {
    let Some(src) = find_source(kit, source_id) else {
        return Reply::err(404, "No such source.");
    };
    let url = req.q("url").trim().to_string();
    if url.is_empty() {
        return Reply::err(400, "Provide a novel URL.");
    }
    if src.kind != "json" {
        return Reply::err(400, "Only declarative JSON sources parse novels on the Rust side.");
    }
    let spec: DeclarativeSpec = match serde_json::from_str(&src.spec) {
        Ok(s) => s,
        Err(e) => return Reply::err(500, format!("Corrupt source spec: {e}")),
    };
    if !host_allowed_for_site(&url, &spec.site) {
        return Reply::err(403, "That novel URL does not belong to this source's domain.");
    }
    let hdrs: Vec<(String, String)> = spec.headers.into_iter().collect();
    let res = match fetch_with_cookies(kit, &url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
        Ok(r) => r,
        Err(e) => return Reply::err(502, e),
    };
    if is_bot_wall(&res) {
        return Reply::err(
            403,
            format!("{} showed a bot/login check (HTTP {}). Add session cookies in Extensions → Cookies.", src.name, res.status),
        );
    }
    if res.status >= 400 {
        return Reply::err(502, format!("{} answered HTTP {}.", src.name, res.status));
    }
    match parse_json_novel_html(&res.text(), &res.url, &spec.novel) {
        Ok(detail) => Reply::ok(json!({ "source": src.to_json(), "novel": detail })),
        Err(e) => Reply::err(422, e),
    }
}

fn norm_novel_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Ok(mut u) = Url::parse(trimmed) {
        u.set_fragment(None);
        let s = u.to_string();
        return s.trim_end_matches('/').to_lowercase();
    }
    trimmed.trim_end_matches('/').to_lowercase()
}

fn find_existing_novel(kit: &Kit, novel_url: &str) -> Option<(String, Value)> {
    let want = norm_novel_url(novel_url);
    if want.is_empty() {
        return None;
    }
    let hit: Option<String> = kit
        .with_db(|c| {
            let mut st = c.prepare(
                "select n.doc_id, n.novel_url from extensions_novels n join docs d on d.id = n.doc_id",
            )?;
            let rows = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows.flatten() {
                if norm_novel_url(&row.1) == want {
                    return Ok(Some(row.0));
                }
            }
            Ok(None)
        })
        .ok()
        .flatten();
    let doc_id = hit?;
    let (meta, _) = kit.doc(&doc_id)?;
    let row = serde_json::to_value(meta).ok()?;
    Some((doc_id, row))
}

fn next_stream_index(toc: &[TocChapter]) -> usize {
    toc.iter()
        .filter(|c| c.loaded)
        .max_by_key(|c| (c.doc_chap.unwrap_or(0), c.index))
        .map(|c| c.index + 1)
        .unwrap_or(0)
}

fn detect_image_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        Some("png")
    } else if bytes.starts_with(b"RIFF") && bytes.len() > 12 && &bytes[8..12] == b"WEBP" {
        Some("webp")
    } else if bytes.starts_with(&[0xFF, 0xD8]) {
        Some("jpg")
    } else {
        None
    }
}

async fn fetch_cover_bytes(kit: &Kit, cover_url: &str, referer: &str) -> Option<(Vec<u8>, String)> {
    let url = cover_url.trim();
    if url.is_empty() || net::check_url(url).is_err() {
        return None;
    }
    let hash = short_hash(url);
    let dir = kit.feature_dir("extensions");
    for ext in ["jpg", "png", "webp"] {
        let p = dir.join(format!("cov-{hash}.{ext}"));
        if p.is_file() {
            if let Ok(bytes) = std::fs::read(&p) {
                if !bytes.is_empty() {
                    return Some((bytes, ext.to_string()));
                }
            }
        }
    }
    let mut hdrs = Vec::new();
    if !referer.is_empty() {
        hdrs.push(("Referer".into(), referer.to_string()));
    }
    let res = tokio::time::timeout(
        Duration::from_secs(4),
        fetch_with_cookies(kit, url, "GET", &hdrs, None, MAX_COVER_BYTES),
    )
    .await
    .ok()?
    .ok()?;
    if res.status >= 400 || res.body.is_empty() {
        return None;
    }
    let ext = detect_image_ext(&res.body)?;
    Some((res.body, ext.to_string()))
}

fn resolve_url_handler(kit: &Kit, req: &Request<'_>) -> Reply {
    let url = req.str("url").trim().to_string();
    if url.is_empty() {
        return Reply::err(400, "Paste a URL.");
    }
    if let Err(e) = net::check_url(&url) {
        return Reply::err(400, e);
    }
    let existing_doc_id = find_existing_novel(kit, &url).map(|(id, _)| id);

    // Check if the pasted URL looks directly like an LNReader plugin repo or OPDS catalog.
    let low = url.to_lowercase();
    if low.ends_with("plugins.min.json")
        || low.ends_with("/opds")
        || low.contains("/feeds/opds")
        || low.ends_with(".opds")
    {
        return Reply::ok(json!({ "kind": "repo", "url": url }));
    }

    let sources = all_sources(kit);
    // 1. Enabled webnovel source (json or lnreader) matching host
    if let Some(src) = sources
        .iter()
        .find(|s| s.enabled && s.kind != "opds" && host_allowed_for_site(&url, &s.site))
    {
        return Reply::ok(json!({
            "kind": "source",
            "url": url,
            "source": src.to_json(),
            "existing_doc_id": existing_doc_id,
        }));
    }
    // 2. Disabled installed source matching host
    if let Some(src) = sources
        .iter()
        .find(|s| !s.enabled && s.kind != "opds" && host_allowed_for_site(&url, &s.site))
    {
        return Reply::ok(json!({
            "kind": "disabled_source",
            "url": url,
            "source": src.to_json(),
            "existing_doc_id": existing_doc_id,
        }));
    }
    // 3. Matching plugin inside any added repository (offer 1-tap install & listen!)
    let repo_rows: Vec<(String, String)> = kit
        .with_db(|c| {
            let mut st = c.prepare("select id, manifest from extensions_repos where enabled = 1")?;
            let it = st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            Ok(it.flatten().collect())
        })
        .unwrap_or_default();
    for (repo_id, raw) in repo_rows {
        let entries: Vec<RepoEntry> = serde_json::from_str(&raw).unwrap_or_default();
        if let Some(entry) = entries.into_iter().find(|e| e.kind != "opds" && host_allowed_for_site(&url, &e.site)) {
            return Reply::ok(json!({
                "kind": "installable",
                "url": url,
                "repo_id": repo_id,
                "source_id": entry.id,
                "name": entry.name,
                "site": entry.site,
                "existing_doc_id": existing_doc_id,
            }));
        }
    }

    // 4. Generic JSON file URL? Might be a plugin repo
    if low.ends_with(".json") {
        return Reply::ok(json!({ "kind": "repo", "url": url }));
    }

    // 5. Fallback: hand off to Lorelei's built-in article/web importer
    Reply::ok(json!({
        "kind": "web",
        "url": url,
        "existing_doc_id": existing_doc_id,
    }))
}

async fn proxy_request(kit: &Kit, req: &Request<'_>) -> Reply {
    let source_id = req.str("source_id").trim().to_string();
    let url = req.str("url").trim().to_string();
    if source_id.is_empty() || url.is_empty() {
        return Reply::err(400, "Provide source_id and url.");
    }
    let Some(src) = find_source(kit, &source_id) else {
        return Reply::err(404, "No such installed source.");
    };
    if src.kind != "lnreader" || !src.enabled {
        return Reply::err(403, "Proxy is only enabled for active LNReader JS plugins.");
    }
    if !host_allowed_for_site(&url, &src.site) {
        return Reply::err(403, format!("Blocked cross-domain request outside {}.", src.site));
    }
    let method = req.str("method").trim().to_uppercase();
    let method = if method == "POST" { "POST" } else { "GET" };
    let body = req.body.get("body").and_then(|v| v.as_str()).map(str::to_string);
    let mut headers: Vec<(String, String)> = Vec::new();
    if let Some(obj) = req.body.get("headers").and_then(|h| h.as_object()) {
        for (k, v) in obj {
            let kl = k.to_lowercase();
            // Never let a third-party plugin spoof Host or steal arbitrary auth headers.
            if matches!(kl.as_str(), "host" | "connection" | "content-length" | "transfer-encoding") {
                continue;
            }
            if let Some(val) = v.as_str() {
                headers.push((k.clone(), val.to_string()));
            }
        }
    }
    let res = match fetch_with_cookies(kit, &url, method, &headers, body, net::MAX_WEB_BYTES).await {
        Ok(r) => r,
        Err(e) => return Reply::err(502, e),
    };
    let blocked = is_bot_wall(&res);
    Reply::ok(json!({
        "status": res.status,
        "url": res.url,
        "content_type": res.content_type,
        "body": res.text(),
        "blocked": blocked,
    }))
}

async fn cached_cover(kit: &Kit, req: &Request<'_>) -> Reply {
    let url = req.q("url").trim().to_string();
    let source_id = req.q("source").trim().to_string();
    if url.is_empty() {
        return Reply::err(400, "Provide a cover URL.");
    }
    if let Err(e) = net::check_url(&url) {
        return Reply::err(400, e);
    }
    let hash = short_hash(&url);
    let dir = kit.feature_dir("extensions");
    for ext in ["jpg", "png", "webp"] {
        let name = format!("cov-{hash}.{ext}");
        if dir.join(&name).is_file() {
            return Reply::ok(json!({ "url": kit.file_url("extensions", &name) }));
        }
    }
    let mut hdrs = Vec::new();
    if !source_id.is_empty() {
        if let Some(src) = find_source(kit, &source_id) {
            if !src.site.is_empty() {
                hdrs.push(("Referer".into(), src.site));
            }
        }
    }
    let res = match fetch_with_cookies(kit, &url, "GET", &hdrs, None, MAX_COVER_BYTES).await {
        Ok(r) => r,
        Err(e) => return Reply::err(502, e),
    };
    if res.status >= 400 || res.body.is_empty() {
        return Reply::err(502, "Could not fetch cover image.");
    }
    let ext = if res.body.starts_with(&[0x89, b'P', b'N', b'G']) {
        "png"
    } else if res.body.starts_with(b"RIFF") && res.body.len() > 12 && &res.body[8..12] == b"WEBP" {
        "webp"
    } else if res.body.starts_with(&[0xFF, 0xD8]) {
        "jpg"
    } else {
        return Reply::err(422, "That cover URL did not return an image.");
    };
    let name = format!("cov-{hash}.{ext}");
    let path = dir.join(&name);
    let tmp = dir.join(format!("{name}.{}.part", std::process::id()));
    if std::fs::write(&tmp, &res.body).and_then(|_| std::fs::rename(&tmp, &path)).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Reply::err(500, "Could not cache cover image.");
    }
    Reply::ok(json!({ "url": kit.file_url("extensions", &name) }))
}

// ---------------------------------------------------------------- Handlers: Novels (Lazy Stream + Sync + Migrate)

fn list_novels(kit: &Kit) -> Reply {
    let names: HashMap<String, String> = all_sources(kit).into_iter().map(|s| (s.id, s.name)).collect();
    let mut rows = match kit.with_db(|c| {
        let mut st = c.prepare(
            "select n.doc_id, n.source_id, n.novel_url, n.title, n.author, n.cover, n.status, \
                    n.loaded_count, n.total_count, n.tts_strip_tl, n.tts_strip_stats, n.auto_queue, n.last_checked, n.updated \
             from extensions_novels n join docs d on d.id = n.doc_id order by n.updated desc",
        )?;
        let it = st.query_map([], |r| {
            let sid: String = r.get(1)?;
            let sname = names.get(&sid).cloned().unwrap_or_else(|| sid.clone());
            Ok(json!({
                "doc_id": r.get::<_, String>(0)?,
                "source_id": sid,
                "source_name": sname,
                "novel_url": r.get::<_, String>(2)?,
                "title": r.get::<_, String>(3)?,
                "author": r.get::<_, String>(4)?,
                "cover": r.get::<_, String>(5)?,
                "status": r.get::<_, String>(6)?,
                "loaded_count": r.get::<_, i64>(7)?,
                "total_count": r.get::<_, i64>(8)?,
                "tts_strip_tl": r.get::<_, i64>(9)? != 0,
                "tts_strip_stats": r.get::<_, i64>(10)? != 0,
                "auto_queue": r.get::<_, i64>(11)? != 0,
                "last_checked": r.get::<_, f64>(12)?,
                "updated": r.get::<_, f64>(13)?,
            }))
        })?;
        let mut v = Vec::new();
        for x in it {
            v.push(x?);
        }
        Ok(v)
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    for row in &mut rows {
        let doc_id = row.get("doc_id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !doc_id.is_empty() {
            let tl = get_translate_lang(kit, &doc_id);
            let new_ch = get_new_chapters(kit, &doc_id);
            if let Some(obj) = row.as_object_mut() {
                obj.insert("translate_lang".into(), json!(tl));
                obj.insert("new_chapters".into(), json!(new_ch));
            }
        }
    }
    Reply::ok(json!({ "novels": rows }))
}

fn get_novel(kit: &Kit, doc_id: &str) -> Reply {
    let row = match kit.with_db(|c| {
        c.query_row(
            "select doc_id, source_id, novel_url, title, author, cover, status, chapters_json, \
                    loaded_count, total_count, tts_strip_tl, tts_strip_stats, auto_queue, last_checked \
             from extensions_novels where doc_id = ?1",
            [doc_id],
            |r| {
                let raw_ch: String = r.get(7)?;
                let chapters: Vec<TocChapter> = serde_json::from_str(&raw_ch).unwrap_or_default();
                Ok(json!({
                    "doc_id": r.get::<_, String>(0)?,
                    "source_id": r.get::<_, String>(1)?,
                    "novel_url": r.get::<_, String>(2)?,
                    "title": r.get::<_, String>(3)?,
                    "author": r.get::<_, String>(4)?,
                    "cover": r.get::<_, String>(5)?,
                    "status": r.get::<_, String>(6)?,
                    "chapters": chapters,
                    "next_index": next_stream_index(&chapters),
                    "loaded_count": r.get::<_, i64>(8)?,
                    "total_count": r.get::<_, i64>(9)?,
                    "tts_strip_tl": r.get::<_, i64>(10)? != 0,
                    "tts_strip_stats": r.get::<_, i64>(11)? != 0,
                    "auto_queue": r.get::<_, i64>(12)? != 0,
                    "last_checked": r.get::<_, f64>(13)?,
                }))
            },
        )
        .optional()
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    match row {
        Some(mut v) => {
            let tl = get_translate_lang(kit, doc_id);
            let new_ch = get_new_chapters(kit, doc_id);
            if let Some(obj) = v.as_object_mut() {
                obj.insert("translate_lang".into(), json!(tl));
                obj.insert("new_chapters".into(), json!(new_ch));
            }
            Reply::ok(v)
        }
        None => Reply::err(404, "That document is not linked to an extension novel."),
    }
}

fn patch_novel(kit: &Kit, doc_id: &str, req: &Request<'_>) -> Reply {
    let mut updated_translate_lang: Option<String> = None;
    if let Some(v) = req.body.get("translate_lang") {
        let raw = if v.is_null() {
            ""
        } else if let Some(s) = v.as_str() {
            s
        } else {
            return Reply::err(400, "translate_lang must be a language code string.");
        };
        match parse_translate_lang(raw) {
            Ok(code) => updated_translate_lang = Some(code),
            Err(e) => return Reply::err(400, e),
        }
    }
    let current = match kit.with_db(|c| {
        c.query_row(
            "select source_id, novel_url, loaded_count, total_count, tts_strip_tl, tts_strip_stats, auto_queue \
             from extensions_novels where doc_id = ?1",
            [doc_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? as usize,
                    r.get::<_, i64>(3)? as usize,
                    r.get::<_, i64>(4)? != 0,
                    r.get::<_, i64>(5)? != 0,
                    r.get::<_, i64>(6)? != 0,
                ))
            },
        )
        .optional()
    }) {
        Ok(Some(v)) => v,
        Ok(None) => return Reply::err(404, "Not an extension novel."),
        Err(e) => return Reply::err(500, e),
    };
    let (sid, url, loaded, total, mut strip_tl, mut strip_stats, mut auto_queue) = current;
    if let Some(v) = req.body.get("tts_strip_tl").and_then(|x| x.as_bool()) {
        strip_tl = v;
    }
    if let Some(v) = req.body.get("tts_strip_stats").and_then(|x| x.as_bool()) {
        strip_stats = v;
    }
    if let Some(v) = req.body.get("auto_queue").and_then(|x| x.as_bool()) {
        auto_queue = v;
    }
    let ts = crate::store::now();
    if let Err(e) = kit.with_db(|c| {
        c.execute(
            "update extensions_novels set tts_strip_tl = ?1, tts_strip_stats = ?2, auto_queue = ?3, updated = ?4 where doc_id = ?5",
            rusqlite::params![
                if strip_tl { 1 } else { 0 },
                if strip_stats { 1 } else { 0 },
                if auto_queue { 1 } else { 0 },
                ts,
                doc_id
            ],
        )
        .map(|_| ())
    }) {
        return Reply::err(500, e);
    }
    if let Some(code) = updated_translate_lang {
        set_translate_lang(kit, doc_id, &code);
    }
    sync_doc_extra(kit, doc_id, &sid, &url, loaded, total, strip_tl, strip_stats, auto_queue);
    get_novel(kit, doc_id)
}

fn detail_from_req(req: &Request<'_>, fallback_url: &str, site: &str) -> Option<NovelDetail> {
    let arr = req.body.get("chapters").and_then(|v| v.as_array())?;
    let mut chapters = Vec::new();
    for (i, c) in arr.iter().enumerate() {
        let u = c.get("url").and_then(|x| x.as_str()).unwrap_or("").trim();
        if u.is_empty() || !host_allowed_for_site(u, site) {
            continue;
        }
        let t = clean(c.get("title").and_then(|x| x.as_str()).unwrap_or(""));
        chapters.push(TocChapter {
            index: i,
            title: if t.is_empty() { format!("Chapter {}", i + 1) } else { t },
            url: u.to_string(),
            loaded: false,
            doc_chap: None,
        });
    }
    if chapters.is_empty() {
        return None;
    }
    let title = clean(req.str("title").trim());
    if title.is_empty() {
        return None;
    }
    Some(NovelDetail {
        title,
        url: fallback_url.to_string(),
        author: clean(req.str("author").trim()),
        cover: req.str("cover").trim().to_string(),
        summary: clean(req.str("summary").trim()),
        status: clean(req.str("status").trim()),
        chapters,
    })
}

async fn add_novel(kit: &Kit, req: &Request<'_>) -> Reply {
    let source_id = req.str("source_id").trim().to_string();
    let Some(src) = find_source(kit, &source_id) else {
        return Reply::err(404, "No such installed source.");
    };
    let strip_tl = req.body.get("tts_strip_tl").and_then(|v| v.as_bool()).unwrap_or(true);
    let strip_stats = req.body.get("tts_strip_stats").and_then(|v| v.as_bool()).unwrap_or(false);
    let auto_queue = req.body.get("auto_queue").and_then(|v| v.as_bool()).unwrap_or(true);
    let translate_lang = match parse_translate_lang(&req.str("translate_lang")) {
        Ok(code) => code,
        Err(e) => return Reply::err(400, e),
    };
    let fast = req.body.get("fast").and_then(|v| v.as_bool()).unwrap_or(false);
    let start_index = req.body.get("start_index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    let initial = req
        .body
        .get("initial_chapters")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, MAX_BATCH_CHAPTERS))
        .unwrap_or(INITIAL_CHAPTERS);

    // Path 1: OPDS direct book download (EPUB / HTML / TXT)
    if src.kind == "opds" {
        let acq = req.str("acquisition_url").trim().to_string();
        let acq = if acq.is_empty() { req.str("url").trim().to_string() } else { acq };
        if acq.is_empty() {
            return Reply::err(400, "Missing OPDS download URL.");
        }
        let cfg: Value = serde_json::from_str(&src.spec).unwrap_or_default();
        let base = cfg.get("url").and_then(|x| x.as_str()).unwrap_or("");
        if !base.is_empty() && !host_allowed_for_site(&acq, base) {
            return Reply::err(403, "OPDS download URL points outside this catalog's host.");
        }
        let title_hint = req.str("title").trim().to_string();
        let res = match fetch_with_cookies(kit, &acq, "GET", &[], None, net::MAX_BOOK_BYTES).await {
            Ok(r) => r,
            Err(e) => return Reply::err(502, e),
        };
        if res.status >= 400 {
            return Reply::err(502, format!("Download failed (HTTP {}).", res.status));
        }
        let fname = Url::parse(&res.url)
            .ok()
            .and_then(|u| u.path_segments().and_then(|s| s.last().map(str::to_string)))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("{}.epub", safe_id(&title_hint)));
        let mut doc = match import::from_file(&res.body, &fname) {
            Ok(d) => d,
            Err(e) => return Reply::err(422, e.0),
        };
        doc.source = acq;
        if doc.title.trim().is_empty() && !title_hint.is_empty() {
            doc.title = title_hint;
        }
        let row = match kit.save_new_doc(&doc, Some(json!({ "extensions_opds": source_id }))) {
            Ok(r) => r,
            Err(e) => return Reply::err(500, e),
        };
        return Reply::ok(json!({ "doc": row }));
    }

    // Path 2: LNReader JS Worker-parsed ingest (chapters HTML already extracted in sandboxed Worker)
    if src.kind == "lnreader" {
        let novel_url = req.str("novel_url").trim().to_string();
        let title = clean(req.str("title").trim());
        let author = clean(req.str("author").trim());
        let cover = req.str("cover").trim().to_string();
        let status = clean(req.str("status").trim());
        if novel_url.is_empty() || title.is_empty() {
            return Reply::err(400, "Provide novel_url and title.");
        }
        if let Some((existing_id, existing_row)) = find_existing_novel(kit, &novel_url) {
            return Reply::ok(json!({ "doc": existing_row, "doc_id": existing_id, "existing": true }));
        }
        let mut toc: Vec<TocChapter> = req
            .body
            .get("chapters")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .enumerate()
                    .filter_map(|(i, c)| {
                        let u = c.get("url").and_then(|x| x.as_str()).unwrap_or("").trim();
                        if u.is_empty() {
                            return None;
                        }
                        let t = clean(c.get("title").and_then(|x| x.as_str()).unwrap_or(""));
                        Some(TocChapter {
                            index: i,
                            title: if t.is_empty() { format!("Chapter {}", i + 1) } else { t },
                            url: u.to_string(),
                            loaded: false,
                            doc_chap: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let initial_html = req.body.get("initial_html").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let mut doc_chapters: Vec<Chapter> = Vec::new();
        for item in &initial_html {
            let idx = item.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let ctitle = item
                .get("title")
                .and_then(|v| v.as_str())
                .map(clean)
                .filter(|s| !s.is_empty())
                .or_else(|| toc.get(idx).map(|c| c.title.clone()))
                .unwrap_or_else(|| format!("Chapter {}", idx + 1));
            let html = item.get("html").and_then(|v| v.as_str()).unwrap_or("");
            let blocks = clean_chapter_html(html, &ctitle, &[], strip_tl, strip_stats);
            if blocks.is_empty() {
                continue;
            }
            let (ctitle, blocks) = maybe_translate_chapter(kit, ctitle, blocks, &translate_lang).await;
            let chap_idx = doc_chapters.len();
            let mut ch_blocks = Vec::with_capacity(blocks.len() + 1);
            ch_blocks.push(Block::h(ctitle.clone()));
            ch_blocks.extend(blocks);
            doc_chapters.push(Chapter::new(ctitle, ch_blocks));
            if let Some(t) = toc.get_mut(idx) {
                t.loaded = true;
                t.doc_chap = Some(chap_idx);
            }
        }
        if doc_chapters.is_empty() {
            return Reply::err(422, "None of the initial chapters contained readable text.");
        }
        let mut doc = Doc::new(title.clone(), DocKind::Url, doc_chapters);
        doc.author = author.clone();
        doc.source = novel_url.clone();
        if let Some((bytes, ext)) = fetch_cover_bytes(kit, &cover, &src.site).await {
            doc.cover = Some(bytes);
            doc.cover_ext = ext;
        }
        let loaded_count = toc.iter().filter(|c| c.loaded).count();
        let total_count = toc.len().max(loaded_count);
        let extra = initial_doc_extra(
            &source_id,
            &novel_url,
            loaded_count,
            total_count,
            strip_tl,
            strip_stats,
            auto_queue,
            &translate_lang,
        );
        let row = match kit.save_new_doc(&doc, Some(extra)) {
            Ok(r) => r,
            Err(e) => return Reply::err(500, e),
        };
        let doc_id = row.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !translate_lang.is_empty() {
            set_translate_lang(kit, &doc_id, &translate_lang);
        }
        let ts = crate::store::now();
        let _ = kit.with_db(|c| {
            c.execute(
                "insert or replace into extensions_novels \
                 (doc_id, source_id, novel_url, title, author, cover, status, chapters_json, \
                  loaded_count, total_count, tts_strip_tl, tts_strip_stats, auto_queue, last_checked, updated) \
                 values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14)",
                rusqlite::params![
                    doc_id, source_id, novel_url, title, author, cover, status,
                    serde_json::to_string(&toc).unwrap_or_else(|_| "[]".into()),
                    loaded_count as i64, total_count as i64,
                    if strip_tl { 1 } else { 0 },
                    if strip_stats { 1 } else { 0 },
                    if auto_queue { 1 } else { 0 },
                    ts
                ],
            )
            .map(|_| ())
        });
        return Reply::ok(json!({ "doc": row, "doc_id": doc_id, "loaded_count": loaded_count, "total_count": total_count }));
    }

    // Path 3: Declarative JSON source -> instant single-chapter fast path or background job
    let novel_url = req.str("url").trim().to_string();
    if novel_url.is_empty() {
        return Reply::err(400, "Provide a novel URL.");
    }
    let spec: DeclarativeSpec = match serde_json::from_str(&src.spec) {
        Ok(s) => s,
        Err(e) => return Reply::err(500, format!("Corrupt source spec: {e}")),
    };
    if !host_allowed_for_site(&novel_url, &spec.site) {
        return Reply::err(403, "That novel URL does not belong to this source's domain.");
    }
    if let Some((existing_id, existing_row)) = find_existing_novel(kit, &novel_url) {
        return Reply::ok(json!({ "doc": existing_row, "doc_id": existing_id, "existing": true }));
    }

    let cached_detail = detail_from_req(req, &novel_url, &spec.site);

    // Fast 1-chapter synchronous add: zero job-polling delay for 1-tap "Listen now"!
    if fast && initial == 1 {
        let hdrs: Vec<(String, String)> = spec.headers.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let mut detail = if let Some(d) = cached_detail {
            d
        } else {
            let res = match fetch_with_cookies(kit, &novel_url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
                Ok(r) => r,
                Err(e) => return Reply::err(502, e),
            };
            if is_bot_wall(&res) {
                return Reply::err(403, format!("{} showed a bot/login check (HTTP {}).", src.name, res.status));
            }
            if res.status >= 400 {
                return Reply::err(502, format!("{} answered HTTP {}.", src.name, res.status));
            }
            match parse_json_novel_html(&res.text(), &res.url, &spec.novel) {
                Ok(d) => d,
                Err(e) => return Reply::err(422, e),
            }
        };
        if detail.chapters.is_empty() {
            return Reply::err(422, "No chapters were found on that novel page.");
        }
        let start = start_index.min(detail.chapters.len() - 1);
        let ch_url = detail.chapters[start].url.clone();
        let ch_title = detail.chapters[start].title.clone();
        let c_res = match fetch_with_cookies(kit, &ch_url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
            Ok(r) => r,
            Err(e) => return Reply::err(502, e),
        };
        if is_bot_wall(&c_res) {
            return Reply::err(403, format!("{} showed a bot/login check (HTTP {}).", src.name, c_res.status));
        }
        if c_res.status >= 400 {
            return Reply::err(502, format!("{} answered HTTP {}.", src.name, c_res.status));
        }
        let (ctitle, blocks) = match parse_json_chapter_html(&c_res.text(), &ch_title, &spec.chapter, strip_tl, strip_stats) {
            Ok(v) if !v.1.is_empty() => v,
            Ok(_) => return Reply::err(422, "Could not extract readable text from that chapter."),
            Err(e) => return Reply::err(422, e),
        };
        let (ctitle, blocks) = maybe_translate_chapter(kit, ctitle, blocks, &translate_lang).await;
        let mut ch_blocks = Vec::with_capacity(blocks.len() + 1);
        ch_blocks.push(Block::h(ctitle.clone()));
        ch_blocks.extend(blocks);
        let doc_chapters = vec![Chapter::new(ctitle, ch_blocks)];
        detail.chapters[start].loaded = true;
        detail.chapters[start].doc_chap = Some(0);

        let mut doc = Doc::new(detail.title.clone(), DocKind::Url, doc_chapters);
        doc.author = detail.author.clone();
        doc.source = detail.url.clone();
        if let Some((bytes, ext)) = fetch_cover_bytes(kit, &detail.cover, &src.site).await {
            doc.cover = Some(bytes);
            doc.cover_ext = ext;
        }
        let loaded_count = 1usize;
        let total_count = detail.chapters.len();
        let extra = initial_doc_extra(
            &source_id,
            &detail.url,
            loaded_count,
            total_count,
            strip_tl,
            strip_stats,
            auto_queue,
            &translate_lang,
        );
        let row = match kit.save_new_doc(&doc, Some(extra)) {
            Ok(r) => r,
            Err(e) => return Reply::err(500, e),
        };
        let doc_id = row.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !translate_lang.is_empty() {
            set_translate_lang(kit, &doc_id, &translate_lang);
        }
        let ts = crate::store::now();
        if let Err(e) = kit.with_db(|c| {
            c.execute(
                "insert or replace into extensions_novels \
                 (doc_id, source_id, novel_url, title, author, cover, status, chapters_json, \
                  loaded_count, total_count, tts_strip_tl, tts_strip_stats, auto_queue, last_checked, updated) \
                 values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14)",
                rusqlite::params![
                    doc_id, source_id, detail.url, detail.title, detail.author, detail.cover, detail.status,
                    serde_json::to_string(&detail.chapters).unwrap_or_else(|_| "[]".into()),
                    loaded_count as i64, total_count as i64,
                    if strip_tl { 1 } else { 0 },
                    if strip_stats { 1 } else { 0 },
                    if auto_queue { 1 } else { 0 },
                    ts
                ],
            )
            .map(|_| ())
        }) {
            return Reply::err(500, e);
        }
        return Reply::ok(json!({
            "doc": row,
            "doc_id": doc_id,
            "loaded_count": loaded_count,
            "total_count": total_count,
            "started_at": start,
        }));
    }

    let kit2 = kit.clone();
    let job = kit.start_job("extadd", None, move |progress| async move {
        let hdrs: Vec<(String, String)> = spec.headers.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let mut detail = if let Some(d) = cached_detail {
            d
        } else {
            progress.set("Reading novel table of contents", 0.05);
            let res = fetch_with_cookies(&kit2, &novel_url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await?;
            if is_bot_wall(&res) {
                return Err(format!("{} showed a bot/login check (HTTP {}).", src.name, res.status));
            }
            if res.status >= 400 {
                return Err(format!("{} answered HTTP {}.", src.name, res.status));
            }
            parse_json_novel_html(&res.text(), &res.url, &spec.novel)?
        };
        if detail.chapters.is_empty() {
            return Err("No chapters were found on that novel page.".into());
        }
        let start = start_index.min(detail.chapters.len() - 1);
        let end = (start + initial).min(detail.chapters.len());
        let take = end - start;
        let mut doc_chapters = Vec::with_capacity(take);
        for (k, i) in (start..end).enumerate() {
            let ch_url = detail.chapters[i].url.clone();
            let ch_title = detail.chapters[i].title.clone();
            progress.set(&format!("Fetching chapter {} of {take}", k + 1), 0.1 + 0.8 * (k as f64 / take as f64));
            if k > 0 {
                tokio::time::sleep(CHAPTER_PAUSE).await;
            }
            let c_res = match fetch_with_cookies(&kit2, &ch_url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
                Ok(r) if r.status < 400 && !is_bot_wall(&r) => r,
                _ => continue,
            };
            if let Ok((ctitle, blocks)) = parse_json_chapter_html(&c_res.text(), &ch_title, &spec.chapter, strip_tl, strip_stats) {
                if !blocks.is_empty() {
                    let (ctitle, blocks) = maybe_translate_chapter(&kit2, ctitle, blocks, &translate_lang).await;
                    let chap_idx = doc_chapters.len();
                    let mut ch_blocks = Vec::with_capacity(blocks.len() + 1);
                    ch_blocks.push(Block::h(ctitle.clone()));
                    ch_blocks.extend(blocks);
                    doc_chapters.push(Chapter::new(ctitle, ch_blocks));
                    detail.chapters[i].loaded = true;
                    detail.chapters[i].doc_chap = Some(chap_idx);
                }
            }
        }
        if doc_chapters.is_empty() {
            return Err("Could not extract readable text from the opening chapters.".into());
        }
        progress.set("Saving to your library", 0.94);
        let mut doc = Doc::new(detail.title.clone(), DocKind::Url, doc_chapters);
        doc.author = detail.author.clone();
        doc.source = detail.url.clone();
        if let Some((bytes, ext)) = fetch_cover_bytes(&kit2, &detail.cover, &src.site).await {
            doc.cover = Some(bytes);
            doc.cover_ext = ext;
        }
        let loaded_count = detail.chapters.iter().filter(|c| c.loaded).count();
        let total_count = detail.chapters.len();
        let extra = initial_doc_extra(
            &source_id,
            &detail.url,
            loaded_count,
            total_count,
            strip_tl,
            strip_stats,
            auto_queue,
            &translate_lang,
        );
        let row = kit2.save_new_doc(&doc, Some(extra))?;
        let doc_id = row.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !translate_lang.is_empty() {
            set_translate_lang(&kit2, &doc_id, &translate_lang);
        }
        let ts = crate::store::now();
        kit2.with_db(|c| {
            c.execute(
                "insert or replace into extensions_novels \
                 (doc_id, source_id, novel_url, title, author, cover, status, chapters_json, \
                  loaded_count, total_count, tts_strip_tl, tts_strip_stats, auto_queue, last_checked, updated) \
                 values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14)",
                rusqlite::params![
                    doc_id, source_id, detail.url, detail.title, detail.author, detail.cover, detail.status,
                    serde_json::to_string(&detail.chapters).unwrap_or_else(|_| "[]".into()),
                    loaded_count as i64, total_count as i64,
                    if strip_tl { 1 } else { 0 },
                    if strip_stats { 1 } else { 0 },
                    if auto_queue { 1 } else { 0 },
                    ts
                ],
            )
            .map(|_| ())
        })?;
        Ok(doc_id)
    });
    Reply::ok(json!({ "job": job }))
}

async fn load_more_chapters(kit: &Kit, doc_id: &str, req: &Request<'_>) -> Reply {
    let row = match kit.with_db(|c| {
        c.query_row(
            "select source_id, novel_url, chapters_json, tts_strip_tl, tts_strip_stats, auto_queue \
             from extensions_novels where doc_id = ?1",
            [doc_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)? != 0,
                    r.get::<_, i64>(4)? != 0,
                    r.get::<_, i64>(5)? != 0,
                ))
            },
        )
        .optional()
    }) {
        Ok(Some(v)) => v,
        Ok(None) => return Reply::err(404, "Not an extension novel."),
        Err(e) => return Reply::err(500, e),
    };
    let (source_id, novel_url, raw_ch, strip_tl, strip_stats, auto_queue) = row;
    let translate_lang = get_translate_lang(kit, doc_id);
    let mut toc: Vec<TocChapter> = serde_json::from_str(&raw_ch).unwrap_or_default();

    // Path A: LNReader Worker pushed chapter HTMLs directly -> clean & append atomically!
    if let Some(arr) = req.body.get("chapters_html").and_then(|v| v.as_array()) {
        let Some((_meta, mut body)) = kit.doc(doc_id) else {
            return Reply::err(404, "No such document.");
        };
        let mut to_append: Vec<(usize, String, Vec<Block>)> = Vec::new();
        let mut existing_doc_chap: Option<usize> = None;
        for item in arr {
            let idx = item.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            if let Some(ch) = toc.get(idx) {
                if ch.loaded {
                    if existing_doc_chap.is_none() {
                        existing_doc_chap = ch.doc_chap;
                    }
                    continue;
                }
            }
            let ctitle = item
                .get("title")
                .and_then(|v| v.as_str())
                .map(clean)
                .filter(|s| !s.is_empty())
                .or_else(|| toc.get(idx).map(|c| c.title.clone()))
                .unwrap_or_else(|| format!("Chapter {}", idx + 1));
            let html = item.get("html").and_then(|v| v.as_str()).unwrap_or("");
            let blocks = clean_chapter_html(html, &ctitle, &[], strip_tl, strip_stats);
            if !blocks.is_empty() {
                let (ctitle, blocks) = maybe_translate_chapter(kit, ctitle, blocks, &translate_lang).await;
                to_append.push((idx, ctitle, blocks));
            }
        }
        let pairs: Vec<(String, Vec<Block>)> = to_append.iter().map(|(_, t, b)| (t.clone(), b.clone())).collect();
        let added_chaps = append_chapters_to_body(&mut body, &pairs);
        if !added_chaps.is_empty() {
            if let Err(e) = kit.update_doc_body(doc_id, &body) {
                return Reply::err(500, e);
            }
            for ((idx, _, _), chap_idx) in to_append.iter().zip(added_chaps.iter()) {
                if let Some(t) = toc.get_mut(*idx) {
                    t.loaded = true;
                    t.doc_chap = Some(*chap_idx);
                }
            }
            set_new_chapters(kit, doc_id, 0);
        }
        let loaded = toc.iter().filter(|c| c.loaded).count();
        let total = toc.len();
        let ts = crate::store::now();
        let _ = kit.with_db(|c| {
            c.execute(
                "update extensions_novels set chapters_json = ?1, loaded_count = ?2, total_count = ?3, updated = ?4 where doc_id = ?5",
                rusqlite::params![serde_json::to_string(&toc).unwrap_or_else(|_| "[]".into()), loaded as i64, total as i64, ts, doc_id],
            )
            .map(|_| ())
        });
        sync_doc_extra(kit, doc_id, &source_id, &novel_url, loaded, total, strip_tl, strip_stats, auto_queue);
        let first_chap = added_chaps.first().copied().or(existing_doc_chap);
        return Reply::ok(json!({
            "added": added_chaps.len(),
            "doc_chap": first_chap,
            "loaded_count": loaded,
            "total_count": total,
        }));
    }

    // Path B: Declarative JSON source -> fast single-chapter jump or background batch job
    let Some(src) = find_source(kit, &source_id) else {
        return Reply::err(404, "The source for this novel is no longer installed. Migrate it to another source.");
    };
    if src.kind != "json" {
        return Reply::err(400, "LNReader sources must supply chapters_html from the worker.");
    }
    let spec: DeclarativeSpec = match serde_json::from_str(&src.spec) {
        Ok(s) => s,
        Err(e) => return Reply::err(500, format!("Corrupt source spec: {e}")),
    };
    let fast = req.body.get("fast").and_then(|v| v.as_bool()).unwrap_or(false);
    let count = req
        .body
        .get("count")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, MAX_BATCH_CHAPTERS))
        .unwrap_or(INITIAL_CHAPTERS);
    let explicit_from = req.body.get("from_index").and_then(|v| v.as_u64()).map(|n| n as usize);

    // Fast single-chapter jump (e.g. user tapped Chapter 347 in Reader TOC)
    if fast && count == 1 {
        let idx = explicit_from.unwrap_or_else(|| next_stream_index(&toc));
        let Some(ch) = toc.get(idx).cloned() else {
            return Reply::ok(json!({ "added": 0, "loaded_count": toc.iter().filter(|c| c.loaded).count(), "total_count": toc.len() }));
        };
        if ch.loaded {
            return Reply::ok(json!({
                "added": 0,
                "doc_chap": ch.doc_chap,
                "loaded_count": toc.iter().filter(|c| c.loaded).count(),
                "total_count": toc.len(),
            }));
        }
        let hdrs: Vec<(String, String)> = spec.headers.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let res = match fetch_with_cookies(kit, &ch.url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
            Ok(r) => r,
            Err(e) => return Reply::err(502, e),
        };
        if is_bot_wall(&res) {
            return Reply::err(403, format!("{} showed a bot/login check (HTTP {}).", src.name, res.status));
        }
        if res.status >= 400 {
            return Reply::err(502, format!("{} answered HTTP {}.", src.name, res.status));
        }
        let (ctitle, blocks) = match parse_json_chapter_html(&res.text(), &ch.title, &spec.chapter, strip_tl, strip_stats) {
            Ok(v) if !v.1.is_empty() => v,
            Ok(_) => return Reply::err(422, "Could not extract readable text from that chapter."),
            Err(e) => return Reply::err(422, e),
        };
        let (ctitle, blocks) = maybe_translate_chapter(kit, ctitle, blocks, &translate_lang).await;
        let Some((_meta, mut body)) = kit.doc(doc_id) else {
            return Reply::err(404, "No such document.");
        };
        let added_chaps = append_chapters_to_body(&mut body, &[(ctitle, blocks)]);
        if let Err(e) = kit.update_doc_body(doc_id, &body) {
            return Reply::err(500, e);
        }
        let chap_idx = added_chaps.first().copied();
        if let (Some(t), Some(ci)) = (toc.get_mut(idx), chap_idx) {
            t.loaded = true;
            t.doc_chap = Some(ci);
        }
        if !added_chaps.is_empty() {
            set_new_chapters(kit, doc_id, 0);
        }
        let loaded = toc.iter().filter(|c| c.loaded).count();
        let total = toc.len();
        let ts = crate::store::now();
        let _ = kit.with_db(|c| {
            c.execute(
                "update extensions_novels set chapters_json = ?1, loaded_count = ?2, total_count = ?3, updated = ?4 where doc_id = ?5",
                rusqlite::params![serde_json::to_string(&toc).unwrap_or_else(|_| "[]".into()), loaded as i64, total as i64, ts, doc_id],
            )
            .map(|_| ())
        });
        sync_doc_extra(kit, doc_id, &source_id, &novel_url, loaded, total, strip_tl, strip_stats, auto_queue);
        return Reply::ok(json!({
            "added": added_chaps.len(),
            "doc_chap": chap_idx,
            "loaded_count": loaded,
            "total_count": total,
        }));
    }

    let start_from = explicit_from.unwrap_or_else(|| next_stream_index(&toc));
    let targets: Vec<usize> = toc
        .iter()
        .enumerate()
        .filter(|(i, c)| !c.loaded && *i >= start_from)
        .take(count)
        .map(|(i, _)| i)
        .collect();
    if targets.is_empty() {
        return Reply::ok(json!({ "added": 0, "loaded_count": toc.iter().filter(|c| c.loaded).count(), "total_count": toc.len() }));
    }

    let kit2 = kit.clone();
    let doc_s = doc_id.to_string();
    let job = kit.start_job("extmore", Some(doc_id), move |progress| async move {
        let hdrs: Vec<(String, String)> = spec.headers.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let mut fetched: Vec<(usize, String, Vec<Block>)> = Vec::new();
        for (k, &idx) in targets.iter().enumerate() {
            let ch = &toc[idx];
            progress.set(
                &format!("Loading {} ({}/{})", ch.title, k + 1, targets.len()),
                0.05 + 0.85 * (k as f64 / targets.len() as f64),
            );
            if k > 0 {
                tokio::time::sleep(CHAPTER_PAUSE).await;
            }
            let res = match fetch_with_cookies(&kit2, &ch.url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
                Ok(r) if r.status < 400 && !is_bot_wall(&r) => r,
                _ => continue,
            };
            if let Ok((ctitle, blocks)) = parse_json_chapter_html(&res.text(), &ch.title, &spec.chapter, strip_tl, strip_stats) {
                if !blocks.is_empty() {
                    let (ctitle, blocks) = maybe_translate_chapter(&kit2, ctitle, blocks, &translate_lang).await;
                    fetched.push((idx, ctitle, blocks));
                }
            }
        }
        if fetched.is_empty() {
            return Err("Could not fetch any of the next chapters.".into());
        }
        let Some((_meta, mut body)) = kit2.doc(&doc_s) else {
            return Err("That document was removed.".into());
        };
        let pairs: Vec<(String, Vec<Block>)> = fetched.iter().map(|(_, t, b)| (t.clone(), b.clone())).collect();
        let added_chaps = append_chapters_to_body(&mut body, &pairs);
        kit2.update_doc_body(&doc_s, &body)?;
        for ((idx, _, _), chap_idx) in fetched.iter().zip(added_chaps.iter()) {
            if let Some(t) = toc.get_mut(*idx) {
                t.loaded = true;
                t.doc_chap = Some(*chap_idx);
            }
        }
        if !added_chaps.is_empty() {
            set_new_chapters(&kit2, &doc_s, 0);
        }
        let loaded = toc.iter().filter(|c| c.loaded).count();
        let total = toc.len();
        let ts = crate::store::now();
        kit2.with_db(|c| {
            c.execute(
                "update extensions_novels set chapters_json = ?1, loaded_count = ?2, total_count = ?3, updated = ?4 where doc_id = ?5",
                rusqlite::params![serde_json::to_string(&toc).unwrap_or_else(|_| "[]".into()), loaded as i64, total as i64, ts, doc_s],
            )
            .map(|_| ())
        })?;
        sync_doc_extra(&kit2, &doc_s, &source_id, &novel_url, loaded, total, strip_tl, strip_stats, auto_queue);
        Ok(format!("Added {} chapter{}", added_chaps.len(), if added_chaps.len() == 1 { "" } else { "s" }))
    });
    Reply::ok(json!({ "job": job }))
}

async fn sync_novel(kit: &Kit, doc_id: &str, req: &Request<'_>) -> Reply {
    let row = match kit.with_db(|c| {
        c.query_row(
            "select source_id, novel_url, chapters_json, tts_strip_tl, tts_strip_stats, auto_queue \
             from extensions_novels where doc_id = ?1",
            [doc_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)? != 0,
                    r.get::<_, i64>(4)? != 0,
                    r.get::<_, i64>(5)? != 0,
                ))
            },
        )
        .optional()
    }) {
        Ok(Some(v)) => v,
        Ok(None) => return Reply::err(404, "Not an extension novel."),
        Err(e) => return Reply::err(500, e),
    };
    let (source_id, novel_url, raw_ch, strip_tl, strip_stats, auto_queue) = row;
    let mut toc: Vec<TocChapter> = serde_json::from_str(&raw_ch).unwrap_or_default();

    let incoming: Vec<(String, String)> = if let Some(arr) = req.body.get("chapters").and_then(|v| v.as_array()) {
        arr.iter()
            .filter_map(|c| {
                let u = c.get("url").and_then(|x| x.as_str())?.trim().to_string();
                if u.is_empty() {
                    return None;
                }
                let t = clean(c.get("title").and_then(|x| x.as_str()).unwrap_or(""));
                Some((t, u))
            })
            .collect()
    } else {
        let Some(src) = find_source(kit, &source_id) else {
            return Reply::err(404, "Source is no longer installed.");
        };
        if src.kind != "json" {
            return Reply::err(400, "Supply updated chapters from the JS worker.");
        }
        let spec: DeclarativeSpec = match serde_json::from_str(&src.spec) {
            Ok(s) => s,
            Err(e) => return Reply::err(500, format!("Corrupt source spec: {e}")),
        };
        let hdrs: Vec<(String, String)> = spec.headers.into_iter().collect();
        let res = match fetch_with_cookies(kit, &novel_url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
            Ok(r) => r,
            Err(e) => return Reply::err(502, e),
        };
        if is_bot_wall(&res) || res.status >= 400 {
            return Reply::err(502, format!("Could not refresh TOC (HTTP {}).", res.status));
        }
        match parse_json_novel_html(&res.text(), &res.url, &spec.novel) {
            Ok(d) => d.chapters.into_iter().map(|c| (c.title, c.url)).collect(),
            Err(e) => return Reply::err(422, e),
        }
    };

    let known_urls: HashSet<String> = toc.iter().map(|c| c.url.clone()).collect();
    let mut added = 0usize;
    for (title, url) in incoming {
        if known_urls.contains(&url) {
            continue;
        }
        let idx = toc.len();
        toc.push(TocChapter {
            index: idx,
            title: if title.is_empty() { format!("Chapter {}", idx + 1) } else { title },
            url,
            loaded: false,
            doc_chap: None,
        });
        added += 1;
    }
    let loaded = toc.iter().filter(|c| c.loaded).count();
    let total = toc.len();
    let ts = crate::store::now();
    if let Err(e) = kit.with_db(|c| {
        c.execute(
            "update extensions_novels set chapters_json = ?1, loaded_count = ?2, total_count = ?3, last_checked = ?4, updated = ?4 where doc_id = ?5",
            rusqlite::params![serde_json::to_string(&toc).unwrap_or_else(|_| "[]".into()), loaded as i64, total as i64, ts, doc_id],
        )
        .map(|_| ())
    }) {
        return Reply::err(500, e);
    }
    let new_chapters = if added > 0 {
        let updated_new = get_new_chapters(kit, doc_id).saturating_add(added);
        set_new_chapters(kit, doc_id, updated_new);
        updated_new
    } else {
        get_new_chapters(kit, doc_id)
    };
    sync_doc_extra(kit, doc_id, &source_id, &novel_url, loaded, total, strip_tl, strip_stats, auto_queue);
    if added > 0 && auto_queue {
        enqueue_doc_in_up_next(kit, doc_id);
    }
    Reply::ok(json!({
        "added": added,
        "new_chapters": new_chapters,
        "loaded_count": loaded,
        "total_count": total,
        "queued": added > 0 && auto_queue,
    }))
}

fn mark_novel_seen(kit: &Kit, doc_id: &str) -> Reply {
    let row = match kit.with_db(|c| {
        c.query_row(
            "select source_id, novel_url, loaded_count, total_count, tts_strip_tl, tts_strip_stats, auto_queue \
             from extensions_novels where doc_id = ?1",
            [doc_id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)? as usize,
                    r.get::<_, i64>(3)? as usize,
                    r.get::<_, i64>(4)? != 0,
                    r.get::<_, i64>(5)? != 0,
                    r.get::<_, i64>(6)? != 0,
                ))
            },
        )
        .optional()
    }) {
        Ok(Some(v)) => v,
        Ok(None) => return Reply::err(404, "Not an extension novel."),
        Err(e) => return Reply::err(500, e),
    };
    let (source_id, novel_url, loaded, total, strip_tl, strip_stats, auto_queue) = row;
    set_new_chapters(kit, doc_id, 0);
    sync_doc_extra(kit, doc_id, &source_id, &novel_url, loaded, total, strip_tl, strip_stats, auto_queue);
    Reply::ok(json!({ "ok": true, "doc_id": doc_id, "new_chapters": 0 }))
}

fn prevoice_novel(kit: &Kit, doc_id: &str, req: &Request<'_>) -> Reply {
    let exists: bool = match kit.with_db(|c| {
        c.query_row("select 1 from extensions_novels where doc_id = ?1", [doc_id], |_| Ok(true))
            .optional()
    }) {
        Ok(Some(true)) => true,
        Ok(_) => false,
        Err(e) => return Reply::err(500, e),
    };
    if !exists {
        return Reply::err(404, "Not an extension novel.");
    }
    let Some((meta, body)) = kit.doc(doc_id) else {
        return Reply::err(404, "No such document.");
    };
    if body.segments.is_empty() {
        return Reply::err(422, "This novel has no segments to cache.");
    }
    let chapters_n = req
        .body
        .get("chapters")
        .and_then(|v| v.as_u64())
        .map(|n| (n as usize).clamp(1, MAX_BATCH_CHAPTERS))
        .unwrap_or(10);
    let cur_seg = meta
        .pointer("/position/seg")
        .and_then(|v| v.as_u64())
        .map(|s| s as usize)
        .unwrap_or(0)
        .min(body.segments.len().saturating_sub(1));
    let end_seg = if body.chapters.is_empty() {
        body.segments.len()
    } else {
        let cur_chap = body
            .chapters
            .iter()
            .rposition(|c| c.seg <= cur_seg)
            .unwrap_or(0);
        let stop_chap = cur_chap.saturating_add(chapters_n);
        if stop_chap < body.chapters.len() {
            body.chapters[stop_chap].seg.min(body.segments.len())
        } else {
            body.segments.len()
        }
    };
    let start_seg = cur_seg.min(end_seg);
    let total_segs = end_seg.saturating_sub(start_seg);
    let kit2 = kit.clone();
    let doc_s = doc_id.to_string();
    let job = kit.start_job("extvoice", Some(doc_id), move |progress| async move {
        if total_segs == 0 {
            return Ok("Cached 0 segments".to_string());
        }
        let mut cached = 0usize;
        let mut failed = 0usize;
        for (idx, seg_i) in (start_seg..end_seg).enumerate() {
            progress.set(
                &format!("Caching audio {}/{}", idx + 1, total_segs),
                0.02 + 0.96 * (idx as f64 / total_segs as f64),
            );
            match kit2.segment_entry(&doc_s, seg_i, "").await {
                Ok(v) => {
                    if v.get("status").and_then(|s| s.as_str()) == Some("error") {
                        failed += 1;
                    } else {
                        cached += 1;
                    }
                }
                Err(e) => {
                    failed += 1;
                    if cached == 0 && failed >= 3 {
                        return Err(e);
                    }
                }
            }
        }
        if cached == 0 && failed > 0 {
            return Err("Could not synthesize audio for those chapters.".into());
        }
        Ok(format!(
            "Cached {} audio segment{}{}",
            cached,
            if cached == 1 { "" } else { "s" },
            if failed > 0 { format!(" ({failed} skipped)") } else { String::new() }
        ))
    });
    Reply::ok(json!({
        "job": job,
        "chapters": chapters_n,
        "start_seg": start_seg,
        "end_seg": end_seg,
        "segments": total_segs,
    }))
}

async fn migrate_novel(kit: &Kit, doc_id: &str, req: &Request<'_>) -> Reply {
    let new_source_id = req.str("new_source_id").trim().to_string();
    let new_novel_url = req.str("new_novel_url").trim().to_string();
    if new_source_id.is_empty() || new_novel_url.is_empty() {
        return Reply::err(400, "Provide new_source_id and new_novel_url.");
    }
    let Some(src) = find_source(kit, &new_source_id) else {
        return Reply::err(404, "Target source is not installed.");
    };
    let row = match kit.with_db(|c| {
        c.query_row(
            "select chapters_json, tts_strip_tl, tts_strip_stats, auto_queue from extensions_novels where doc_id = ?1",
            [doc_id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? != 0, r.get::<_, i64>(2)? != 0, r.get::<_, i64>(3)? != 0)),
        )
        .optional()
    }) {
        Ok(Some(v)) => v,
        Ok(None) => return Reply::err(404, "Not an extension novel."),
        Err(e) => return Reply::err(500, e),
    };
    let (raw_ch, strip_tl, strip_stats, auto_queue) = row;
    let old_toc: Vec<TocChapter> = serde_json::from_str(&raw_ch).unwrap_or_default();

    let new_chapters: Vec<TocChapter> = if let Some(arr) = req.body.get("new_chapters").and_then(|v| v.as_array()) {
        arr.iter()
            .enumerate()
            .filter_map(|(i, c)| {
                let u = c.get("url").and_then(|x| x.as_str())?.trim().to_string();
                if u.is_empty() {
                    return None;
                }
                let t = clean(c.get("title").and_then(|x| x.as_str()).unwrap_or(""));
                Some(TocChapter {
                    index: i,
                    title: if t.is_empty() { format!("Chapter {}", i + 1) } else { t },
                    url: u,
                    loaded: false,
                    doc_chap: None,
                })
            })
            .collect()
    } else if src.kind == "json" {
        let spec: DeclarativeSpec = match serde_json::from_str(&src.spec) {
            Ok(s) => s,
            Err(e) => return Reply::err(500, format!("Corrupt source spec: {e}")),
        };
        if !host_allowed_for_site(&new_novel_url, &spec.site) {
            return Reply::err(403, "Target novel URL does not belong to that source.");
        }
        let hdrs: Vec<(String, String)> = spec.headers.into_iter().collect();
        let res = match fetch_with_cookies(kit, &new_novel_url, "GET", &hdrs, None, net::MAX_WEB_BYTES).await {
            Ok(r) => r,
            Err(e) => return Reply::err(502, e),
        };
        if res.status >= 400 || is_bot_wall(&res) {
            return Reply::err(502, format!("Could not read target novel (HTTP {}).", res.status));
        }
        match parse_json_novel_html(&res.text(), &res.url, &spec.novel) {
            Ok(d) => d.chapters,
            Err(e) => return Reply::err(422, e),
        }
    } else {
        return Reply::err(400, "Provide new_chapters from the worker for LNReader migration.");
    };

    if new_chapters.is_empty() {
        return Reply::err(422, "The target novel has no chapters.");
    }

    // Keep all already-loaded chapters (and their doc_chap pointers), then align remaining chapters
    // from the new source starting right after the last loaded chapter!
    let mut merged: Vec<TocChapter> = old_toc.into_iter().filter(|c| c.loaded).collect();
    let keep_count = merged.len();
    for ch in new_chapters.into_iter().skip(keep_count) {
        let idx = merged.len();
        merged.push(TocChapter { index: idx, title: ch.title, url: ch.url, loaded: false, doc_chap: None });
    }
    let total = merged.len();
    let ts = crate::store::now();
    if let Err(e) = kit.with_db(|c| {
        c.execute(
            "update extensions_novels set source_id = ?1, novel_url = ?2, chapters_json = ?3, \
             loaded_count = ?4, total_count = ?5, updated = ?6 where doc_id = ?7",
            rusqlite::params![
                new_source_id, new_novel_url,
                serde_json::to_string(&merged).unwrap_or_else(|_| "[]".into()),
                keep_count as i64, total as i64, ts, doc_id
            ],
        )
        .map(|_| ())
    }) {
        return Reply::err(500, e);
    }
    sync_doc_extra(kit, doc_id, &new_source_id, &new_novel_url, keep_count, total, strip_tl, strip_stats, auto_queue);
    Reply::ok(json!({
        "doc_id": doc_id,
        "source_id": new_source_id,
        "novel_url": new_novel_url,
        "loaded_count": keep_count,
        "total_count": total,
    }))
}

// ---------------------------------------------------------------- Handlers: Cookies

fn list_cookies(kit: &Kit) -> Reply {
    let rows = match kit.with_db(|c| {
        let mut st = c.prepare("select host, length(cookie), user_agent, updated from extensions_cookies order by host")?;
        let it = st.query_map([], |r| {
            Ok(json!({
                "host": r.get::<_, String>(0)?,
                "length": r.get::<_, i64>(1)?,
                "user_agent": r.get::<_, String>(2)?,
                "updated": r.get::<_, f64>(3)?,
            }))
        })?;
        let mut v = Vec::new();
        for x in it {
            v.push(x?);
        }
        Ok(v)
    }) {
        Ok(v) => v,
        Err(e) => return Reply::err(500, e),
    };
    Reply::ok(json!({ "cookies": rows }))
}

fn put_cookie(kit: &Kit, req: &Request<'_>) -> Reply {
    let raw_host = req.str("host").trim().to_lowercase();
    let host = if raw_host.contains("://") {
        Url::parse(&raw_host).ok().and_then(|u| u.host_str().map(|h| h.to_lowercase())).unwrap_or_default()
    } else {
        raw_host.trim_matches('/').to_string()
    };
    let cookie = req.str("cookie").trim().to_string();
    let ua = req.str("user_agent").trim().to_string();
    if host.is_empty() || !host.contains('.') || host.contains(' ') {
        return Reply::err(400, "Enter a valid site hostname (e.g. www.royalroad.com).");
    }
    if cookie.is_empty() {
        return Reply::err(400, "Paste a non-empty cookie string.");
    }
    let ts = crate::store::now();
    if let Err(e) = kit.with_db(|c| {
        c.execute(
            "insert or replace into extensions_cookies (host, cookie, user_agent, updated) values (?1, ?2, ?3, ?4)",
            rusqlite::params![host, cookie, ua, ts],
        )
        .map(|_| ())
    }) {
        return Reply::err(500, e);
    }
    Reply::ok(json!({ "host": host, "updated": ts }))
}

fn delete_cookie(kit: &Kit, req: &Request<'_>) -> Reply {
    let host = req.q("host").trim().to_lowercase();
    if host.is_empty() {
        return Reply::err(400, "Provide ?host=...");
    }
    if let Err(e) = kit.with_db(|c| c.execute("delete from extensions_cookies where host = ?1", [&host]).map(|_| ())) {
        return Reply::err(500, e);
    }
    Reply::ok(json!({ "ok": true }))
}

// Unused helper kept cleanly out; silence nothing needed.
#[allow(dead_code)]
fn _keep_segment_doc_ref(d: &Doc) -> segment::Doc {
    to_segment_doc(d)
}

// ---------------------------------------------------------------- Tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::{AiConfig, AppState};
    use crate::plugins;
    use std::sync::Mutex as StdMutex;
    use tempfile::TempDir;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    static TEST_SERIAL: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

    struct MockHttp {
        routes: StdMutex<HashMap<String, HttpRes>>,
        seen: StdMutex<Vec<(String, Vec<(String, String)>)>>,
    }

    impl MockHttp {
        fn new() -> Arc<Self> {
            Arc::new(Self { routes: StdMutex::new(HashMap::new()), seen: StdMutex::new(Vec::new()) })
        }
        fn add(&self, url: &str, status: u16, content_type: &str, body: impl Into<Vec<u8>>) {
            self.routes.lock().unwrap().insert(
                url.to_string(),
                HttpRes { status, url: url.to_string(), content_type: content_type.into(), body: body.into() },
            );
        }
    }

    impl Http for MockHttp {
        fn send<'a>(&'a self, req: HttpReq) -> BoxFuture<'a, Result<HttpRes, String>> {
            let routes = self.routes.lock().unwrap();
            let hit = routes.get(&req.url).cloned();
            self.seen.lock().unwrap().push((req.url.clone(), req.headers.clone()));
            Box::pin(async move {
                hit.ok_or_else(|| format!("unmocked url: {}", req.url))
            })
        }
    }

    fn test_kit() -> (TempDir, Kit) {
        let dir = TempDir::new().unwrap();
        let state = AppState::new(dir.path().to_path_buf()).unwrap().into_shared();
        let kit = Kit::new(state);
        kit.execute_schema(SCHEMA).unwrap();
        (dir, kit)
    }

    async fn call(kit: &Kit, method: &str, path: &str, query: &[(&str, &str)], body: Value) -> (u16, Value) {
        let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
        let q: HashMap<String, String> = query.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let r = plugins::route(kit, "extensions", Request { method, parts, query: &q, body: &body, files: Vec::new() })
            .await
            .expect("extensions registered");
        (r.status, r.json)
    }

    async fn wait_job(kit: &Kit, job_id: &str) -> crate::store::JobRow {
        for _ in 0..400 {
            if let Some(j) = kit.store().job(job_id).unwrap() {
                if j.status == "done" || j.status == "error" {
                    return j;
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        panic!("job {job_id} timed out");
    }

    #[test]
    fn tts_webnovel_cleaner_strips_tl_clutter_and_skips_litrpg_stats() {
        let html = r#"
            <p>Translator: DarkVoid</p>
            <p>Support us on Patreon at patreon.com/example for 10 advance chapters!</p>
            <p>The lantern flickered as Mara stepped onto the jetty.</p>
            <p>[Status]</p>
            <p>HP: 140/140 | MP: 95/95 | STR: 28 | AGI: 19</p>
            <p>She tightened her coat against the salt wind.</p>
            <p>Read latest chapters at novelfull.example.com</p>
            <p>Previous Chapter | Table of Contents | Next Chapter</p>
        "#;
        let blocks = clean_chapter_html(html, "Chapter 1", &[], true, true);
        let texts: Vec<&str> = blocks.iter().map(|b| b.text.as_str()).collect();
        assert!(!texts.iter().any(|t| t.contains("Translator")), "{texts:?}");
        assert!(!texts.iter().any(|t| t.contains("Patreon")), "{texts:?}");
        assert!(!texts.iter().any(|t| t.contains("novelfull")), "{texts:?}");
        assert!(!texts.iter().any(|t| t.contains("Previous Chapter")), "{texts:?}");

        let readable: Vec<&str> = blocks.iter().filter(|b| !b.skip).map(|b| b.text.as_str()).collect();
        let skipped: Vec<&str> = blocks.iter().filter(|b| b.skip).map(|b| b.text.as_str()).collect();
        assert_eq!(readable.len(), 2, "{readable:?}");
        assert!(readable[0].contains("Mara stepped onto the jetty"));
        assert!(skipped.iter().any(|t| t.contains("HP: 140")), "stat line must be marked skip: {skipped:?}");
    }

    #[test]
    fn host_scoping_allows_subdomains_and_blocks_cross_domain() {
        assert!(host_allowed_for_site("https://api.royalroad.com/v1/x", "https://www.royalroad.com"));
        assert!(host_allowed_for_site("https://www.royalroad.com/fiction/1", "https://www.royalroad.com"));
        assert!(!host_allowed_for_site("https://evil.example/steal", "https://www.royalroad.com"));
        assert!(!host_allowed_for_site("https://royalroad.com.evil.example/x", "https://www.royalroad.com"));
        assert!(!host_allowed_for_site("http://127.0.0.1:8080/secret", "https://www.royalroad.com"));
    }

    #[test]
    fn opds_1_and_2_parse_acquisitions_and_search_links() {
        let atom = br#"<?xml version="1.0" encoding="utf-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <title>My Calibre Shelf</title>
          <link rel="search" href="/opds/search?q={searchTerms}" type="application/atom+xml"/>
          <entry>
            <title>The Starlight Sea</title>
            <author><name>A. Author</name></author>
            <summary>A voyage across glass water.</summary>
            <link rel="http://opds-spec.org/image" href="/covers/1.jpg" type="image/jpeg"/>
            <link rel="http://opds-spec.org/acquisition" href="/books/1.epub" type="application/epub+zip"/>
          </entry>
        </feed>"#;
        let f1 = parse_opds(atom, "https://books.example/opds").unwrap();
        assert_eq!(f1.title, "My Calibre Shelf");
        assert_eq!(f1.items.len(), 1);
        assert_eq!(f1.items[0].acquisition_url, "https://books.example/books/1.epub");
        assert_eq!(f1.items[0].cover, "https://books.example/covers/1.jpg");

        let opds2 = br#"{
          "metadata": { "title": "OPDS2 Shelf" },
          "publications": [{
            "metadata": { "title": "Night Harbour", "author": { "name": "K. Writer" } },
            "images": [{ "href": "/img/nh.png" }],
            "links": [{ "rel": "http://opds-spec.org/acquisition", "href": "/dl/nh.epub", "type": "application/epub+zip" }]
          }]
        }"#;
        let f2 = parse_opds(opds2, "https://shelf.example/opds.json").unwrap();
        assert_eq!(f2.title, "OPDS2 Shelf");
        assert_eq!(f2.items.len(), 1);
        assert_eq!(f2.items[0].author, "K. Writer");
        assert_eq!(f2.items[0].acquisition_url, "https://shelf.example/dl/nh.epub");
    }

    #[tokio::test]
    async fn full_declarative_lifecycle_lazy_stream_sync_queue_and_migrate() {
        let _guard = TEST_SERIAL.lock().await;
        let (_dir, kit) = test_kit();
        let mock = MockHttp::new();
        *TEST_HTTP.lock().unwrap() = Some(mock.clone());

        let spec = json!({
            "id": "demo-novels",
            "name": "Demo Novels",
            "site": "https://novels.example",
            "popular": {
                "url": "https://novels.example/popular?page={page}",
                "item": ".card", "title": ".title a", "url_sel": ".title a", "author": ".by"
            },
            "search": {
                "url": "https://novels.example/search?q={query}&page={page}",
                "item": ".card", "title": ".title a", "url_sel": ".title a", "author": ".by"
            },
            "novel": {
                "title": "h1", "author": ".author", "summary": ".desc",
                "chapter_item": "ul.toc li", "chapter_title": "a", "chapter_url": "a"
            },
            "chapter": { "content": ".ch-body", "title": "h2", "remove": [".ad-box"] }
        });
        let (st, inst) = call(&kit, "POST", "sources/install", &[], json!({ "spec": spec })).await;
        assert_eq!(st, 200, "{inst}");
        let sid = inst["source"]["id"].as_str().unwrap().to_string();

        mock.add(
            "https://novels.example/popular?page=1",
            200,
            "text/html",
            r#"<div class="card"><div class="title"><a href="/n/1">Ash &amp; Tide</a></div><span class="by">Sora</span></div>"#,
        );
        let (st, br) = call(&kit, "GET", &format!("browse/{sid}"), &[("mode", "popular")], json!(null)).await;
        assert_eq!(st, 200, "{br}");
        assert_eq!(br["items"][0]["title"], "Ash & Tide");

        mock.add(
            "https://novels.example/n/1",
            200,
            "text/html",
            r#"<h1>Ash &amp; Tide</h1><div class="author">Sora</div><div class="desc">A chronicle.</div>
               <ul class="toc">
                 <li><a href="/n/1/c1">Chapter 1</a></li>
                 <li><a href="/n/1/c2">Chapter 2</a></li>
                 <li><a href="/n/1/c3">Chapter 3</a></li>
               </ul>"#,
        );
        mock.add(
            "https://novels.example/n/1/c1",
            200,
            "text/html",
            r#"<h2>Chapter 1</h2><div class="ch-body"><div class="ad-box">BUY NOW</div><p>Translator: Bob</p><p>First chapter prose.</p></div>"#,
        );
        mock.add(
            "https://novels.example/n/1/c2",
            200,
            "text/html",
            r#"<h2>Chapter 2</h2><div class="ch-body"><p>Second chapter prose.</p></div>"#,
        );
        mock.add(
            "https://novels.example/n/1/c3",
            200,
            "text/html",
            r#"<h2>Chapter 3</h2><div class="ch-body"><p>Third chapter prose.</p></div>"#,
        );

        // Add novel loading ONLY the first chapter lazily (1 of 3)
        let (st, r) = call(
            &kit,
            "POST",
            "novels/add",
            &[],
            json!({ "source_id": sid, "url": "https://novels.example/n/1", "initial_chapters": 1, "auto_queue": true }),
        )
        .await;
        assert_eq!(st, 200, "{r}");
        let job = wait_job(&kit, r["job"].as_str().unwrap()).await;
        assert_eq!(job.status, "done", "{job:?}");
        let doc_id = job.result.clone();

        // Add a bookmark on para 0 to verify lazy load-more preserves it!
        kit.store().add_bookmark(&doc_id, 0, 0, "Keep me").unwrap();
        let (_, before_body) = kit.doc(&doc_id).unwrap();
        assert_eq!(before_body.chapters.len(), 1);
        assert!(!before_body.paras.iter().any(|p| p.text.contains("BUY NOW")));
        assert!(!before_body.paras.iter().any(|p| p.text.contains("Translator")));

        // Lazy load-more: fetch chapter 2
        let (st, m) = call(&kit, "POST", &format!("novels/{doc_id}/load-more"), &[], json!({ "count": 1 })).await;
        assert_eq!(st, 200, "{m}");
        let mjob = wait_job(&kit, m["job"].as_str().unwrap()).await;
        assert_eq!(mjob.status, "done", "{mjob:?}");
        let (_, after_body) = kit.doc(&doc_id).unwrap();
        assert_eq!(after_body.chapters.len(), 2);
        assert_eq!(kit.store().bookmarks(&doc_id).unwrap().len(), 1, "bookmark must survive load-more");

        // Sync TOC when chapter 4 releases -> auto-queues into Up next!
        mock.add(
            "https://novels.example/n/1",
            200,
            "text/html",
            r#"<h1>Ash &amp; Tide</h1><ul class="toc">
                 <li><a href="/n/1/c1">Chapter 1</a></li>
                 <li><a href="/n/1/c2">Chapter 2</a></li>
                 <li><a href="/n/1/c3">Chapter 3</a></li>
                 <li><a href="/n/1/c4">Chapter 4</a></li>
               </ul>"#,
        );
        let (st, sy) = call(&kit, "POST", &format!("novels/{doc_id}/sync"), &[], json!({})).await;
        assert_eq!(st, 200, "{sy}");
        assert_eq!(sy["added"], 1);
        assert_eq!(sy["total_count"], 4);
        assert_eq!(sy["queued"], true);
        let q_items = kit.kv_get("queue", "items").unwrap();
        assert!(q_items.as_array().unwrap().iter().any(|x| x["doc"] == doc_id));

        // Cross-source migration preserves the 2 loaded chapters and rebinds chapters 3-5
        let (st, mig) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/migrate"),
            &[],
            json!({
                "new_source_id": sid,
                "new_novel_url": "https://novels.example/mirror/1",
                "new_chapters": [
                    { "title": "Ch 1", "url": "https://novels.example/mirror/1/c1" },
                    { "title": "Ch 2", "url": "https://novels.example/mirror/1/c2" },
                    { "title": "Ch 3", "url": "https://novels.example/mirror/1/c3" },
                    { "title": "Ch 4", "url": "https://novels.example/mirror/1/c4" },
                    { "title": "Ch 5", "url": "https://novels.example/mirror/1/c5" }
                ]
            }),
        )
        .await;
        assert_eq!(st, 200, "{mig}");
        assert_eq!(mig["loaded_count"], 2);
        assert_eq!(mig["total_count"], 5);
        let (_, nv) = call(&kit, "GET", &format!("novels/{doc_id}"), &[], json!(null)).await;
        assert_eq!(nv["chapters"][2]["url"], "https://novels.example/mirror/1/c3");

        *TEST_HTTP.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn lnreader_repo_install_and_host_scoped_proxy_enforcement() {
        let _guard = TEST_SERIAL.lock().await;
        let (_dir, kit) = test_kit();
        let mock = MockHttp::new();
        *TEST_HTTP.lock().unwrap() = Some(mock.clone());

        let repo_url = "https://raw.githubusercontent.com/example/lnreader-plugins/main/plugins.min.json";
        mock.add(
            repo_url,
            200,
            "application/json",
            r#"[{
                "id": "mocknovel",
                "name": "MockNovel",
                "site": "https://mocknovel.example",
                "lang": "English",
                "version": "1.2.0",
                "url": "https://raw.githubusercontent.com/example/lnreader-plugins/main/mocknovel.js"
            }]"#,
        );
        mock.add(
            "https://raw.githubusercontent.com/example/lnreader-plugins/main/mocknovel.js",
            200,
            "application/javascript",
            "exports.default = { id: 'mocknovel', name: 'MockNovel' };",
        );
        mock.add(
            "https://mocknovel.example/list",
            200,
            "text/html",
            "<html><body>OK</body></html>",
        );

        let (st, rep) = call(&kit, "POST", "repos", &[], json!({ "url": repo_url })).await;
        assert_eq!(st, 200, "{rep}");
        assert_eq!(rep["repo"]["kind"], "lnreader");
        let repo_id = rep["repo"]["id"].as_str().unwrap().to_string();

        let (st, inst) = call(&kit, "POST", "sources/install", &[], json!({ "repo_id": repo_id, "source_id": "mocknovel" })).await;
        assert_eq!(st, 200, "{inst}");
        let sid = inst["source"]["id"].as_str().unwrap().to_string();

        // Script is served back to the sandboxed worker
        let (st, sc) = call(&kit, "GET", &format!("sources/{sid}/script"), &[], json!(null)).await;
        assert_eq!(st, 200, "{sc}");
        assert!(sc["code"].as_str().unwrap().contains("mocknovel"));

        // Save host cookie and verify proxy sends it on same-domain request
        let (st, _) = call(&kit, "PUT", "cookies", &[], json!({ "host": "mocknovel.example", "cookie": "cf_clearance=abc" })).await;
        assert_eq!(st, 200);
        let (st, px) = call(&kit, "POST", "proxy", &[], json!({ "source_id": sid, "url": "https://mocknovel.example/list" })).await;
        assert_eq!(st, 200, "{px}");
        assert!(px["body"].as_str().unwrap().contains("OK"));
        let seen = mock.seen.lock().unwrap();
        let req_hdrs = &seen.last().unwrap().1;
        assert!(req_hdrs.iter().any(|(k, v)| k.eq_ignore_ascii_case("cookie") && v == "cf_clearance=abc"));
        drop(seen);

        // Cross-domain request from plugin is strictly blocked with 403!
        let (st, _) = call(&kit, "POST", "proxy", &[], json!({ "source_id": sid, "url": "https://evil.example/steal" })).await;
        assert_eq!(st, 403);

        // Worker ingest creates a clean Lorelei doc + TOC row
        let (st, ing) = call(
            &kit,
            "POST",
            "novels/add",
            &[],
            json!({
                "source_id": sid,
                "novel_url": "https://mocknovel.example/n/42",
                "title": "Moonlit Spire",
                "author": "Rin",
                "chapters": [
                    { "title": "Ch 1", "url": "https://mocknovel.example/n/42/1" },
                    { "title": "Ch 2", "url": "https://mocknovel.example/n/42/2" }
                ],
                "initial_html": [
                    { "index": 0, "title": "Ch 1", "html": "<p>The spire rose above the fog.</p>" }
                ]
            }),
        )
        .await;
        assert_eq!(st, 200, "{ing}");
        assert_eq!(ing["loaded_count"], 1);
        assert_eq!(ing["total_count"], 2);
        let doc_id = ing["doc"]["id"].as_str().unwrap();
        let (st, lm) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/load-more"),
            &[],
            json!({
                "chapters_html": [
                    { "index": 1, "title": "Ch 2", "html": "<p>A bell tolled at midnight.</p>" }
                ]
            }),
        )
        .await;
        assert_eq!(st, 200, "{lm}");
        assert_eq!(lm["added"], 1);
        assert_eq!(lm["loaded_count"], 2);
        assert_eq!(lm["doc_chap"], 1);

        *TEST_HTTP.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn fast_start_at_chapter_sequential_stream_jump_and_dedup() {
        let _guard = TEST_SERIAL.lock().await;
        let (_dir, kit) = test_kit();
        let mock = MockHttp::new();
        *TEST_HTTP.lock().unwrap() = Some(mock.clone());

        let spec = json!({
            "id": "fast-novels",
            "name": "Fast Novels",
            "site": "https://fast.example",
            "novel": {
                "title": "h1", "author": ".by",
                "chapter_item": "ul li", "chapter_title": "a", "chapter_url": "a"
            },
            "chapter": { "content": ".body", "title": "h2", "remove": [] }
        });
        let (st, inst) = call(&kit, "POST", "sources/install", &[], json!({ "spec": spec })).await;
        assert_eq!(st, 200, "{inst}");
        let sid = inst["source"]["id"].as_str().unwrap().to_string();

        for i in 1..=5 {
            mock.add(
                &format!("https://fast.example/book/c{i}"),
                200,
                "text/html",
                format!("<h2>Chapter {i}</h2><div class='body'><p>Prose for chapter {i}.</p></div>"),
            );
        }

        // Start directly at Chapter 3 (index 2) with fast=true & cached TOC -> zero job polling!
        let chapters: Vec<Value> = (1..=5)
            .map(|i| json!({ "title": format!("Chapter {i}"), "url": format!("https://fast.example/book/c{i}") }))
            .collect();
        let (st, r) = call(
            &kit,
            "POST",
            "novels/add",
            &[],
            json!({
                "source_id": sid,
                "url": "https://fast.example/book",
                "title": "Skybridge",
                "author": "K. Lin",
                "chapters": chapters,
                "initial_chapters": 1,
                "start_index": 2,
                "fast": true
            }),
        )
        .await;
        assert_eq!(st, 200, "{r}");
        assert_eq!(r["started_at"], 2);
        assert_eq!(r["loaded_count"], 1);
        assert_eq!(r["total_count"], 5);
        let doc_id = r["doc_id"].as_str().unwrap().to_string();

        // Repeat add deduplicates instead of creating a twin
        let (st, dup) = call(
            &kit,
            "POST",
            "novels/add",
            &[],
            json!({ "source_id": sid, "url": "https://fast.example/book/", "initial_chapters": 1, "fast": true }),
        )
        .await;
        assert_eq!(st, 200, "{dup}");
        assert_eq!(dup["existing"], true);
        assert_eq!(dup["doc_id"], doc_id);

        // Next sequential load-more with NO from_index must stream Chapter 4 (index 3), NOT Chapter 1!
        let (st, lm) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/load-more"),
            &[],
            json!({ "count": 1, "fast": true }),
        )
        .await;
        assert_eq!(st, 200, "{lm}");
        assert_eq!(lm["added"], 1);
        assert_eq!(lm["doc_chap"], 1);
        let (_, body) = kit.doc(&doc_id).unwrap();
        assert_eq!(body.chapters.len(), 2);
        assert_eq!(body.chapters[0].title, "Chapter 3");
        assert_eq!(body.chapters[1].title, "Chapter 4");

        // Jump on-demand back to Chapter 1 (index 0) with fast=true -> appends as doc_chap 2
        let (st, jmp) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/load-more"),
            &[],
            json!({ "count": 1, "from_index": 0, "fast": true }),
        )
        .await;
        assert_eq!(st, 200, "{jmp}");
        assert_eq!(jmp["added"], 1);
        assert_eq!(jmp["doc_chap"], 2);

        // Jumping to already-loaded Chapter 3 returns doc_chap=0 immediately with added=0
        let (st, hit) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/load-more"),
            &[],
            json!({ "count": 1, "from_index": 2, "fast": true }),
        )
        .await;
        assert_eq!(st, 200, "{hit}");
        assert_eq!(hit["added"], 0);
        assert_eq!(hit["doc_chap"], 0);

        *TEST_HTTP.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn resolve_url_and_batch_install_with_lang_filter() {
        let _guard = TEST_SERIAL.lock().await;
        let (_dir, kit) = test_kit();
        let mock = MockHttp::new();
        *TEST_HTTP.lock().unwrap() = Some(mock.clone());

        let repo_url = "https://repo.example/plugins.min.json";
        mock.add(
            repo_url,
            200,
            "application/json",
            r#"[
                { "id": "alpha", "name": "Alpha", "site": "https://alpha.example", "lang": "English", "version": "1.0.0", "url": "https://repo.example/alpha.js" },
                { "id": "beta",  "name": "Beta",  "site": "https://beta.example",  "lang": "Japanese", "version": "1.0.0", "url": "https://repo.example/beta.js" }
            ]"#,
        );
        mock.add("https://repo.example/alpha.js", 200, "application/javascript", "exports.default = { id: 'alpha' };");
        mock.add("https://repo.example/beta.js", 200, "application/javascript", "exports.default = { id: 'beta' };");

        let (st, rep) = call(&kit, "POST", "repos", &[], json!({ "url": repo_url })).await;
        assert_eq!(st, 200, "{rep}");
        let repo_id = rep["repo"]["id"].as_str().unwrap().to_string();

        // Catalog returns language counts and filters by normalized language
        let (st, cat) = call(&kit, "GET", &format!("repos/{repo_id}/catalog"), &[("lang", "en")], json!(null)).await;
        assert_eq!(st, 200, "{cat}");
        assert_eq!(cat["items"].as_array().unwrap().len(), 1);
        assert_eq!(cat["items"][0]["id"], "alpha");
        assert_eq!(cat["langs"][0]["code"], "en");

        // Resolve URL for an uninstalled plugin inside a saved repo -> installable!
        let (st, res) = call(&kit, "POST", "resolve-url", &[], json!({ "url": "https://alpha.example/book/99" })).await;
        assert_eq!(st, 200, "{res}");
        assert_eq!(res["kind"], "installable");
        assert_eq!(res["source_id"], "alpha");

        // Resolve URL for a built-in source (Royal Road) -> source
        let (st, rr) = call(&kit, "POST", "resolve-url", &[], json!({ "url": "https://www.royalroad.com/fiction/1/test" })).await;
        assert_eq!(st, 200, "{rr}");
        assert_eq!(rr["kind"], "source");
        assert_eq!(rr["source"]["id"], "builtin:royalroad");

        // Resolve URL for plugins.min.json -> repo
        let (st, rp) = call(&kit, "POST", "resolve-url", &[], json!({ "url": "https://cdn.example/plugins.min.json" })).await;
        assert_eq!(st, 200, "{rp}");
        assert_eq!(rp["kind"], "repo");

        // Batch install both plugins in one call
        let (st, bi) = call(
            &kit,
            "POST",
            "sources/install-batch",
            &[],
            json!({ "repo_id": repo_id, "source_ids": ["alpha", "beta"] }),
        )
        .await;
        assert_eq!(st, 200, "{bi}");
        assert_eq!(bi["installed"].as_array().unwrap().len(), 2);
        assert_eq!(bi["failed"].as_array().unwrap().len(), 0);

        // Now resolve-url matches the newly installed alpha source directly
        let (st, res2) = call(&kit, "POST", "resolve-url", &[], json!({ "url": "https://alpha.example/book/99" })).await;
        assert_eq!(st, 200, "{res2}");
        assert_eq!(res2["kind"], "source");

        *TEST_HTTP.lock().unwrap() = None;
    }

    #[test]
    fn max_batch_chapters_is_fifty() {
        assert_eq!(MAX_BATCH_CHAPTERS, 50);
    }

    #[tokio::test]
    async fn new_chapters_tracking_seen_and_load_more_reset() {
        let _guard = TEST_SERIAL.lock().await;
        let (_dir, kit) = test_kit();
        let mock = MockHttp::new();
        *TEST_HTTP.lock().unwrap() = Some(mock.clone());

        let repo_url = "https://updates.example/plugins.min.json";
        mock.add(
            repo_url,
            200,
            "application/json",
            r#"[{
                "id": "updnovel",
                "name": "UpdNovel",
                "site": "https://updnovel.example",
                "lang": "en",
                "version": "1.0.0",
                "url": "https://updates.example/updnovel.js"
            }]"#,
        );
        mock.add("https://updates.example/updnovel.js", 200, "application/javascript", "exports.default = { id: 'updnovel' };");

        let (st, rep) = call(&kit, "POST", "repos", &[], json!({ "url": repo_url })).await;
        assert_eq!(st, 200, "{rep}");
        let repo_id = rep["repo"]["id"].as_str().unwrap().to_string();
        let (st, inst) = call(&kit, "POST", "sources/install", &[], json!({ "repo_id": repo_id, "source_id": "updnovel" })).await;
        assert_eq!(st, 200, "{inst}");
        let sid = inst["source"]["id"].as_str().unwrap().to_string();

        let (st, ing) = call(
            &kit,
            "POST",
            "novels/add",
            &[],
            json!({
                "source_id": sid,
                "novel_url": "https://updnovel.example/n/7",
                "title": "River Lantern",
                "chapters": [
                    { "title": "Ch 1", "url": "https://updnovel.example/n/7/1" },
                    { "title": "Ch 2", "url": "https://updnovel.example/n/7/2" }
                ],
                "initial_html": [
                    { "index": 0, "title": "Ch 1", "html": "<p>Opening lantern prose.</p>" }
                ]
            }),
        )
        .await;
        assert_eq!(st, 200, "{ing}");
        let doc_id = ing["doc_id"].as_str().unwrap().to_string();

        let (st, nv0) = call(&kit, "GET", &format!("novels/{doc_id}"), &[], json!(null)).await;
        assert_eq!(st, 200, "{nv0}");
        assert_eq!(nv0["new_chapters"], 0);
        assert_eq!(kit.doc(&doc_id).unwrap().0["extra"]["extensions"]["new_chapters"], 0);

        // Sync finds 2 new chapters -> new_chapters increments and mirrors to doc.extra.extensions
        let (st, sy) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/sync"),
            &[],
            json!({
                "chapters": [
                    { "title": "Ch 1", "url": "https://updnovel.example/n/7/1" },
                    { "title": "Ch 2", "url": "https://updnovel.example/n/7/2" },
                    { "title": "Ch 3", "url": "https://updnovel.example/n/7/3" },
                    { "title": "Ch 4", "url": "https://updnovel.example/n/7/4" }
                ]
            }),
        )
        .await;
        assert_eq!(st, 200, "{sy}");
        assert_eq!(sy["added"], 2);
        assert_eq!(sy["new_chapters"], 2);
        let (_, nv1) = call(&kit, "GET", &format!("novels/{doc_id}"), &[], json!(null)).await;
        assert_eq!(nv1["new_chapters"], 2);
        let (_, list1) = call(&kit, "GET", "novels", &[], json!(null)).await;
        assert_eq!(list1["novels"][0]["new_chapters"], 2);
        assert_eq!(kit.doc(&doc_id).unwrap().0["extra"]["extensions"]["new_chapters"], 2);

        // POST /seen resets new_chapters to 0 and mirrors to doc.extra.extensions
        let (st, seen) = call(&kit, "POST", &format!("novels/{doc_id}/seen"), &[], json!({})).await;
        assert_eq!(st, 200, "{seen}");
        assert_eq!(seen["new_chapters"], 0);
        let (_, nv2) = call(&kit, "GET", &format!("novels/{doc_id}"), &[], json!(null)).await;
        assert_eq!(nv2["new_chapters"], 0);
        assert_eq!(kit.doc(&doc_id).unwrap().0["extra"]["extensions"]["new_chapters"], 0);

        // Sync adds 1 more chapter, then load-more resets new_chapters back to 0
        let (st, sy2) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/sync"),
            &[],
            json!({
                "chapters": [
                    { "title": "Ch 1", "url": "https://updnovel.example/n/7/1" },
                    { "title": "Ch 2", "url": "https://updnovel.example/n/7/2" },
                    { "title": "Ch 3", "url": "https://updnovel.example/n/7/3" },
                    { "title": "Ch 4", "url": "https://updnovel.example/n/7/4" },
                    { "title": "Ch 5", "url": "https://updnovel.example/n/7/5" }
                ]
            }),
        )
        .await;
        assert_eq!(st, 200, "{sy2}");
        assert_eq!(sy2["new_chapters"], 1);

        let (st, lm) = call(
            &kit,
            "POST",
            &format!("novels/{doc_id}/load-more"),
            &[],
            json!({
                "chapters_html": [
                    { "index": 1, "title": "Ch 2", "html": "<p>Second chapter prose.</p>" }
                ]
            }),
        )
        .await;
        assert_eq!(st, 200, "{lm}");
        assert_eq!(lm["added"], 1);
        let (_, nv3) = call(&kit, "GET", &format!("novels/{doc_id}"), &[], json!(null)).await;
        assert_eq!(nv3["new_chapters"], 0);
        assert_eq!(kit.doc(&doc_id).unwrap().0["extra"]["extensions"]["new_chapters"], 0);

        *TEST_HTTP.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn translate_lang_persistence_and_doc_extra_mirror() {
        let _guard = TEST_SERIAL.lock().await;
        let (_dir, kit) = test_kit();
        let mock = MockHttp::new();
        *TEST_HTTP.lock().unwrap() = Some(mock.clone());

        let spec = json!({
            "id": "tr-novels",
            "name": "TR Novels",
            "site": "https://tr.example",
            "novel": {
                "title": "h1", "author": ".by",
                "chapter_item": "ul li", "chapter_title": "a", "chapter_url": "a"
            },
            "chapter": { "content": ".body", "title": "h2", "remove": [] }
        });
        let (st, inst) = call(&kit, "POST", "sources/install", &[], json!({ "spec": spec })).await;
        assert_eq!(st, 200, "{inst}");
        let sid = inst["source"]["id"].as_str().unwrap().to_string();

        mock.add(
            "https://tr.example/book/c1",
            200,
            "text/html",
            "<h2>Chapter 1</h2><div class='body'><p>The wind stirred the reeds.</p></div>",
        );

        let (st, r) = call(
            &kit,
            "POST",
            "novels/add",
            &[],
            json!({
                "source_id": sid,
                "url": "https://tr.example/book",
                "title": "Wind Reeds",
                "chapters": [{ "title": "Chapter 1", "url": "https://tr.example/book/c1" }],
                "initial_chapters": 1,
                "fast": true,
                "translate_lang": "es"
            }),
        )
        .await;
        assert_eq!(st, 200, "{r}");
        let doc_id = r["doc_id"].as_str().unwrap().to_string();

        let (st, nv) = call(&kit, "GET", &format!("novels/{doc_id}"), &[], json!(null)).await;
        assert_eq!(st, 200, "{nv}");
        assert_eq!(nv["translate_lang"], "es");
        let (_, list) = call(&kit, "GET", "novels", &[], json!(null)).await;
        assert_eq!(list["novels"][0]["translate_lang"], "es");
        let (meta, _) = kit.doc(&doc_id).unwrap();
        assert_eq!(meta["extra"]["extensions"]["translate_lang"], "es");
        assert_eq!(meta["extra"]["lang"], "es");

        // Patch updates translate_lang and mirrors into doc.extra & doc.extra.lang
        let (st, patched) = call(&kit, "PATCH", &format!("novels/{doc_id}"), &[], json!({ "translate_lang": "ja" })).await;
        assert_eq!(st, 200, "{patched}");
        assert_eq!(patched["translate_lang"], "ja");
        let (meta2, _) = kit.doc(&doc_id).unwrap();
        assert_eq!(meta2["extra"]["extensions"]["translate_lang"], "ja");
        assert_eq!(meta2["extra"]["lang"], "ja");

        // Invalid language code is rejected cleanly with 400
        let (st, _) = call(&kit, "PATCH", &format!("novels/{doc_id}"), &[], json!({ "translate_lang": "klingon" })).await;
        assert_eq!(st, 400);

        // Clearing translate_lang disables it cleanly
        let (st, cleared) = call(&kit, "PATCH", &format!("novels/{doc_id}"), &[], json!({ "translate_lang": "" })).await;
        assert_eq!(st, 200, "{cleared}");
        assert_eq!(cleared["translate_lang"], "");
        let (meta3, _) = kit.doc(&doc_id).unwrap();
        assert_eq!(meta3["extra"]["extensions"]["translate_lang"], "");

        *TEST_HTTP.lock().unwrap() = None;
    }

    #[tokio::test]
    async fn maybe_translate_chapter_translates_and_preserves_skipped_blocks() {
        let (_d1, kit_plain) = test_kit();
        let blocks = vec![
            Block::p("First line."),
            Block::p("HP: 100 | MP: 50").skipped(),
            Block::p("Second line."),
        ];
        // Without an LLM configured, chapter passes through untouched.
        let (t0, b0) = maybe_translate_chapter(&kit_plain, "Chapter 1".into(), blocks.clone(), "es").await;
        assert_eq!(t0, "Chapter 1");
        assert_eq!(b0[0].text, "First line.");
        assert!(b0[1].skip);

        // With an LLM endpoint configured, title + non-skipped blocks are translated in place.
        let server = MockServer::start().await;
        let inner = json!({ "translations": ["ES: Chapter 1", "ES: First line.", "ES: Second line."] });
        Mock::given(method("POST"))
            .and(path("/chat/completions"))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "choices": [{ "message": { "content": serde_json::to_string(&inner).unwrap() } }]
            })))
            .mount(&server)
            .await;

        let dir = TempDir::new().unwrap();
        let state = AppState::new(dir.path().to_path_buf()).unwrap().into_shared();
        state.secrets.set("ai_api_key", "test-key").unwrap();
        *state.ai.write().unwrap() = AiConfig { base_url: server.uri(), model: "test-model".into() };
        let kit_ai = Kit::new(state);

        let (t1, b1) = maybe_translate_chapter(&kit_ai, "Chapter 1".into(), blocks, "es").await;
        assert_eq!(t1, "ES: Chapter 1");
        assert_eq!(b1[0].text, "ES: First line.");
        assert!(!b1[0].skip);
        assert_eq!(b1[1].text, "HP: 100 | MP: 50", "skipped blocks stay untouched");
        assert!(b1[1].skip);
        assert_eq!(b1[2].text, "ES: Second line.");
        assert!(!b1[2].skip);
    }
}
