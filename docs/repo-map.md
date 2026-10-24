# Repository map

Each session starts with a short outline of the project: its source files and the names they define (classes, functions, exports and routes), the most used and most recently changed first. The agent uses it to find the right file without opening many others first.

```text
routes/web.php: GET /users UserController@index, POST /users UserController@store
app/Models/User.php: class User extends Authenticatable[posts, roles]
src/billing/invoice.py: class Invoice(Model)[total, send], render_invoice()
src/session/prompt.ts: ns SessionPrompt, loop(), type PromptInput
```

## What is in it

- TypeScript and JavaScript: exported functions, classes, types, enums and namespaces, Express or Hono style routes, and Next.js `page` and `route` files with their path.
- PHP and Laravel: the routes of `routes/*.php` with their controller and action, classes (models, controllers and the rest) with their public methods, traits, interfaces and enums.
- Python: classes with their public methods, functions, Flask and FastAPI routes, and Django `urls.py` entries.

The files come from git: tracked files and new files, without what `.gitignore` leaves out. Outside a git repository, a folder with a project file (`package.json`, `composer.json`, `pyproject.toml`, `requirements.txt` and the like) is read with its `.gitignore` files; your home folder is never read this way. Dependency, build and cache folders are always skipped: `node_modules`, `vendor`, `dist`, `build`, `.next`, `__pycache__`, `.venv`, `storage`, `bootstrap/cache` and the like, as well as minified and generated files.

## Size

The map takes 2,000 tokens for a small project and at most 5,000 for a large one. A larger project gets a coarser map: a line with its main folders and how many source files each holds, then the most used files with fewer names each. The last line says how many files were left out.

## When it is read

The map is part of the stable start of every request, after the project memory, so it is cached with the rest of that text. It is built at the first request of a session and kept for every request of the same turn. When you send the next message, it is rebuilt from the files that changed since (the others are not read again), and the new map is used only when the code changed a lot: a file it lists was deleted or renamed, or more than a fifth of its lines differ. Small changes keep the previous map, and the cache with it. After the conversation is compacted, the map is built again.

## Commands and settings

`/map` shows the map for the current folder, one entry per file, with a search: type part of a path or a name. Its first entry gives the size and the state.

| setting | effect |
|---|---|
| `"repo_map": { "enabled": false }` in `rafikicode.json` | no map |
| `"repo_map": { "max_tokens": 3000 }` | the largest size of the map, from 500 to 20,000 tokens (default 5,000) |
| `RAFIKICODE_REPO_MAP=0` (or `off`, `false`) | no map for this run; `1`, `on` or `true` turns it on. Wins over the config |

When project files are not trusted (`RAFIKICODE_DISABLE_PROJECT_CONFIG`), the map is not built.
