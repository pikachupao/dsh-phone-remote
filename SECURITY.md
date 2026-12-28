# Security

This plugin can control DeepSeek Harness from a phone, with the same file and tool
permissions as the desktop user. Treat pairing links, access keys and login
cookies as passwords.

- Do not post pairing links, `#k=...` fragments, cookies, screenshots containing
  a QR code, or session data in issues, pull requests or chats.
- The repository does not contain a user's access key, TLS private key, IP
  address, hostname or local paths. The key is generated at runtime and stored
  in DSH's credential store; the self-signed TLS certificate is generated on
  first launch.
- If a pairing link leaks, open the local pairing page (`http://127.0.0.1:8788/pair`)
  and rotate the key. Every paired device is signed out immediately.
- Browser-push VAPID keys and subscription records live under
  `$DSH_HOME/phone-remote/` with owner-only permissions. They are runtime
  secrets and are never committed. Rotating the access key clears all push
  subscriptions.
- Expose only the HTTPS port (8787 by default) on the public internet. Never
  forward the local pairing pages (`8788`, `/pair`, `/api/local/*`).
- The in-app sidebar reads pairing data from the DSH Web origin's
  `/phone-remote/pairing` route. That route is registered with DSH Web
  authentication (`auth: 'required'`) and is not an anonymous endpoint.
- Report vulnerabilities privately to the repository owner rather than opening
  a public issue with exploit or credential details.
- Reasoning translation is opt-in through DSH's own translation settings. When
  a reasoning block is expanded, its text is sent to the selected translation
  provider (for example Bing, Google or DeepSeek); the phone mirrors that
  behavior and shows the original switchable text.
