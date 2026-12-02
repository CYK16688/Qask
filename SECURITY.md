# Security policy

## Supported source line

Security fixes are prepared against the current `main` source line. The
project publishes a signed and notarized macOS arm64 **preview** DMG for
evaluation; it is not a production-supported release, and the latest source on
`main` may be newer than the published preview.

## Reporting a vulnerability

For the public Qask repository, use GitHub's [Report a vulnerability form](https://github.com/CYK16688/Qask/security/advisories/new).
This is the only supported vulnerability-reporting channel. The repository
owner must enable GitHub Private Vulnerability Reporting before publishing a
public release; if the private form is unavailable, do not disclose
credentials, cookies, private repository information, personal data, or
exploit details through a public issue, and do not publish the release until
the private channel is restored.

When submitting a private report, include:

- an impact summary;
- minimal reproduction steps;
- affected Qask and Electron versions; and
- safe redacted logs only.

The maintainer should acknowledge the report, coordinate a fix, and publish a
sanitized advisory after affected users can update.

## Security boundaries

Qask loads remote AI websites in sandboxed, context-isolated webviews without
Node integration. Provider sessions deny permissions, downloads, and popups.
Composer injection requires a trusted HTTPS provider origin. The main-process
IPC surface is restricted to trusted Qask shell requests. Only the trusted shell
window may attach provider webviews. Guest-targeted actions additionally require
a main-window webview whose session still carries the
provider policy created at attach time, whose current URL matches that policy's
exact HTTPS origin, and whose origin is not authentication-only. Attachment
upload accepts only supported image, audio, and PDF files and derives the
upload name and MIME type in the main process.

These boundaries are intentionally narrow. Do not add a preload to provider
webviews, relax web security, add a remote debugging port, expose raw IPC, or
add filesystem/Git/GitHub access without a threat model, tests, and independent
security review.

The DSH plugin uses DSH connection authorization for native session deletion.
Authorized clients can delete eligible native sessions in the DSH profile,
including ordinary sessions outside a Qask workbench. Confirmation is bound to
the session, its revision, and the deletion impact shown in the preview. Grant
this access only to clients trusted with that scope. A DSH deployment with
different client privileges must enforce delete permission for the target
session before exposing this endpoint.

## Release gates

Before publishing source, an archive, or a desktop binary:

1. run the full tests and runtime dependency audit;
2. inspect the exact publish/archive file list and scan it for credentials;
3. confirm license ownership and third-party notices;
4. verify no local profiles, unlicensed screenshots, build artifacts, or test
   fixtures are included unintentionally; and
5. for macOS binaries, complete signing, notarization, permission-copy review,
   and clean-account validation.
