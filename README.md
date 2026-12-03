# Copilote Live

A real-time conversation copilot that runs in the browser (Chrome). It transcribes the conversation live and suggests what to say, in any language, for:

- job interviews;
- online meetings and calls (Google Meet, Teams, Zoom…);
- presentations, where it answers audience questions using your slides and notes;
- online conferences, webinars and lectures, where it suggests questions to ask;
- client, sales and negotiation calls;
- oral exams and thesis defenses.

You can run it in two modes:

| Mode | What you need | Transcription | Answers |
|---|---|---|---|
| **One key** | a free Groq API key | Whisper large-v3-turbo (Groq) | gpt-oss-120b (Groq) |
| **100 % local** | nothing; everything runs on your computer | Whisper (whisper.cpp) | `copilote` model (Ollama) |

## Features

- **Live transcription**: the browser detects speech itself and cuts the audio at pauses, and Whisper transcribes each piece. The other person (the shared Meet/Teams tab) and you (the microphone) are kept apart.
- **Any language**: Whisper detects the spoken language. Answers come in the language of the conversation, or in one you choose, with an optional translation into your own language.
- **Suggested answers**: an answer starts as soon as the other person stops talking, or even earlier while they are still speaking. In meetings, presentations and conferences it only answers questions.
- **Context**: you can load your CV, a job ad, slides, an agenda, a product sheet or notes (PDF, DOCX or TXT) so that answers match your situation.
- **Learning**: it remembers facts you say about yourself, and tips taken from training videos.
- **Privacy**: the key and your data stay in your browser's `localStorage`. In local mode, nothing leaves your computer.

## Start

```bash
./start.sh             # starts a local server on http://localhost:8765 and opens Chrome (macOS: double-click start.command)
# or
python3 server.py      # then open http://localhost:8765
```

**One-key mode**: paste your Groq key (free at console.groq.com) in the settings panel.

**Local mode** (macOS or Linux, run once):

```bash
./setup-local.sh                          # or: COPILOTE_BASE=qwen3:4b ./setup-local.sh  (8 GB RAM)
./start.sh                                # starts Whisper, Ollama and the app
```

The setup script:
- builds the whisper.cpp server, pinned to a release tag, with Metal on Apple Silicon;
- downloads the Whisper large-v3-turbo model (about 550 MB);
- installs Ollama;
- creates the `copilote` model from `Modelfile`, based on qwen3:8b (about 5 GB).

Then choose "100 % local" in the settings panel. Everything stays on your machine: `server.py` passes audio to whisper.cpp on `127.0.0.1:8178` and prompts to Ollama on `127.0.0.1:11434`, and it only accepts requests from the app itself.

On Windows, run whisper.cpp's `whisper-server` on port 8178 and Ollama by hand, then run `ollama create copilote -f Modelfile`.

Chrome must be allowed to use the microphone and to share the tab's audio.
