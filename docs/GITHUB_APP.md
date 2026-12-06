# Registering the GitHub App

This is the step most likely to stop you. Budget fifteen minutes and do it
once. At the end you will have three values in `.env` (`GITHUB_APP_ID`,
`GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`) and one installation ID you
pass when starting a run.

**Why a GitHub App and not a personal access token.** An installation token
is scoped to the repositories the user picked and expires in about an hour.
The app mints one per run and never stores it. A PAT is the opposite on both
counts.

---

## Before you start

You need a public HTTPS URL for GitHub to deliver webhooks to. On a laptop,
GitHub cannot reach `localhost`. Open a tunnel first and keep it running:

```bash
# Option A: Cloudflare, no account needed
cloudflared tunnel --url http://localhost:3000

# Option B: ngrok, free account needed
ngrok http 3000
```

Either prints a URL like `https://odd-cat-42.trycloudflare.com`. Call it
`$PUBLIC_URL` below. Free tunnel URLs change every restart; when yours
changes, update the App's webhook URL (step 11).

Generate the webhook secret now, because you need the same string in two
places:

```bash
openssl rand -hex 32
```

Copy that output somewhere for the next few minutes.

---

## Steps

### 1. Open the new App form

Go to **https://github.com/settings/apps/new**.

That path registers the App under your personal account. To register it
under an organization instead, use
`https://github.com/organizations/<ORG>/settings/apps/new`. Personal is
fine for development; you can install a personally-owned App onto an org
you administer.

The page is titled **Register new GitHub App**.

### 2. GitHub App name

Field: **GitHub App name**.

Must be unique across all of GitHub, so `cloud-agent` is taken. Use
something like `cloud-agent-<yourhandle>`. This name becomes the PR author,
shown as `cloud-agent-<yourhandle>[bot]`.

### 3. Homepage URL

Field: **Homepage URL**. Required, never used by this project. Put your
repository URL or `https://example.com`.

### 4. Webhook URL

Section: **Webhook**. Leave the **Active** checkbox ticked.

Field: **Webhook URL**:

```
$PUBLIC_URL/api/github/webhook
```

For example `https://odd-cat-42.trycloudflare.com/api/github/webhook`.

### 5. Webhook secret

Field: **Webhook secret (optional)**. It is optional to GitHub and mandatory
here. Paste the `openssl rand -hex 32` output from above.

This is the trust boundary of the whole service: the server HMAC-SHA256s the
raw delivery body and compares it in constant time against the
`x-hub-signature-256` header. A payload that fails is rejected before it is
parsed. A mismatched secret shows up as a 401 on every delivery.

### 6. Permissions

Section: **Permissions**, subsection **Repository permissions**. It is a long
list of dropdowns, all defaulting to **No access**. Change exactly three:

| Permission | Set to | Why |
|---|---|---|
| **Contents** | **Read and write** | Clone the repo, push the agent's branch |
| **Pull requests** | **Read and write** | Open the PR at the end of a run |
| **Metadata** | **Read-only** | Mandatory; GitHub selects it for you as soon as you grant any other repository permission |

Leave every other permission, and all of **Organization permissions** and
**Account permissions**, at **No access**. More permission is more blast
radius on a leaked token, and the app does not use it.

### 7. Subscribe to events

Section: **Subscribe to events**, directly below Permissions. It only shows
events your permissions allow, so complete step 6 first.

Tick **Installation**. Nothing else.

That is the one event the app acts on: `installation.created` tells it a
user granted access and which repositories, and `installation.deleted` tells
it the access is gone.

### 8. Where can this GitHub App be installed?

Radio group at the bottom. **Only on this account** is correct for
development. **Any account** is only needed if other people will install it.

Click **Create GitHub App**.

### 9. Get the App ID

You land on the App's **General** settings page
(`https://github.com/settings/apps/<your-app-name>`).

Near the top, under the app name, is a small table: **App ID**, **Client
ID**, **Client secret**. Copy **App ID**. It is a six or seven digit number.

```
GITHUB_APP_ID=123456
```

Three similar-looking numbers exist and they are not interchangeable. App ID
is the numeric one here. Client ID starts with `Iv1.` or `Iv23` and is for
OAuth, which this project does not use. Installation ID comes in step 12.

### 10. Generate and convert the private key

Still on the **General** page, scroll to the bottom section **Private keys**.
Click **Generate a private key**.

The browser downloads a file named something like
`cloud-agent-yourhandle.2026-12-06.private-key.pem`. GitHub shows it to you
once and keeps only the fingerprint. Lose it and you generate a new one; you
cannot re-download it.

Now the part that trips everyone up. The file is multi-line PEM:

```
-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF0qiSN...
...
-----END RSA PRIVATE KEY-----
```

A `.env` file cannot portably hold a value with real newlines. So the
newlines are escaped to the two literal characters `\` and `n`, and the
loader (`normalizePrivateKey` in `src/github/app.ts`) turns them back into
real newlines at startup.

Produce the one-line form:

```bash
# macOS and Linux
awk 'BEGIN{ORS="\\n"} {print}' ~/Downloads/your-app.private-key.pem
```

That prints one long line starting `-----BEGIN RSA PRIVATE KEY-----\n`.
Paste it into `.env` inside double quotes:

```
GITHUB_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKC...\n-----END RSA PRIVATE KEY-----\n"
```

To write it straight into `.env` without the clipboard:

```bash
printf 'GITHUB_PRIVATE_KEY="%s"\n' \
  "$(awk 'BEGIN{ORS="\\n"} {print}' ~/Downloads/your-app.private-key.pem)" >> .env
