#!/bin/bash
# Installe le mode 100 % local de Copilote Live (macOS ou Linux, une seule fois) :
#   - whisper.cpp compilé avec son serveur (transcription) + modèle Whisper large-v3-turbo (~550 Mo)
#   - Ollama + modèle « copilote » (réponses), basé sur qwen3:8b (~5 Go) — voir Modelfile
# Variables facultatives : COPILOTE_BASE=qwen3:4b (machine avec 8 Go de RAM)
set -euo pipefail
cd "$(dirname "$0")"
WHISPER_TAG=v1.9.6
WM=models/ggml-large-v3-turbo-q5_0.bin
OS=$(uname -s)

need() { command -v "$1" >/dev/null 2>&1; }
step() { printf '\n==> %s\n' "$1"; }

step "Outils de compilation"
if [ "$OS" = Darwin ]; then
  xcode-select -p >/dev/null 2>&1 || { echo "Installe d'abord les outils Xcode : xcode-select --install"; exit 1; }
  need brew || { echo "Homebrew est nécessaire : https://brew.sh"; exit 1; }
  need cmake || brew install cmake
  need ollama || brew install ollama
else
  for t in git cmake make g++ curl; do need "$t" || { echo "Installe d'abord : $t (ex. sudo apt install git cmake build-essential curl)"; exit 1; }; done
  need ollama || { echo "Installation d'Ollama (script officiel ollama.com)…"; curl -fsSL https://ollama.com/install.sh | sh; }
fi

step "whisper.cpp $WHISPER_TAG (serveur de transcription)"
if [ ! -x vendor/whisper.cpp/build/bin/whisper-server ]; then
  rm -rf vendor/whisper.cpp
  git clone --depth 1 --branch "$WHISPER_TAG" https://github.com/ggml-org/whisper.cpp vendor/whisper.cpp
  cmake -S vendor/whisper.cpp -B vendor/whisper.cpp/build -DCMAKE_BUILD_TYPE=Release -DWHISPER_BUILD_SERVER=ON -DWHISPER_BUILD_TESTS=OFF
  cmake --build vendor/whisper.cpp/build --config Release -j --target whisper-server
fi

step "Modèle Whisper large-v3-turbo"
mkdir -p models
if [ ! -f "$WM" ]; then
  curl -L --fail -o "$WM.part" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin
  mv "$WM.part" "$WM"
fi

step "Ollama + modèle « copilote »"
if ! curl -s http://127.0.0.1:11434/api/tags >/dev/null; then
  nohup ollama serve >/dev/null 2>&1 &
  for _ in $(seq 1 30); do curl -s http://127.0.0.1:11434/api/tags >/dev/null && break; sleep 0.5; done
fi
BASE=${COPILOTE_BASE:-$(awk '/^FROM/{print $2}' Modelfile)}
ollama pull "$BASE"
sed "s|^FROM .*|FROM $BASE|" Modelfile > .Modelfile.tmp
ollama create copilote -f .Modelfile.tmp
rm -f .Modelfile.tmp

printf '\n✅ Mode local prêt. Lance ./start.sh puis choisis « 100 %% local » dans Réglages.\n'
