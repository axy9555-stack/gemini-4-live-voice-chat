# Gemini 4 Live 语音聊天

基于 Google Gemini 4 Live 的实时语音聊天应用：语音对话 + 同声传译。

- **语音对话**：`gemini-4-live`，6 种音色可选，可随时打断，实时转写，通话计时，波形显示。
- **同声传译**：`gemini-4-live-translate`，7 种语言互译（中文 / English / 日本語 / 한국어 / Español / Français / Deutsch），只输出译文朗读。
- **打字也能聊**：没开麦克风时，打字走服务端文字模型；翻译模式下打字只做文字翻译。
- **安全模型**：API Key 只在服务端环境变量 `GEMINI_API_KEY` 里。每次通话由服务端签发一张一次性锁定令牌（仅用 1 次，30 分钟过期，1 分钟内必须建会话），浏览器凭令牌直连 Google 的 Constrained WebSocket，原始 Key 不进前端、不进仓库。

## 申请 API Key

1. 打开 [Google AI Studio](https://aistudio.google.com/)，用 Google 账号登录。
2. 点 **Get API key** → **Create API key**，新建一个 Key。
3. 把 Key 填进本地 `.env`（见下）。不要把 Key 发给任何人，也不要提交进仓库。

## 本地运行

```bash
git clone https://github.com/axy9555-stack/gemini-4-live-voice-chat.git
cd gemini-4-live-voice-chat
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# 编辑 .env，填入 GEMINI_API_KEY=你的 Key
python3 server.py
```

打开 http://localhost:8000 ，点「开始通话」说话即可。页面顶部会显示服务端 Key 与两个模型的可用状态。

## 接口说明

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/` | GET | 前端单页（纯静态，无构建步骤） |
| `/api/health` | GET | 检查 Key 与 `gemini-4-live` / `gemini-4-live-translate` 是否可达，不花音频费用 |
| `/api/token` | POST | 签发一次性锁定令牌。Body：`{"mode": "chat" \| "translate", "voice": "Puck", "targetLanguage": "en", "systemInstruction": "..."}` |
| `/api/text` | POST | 打字聊天。Body：`{"mode": "chat" \| "translate", "text": "...", "targetLanguage": "en"}` |

令牌锁定内容：对话模式锁定 `model=gemini-4-live` + `responseModalities=AUDIO` + 音色 + 人设 + 输入/输出转写；翻译模式锁定 `model=gemini-4-live-translate` + `translationConfig.targetLanguageCode` + `echoTargetLanguage=false`。令牌 `uses=1`，30 分钟过期。

打字聊天说明：`gemini-4-live` 不支持 `generateContent`，所以 `/api/text` 依次 fallback `gemini-3.8-flash` → `gemini-3.5-flash-lite`。

## 免费档限额

以下为 Google 免费档的公开限额（按项目计，不是按 Key）：

- Gemini 4 Live：65K tokens / 分钟
- Gemini 4 Live Translate：20K tokens / 分钟
- 纯音频会话最长 15 分钟，超时请重新开始通话

超限会返回 429，请稍后再试。免费档内容可能被 Google 用于改进产品，生产使用请开通付费档。

## 安全提醒

- **绝不提交真实 Key**：`.env` 已被 `.gitignore` 忽略，只提交 `.env.example`（只有 `GEMINI_API_KEY=` 占位）。
- 不要把 Key 写进前端代码、README、Issue 或聊天记录。
- 令牌一次一用、30 分钟过期；发现令牌泄露只需重新生成，不用换 Key。

## 参考

- Google 官方示例：[google-gemini/gemini-live-api-examples](https://github.com/google-gemini/gemini-live-api-examples)（`gemini-live-ephemeral-tokens-websocket`，服务端签发一次性令牌、前端直连 Constrained WebSocket 的思路；前端按本项目需求重写）
- Gemini Live API 文档：https://ai.google.dev/gemini-api/docs/live-api
