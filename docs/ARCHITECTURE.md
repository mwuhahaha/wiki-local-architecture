# Architecture

Wiki Local keeps application code and private knowledge content separate.

## Runtime Shape

The app is a local Express server with a static browser frontend:

- Browser UI: `public/index.html`, `public/app.js`, `public/modules/`, and `public/styles.css`
- API/server: `server.js`
- Shared modules: `lib/`
- Operational scripts: `scripts/`
- Optional worker skills: `plugins/agent-workbench/skills/`

The server reads markdown projects from paths declared in `scripts/projects.json`. Those paths can live outside this repository, which keeps resource pages, transcripts, recordings, images, and generated wiki content out of Git.

## Project Registry

`scripts/projects.json` is the only required app-to-vault binding. Each entry names a project, its local filesystem path, genre, categories, and guidance used by AI-assisted ingest.

Use absolute paths for local reliability. A common layout is:

```text
/garage/wiki-local/
  example-wiki/
    raw/sources/
    wiki/
```

## Write Coordination

Server-side writes route through `lib/write-coordinator.js` where supported. This avoids avoidable collisions between UI edits, watcher ingest, AI updates, and background jobs.

## Ingest

New source files land under a project's `raw/sources/` directory. `scripts/watch.py` can monitor configured projects and route new source markdown into project wiki pages. Generated wiki pages remain inside the project vault, not inside this app repo.

## AI Helpers

AI features are optional. The app can call local CLI-backed workers for page creation, editing, transcript cleanup, entity correction, and YouTube/audio workflows. Those worker assets live under `plugins/agent-workbench/skills/`.

## Deployment

The expected deployment target is a local machine:

- Node server bound to `localhost` or LAN
- systemd service for persistence
- Syncthing for cross-device source capture and vault sync
- Git for app code only

This keeps the private knowledge base portable without requiring a hosted database or cloud storage layer.
