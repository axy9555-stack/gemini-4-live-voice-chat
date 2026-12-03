#!/usr/bin/env python3
"""Gemini 4 Live voice chat server.

Security model
--------------
The Gemini API key lives only in the server environment variable
``GEMINI_API_KEY`` (or a local ``.env`` file that is never committed).
It is never sent to the browser and never appears in this repository.

The browser never talks to Gemini with the raw key. For each call the
server mints a one-time ephemeral token with
``client.auth_tokens.create`` and locks the session configuration
server-side (``live_connect_constraints``; the SDK locks the whole
constraints object when ``lock_additional_fields`` is omitted).
The browser then connects directly to the Constrained WebSocket:

    wss://generativelanguage.googleapis.com/ws/
      google.ai.generativelanguage.v1beta.GenerativeService
      .BidiGenerateContentConstrained?access_token=<token>

Endpoints
---------
GET  /                 Serve the frontend (frontend/index.html).
GET  /api/health       Check the key and that gemini-4-live and
                       gemini-4-live-translate are reachable.
POST /api/token        Mint a one-time locked token for one call.
POST /api/text         Typed chat (generateContent with fallback),
                       or typed translation in translate mode.
"""

import asyncio
import datetime
import json
import mimetypes
import os

from aiohttp import web
from dotenv import load_dotenv
from google import genai
from google.genai import types

load_dotenv()

PORT = int(os.environ.get("PORT", "8000"))
VOICES = ["Puck", "Charon", "Kore", "Fenrir", "Aoede", "Fola"]
LANGUAGES = {
    "zh-CN": "中文",
    "en": "English",
    "ja": "日本語",
    "ko": "한국어",
    "es": "Español",
    "fr": "Français",
    "de": "Deutsch",
}
DEFAULT_SYSTEM_INSTRUCTION = (
    "You are a friendly voice assistant. Reply in the same language "
    "the user speaks. Keep answers concise and conversational, "
    "suitable for spoken dialogue."
)
TEXT_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash-lite"]

_client = None


def get_client():
    """Build (once) the Gemini client from the server-side key."""
    global _client
    if _client is not None:
        return _client
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY is not set")
    _client = genai.Client(
        api_key=api_key, http_options={"api_version": "v1beta"}
    )
    return _client


async def health(request):
    """GET /api/health: key check + model reachability (no audio cost)."""
    try:
        client = get_client()
    except RuntimeError as exc:
        return web.json_response({"status": "no_key", "error": str(exc)})
    try:
        live = await asyncio.to_thread(
            client.models.get, model="gemini-4-live"
        )
        translate = await asyncio.to_thread(
            client.models.get, model="gemini-4-live-translate"
        )
    except Exception as exc:  # noqa: BLE001 - surface provider errors
        return web.json_response(
            {"status": "error", "error": str(exc)}, status=502
        )
    return web.json_response(
        {
            "status": "ok",
            "gemini_4_live": live.name,
            "gemini_4_live_translate": translate.name,
            "voices": VOICES,
            "languages": LANGUAGES,
        }
    )


def _build_token_config(mode, body):
    """Build the locked LiveConnectConstraints for one call."""
    now = datetime.datetime.now(tz=datetime.timezone.utc)
    if mode == "translate":
        target = body.get("targetLanguage", "en")
        if target not in LANGUAGES:
            raise ValueError(f"unsupported target language: {target}")
        config = types.LiveConnectConfig(
            response_modalities=["AUDIO"],
            translation_config=types.TranslationConfig(
                target_language_code=target,
                echo_target_language=False,
            ),
            input_audio_transcription=types.AudioTranscriptionConfig(),
            output_audio_transcription=types.AudioTranscriptionConfig(),
        )
        return types.CreateAuthTokenConfig(
            uses=1,
            expire_time=now + datetime.timedelta(minutes=30),
            new_session_expire_time=now + datetime.timedelta(minutes=1),
            live_connect_constraints=types.LiveConnectConstraints(
                model="gemini-4-live-translate", config=config
            ),
        ), "gemini-4-live-translate"
    voice = body.get("voice", "Puck")
    if voice not in VOICES:
        raise ValueError(f"unsupported voice: {voice}")
    system_instruction = body.get(
        "systemInstruction", DEFAULT_SYSTEM_INSTRUCTION
    ) or DEFAULT_SYSTEM_INSTRUCTION
    config = types.LiveConnectConfig(
        response_modalities=["AUDIO"],
        speech_config=types.SpeechConfig(
            voice_config=types.VoiceConfig(
                prebuilt_voice_config=types.PrebuiltVoiceConfig(
                    voice_name=voice
                )
            )
        ),
        system_instruction=system_instruction,
        input_audio_transcription=types.AudioTranscriptionConfig(),
        output_audio_transcription=types.AudioTranscriptionConfig(),
    )
    return types.CreateAuthTokenConfig(
        uses=1,
        expire_time=now + datetime.timedelta(minutes=30),
        new_session_expire_time=now + datetime.timedelta(minutes=1),
        live_connect_constraints=types.LiveConnectConstraints(
            model="gemini-4-live", config=config
        ),
    ), "gemini-4-live"


