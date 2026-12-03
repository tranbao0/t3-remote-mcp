# t3-remote-mcp

`t3-remote-mcp` connects Claude on Apple Watch, iPhone, and web to a local T3 Code server.
It serves T3 Code over Streamable HTTP and OAuth 2.1 with short spoken-friendly responses.

## Requirements

- Node.js 22 or newer
- `pnpm`
- A running local T3 Code server (`0.1.13` or newer)
- Tailscale with Funnel enabled on your tailnet
- A Claude account with custom connectors

## Quickstart

Clone the repository and build the bridge:

```bash
git clone https://github.com/tranbao0/t3-remote-mcp.git
cd t3-remote-mcp
pnpm install
pnpm build
```

### 1. Run guided setup

```bash
node dist/bin.js setup
```

Setup configures your local T3 token, Tailscale Funnel URL, and approval passphrase in `~/.config/t3-remote-mcp/config.json`.
Setup then prints your connector URL:

```text
https://<your-host>.<your-tailnet>.ts.net/mcp
```

If setup uses port 8443 because port 443 already proxies another service, the printed connector URL is `https://<your-host>.<your-tailnet>.ts.net:8443/mcp`.
Save the approval passphrase that setup prints for step 3.

### 2. Start the bridge

```bash
node dist/bin.js start
```

The bridge listens on `http://127.0.0.1:4123` by default.

### 3. Add the connector in Claude

1. Open Claude.
2. Go to **Settings -> Connectors -> Add custom connector**.
3. Paste the connector URL from step 1 (`https://<your-host>.<your-tailnet>.ts.net/mcp` on port 443, or `https://<your-host>.<your-tailnet>.ts.net:8443/mcp` on port 8443).
4. Enter your approval passphrase on the authorization screen.
5. Select **Approve**.

### Verify your setup

Run the diagnostic check:

```bash
node dist/bin.js doctor
```

`doctor` checks config permissions, local T3 connectivity, Tailscale Funnel status, and OAuth metadata endpoints.
Run `node dist/bin.js --help` to list all CLI commands.

## Voice Alerts on Apple Watch and iPhone

Pair the official T3 Code iPhone app (`T3 Code - Remote Claude & more`) so alerts mirror to Apple Watch while two-way voice runs in Claude.

1. Run `t3 connect` on the machine that runs T3 Code.
2. Open **T3 Code - Remote Claude & more** on your iPhone.
3. Pair the app with your T3 Code server.
4. Enable notifications for T3 Code in iPhone Settings.
5. Mirror T3 Code notifications in the Apple Watch app.

## Available Voice Tools

Every tool returns short plain-text replies formatted for voice playback.

| Tool | Access | Description |
| --- | --- | --- |
| `t3_brief` | Read-only | Summarize threads that need attention, active runs, recent failures, and finished work. |
| `t3_list_projects` | Read-only | List your T3 Code projects. |
| `t3_list_threads` | Read-only | List threads across all projects or filter by project, status, or title. |
| `t3_read_thread` | Read-only | Read recent updates and pending questions in a thread. |
| `t3_pull_requests` | Read-only | List pull requests linked to a thread, read pull request details, or inspect failing CI logs. |
| `t3_send_message` | Write | Send a message to a thread in auto, queue, or steer mode. |
| `t3_answer_question` | Write | Answer a pending question in a thread. |
| `t3_launch_thread` | Write | Start a new thread in a project or scratch workspace with optional branch, worktree, or model settings. |
| `t3_organize_thread` | Write | Pin, settle, snooze, archive, mark unread, or flag a thread for reply. |
| `t3_pr_action` | Write | Rerun CI checks, watch or unwatch a pull request, or post a pull request comment. |
| `t3_interrupt_thread` | Destructive | Stop an active run in a thread, or interrupt and restart the thread with a new message. |

## Manual Setup Reference

Use these commands to configure the bridge manually or override saved settings.

### Local T3 session token

Issue a local T3 session token:

```bash
t3 auth session issue --ttl 365d --label t3-remote-mcp --token-only
```

