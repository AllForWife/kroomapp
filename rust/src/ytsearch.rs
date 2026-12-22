//! 🔎 點歌平板的 YouTube 搜尋，用玩家自己的網路（和 desktop/ytsearch.js 同一套規則）：頁面只給歌名、網址由這裡組；不帶登入資料；
//! YouTube 要求確認（轉去 google.com/sorry、429、403）就停、休息一分鐘，頁面改走伺服器。
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const PER_MIN: usize = 30;
const MAX: usize = 6_000_000;
const MINUTE: Duration = Duration::from_secs(60);

struct Gate {
    rest_until: Option<Instant>,
    at: Vec<Instant>,
}
static GATE: Mutex<Gate> = Mutex::new(Gate { rest_until: None, at: Vec::new() });

/// 這次可以送嗎（一分鐘 30 次、被限流後休息一分鐘）
fn enter() -> bool {
    let Ok(mut g) = GATE.lock() else { return false };
    let now = Instant::now();
    g.at.retain(|t| now.duration_since(*t) < MINUTE);
    if g.rest_until.is_some_and(|t| now < t) || g.at.len() >= PER_MIN {
        return false;
    }
    g.at.push(now);
    true
}
fn no(why: &str) -> Value {
    json!({ "ok": false, "why": why })
}
fn limited() -> Value {
    if let Ok(mut g) = GATE.lock() {
        g.rest_until = Some(Instant::now() + MINUTE);
    }
    no("limited")
}
/// 轉址只跟 YouTube 自己的；異常流量頁（/sorry）與別的網站都不跟
fn follow(from: &reqwest::Url, loc: &str) -> Option<reqwest::Url> {
    let u = from.join(loc).ok()?;
    (u.scheme() == "https" && u.host_str() == Some("www.youtube.com") && !u.path().starts_with("/sorry")).then_some(u)
}
fn results_url(q: &str) -> Option<reqwest::Url> {
    reqwest::Url::parse_with_params("https://www.youtube.com/results", &[("search_query", q), ("sp", "EgIQAQ%3D%3D")]).ok()
}

pub async fn search(raw: &str) -> Value {
    let q: String = raw.trim().chars().take(120).collect();
    if q.is_empty() {
        return no("empty");
    }
    if !enter() {
        return no("limited");
    }
    let Some(mut url) = results_url(&q) else { return no("http") };
    let Ok(client) = reqwest::Client::builder().user_agent(UA).timeout(Duration::from_secs(9)).redirect(reqwest::redirect::Policy::none()).build() else { return no("net") };
    for _ in 0..4 {
        let sent = client.get(url.clone()).header("accept-language", "zh-TW,zh;q=0.9,en;q=0.8").header("cookie", "CONSENT=YES+1; SOCS=CAI").send().await;
        let Ok(r) = sent else { return no("net") };
        let status = r.status().as_u16();
        if status == 429 || status == 403 {
            return limited();
        }
        if (300..400).contains(&status) {
            let next = r.headers().get("location").and_then(|l| l.to_str().ok()).and_then(|l| follow(&url, l));
            let Some(n) = next else { return limited() };
            url = n;
            continue;
        }
        if status != 200 {
            return no("http");
        }
        return match r.text().await {
            Ok(html) if html.len() <= MAX => json!({ "ok": true, "html": html }),
            Ok(_) => no("http"),
            Err(_) => no("net"),
        };
    }
    limited()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redirects_stay_on_youtube() {
        let u = results_url("告白氣球 & x").unwrap();
        assert!(u.as_str().ends_with("&sp=EgIQAQ%253D%253D") && !u.as_str().contains("& "));
        assert!(follow(&u, "/results?search_query=a").is_some());
        for bad in ["https://www.google.com/sorry/index?continue=x", "/sorry/index", "http://www.youtube.com/results", "https://www.youtube.com.evil.example/"] {
            assert!(follow(&u, bad).is_none(), "{bad}");
        }
    }
}