```

Rules that matter:

- Keep the quotes. Without them, some loaders stop at the first space, and
  the BEGIN line contains spaces.
- `\n` must be a backslash followed by `n`, two characters. If your editor
  helpfully converted them back into real line breaks, the value is broken.
- Do not strip the BEGIN and END lines. The loader checks for the string
  `PRIVATE KEY` and refuses to start without it.
- A trailing `\n` after `-----END RSA PRIVATE KEY-----` is correct and
  harmless.

Verify before moving on:

```bash
node -e 'require("dotenv").config();
const k=process.env.GITHUB_PRIVATE_KEY.replace(/\\n/g,"\n");
require("node:crypto").createPrivateKey(k);
console.log("private key parses");'
```

If that prints `private key parses`, the conversion is right. Any other
output means it is not, and no amount of restarting the server will help.

Delete the downloaded `.pem` once `.env` works, or move it out of the
repository. `.gitignore` covers `*.pem`, but the safest copy is the one that
is not there.

### 11. Webhook secret into .env

```
GITHUB_WEBHOOK_SECRET=<the openssl rand -hex 32 output from before>
```

It must match the App's **Webhook secret** field exactly. If you lost the
value, go to the App's **General** page, Webhook section, and set a new
secret in both places. GitHub does not show you the existing one.

If your tunnel URL changed since step 4, update **Webhook URL** on this same
page now.

### 12. Install the App and find the installation ID

Left sidebar of the App settings: **Install App**. You see your account and
any organizations you administer, each with an **Install** button.

Click **Install**, then choose:

- **All repositories**, or
- **Only select repositories** and pick the one you want the agent to work
  on. Start with a throwaway repository you own. The agent pushes branches
  to it.

Click **Install**.

You are redirected to a URL ending in a number:

```
https://github.com/settings/installations/48219371
                                           ^^^^^^^^
```

That trailing number is the **installation ID**. It is what you pass as
`installationId` when starting a run, and it is what the app exchanges for a
scoped token.

If you navigated away, go to
**https://github.com/settings/installations**, find the App, click
**Configure**, and read the number off the address bar. For an organization
install the URL is
`https://github.com/organizations/<ORG>/settings/installations/<ID>`.

### 13. Confirm the webhook arrived

Go to the App's settings, left sidebar **Advanced**, section **Recent
Deliveries**. You should see an `installation` delivery from the install you
just did.

Click it to see three tabs: **Request**, **Response**, **Headers**.

- **200** means the server received and verified it.
- **401** means `GITHUB_WEBHOOK_SECRET` does not match the App's secret.
- Connection error or timeout means the tunnel is down, or the webhook URL
  points at the wrong host or path.

**Redeliver** replays the exact same payload. Use it after fixing the secret
instead of uninstalling and reinstalling.

---

## Changing permissions later

Editing the **Permissions** section of an App that is already installed does
not take effect on its own. GitHub emails the installation's owner a request
to approve the new permissions, and the App keeps the old set until someone
accepts. The banner is at
**https://github.com/settings/installations/&lt;ID&gt;**.

So if you forgot `Pull requests: Read and write` and add it after installing,
you must also go accept it, or PR creation keeps failing with 403.

---

## Troubleshooting

**`Missing required environment variable GITHUB_APP_ID`** at startup. The
process did not load `.env`. Check the file is at the repository root, named
exactly `.env`, and that you are starting the server from the repository
root.

**`GITHUB_APP_ID must be the numeric App ID`**. You pasted the Client ID
(starts with `Iv`) or the installation ID. Use the **App ID** from the
General page.

**`GITHUB_PRIVATE_KEY must be the PEM contents`**. The value lost its BEGIN
or END line, usually from a partial copy. Redo step 10.

**`error:1E08010C:DECODER routines::unsupported`** from the crypto layer.
The `\n` escapes are literal backslash-n in memory, not newlines, so the
PEM body is one unbroken line. Either the quotes were dropped or the value
was double-escaped (`\\n`). Run the step 10 verification snippet.

**`Could not mint an installation token for installation <id>`**. Three
causes, in order of likelihood: the installation ID is wrong, the App was
uninstalled, or `GITHUB_APP_ID` and `GITHUB_PRIVATE_KEY` are from two
different Apps. That last one happens after you register a second App while
debugging the first.

**403 on `git push`.** The installation does not include this repository
(reconfigure it and add the repo), or **Contents** is not **Read and write**.

**403 when opening the PR, after a successful push.** **Pull requests** is
not **Read and write**, or the permission upgrade is still awaiting approval.
See "Changing permissions later" above.

**422 `No commits between main and cloud-agent/...`.** Not a permissions
problem. The agent made no changes, so the branch is identical to the base.

**Webhook deliveries stop arriving.** The tunnel URL rotated. Restart the
tunnel, copy the new URL into the App's **Webhook URL** field, and use
**Redeliver** on the last delivery to test it.
