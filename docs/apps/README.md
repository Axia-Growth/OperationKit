# Apps: how to add one

An app is one folder in `apps/`. It holds a settings file (`app.json`) and a
static UI (HTML, CSS, JS). It has **no server code of its own**. The UI runs in
the browser and talks to the **App API**, which the server scopes to that app
and to one workspace.

Adding or changing an app never touches core code. The server reads the
`apps/` folder on each request, so a new or changed app shows up without a
restart.

The example app is `apps/hello-app/`. The tests use it.

## Folder layout

```
apps/
  hello-app/           the slug: lowercase letters, digits and dashes
    app.json           required
    index.html         the page served at /apps/hello-app/
    app.js, style.css  any other static files, in sub-folders if you like
```

The server looks for `apps/` at the repo root (next to its own source, or at
the install's repo checkout). Set `CC_APPS_DIR` to use another folder. On a
Docker install the compose file mounts the repo's `apps/` folder read-only at
`/app/apps` and sets `CC_APPS_DIR=/app/apps`, so a normal update is enough for
a new app to appear. App data
is kept in `<data folder>/apps-data/<slug>/<workspace>/`; set
`CC_APPS_DATA_DIR` to move it.

## app.json

```json
{
  "name": "Hello App",
  "icon": "👋",
  "workspaces": ["operationkit"],
  "agents": ["operation-kit-dev"],
  "secrets": ["HELLO_APP_API_KEY"],
  "allowed_hosts": ["api.example.com"]
}
```

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | Shown under Apps. 60 characters max. |
| `icon` | no | An emoji or one or two letters. |
| `description` | no | One line, 200 characters max. |
| `workspaces` | yes, at least one | The workspaces that may use the app. |
| `agents` | no | The chat agents the app may open a side thread with. |
| `secrets` | no | **Names** of workspace secrets the app may use. Never a value. |
| `allowed_hosts` | no | The only outbound hosts the app may call. Exact host names: no `https://`, port, path or `*`. |

Any other field makes the app invalid. An invalid app is skipped, is never
served, and the server log says why, for example:

```
[apps] skipped app folder "my-app": allowed_hosts has an entry that is not allowed: "https://api.example.com/x"
```

## Who can open an app

- The app is served at `/apps/<slug>/`, on the same address as the rest of the
  product, behind the same sign-in.
- Only a person signed in to the browser who is a member of one of the app's
  workspaces can open it or call its API. Everyone else gets "No such app".
  API keys and card sessions cannot use apps.
- The person finds it under **Apps** in the sidebar and in the phone account
  menu. Each app opens in its own browser tab. **Apps** is only shown to people
  who have at least one app.
- Static files: `app.json`, dotfiles, anything outside the folder and unknown
  file types are not served.

## The App API

All calls are same-origin `fetch` calls with the sign-in cookie. Every call
except the first two needs `workspace` (in the query, or in the JSON body for
POST): one workspace that both the app and the person are in.

| Call | What it does |
|---|---|
| `GET /api/apps` | The apps this person may use. |
| `GET /api/apps/<slug>` | This app: name, icon, the person's workspaces for it, agents, secret names, allowed hosts. |
| `GET /api/apps/<slug>/storage?workspace=` | The app's keys in this workspace. |
| `GET` / `PUT` / `DELETE /api/apps/<slug>/storage/<key>?workspace=` | Read, write (`{"value": …}`) or delete one JSON value. 256 KB per value, 500 keys. |
| `GET /api/apps/<slug>/files?workspace=` | The app's files in this workspace. |
| `GET` / `PUT` / `DELETE /api/apps/<slug>/files/<name>?workspace=` | Read (returns `content_base64`), write (`{"text": …}` or `{"content_base64": …}`) or delete one file. 1 MB per file, 200 files. |
| `POST /api/apps/<slug>/threads` | Open a side thread: `{"workspace", "agent", "title"}`. |
| `GET /api/apps/<slug>/threads?workspace=` | The side threads this person opened from this app in this workspace. |
| `POST /api/apps/<slug>/http` | An outbound HTTPS call with secrets filled in on the server. |

Keys and file names are plain names: letters, digits, `.`, `_` and `-`,
starting with a letter or digit.

### Storage and files

An app reads and writes only its own data for the current workspace. Another
app, or the same app in another workspace, sees nothing of it.

```js
const q = '?workspace=operationkit'
await fetch('/api/apps/hello-app/storage/note' + q, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ value: 'remember this' }),
})
const { value } = await (await fetch('/api/apps/hello-app/storage/note' + q)).json()
```

### Side thread with a chat agent

The app may open a side thread only with an agent that `app.json` lists, that
may work in that workspace, and that the person may already chat with.

```js
const res = await fetch('/api/apps/hello-app/threads', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ workspace: 'operationkit', agent: 'operation-kit-dev', title: 'Draft a post' }),
})
const { thread_id, messages_url } = await res.json()
```

The thread is an ordinary side thread of that person with that agent. To talk
in it, use the existing chat agent API with the `thread_id`:
`POST <messages_url>` with `{"text": "…", "thread_id": <thread_id>}` and
`GET <messages_url>?thread_id=<thread_id>` to read. The person also sees the
thread on the Agents page.

### Outbound HTTPS with secrets

Write `{{secret:NAME}}` where the secret goes. The server fills it in, sends
the request, and blanks the value out of the reply before the browser sees it.

```js
const res = await fetch('/api/apps/hello-app/http', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    workspace: 'operationkit',
    method: 'GET',
    url: 'https://api.example.com/v1/items',
    headers: { Authorization: 'Bearer {{secret:HELLO_APP_API_KEY}}' },
  }),
})
const { status, body } = await res.json()
```

Rules:

- `https` only, to a host in `allowed_hosts`. No port, no sign-in in the URL.
- Only secrets named in `secrets`. The value used is the current workspace's.
- The secret must be saved in **Settings → Secrets** for that workspace, and
  its allowed hosts there must include the host too. `app.json` can only narrow
  what the workspace allows, never widen it.
- A request must use at least one secret. A plain public fetch is not proxied.
- The value never reaches the browser, a file or a log.

## Trust

An app's page runs on the same address as the product, with the sign-in of the
person who opened it. The App API limits what the App API does; it does not
fence in the page's own JavaScript, which could call other product routes the
person may already use. So only put apps you trust in `apps/`: adding a folder
there is a decision of whoever runs the server, the same as installing code.

## What an app cannot do

- Run its own server code.
- Read another app's data, or another workspace's data.
- Talk to an agent, call a host or use a secret that `app.json` does not list.
- Give anyone access they do not already have.
