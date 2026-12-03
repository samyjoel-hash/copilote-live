#!/bin/bash
# Lance Copilote Live : petit serveur local + ouverture dans le navigateur.
# Si le mode local est installé (setup-local.sh), démarre aussi Whisper et Ollama.
cd "$(dirname "$0")"
PORT=8765
WS=vendor/whisper.cpp/build/bin/whisper-server
WM=models/ggml-large-v3-turbo-q5_0.bin
listening() { curl -s -o /dev/null "http://127.0.0.1:$1/" 2>/dev/null; }
if [ -x "$WS" ] && [ -f "$WM" ]; then
  listening 8178 || nohup "$WS" -m "$WM" --host 127.0.0.1 --port 8178 >/dev/null 2>&1 &
  if command -v ollama >/dev/null && ! listening 11434; then nohup ollama serve >/dev/null 2>&1 & fi
fi
if ! listening $PORT; then
  nohup python3 -I server.py >/dev/null 2>&1 &
  sleep 0.7
fi
URL="http://localhost:$PORT/"
if [ "$(uname -s)" = Darwin ]; then open -a "Google Chrome" "$URL" 2>/dev/null || open "$URL"
else xdg-open "$URL" >/dev/null 2>&1 || echo "Ouvre $URL dans Chrome"; fi
