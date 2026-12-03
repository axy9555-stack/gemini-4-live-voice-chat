/* Gemini 4 Live voice chat — plain static frontend, no build step.
 *
 * Flow: POST /api/token -> one-time locked token -> browser opens the
 * Constrained WebSocket directly to Google. The raw API key never
 * reaches this page. Audio in: 16 kHz PCM. Audio out: 24 kHz PCM.
 */
"use strict";

const WS_URL =
  "wss://generativelanguage.googleapis.com/ws/" +
  "google.ai.generativelanguage.v1beta.GenerativeService" +
  ".BidiGenerateContentConstrained";
const SETTINGS_KEY = "gemini4live.settings.v1";

const $ = (id) => document.getElementById(id);
const els = {
  health: $("health"),
  tabChat: $("tab-chat"),
  tabTranslate: $("tab-translate"),
  voice: $("voice"),
  langField: $("lang-field"),
  targetLang: $("target-lang"),
  personaField: $("persona-field"),
  systemInstruction: $("system-instruction"),
  callBtn: $("call-btn"),
  timer: $("timer"),
  callState: $("call-state"),
  wave: $("wave"),
  transcript: $("transcript"),
  textInput: $("text-input"),
  sendBtn: $("send-btn"),
  exportBtn: $("export-btn"),
  clearBtn: $("clear-btn"),
};

let mode = "chat";
let ws = null;
let micStream = null;
let audioCtx = null; // 16 kHz capture context
let playCtx = null; // 24 kHz playback context
let processor = null;
let analyser = null;
let playQueue = []; // queued Int16Array chunks
let playing = false;
let nextPlayTime = 0;
let timerId = null;
let startedAt = null;
let waveRaf = null;
const log = []; // {role, text, time}

const settings = loadSettings();
applySettings();

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch {
    return {};
  }
}
function saveSettings() {
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      voice: els.voice.value,
      targetLang: els.targetLang.value,
      systemInstruction: els.systemInstruction.value,
      mode,
    })
  );
}
function applySettings() {
  if (settings.voice) els.voice.value = settings.voice;
  if (settings.targetLang) els.targetLang.value = settings.targetLang;
  if (settings.systemInstruction)
    els.systemInstruction.value = settings.systemInstruction;
  if (settings.mode === "translate") setMode("translate");
}
[els.voice, els.targetLang, els.systemInstruction].forEach((el) =>
  el.addEventListener("change", saveSettings)
);

/* ---------- health ---------- */
fetch("/api/health")
  .then((r) => r.json())
  .then((d) => {
    if (d.status === "ok") {
      els.health.textContent = "服务端 Key 正常 · 两个模型可达";
      els.health.className = "health health-ok";
    } else {
      els.health.textContent = "服务端未就绪：" + (d.error || d.status);
      els.health.className = "health health-bad";
    }
  })
  .catch(() => {
    els.health.textContent = "无法连接服务端";
    els.health.className = "health health-bad";
  });

/* ---------- mode ---------- */
function setMode(next) {
  mode = next;
  const isTranslate = next === "translate";
  els.tabChat.classList.toggle("active", !isTranslate);
  els.tabTranslate.classList.toggle("active", isTranslate);
  els.tabChat.setAttribute("aria-selected", String(!isTranslate));
  els.tabTranslate.setAttribute("aria-selected", String(isTranslate));
  els.langField.classList.toggle("hidden", !isTranslate);
  els.personaField.classList.toggle("hidden", isTranslate);
  saveSettings();
}
els.tabChat.addEventListener("click", () => setMode("chat"));
els.tabTranslate.addEventListener("click", () => setMode("translate"));

/* ---------- transcript ---------- */
function addBubble(role, text) {
  if (!text) return;
  const div = document.createElement("div");
  div.className = "bubble bubble-" + role;
  div.textContent = text;
  els.transcript.appendChild(div);
  els.transcript.scrollTop = els.transcript.scrollHeight;
  log.push({ role, text, time: new Date().toISOString() });
}
function setStatus(text) {
  els.callState.textContent = text;
}