async def create_token(request):
    """POST /api/token: mint a one-time locked token for one call."""
    try:
        body = await request.json()
    except json.JSONDecodeError:
        body = {}
    mode = body.get("mode", "chat")
    if mode not in ("chat", "translate"):
        return web.json_response(
            {"error": "mode must be 'chat' or 'translate'"}, status=400
        )
    try:
        client = get_client()
        token_config, model = _build_token_config(mode, body)
    except (RuntimeError, ValueError) as exc:
        return web.json_response({"error": str(exc)}, status=400)
    try:
        token = await asyncio.to_thread(
            client.auth_tokens.create, config=token_config
        )
    except Exception as exc:  # noqa: BLE001 - surface provider errors
        return web.json_response({"error": str(exc)}, status=502)
    return web.json_response(
        {
            "token": token.name,
            "mode": mode,
            "model": model,
            "expires_in_seconds": 1800,
        }
    )


def _generate_text(client, prompt):
    """generateContent with fallback. gemini-4-live does not support it."""
    last_error = None
    for model in TEXT_MODELS:
        try:
            response = client.models.generate_content(
                model=model, contents=prompt
            )
            if response.text:
                return response.text.strip(), model
        except Exception as exc:  # noqa: BLE001 - try next model
            last_error = exc
    raise RuntimeError(f"all text models failed: {last_error}")


async def text_chat(request):
    """POST /api/text: typed message (no microphone needed).

    Chat mode answers with the text models. Translate mode translates
    the typed text into the target language and returns only that.
    """
    try:
        body = await request.json()
    except json.JSONDecodeError:
        return web.json_response({"error": "invalid JSON"}, status=400)
    text = (body.get("text") or "").strip()
    if not text:
        return web.json_response({"error": "text is required"}, status=400)
    mode = body.get("mode", "chat")
    target = body.get("targetLanguage", "en")
    if mode == "translate":
        if target not in LANGUAGES:
            return web.json_response(
                {"error": f"unsupported target language: {target}"},
                status=400,
            )
        prompt = (
            f"Translate the following text into {LANGUAGES[target]} "
            f"({target}). Return only the translation, no explanation:\n{text}"
        )
    else:
        prompt = text
    try:
        client = get_client()
        answer, model = await asyncio.to_thread(
            _generate_text, client, prompt
        )
    except (RuntimeError, Exception) as exc:  # noqa: BLE001
        return web.json_response({"error": str(exc)}, status=502)
    return web.json_response({"text": answer, "model": model, "mode": mode})


async def serve_static(request):
    """Serve files from frontend/ (index.html by default)."""
    path = request.match_info.get("path", "index.html").lstrip("/")
    if ".." in path or not path:
        return web.Response(text="Invalid path", status=400)
    if path == "/":
        path = "index.html"
    file_path = os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "frontend", path
    )
    if not os.path.isfile(file_path):
        return web.Response(text="File not found", status=404)
    content_type, _ = mimetypes.guess_type(file_path)
    with open(file_path, "rb") as f:
        return web.Response(
            body=f.read(),
            content_type=content_type or "application/octet-stream",
        )


def build_app():
    app = web.Application()
    app.router.add_get("/api/health", health)
    app.router.add_post("/api/token", create_token)
    app.router.add_post("/api/text", text_chat)
    app.router.add_get("/", serve_static)
    app.router.add_get("/{path:.*}", serve_static)
    return app


async def main():
    app = build_app()
    runner = web.AppRunner(app)
    await runner.setup()
    await web.TCPSite(runner, "0.0.0.0", PORT).start()
    print(f"Gemini 4 Live voice chat: http://localhost:{PORT}")
    print("Set GEMINI_API_KEY in .env or the environment before use.")
    while True:
        await asyncio.sleep(3600)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nServer stopped")
