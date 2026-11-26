# Local-first messaging

This project now has 1-on-1 messaging that follows the local-first principle:
**the device is the primary store of message data**, and the server is only a
short-lived, encrypted relay used to move a message to the other person.

## Files added / changed

| File | Purpose |
| --- | --- |
| `schema.sql` | Migration creating `identity_keys` and `messages` tables |
| `src/index.js` | Relay API endpoints (all new routes are under `/api/`) |
| `public/messages.html`, `public/messaging.js`, `public/messages.css` | Inbox/chat UI and local storage + crypto logic |
| `public/feed.html`, `public/styles.css` | "Messages" link in the feed header |
| `test/messaging.spec.js` | Tests for the new endpoints |

## Setup (one time)

1. Set up your own PostgreSQL database and Cloudflare Hyperdrive (see the
   "Fresh setup" section below). The `wrangler.jsonc` Hyperdrive `id` must be
   **your** Hyperdrive id, not one copied from someone else's repo.

2. Apply `base-schema.sql` first (it recreates the original `accounts`,
   `sessions`, `texts`, `images`, `videos` tables), then `schema.sql` (the
   messaging tables):

   ```bash
   psql "$DATABASE_URL" -f base-schema.sql
   psql "$DATABASE_URL" -f schema.sql
   ```

   You can also paste each file into your Aiven / Postgres SQL console. Both
   are safe to run more than once (`CREATE TABLE IF NOT EXISTS`).

3. Deploy or run the Worker as before (`npx wrangler dev` / `npx wrangler deploy`).
   No binding *names* changed, so `wrangler types` is not needed.

4. Run the tests with `npm test -- --run`.

## Fresh setup (new database + Hyperdrive)

If you cloned this repo from someone else, their database and Hyperdrive do
not belong to you:

1. Create a managed PostgreSQL service (for example **Aiven for PostgreSQL**)
   and copy its connection string.
2. In Cloudflare: **Workers & Pages → Hyperdrive → Create Hyperdrive**, paste
   the connection string, and copy the generated **id**.
3. Put that id in `wrangler.jsonc`:
   ```jsonc
   "hyperdrive": [{ "binding": "HYPERDRIVE", "id": "<YOUR_HYPERDRIVE_ID>" }]
   ```
   Replace `<YOUR_HYPERDRIVE_ID>` with the real id.
4. Create an **R2 bucket** (the config expects the name `graduation-project`, or
   change `bucket_name` in `wrangler.jsonc` to yours).
5. Apply `base-schema.sql` and `schema.sql` to your database.
6. For local `wrangler dev`, put the connection string in a gitignored
   `.dev.vars` file as `DATABASE_URL=...`; the Worker falls back to it when the
   Hyperdrive local connection string is not set.

## How it works

### On each device

- On first open, `messages.html` generates an **ECDH P-256 key pair** with
  WebCrypto. The private key is stored only in IndexedDB (`meta` store).
- The public key is published once to `POST /api/keys`. The first key wins: a
  second device cannot silently replace it. To use messaging on another device,
  restore a backup from the original device.
- Every message is written to IndexedDB **before** any network call. The UI
  renders from IndexedDB, so the conversation history works offline. Local
  keys, cursors and messages are scoped by account id, so two people sharing a
  browser cannot read each other's conversations.
- A shared AES-GCM key is derived per pair of users (ECDH + SHA-256). Only
  ciphertext and a random IV are sent to the server.
- Incoming envelopes are decrypted, saved to IndexedDB, and then deleted from
  the relay. The sync cursor is also stored locally.
- Sends that fail are kept locally with status `failed` and can be retried
  automatically (on the next sync) or manually with the **Retry** button.

### Server endpoints

| Endpoint | Description |
| --- | --- |
| `POST /api/keys` | Publish this account's public key (once) |
| `GET /api/keys/:userId` | Get another account's public key |
| `GET /api/users/lookup?username=…` | Resolve a username to an id + public key |
| `POST /api/messages` | Store an encrypted envelope (`recipientId`, `clientId`, `ciphertext`, `iv`) |
| `GET /api/messages?since=&limit=` | Poll for envelopes addressed to me |
| `DELETE /api/messages/:id` | Remove a relay copy after local delivery |

All endpoints require the existing `session_id` cookie. The server validates
types and sizes but never sees plaintext.

## Backups and limits

- **Back up** (button in the header) downloads a JSON file containing the
  private key, contacts, sync cursor and all message text. Keep it private — it
  is *not* encrypted. **Restore** imports that file on another device (or after
  clearing browser data).
- Clearing site data without a backup permanently loses both the messages and
  the ability to decrypt future ones.
- This is 1-on-1 text messaging only. Group chats and media attachments are not
  implemented.
- The relay deletes messages after the recipient fetches them. For stale
  undelivered envelopes, run the cleanup query at the bottom of `schema.sql`
  periodically (e.g. from a scheduled Worker/cron).
- Keys are device-bound by design; multi-device chat without a backup restore
  would require per-device keys or a group key scheme.