/* ---------- audio helpers ---------- */
function floatToPcm16(float32) {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}
function base64FromBytes(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + chunk)
    );
  }
  return btoa(binary);
}
function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function pcmBytesToAudioBuffer(bytes) {
  const data = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2);
  const buf = playCtx.createBuffer(1, data.length, 24000);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < data.length; i++) ch[i] = data[i] / 32768;
  return buf;
}
function playChunk(bytes) {
  playQueue.push(bytes);
  if (!playing) drainQueue();
}
function drainQueue() {
  if (!playQueue.length) {
    playing = false;
    return;
  }
  playing = true;
  const bytes = playQueue.shift();
  const buf = pcmBytesToAudioBuffer(bytes);
  const src = playCtx.createBufferSource();
  src.buffer = buf;
  src.connect(playCtx.destination);
  const when = Math.max(nextPlayTime, playCtx.currentTime);
  src.start(when);
  nextPlayTime = when + buf.duration;
  src.onended = drainQueue;
}
function clearPlayback() {
  playQueue = [];
  playing = false;
  nextPlayTime = playCtx ? playCtx.currentTime : 0;
}

/* ---------- waveform ---------- */
function drawWave() {
  const canvas = els.wave;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#e8eef7";
  ctx.fillRect(0, 0, w, h);
  if (!analyser) {
    waveRaf = requestAnimationFrame(drawWave);
    return;
  }
  const data = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteTimeDomainData(data);
  ctx.strokeStyle = "#1a73e8";
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (let x = 0; x < w; x++) {
    const i = Math.floor((x / w) * data.length);
    const y = ((data[i] - 128) / 128) * (h / 2 - 4) + h / 2;
    x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
  }
  ctx.stroke();
  waveRaf = requestAnimationFrame(drawWave);
}

/* ---------- live call ---------- */
function setupMessage() {
  if (mode === "translate") {
    return {
      setup: {
        model: "models/gemini-4-live-translate",
        generationConfig: {
          responseModalities: ["AUDIO"],
          translationConfig: {
            targetLanguageCode: els.targetLang.value,
            echoTargetLanguage: false,
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    };
  }
  const instruction = els.systemInstruction.value.trim();
  return {
    setup: {
      model: "models/gemini-4-live",
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: els.voice.value },
          },
        },
      },
      ...(instruction
        ? { systemInstruction: { parts: [{ text: instruction }] } }
        : {}),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}

async function startCall() {
  els.callBtn.disabled = true;
  setStatus("正在签发一次性令牌…");
  let tokenData;
  try {
    const res = await fetch("/api/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode,
        voice: els.voice.value,
        targetLanguage: els.targetLang.value,
        systemInstruction: els.systemInstruction.value.trim(),
      }),
    });
    tokenData = await res.json();
    if (!res.ok) throw new Error(tokenData.error || "token failed");
  } catch (err) {
    setStatus("签发令牌失败：" + err.message);
    els.callBtn.disabled = false;
    return;
  }
  connectWs(tokenData.token);
}

