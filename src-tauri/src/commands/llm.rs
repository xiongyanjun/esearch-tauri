//! 大模型（AI 提问 / 识图）：配置持久化 + 对话。
//!
//! 配置单独存 `llm.json`（与 hotkey 的 `settings.json` 分开，避免互相覆盖）。
//! 网络请求放在 Rust 侧（reqwest）而非 WebView `fetch`：
//! ① 规避浏览器 CORS 限制；② API 密钥不经过页面网络层。
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

/// 大模型配置（OpenAI 兼容接口）。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct LlmConfig {
    /// 形如 `https://api.openai.com/v1`（含版本段）。
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub system_prompt: String,
    /// 「AI 识图」使用的提示词；留空则用内置默认提示词。
    #[serde(default)]
    pub image_prompt: String,
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("llm.json"))
}

fn read_config(app: &AppHandle) -> LlmConfig {
    config_path(app)
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// 读取当前大模型配置（供主窗界面回填表单）。
#[tauri::command]
pub fn get_llm_config(app: AppHandle) -> LlmConfig {
    read_config(&app)
}

/// 保存大模型配置到 `llm.json`。
#[tauri::command]
pub fn set_llm_config(app: AppHandle, config: LlmConfig) -> Result<(), String> {
    let path = config_path(&app).ok_or("无法定位配置目录")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    fs::write(path, json).map_err(|e| e.to_string())
}

fn endpoint(base: &str, suffix: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        suffix.trim_start_matches('/')
    )
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn with_auth(req: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
    let k = key.trim();
    if k.is_empty() {
        req
    } else {
        req.bearer_auth(k)
    }
}

fn truncate(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

#[derive(Deserialize)]
struct ChatResp {
    choices: Vec<Choice>,
}

#[derive(Deserialize)]
struct Choice {
    message: ChatMsg,
}

#[derive(Deserialize)]
struct ChatMsg {
    #[serde(default)]
    content: Option<String>,
}

/// 读取并校验配置，返回 (url, cfg)。
fn chat_target(app: &AppHandle) -> Result<(String, LlmConfig), String> {
    let cfg = read_config(app);
    if cfg.base_url.trim().is_empty() {
        return Err("未配置大模型 API 地址（请在「设置 › AI 服务」中填写）".into());
    }
    if cfg.model.trim().is_empty() {
        return Err("未填写模型名称（请在「设置 › AI 服务」中填写）".into());
    }
    let url = endpoint(&cfg.base_url, "chat/completions");
    Ok((url, cfg))
}

/// 发一次非流式对话请求并取出助手回复文本。
async fn chat(url: &str, cfg: &LlmConfig, messages: Vec<serde_json::Value>) -> Result<String, String> {
    let body = serde_json::json!({
        "model": cfg.model,
        "messages": messages,
        "stream": false,
    });
    let resp = with_auth(client().post(url), &cfg.api_key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("请求大模型失败: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("HTTP {status}: {}", truncate(&text, 300)));
    }
    let parsed: ChatResp = serde_json::from_str(&text)
        .map_err(|e| format!("响应解析失败: {e}；原始响应: {}", truncate(&text, 300)))?;
    let content = parsed
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .unwrap_or_default();
    if content.trim().is_empty() {
        return Err(format!("模型返回空内容；原始响应: {}", truncate(&text, 300)));
    }
    Ok(content)
}

fn system_message(cfg: &LlmConfig) -> Option<serde_json::Value> {
    if cfg.system_prompt.trim().is_empty() {
        None
    } else {
        Some(serde_json::json!({ "role": "system", "content": cfg.system_prompt }))
    }
}

/// 把用户文本发给已配置的大模型，返回助手回复文本。
#[tauri::command]
pub async fn llm_chat(app: AppHandle, user_text: String) -> Result<String, String> {
    let (url, cfg) = chat_target(&app)?;
    let mut messages: Vec<serde_json::Value> = Vec::new();
    if let Some(sys) = system_message(&cfg) {
        messages.push(sys);
    }
    messages.push(serde_json::json!({ "role": "user", "content": user_text }));
    chat(&url, &cfg, messages).await
}

/// 多轮对话：前端传入完整的 OpenAI 兼容消息数组（role + content，可含 image_url），
/// 这里只在最前面补上设置里的 system prompt，其余原样转发。
/// 用于「AI 识图 / AI 回答」结果窗口里的连续追问。
#[tauri::command]
pub async fn llm_chat_messages(
    app: AppHandle,
    messages: Vec<serde_json::Value>,
) -> Result<String, String> {
    if messages.is_empty() {
        return Err("消息为空".into());
    }
    let (url, cfg) = chat_target(&app)?;
    let mut all: Vec<serde_json::Value> = Vec::new();
    if let Some(sys) = system_message(&cfg) {
        all.push(sys);
    }
    all.extend(messages);
    chat(&url, &cfg, all).await
}

/// 从模型返回里解析出与输入等长的译文数组。
///
/// 兼容三种常见返回：纯 JSON 数组、```json 代码块、数组外夹带说明文字；
/// 单行输入时若 JSON 解析失败，直接按纯文本处理。
fn parse_translated(raw: &str, n: usize) -> Result<Vec<String>, String> {
    let mut s = raw.trim();
    if let Some(rest) = s.strip_prefix("```json") {
        s = rest.trim_start();
    } else if let Some(rest) = s.strip_prefix("```") {
        s = rest.trim_start();
    }
    if let Some(rest) = s.strip_suffix("```") {
        s = rest.trim_end();
    }

    let as_array = |t: &str| -> Option<Vec<String>> {
        serde_json::from_str::<Vec<String>>(t)
            .ok()
            .filter(|v| v.len() == n)
    };

    if let Some(v) = as_array(s) {
        return Ok(v);
    }
    // 数组外夹了说明文字：取第一个 [ 到最后一个 ] 之间。
    if let (Some(a), Some(b)) = (s.find('['), s.rfind(']')) {
        if b > a {
            if let Some(v) = as_array(&s[a..=b]) {
                return Ok(v);
            }
        }
    }
    // 退而求其次：模型按行返回纯文本。
    let by_line: Vec<String> = s
        .lines()
        .map(|l| l.trim().trim_matches('"').trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if by_line.len() == n {
        return Ok(by_line);
    }
    if n == 1 && !s.is_empty() {
        return Ok(vec![s.trim().trim_matches('"').trim().to_string()]);
    }
    Err(format!(
        "翻译结果格式不正确（需要 {n} 行，实际 {} 行）；原始返回: {}",
        by_line.len(),
        truncate(raw, 300)
    ))
}

/// 逐行翻译截图里识别出的文字（保持行数与顺序），返回等长的译文数组。
///
/// 用户方向：`zh2en` 中译英（默认）/ `en2zh` 英译中。
/// 行之间共享一次请求，让模型有上下文；返回数组与 OCR 行框一一对应，便于原位覆盖。
#[tauri::command]
pub async fn llm_translate(
    app: AppHandle,
    lines: Vec<String>,
    direction: String,
) -> Result<Vec<String>, String> {
    let lines: Vec<String> = lines
        .into_iter()
        .map(|l| l.trim().to_string())
        .collect();
    if lines.is_empty() {
        return Ok(Vec::new());
    }
    let (from, to) = match direction.as_str() {
        "en2zh" => ("English", "Simplified Chinese"),
        _ => ("Chinese (Simplified)", "English"),
    };
    let n = lines.len();
    let (url, cfg) = chat_target(&app)?;
    let system = format!(
        "You are a professional translation engine. The user sends a JSON array of {n} text \
lines captured from one screenshot, in reading order. Translate every line from {from} to {to}.\n\
Rules:\n\
- Return ONLY a JSON array of exactly {n} strings, in the same order as the input.\n\
- Do not merge, split, skip, reorder, or add items.\n\
- Translate each line in the context of the whole array; keep the result natural and concise.\n\
- Preserve numbers, names, URLs, code, and punctuation.\n\
- Output no explanations, no markdown, no code fences."
    );
    let user = serde_json::to_string(&lines).map_err(|e| e.to_string())?;
    let messages = vec![
        serde_json::json!({ "role": "system", "content": system }),
        serde_json::json!({ "role": "user", "content": user }),
    ];
    let raw = chat(&url, &cfg, messages).await?;
    parse_translated(&raw, n)
}

/// 识图结果：回答文本 + 实际使用的提示词（前端续聊时要原样放回历史）。
#[derive(Serialize)]
pub struct ImageReply {
    pub answer: String,
    pub prompt: String,
}

/// 把截图（PNG 的 base64）发给已配置的**视觉**大模型识别，返回回答与提示词。
///
/// 需要所选模型支持图像输入（OpenAI 兼容的 `image_url` 内容块），
/// 例如 gpt-4o / qwen-vl / gemini 等；纯文本模型会返回接口错误。
#[tauri::command]
pub async fn llm_chat_image(
    app: AppHandle,
    image_b64: String,
    prompt: String,
    // 界面语言：内置默认识图提示词按它选择中 / 英文。
    lang: String,
) -> Result<ImageReply, String> {
    if image_b64.trim().is_empty() {
        return Err("图片为空".into());
    }
    let (url, cfg) = chat_target(&app)?;
    let mut messages: Vec<serde_json::Value> = Vec::new();
    if let Some(sys) = system_message(&cfg) {
        messages.push(sys);
    }
    // 优先用调用方传入的提示词；否则用配置里的「识图提示词」；都没有则按界面语言用内置默认。
    let prompt = if !prompt.trim().is_empty() {
        prompt
    } else if !cfg.image_prompt.trim().is_empty() {
        cfg.image_prompt.clone()
    } else {
        match lang.as_str() {
            "en" => "Read this screenshot: extract all text in it (keep order and line breaks), then briefly describe the content."
            .to_string(),
            _ => "请识别这张截图：先完整提取其中的文字（保持原有顺序与分行），再简要说明画面内容。"
                .to_string(),
        }
    };
    let data_url = format!("data:image/png;base64,{image_b64}");
    messages.push(serde_json::json!({
        "role": "user",
        "content": [
            { "type": "text", "text": prompt.clone() },
            { "type": "image_url", "image_url": { "url": data_url } }
        ]
    }));
    let answer = chat(&url, &cfg, messages).await?;
    Ok(ImageReply { answer, prompt })
}