Passing `--token-only` (or `--json`) keeps stdout clean when your `t3` CLI version differs from the running T3 server.
Keep the default scopes so the session includes `access:write`, `orchestration:read`, `orchestration:operate`, `settings:write`, and `source-control:write`.
`t3-remote-mcp` uses this token (`T3_ADMIN_TOKEN`) to mint and renew 30-day full-access MCP tokens automatically.
You can also pass an existing `mcp-client` bearer token directly through `T3_MCP_TOKEN`; the bridge sends a direct token as provided until it expires.
When you omit `T3_MCP_URL`, the bridge discovers the local T3 URL from `~/.t3/userdata/server-runtime.json` (or `$T3CODE_HOME/userdata/server-runtime.json`).

### Configuration and environment variables

The bridge reads saved settings from `~/.config/t3-remote-mcp/config.json` (directory mode `0700`, file mode `0600`).
Environment variables override saved values from `config.json`:

| Variable | Description |
| --- | --- |
| `T3_REMOTE_PUBLIC_ORIGIN` | Public HTTPS origin matching your Funnel port: `https://<your-host>.<your-tailnet>.ts.net` on port 443, or `https://<your-host>.<your-tailnet>.ts.net:8443` on port 8443. |
| `T3_REMOTE_LISTEN_HOST` | Local bind host (default `127.0.0.1`). |
| `T3_REMOTE_LISTEN_PORT` | Local bind port (default `4123`). |
| `T3_MCP_URL` | Local T3 Code `/mcp` endpoint override. |
| `T3_ADMIN_TOKEN` | Local T3 session token that mints and renews full-access MCP tokens. |
| `T3_MCP_TOKEN` | Direct local T3 `mcp-client` bearer token. |
| `T3_REMOTE_OWNER_SECRET` | Plaintext approval passphrase override for temporary or automated runs. |

### Tailscale Funnel

Expose the local bridge port (default `4123`) over public HTTPS port 443:

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:4123
```

Set `T3_REMOTE_PUBLIC_ORIGIN` to `https://<your-host>.<your-tailnet>.ts.net` and use `https://<your-host>.<your-tailnet>.ts.net/mcp` as your connector URL.
Check your active Funnel routes:

```bash
tailscale funnel status
```

If port 443 already proxies another service, expose the bridge on port 8443:

```bash
tailscale funnel --bg --https=8443 http://127.0.0.1:4123
```

Set `T3_REMOTE_PUBLIC_ORIGIN` to `https://<your-host>.<your-tailnet>.ts.net:8443` and use `https://<your-host>.<your-tailnet>.ts.net:8443/mcp` as your connector URL.
The bridge builds its OAuth issuer, discovery metadata, and token audience from `T3_REMOTE_PUBLIC_ORIGIN`, so the origin must match the Funnel port and connector URL.
Start the bridge with `node dist/bin.js start` and verify your configuration with `node dist/bin.js doctor`.

## Security

- **OAuth 2.1 with PKCE**: Clients authorize with `S256` code challenges and single-use authorization codes.
- **Discovery and registration**: The bridge serves RFC 9728 protected resource metadata (`/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`), RFC 8414 authorization server metadata (`/.well-known/oauth-authorization-server`), and RFC 7591 public-client dynamic registration.
- **Audience binding**: Access tokens follow RFC 8707 and bind strictly to your configured connector URL (`https://<your-host>.<your-tailnet>.ts.net/mcp` on port 443, or `https://<your-host>.<your-tailnet>.ts.net:8443/mcp` on port 8443).
- **Short-lived tokens and rotation**: Access tokens expire after 1 hour by default and refresh tokens rotate on each use.
  Reusing a rotated refresh token revokes the full token family.
- **Passphrase gate and rate limiting**: The bridge stores the approval passphrase as a salted `scrypt` hash, verifies it in constant time, protects the approval form with a CSRF token, and rate-limits repeated failed attempts.
- **Restricted local storage**: The bridge stores config files, OAuth state, and cached T3 credentials inside a `0700` directory with `0600` file permissions, and saves only SHA-256 hashes of access and refresh tokens.

### End access

Run `node dist/bin.js setup`.
Choose a new approval passphrase when setup asks.
Stop the bridge if it is running.
Start the bridge with `node dist/bin.js start`.
Connector access ends when the bridge restarts with the new passphrase.
Connect Claude again with the new passphrase.

If you replace the T3 token during setup, run `t3 auth session list --json`.
Then revoke each old session with `t3 auth session revoke <session-id>`.
