# Armorik Vault

Encrypted password manager for Firefox — AES-256 vault for passwords, payment cards, PINs and secure notes. Fully localized in 30 languages.

**Website:** https://vault.app.armorik.eu/ · **License:** MIT

## Features

- **AES-256-GCM encrypted vault** — data encrypted and decrypted only on your device
- **Argon2id key derivation** (64 MB, 3 iterations — memory-hard, GPU/ASIC resistant); legacy PBKDF2 vaults upgrade transparently on unlock
- Master password never leaves the device — only ciphertext is ever stored or synced
- Autofill with exact-host matching, fill icon in password fields, context menu
- Passwords, payment cards (CVV reveal on demand), PINs, secure notes
- Password generator with live strength meter
- TOTP 2FA codes generated in the vault
- Password audit + breach check via Have I Been Pwned (k-anonymity — never the password itself)
- Tags, favorites, full-text search, encrypted backup export/import
- Auto-lock after inactivity, clipboard auto-clear (30 s)
- Sync via Firefox Sync storage (optional self-hosted server sync for Android)
- 30 languages including RTL (Arabic)

## Structure

- `manifest.json`, `background.js` — vault crypto, storage, locking, sync, context menus
- `content.js` — autofill, login capture, in-page chooser
- `sidebar/`, `manager/`, `popup/`, `options/` — UI surfaces (vanilla JS, no build step)
- `_locales/` — 30 languages
- `vendor/` — hash-wasm (Argon2id WASM)
- `ui.css` — shared styles

## Development

Plain vanilla JS — no build step. Load the directory via `about:debugging` → *Load Temporary Add-on*, or use `web-ext run`.

## Security notes

The vault is stored as an AES-GCM encrypted, deflate-compressed blob chunked in extension storage. The master password is never stored anywhere. If you forget it, data cannot be recovered — by design.

---

# Armorik Vault (česky)

Šifrovaný správce hesel pro Firefox — trezor AES-256 pro hesla, platební karty, PINy a poznámky. Kompletně ve 30 jazycích.

**Web:** https://vault.app.armorik.eu/ · **Licence:** MIT

Všechna data se šifrují a dešifrují pouze ve vašem zařízení. Hlavní heslo nikdy neopustí zařízení — ukládá se pouze ciphertext. Funkce: autofill, generátor hesel, TOTP 2FA, audit hesel, kontrola úniků (k-anonymita), zašifrované zálohy, automatické zamykání, mazání schránky.
