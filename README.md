# Wiki Local

Filesystem-first browser wiki for local markdown vaults. The app serves a browser UI over local project folders, watches incoming source notes, and can use AI helpers to draft, reorganize, and maintain wiki pages.

This branch is intentionally architecture-only: it contains the app runtime, service files, tests, and setup templates. It does not include private vault markdown, transcripts, resources, generated pages, or media.

## Architecture

- `server.js` is the Express app and API surface.
- `public/` is the browser client.
- `lib/` contains shared server-side modules for parsing, write coordination, AI helpers, routing, and import orchestration.
- `scripts/watch.py` watches incoming markdown sources and routes them into configured projects.
- `scripts/projects.json` is the local project registry. Point each project at a Syncthing-backed folder or another local markdown vault.
- `plugins/agent-workbench/skills/` contains reusable local workers used by the YouTube/audio/transcript import paths.
- `wiki-browser.service` and `wiki-browser.system.service` are systemd service examples.

## Requirements

- Linux or macOS with a normal shell
- Node.js 20+
- Python 3
- Syncthing, if you want phone or cross-device capture
- Optional: Codex CLI or compatible AI runtime for AI-assisted actions
- Optional: `ffmpeg`, `yt-dlp`, and `whisper.cpp` for audio and YouTube transcript workflows

## Install

```bash
git clone https://github.com/mwuhahaha/WikiMe.git wiki-local
cd wiki-local
git checkout wiki-local-architecture
npm install
```

Edit `scripts/projects.json` and replace the example project with your own local vault path.

Create the project folder if it does not exist:

```bash
mkdir -p /garage/wiki-local/example-wiki/wiki /garage/wiki-local/example-wiki/raw/sources
```

Start the browser app:

```bash
npm start
```

Open `http://localhost:3080`.

## Syncthing Setup

Syncthing is the intended way to move captured markdown from a phone or another machine into the local wiki without putting private content in Git.

1. Install Syncthing on the server/laptop and the capture device.
2. Create a shared folder on the server, for example `/garage/wiki-local/example-wiki`.
3. Share that folder with the capture device.
4. On the capture device, save voice-note transcripts or markdown captures into `raw/sources/`.
5. Keep Git pointed at this app repository only. Do not commit the Syncthing vault folders unless you intentionally create a separate private content repo.

The app reads project paths from `scripts/projects.json`, so Syncthing can own the vault directory while Git owns only the runtime.

## Services

For a user service on port `3080`, edit `WorkingDirectory` in `wiki-browser.service` to the checkout path first:

```bash
mkdir -p ~/.config/systemd/user
cp wiki-browser.service ~/.config/systemd/user/wiki-browser.service
systemctl --user daemon-reload
systemctl --user enable --now wiki-browser.service
```

For a system service on port `80`, edit `wiki-browser.system.service` first and set `User`, `WorkingDirectory`, `PATH`, `CODEX_NODE_BIN`, and `CODEX_JS` for your machine. Then:

```bash
sudo cp wiki-browser.system.service /etc/systemd/system/wiki-browser.service
sudo systemctl daemon-reload
sudo systemctl enable --now wiki-browser.service
```

## Watcher

Run the watcher in a second terminal or service if you want new files under `raw/sources/` to be ingested automatically:

```bash
python3 scripts/watch.py
```

## Configuration

Common environment variables:

- `PORT`: HTTP port. Defaults to `3080` for the sample user service.
- `CODEX_NODE_BIN`: Node binary used by Codex-based AI tasks.
- `CODEX_JS`: Codex CLI JavaScript entrypoint.
- `YOUTUBE_IMPORT_TMP_ROOT`: temp root for durable YouTube import runs.

## Tests

```bash
npm test
```

Some integration paths require optional local tools or AI credentials. Core parsing, routing, rendering, and write-coordination tests run without private wiki content.