function connectWs(token) {
  setStatus("正在连接…");
  ws = new WebSocket(WS_URL + "?access_token=" + encodeURIComponent(token));
  ws.onopen = async () => {
    ws.send(JSON.stringify(setupMessage()));
    try {
      await startMic();
    } catch (err) {
      setStatus("麦克风不可用：" + err.message);
      stopCall();
      return;
    }
    setStatus(mode === "translate" ? "传译中 · 请说话" : "通话中 · 请说话");
    els.callBtn.textContent = "结束通话";
    els.callBtn.disabled = false;
    startedAt = Date.now();
    timerId = setInterval(() => {
      const s = Math.floor((Date.now() - startedAt) / 1000);
      els.timer.textContent =
        String(Math.floor(s / 60)).padStart(2, "0") +
        ":" +
        String(s % 60).padStart(2, "0");
      if (s >= 14 * 60 + 30) setStatus("即将达到 15 分钟上限");
    }, 1000);
  };
  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    const content = msg.serverContent;
    if (!content) return;
    if (content.modelTurn && content.modelTurn.parts) {
      for (const part of content.modelTurn.parts) {
        if (part.inlineData && part.inlineData.data) {
          if (!playCtx) playCtx = new AudioContext({ sampleRate: 24000 });
          playChunk(base64ToBytes(part.inlineData.data));
        }
      }
    }
    if (content.inputTranscription && content.inputTranscription.text) {
      addBubble("user", content.inputTranscription.text);
    }
    if (content.outputTranscription && content.outputTranscription.text) {
      addBubble("ai", content.outputTranscription.text);
    }
    if (content.interrupted) clearPlayback();
  };
  ws.onerror = () => setStatus("连接出错，请重试");
  ws.onclose = () => {
    if (els.callBtn.textContent === "结束通话") stopCall();
  };
}

async function startMic() {
  micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  audioCtx = new AudioContext({ sampleRate: 16000 });
  playCtx = playCtx || new AudioContext({ sampleRate: 24000 });
  const source = audioCtx.createMediaStreamSource(micStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  processor = audioCtx.createScriptProcessor(4096, 1, 1);
  source.connect(processor);
  processor.connect(audioCtx.destination);
  processor.onaudioprocess = (e) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const pcm = floatToPcm16(e.inputBuffer.getChannelData(0));
    ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            data: base64FromBytes(new Uint8Array(pcm.buffer)),
            mimeType: "audio/pcm;rate=16000",
          },
        },
      })
    );
  };
  drawWave();
}

function stopMic() {
  if (processor) {
    processor.disconnect();
    processor.onaudioprocess = null;
    processor = null;
  }
  if (micStream) {
    micStream.getTracks().forEach((t) => t.stop());
    micStream = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  analyser = null;
  if (waveRaf) cancelAnimationFrame(waveRaf);
  waveRaf = null;
  const ctx = els.wave.getContext("2d");
  ctx.clearRect(0, 0, els.wave.width, els.wave.height);
}

function stopCall() {
  if (ws) {
    ws.close();
    ws = null;
  }
  stopMic();
  clearPlayback();
  if (timerId) {
    clearInterval(timerId);
    timerId = null;
  }
  els.timer.textContent = "00:00";
  els.callBtn.textContent = "开始通话";
  els.callBtn.disabled = false;
  setStatus("未连接");
}

els.callBtn.addEventListener("click", () => {
  if (ws) stopCall();
  else startCall();
});

/* ---------- typed messages ---------- */
async function sendText(text) {
  const message = (text || els.textInput.value).trim();
  if (!message) return;
  els.textInput.value = "";
  addBubble("user", message);
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [{ role: "user", parts: [{ text: message }] }],
          turnComplete: true,
        },
      })
    );
    return;
  }
  try {
    const res = await fetch("/api/text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode,
        text: message,
        targetLanguage: els.targetLang.value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "text failed");
    addBubble("ai", data.text);
  } catch (err) {
    addBubble("ai", "发送失败：" + err.message);
  }
}
els.sendBtn.addEventListener("click", () => sendText());
els.textInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") sendText();
});
document.querySelectorAll("[data-topic]").forEach((btn) =>
  btn.addEventListener("click", () => sendText(btn.dataset.topic))
);

/* ---------- export / clear ---------- */
els.exportBtn.addEventListener("click", () => {
  if (!log.length) return;
  const text = log
    .map((m) => `[${m.time}] ${m.role === "user" ? "我" : "Gemini"}: ${m.text}`)
    .join("\n");
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "gemini-4-live-chat.txt";
  a.click();
  URL.revokeObjectURL(a.href);
});
els.clearBtn.addEventListener("click", () => {
  els.transcript.innerHTML = "";
  log.length = 0;
});
