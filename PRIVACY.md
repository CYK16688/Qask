# Qask privacy and local-data boundary

Qask is a local Electron shell for websites that you choose to open. It is not
a cloud service, does not include an API-provider mode, and does not send Qask
settings or local project data to an AI website.

## What Qask does not access

Qask does **not** scan, read, index, upload, or inject the following into AI
websites or model prompts:

- local repositories or `.git` metadata;
- Git configuration, remotes, commit history, GitHub Issues or Pull Requests;
- GitHub CLI configuration, Git credential helpers, tokens, SSH keys, cookies,
  passwords, environment files, or browser profiles;
- clipboard history, desktop files, screenshots, recordings, or file-system
  paths unless you explicitly select a supported attachment or invoke a local
  screenshot action.

Qask contains no Git or GitHub integration and does not call Git, GitHub CLI,
or GitHub APIs at runtime. It has no facility for enumerating local folders or
recursively attaching a directory.

## What can leave your computer

Only the following data can be offered to a third-party AI website:

1. text you explicitly enter into the Qask composer and submit; and
2. a supported image, audio file, or PDF you explicitly choose in Qask's file
   picker, paste as an image, or record through the explicit microphone action,
   but only when you separately use that website's own visible upload interface.

When you ask Qask to compare answers, it reads the visible answer text from
your active provider panels into Qask's renderer memory. Those extracted
answers are not sent anywhere unless you choose “AI 总结差异”; that action
sends the collected answers to the provider you selected as the summarizer,
only after you confirm. The summarizer's reply becomes part of that provider's
own conversation and is subject to that provider's policies.

A Qask attachment queue remains in renderer memory until you remove its entry
or close the app; it is not transmitted by Qask to a provider. Recordings and
images you paste are written by the main process to
`~/Pictures/Qask Attachments/` so that you can choose them in a website's own
upload dialog. Files you select from disk are not copied. For files
selected from disk, Qask resolves and verifies the selected regular file
in the trusted main process before it joins the local queue. It rejects hidden
files, `.git` paths, protected home-directory credential locations, Qask's own
session data, and obvious credential/GitHub-sensitive filenames before any
provider payload is created. Only supported image, audio, and PDF suffixes can
join the attachment queue, and Qask derives the upload name and MIME type from
the file it resolved rather than from renderer-supplied labels. This is a
protective filename/path/type filter, not a content classifier: Qask cannot
infer whether an otherwise ordinary file contains confidential material. Qask does not automatically attach files from
a folder, the clipboard, screenshots, or a repository.

Qask does not pass attachment bytes, filenames, paths, metadata, `data:` URIs,
Blob/File objects, DataTransfer, or clipboard payloads into a third-party
page's JavaScript. When automatic upload is enabled, Qask places the resolved
local file in the site's own file input and only then fills the text through
the provider's normal composer and may attempt its usual send action; if that
placement fails, the panel does not fill or send text, and the draft and local
attachment remain. With automatic upload disabled, Qask sends text only. The
attachment is never included in the composer script. Use each website's visible
upload interface, then confirm and send there. That website may upload,
retain, or process the file under its own policies; Qask cannot confirm acceptance, reading, deletion,
or processing. Do not submit confidential material to a provider unless you
accept that provider's terms and privacy policy.

## Local data Qask retains

- Electron provider partitions retain each website's local browser session,
  including login cookies and site cache, on this device.
- Qask localStorage retains only layout selection, website ordering, custom
  website labels/URLs, removed default website ids (used by “restore default
  websites”), the appearance preference (system/dark/light), and local settings
  (shortcuts, default send mode, default comparison model, AI-summary
  confirmation, auto-zoom, always-on-top, launch-at-login, status-bar visibility). Queued messages are held in memory only
  and are discarded when Qask exits.
- Provider login cookies and site storage live in the per-site persistent
  Electron partitions under Qask's userData directory. Qask does not clear them
  on startup; websites can still expire or invalidate their own sessions.
- When "attempt automatic attachment upload" is enabled, Qask passes the paths
  of files you selected to each provider's own file input via Electron's
  debugging protocol. The file contents are then uploaded by that website under
  its normal upload flow. Qask does not read file bytes into its injected page
  scripts. Disable the setting to keep attachments local and upload manually.
- The attachment queue and microphone status are not intentionally persisted in
  Qask localStorage. Recordings and pasted images are stored as ordinary files
  in `~/Pictures/Qask Attachments/`; Qask does not index or upload them.
- Answers read for the comparison view and a generated summary stay in
  renderer memory for the current session. Qask does not write extracted
  answers to disk, `localStorage`, or any Qask file.
- A user-requested screenshot is stored locally in `~/Pictures/Qask Screenshots/`.

Clear Qask application data and the relevant provider partitions to remove
local website sessions and Qask settings. Delete screenshots from the Pictures
folder and recordings/pasted images from `~/Pictures/Qask Attachments/`
separately.

## Security limits

Qask blocks guest Node access, denies guest permissions, popups, and downloads,
and applies origin checks before composer injection. These controls reduce the
risk of accidental disclosure; they do not turn third-party websites into
trusted services or replace a security review of a packaged release.

## Reporting a vulnerability

Do not publish secrets, cookies, personal data, or reproducible exploit details
in a public issue. See [SECURITY.md](SECURITY.md).
