/**
 * Cloudflare Worker with multiple API endpoints:
 *   POST /api/register  – create a user (username + password)
 *   POST /api/login     – log in an existing user (username + password)
 *   POST /api/upload    – upload an image or video to R2 (logged-in users)
 *   POST /api/posts     – create a text post (logged-in users)
 *   GET  /api/posts     – chronological feed (logged-in users)
 *   GET  /api/media/... – stream an uploaded image/video (logged-in users)
 *   POST /api/logout    – log out (clears session)
 *
 *   Messaging (local-first, end-to-end encrypted relay):
 *   POST /api/keys      – publish this account's public ECDH key (once)
 *   GET  /api/keys/:userId – fetch another account's public key
 *   GET  /api/users/lookup?username=… – resolve a username before starting a chat
 *   POST /api/messages  – enqueue an encrypted message for another user
 *   GET  /api/messages?since=…&limit=… – fetch encrypted messages addressed to me
 *   DELETE /api/messages/:id – remove a delivered message from the relay
 *
 * The relay only ever sees ciphertext. Each device stores the decrypted
 * messages in IndexedDB locally; see public/messaging.js.
 *
 * Static files in ./public are served automatically; "/" serves public/index.html.
 *
 * Required bindings:
 *   env.HYPERDRIVE     – Cloudflare Hyperdrive binding (strongly recommended)
 *   env.MY_BUCKET      – R2 bucket binding
 *   env.ASSETS         – static assets binding (serves public/index.html at "/")
 */

// ---------- helpers ----------

import bcrypt from 'bcryptjs';

function jsonResponse(body, status = 200, extraHeaders = {}) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...extraHeaders },
	});
}

/**
 * Read a cookie value from the request's Cookie header.
 * Returns null when the cookie is not present.
 */
function getCookie(request, name) {
	const header = request.headers.get("Cookie") || "";
	for (const part of header.split(";")) {
		const trimmed = part.trim();
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		if (trimmed.slice(0, eq) === name) {
			return decodeURIComponent(trimmed.slice(eq + 1));
		}
	}
	return null;
}

// Generate a positive int4 id using a CSPRNG. The primary key still guarantees
// uniqueness; callers retry if a collision is reported (see handleRegister and
// handleUpload).
function generateInt4Id() {
	const buf = new Uint32Array(1);
	crypto.getRandomValues(buf);
	return (buf[0] % 2147483646) + 1; // 1..2,147,483,646
}

// Session ids live in a varchar column, so a UUID gives plenty of entropy.
function generateSessionId() {
	return crypto.randomUUID();
}

/**
 * Hash a password with PBKDF2-SHA256 (100 000 iterations).
 * Returns a string of the form "saltHex:hashHex".
 */
async function hashPassword(password) {
	return await bcrypt.hash(password, 10);
}

/**
 * Create a new pg Client for this request.
 * Prefer Hyperdrive (reliable). Fall back to direct DATABASE_URL only if needed.
 *
 * Always attaches an 'error' listener so socket-level errors (ECONNRESET, etc.)
 * do not become unhandled exceptions that crash wrangler dev.
 */
async function createDbClient(env) {
	// Imported lazily so requests that do not touch the database (for example
	// the static site and uploads) never pay the cost of loading the driver.
	const { Client } = await import("pg");
	let client;

	// 1. Preferred path – Hyperdrive
	if (env.HYPERDRIVE && env.HYPERDRIVE.connectionString) {
		client = new Client({
			connectionString: env.HYPERDRIVE.connectionString,
		});
	}
	// 2. Fallback – direct connection (often fails from Workers)
	else if (env.DATABASE_URL) {
		client = new Client({
			connectionString: env.DATABASE_URL,
			ssl: { rejectUnauthorized: false },
		});
	} else {
		throw new Error(
			"No database binding found. Add a Hyperdrive binding (env.HYPERDRIVE) or set DATABASE_URL."
		);
	}

	// Prevent unhandled 'error' events from crashing the process
	client.on("error", (err) => {
		// Log but do not rethrow – the request handler's try/catch already deals with query failures
		console.error("pg client error (ignored):", err.message);
	});

	return client;
}

// ---------- route handlers ----------

async function handleRegister(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return jsonResponse({ success: false, error: "Invalid JSON body." }, 400);
	}

	const { username, password } = body;

	if (!username || typeof username !== "string" || username.trim().length < 3) {
		return jsonResponse(
			{ success: false, error: "username is required and must be at least 3 characters." },
			400
		);
	}
	if (!password || typeof password !== "string" || password.length < 8) {
		return jsonResponse(
			{ success: false, error: "password is required and must be at least 8 characters." },
			400
		);
	}

	const hashedPassword = await hashPassword(password);

	const client = await createDbClient(env);

	try {
		await client.connect();

		// Generate a random int4 id and retry if the primary key collides.
		// ON CONFLICT (username) still handles the username-taken case quietly.
		let userId = null;
		for (let attempt = 0; attempt < 5; attempt++) {
			const candidate = generateInt4Id();
			try {
				const result = await client.query(
					`INSERT INTO accounts (id, username, password, created_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (username) DO NOTHING
       RETURNING id`,
					[candidate, username.trim(), hashedPassword]
				);

				if (result.rowCount === 0) {
					// Username already existed – conflict was handled quietly
					return jsonResponse({ success: false, error: "Username already taken." }, 409);
				}

				userId = candidate;
				break;
			} catch (err) {
				// 23505 = unique_violation on the id primary key; try another id.
				if (err.code !== "23505") throw err;
			}
		}

		if (userId === null) {
			throw new Error("Could not allocate a unique account id");
		}

		return jsonResponse({
			success: true,
			message: "User registered successfully.",
			userId,
			username: username.trim(),
		});
	} catch (err) {
		console.error("Register error:", err.message || err);
		return jsonResponse(
			{
				success: false,
				error: "Database error. Please try again later.",
				detail: err.message,
			},
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

async function handleLogin(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return jsonResponse({ success: false, error: "Invalid JSON body." }, 400);
	}

	const username = body["username"];
	const password = body["password"];

	const client = await createDbClient(env);

	try {
		await client.connect();

		const result = await client.query(
			`SELECT id, username, password FROM accounts WHERE username = $1`,
			[username]
		);

		if (result.rows.length === 0) {
			// account doesn't exist
			console.log("account doesn't exist")
			return jsonResponse({ success: false, error: "Wrong username or password." }, 409);
		} else {

			if (await bcrypt.compare(password, result.rows[0].password)) {
				const sessionId = generateSessionId();

				await client.query(
					`INSERT INTO sessions (session_id, user_id) VALUES ($1, $2)`,
					[sessionId, result.rows[0].id]
				);

				const secure =
					new URL(request.url).protocol === "https:" ? "; Secure" : "";
				const cookie = `session_id=${sessionId}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800${secure}`;

				return jsonResponse(
					{
						success: true,
						message: "User login successful.",
						sessionId,
						userId: result.rows[0].id,
						username: result.rows[0].username,
					},
					200,
					{ "Set-Cookie": cookie }
				);

			} else {
				return jsonResponse({ success: false, error: "Wrong username or password." }, 409);
			}
		}

	} catch (err) {
		console.error("Login error:", err.message || err);
		return jsonResponse(
			{
				success: false,
				error: "Database error. Please try again later.",
				detail: err.message,
			},
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

// Accepted upload content types mapped to the table that stores them.
// The R2 key intentionally has no extension so it can be derived from the
// row alone (kind + user_id + id); the content type lives in R2's
// httpMetadata.
const MEDIA_TYPES = {
	"image/jpeg": { kind: "images" },
	"image/png": { kind: "images" },
	"image/gif": { kind: "images" },
	"image/webp": { kind: "images" },
	"image/avif": { kind: "images" },
	"video/mp4": { kind: "videos" },
	"video/webm": { kind: "videos" },
	"video/quicktime": { kind: "videos" },
};

async function handleUpload(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}

	const sessionId = getCookie(request, "session_id");
	if (!sessionId) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	const contentType = (request.headers.get("Content-Type") || "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	const media = MEDIA_TYPES[contentType];

	if (!media) {
		return jsonResponse(
			{ success: false, error: "Unsupported media type. Upload an image or video." },
			415
		);
	}

	const client = await createDbClient(env);

	try {
		await client.connect();

		// The JOIN also rejects sessions whose account has since been deleted.
		const session = await client.query(
			`SELECT s.user_id FROM sessions s
			 JOIN accounts a ON a.id = s.user_id
			 WHERE s.session_id = $1`,
			[sessionId]
		);

		if (session.rows.length === 0) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const userId = session.rows[0].user_id;

		const bytes = await request.arrayBuffer();
		if (bytes.byteLength > MAX_UPLOAD_BYTES) {
			return jsonResponse(
				{ success: false, error: "File too large. Maximum allowed size is 10 MB." },
				413
			);
		}

		// Allocate a unique id first (retrying on a primary-key collision),
		// then upload the object under a key derived from it.
		let id = null;
		for (let attempt = 0; attempt < 5; attempt++) {
			const candidate = generateInt4Id();
			const inserted = await client.query(
				`INSERT INTO ${media.kind} (id, user_id, created_at)
				 VALUES ($1, $2, NOW())
				 ON CONFLICT DO NOTHING
				 RETURNING id`,
				[candidate, userId]
			);
			if (inserted.rowCount === 1) {
				id = candidate;
				break;
			}
		}

		if (id === null) {
			throw new Error("Could not allocate a unique media id");
		}

		const key = `${media.kind}/${userId}/${id}`;

		try {
			await env.MY_BUCKET.put(key, bytes, {
				httpMetadata: { contentType },
			});
		} catch (putErr) {
			// Remove the row so a failed upload does not leave an orphan.
			try {
				await client.query(`DELETE FROM ${media.kind} WHERE id = $1`, [id]);
			} catch {
				// ignore cleanup errors
			}
			throw putErr;
		}

		const noun = media.kind === "images" ? "Image" : "Video";

		return jsonResponse({
			success: true,
			message: `${noun} uploaded successfully.`,
			id,
			key,
		});
	} catch (err) {
		console.error("Upload error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

const MAX_POST_LENGTH = 1000;

async function handleCreateTextPost(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}

	const sessionId = getCookie(request, "session_id");
	if (!sessionId) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	let payload;
	try {
		payload = await request.json();
	} catch {
		return jsonResponse({ success: false, error: "Invalid JSON body." }, 400);
	}

	const rawBody = payload && payload.body;
	if (typeof rawBody !== "string" || rawBody.trim().length === 0) {
		return jsonResponse({ success: false, error: "body is required." }, 400);
	}

	const text = rawBody.trim();
	if (text.length > MAX_POST_LENGTH) {
		return jsonResponse(
			{
				success: false,
				error: `body must be at most ${MAX_POST_LENGTH} characters.`,
			},
			400
		);
	}

	const client = await createDbClient(env);

	try {
		await client.connect();

		// The JOIN also rejects sessions whose account has since been deleted.
		const session = await client.query(
			`SELECT s.user_id FROM sessions s
			 JOIN accounts a ON a.id = s.user_id
			 WHERE s.session_id = $1`,
			[sessionId]
		);

		if (session.rows.length === 0) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const userId = session.rows[0].user_id;

		// Allocate a unique id, retrying on a primary-key collision.
		let id = null;
		for (let attempt = 0; attempt < 5; attempt++) {
			const candidate = generateInt4Id();
			const inserted = await client.query(
				`INSERT INTO texts (id, body, user_id, created_at)
				 VALUES ($1, $2, $3, NOW())
				 ON CONFLICT DO NOTHING
				 RETURNING id`,
				[candidate, text, userId]
			);
			if (inserted.rowCount === 1) {
				id = candidate;
				break;
			}
		}

		if (id === null) {
			throw new Error("Could not allocate a unique text post id");
		}

		return jsonResponse({
			success: true,
			message: "Post created successfully.",
			id,
			body: text,
		});
	} catch (err) {
		console.error("Text post error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

// ---------- feed ----------

const DEFAULT_FEED_LIMIT = 20;
const MAX_FEED_LIMIT = 50;
const FEED_KINDS = ["text", "image", "video"];

/**
 * Build the keyset query for one content table. The predicate depends on how
 * this branch's kind compares with the cursor's kind, because the global order
 * is (created_at DESC, kind DESC, id DESC) and "image" < "text" < "video".
 */
function feedBranchQuery(kind, cursor, limit) {
	const table = kind === "text" ? "texts" : kind === "image" ? "images" : "videos";
	const body = kind === "text" ? "t.body" : "NULL::text";
	const params = [];
	let where = "";

	if (cursor) {
		if (kind === cursor.k) {
			where = "WHERE (t.created_at, t.id) < ($1::timestamp, $2)";
			params.push(cursor.t, cursor.i);
		} else if (kind < cursor.k) {
			where = "WHERE t.created_at <= $1::timestamp";
			params.push(cursor.t);
		} else {
			where = "WHERE t.created_at < $1::timestamp";
			params.push(cursor.t);
		}
	}

	params.push(limit);
	const limitParam = `$${params.length}`;

	return {
		sql: `SELECT '${kind}' AS kind, t.id, t.user_id, ${body} AS body, t.created_at, a.username
			FROM ${table} t
			JOIN accounts a ON a.id = t.user_id
			${where}
			ORDER BY t.created_at DESC, t.id DESC
			LIMIT ${limitParam}`,
		params,
	};
}

// Order used by the feed: newest first, then kind, then id (all descending).
function compareFeedItems(a, b) {
	const at = new Date(a.created_at).getTime();
	const bt = new Date(b.created_at).getTime();
	if (at !== bt) return bt - at;
	if (a.kind !== b.kind) return a.kind < b.kind ? 1 : -1;
	return b.id - a.id;
}

function encodeCursor(row) {
	const payload = JSON.stringify({
		t: new Date(row.created_at).toISOString(),
		k: row.kind,
		i: row.id,
	});
	return btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(value) {
	try {
		let base64 = value.replace(/-/g, "+").replace(/_/g, "/");
		while (base64.length % 4 !== 0) base64 += "=";
		const cursor = JSON.parse(atob(base64));
		if (
			!cursor ||
			typeof cursor.t !== "string" ||
			!FEED_KINDS.includes(cursor.k) ||
			!Number.isInteger(cursor.i)
		) {
			return null;
		}
		if (Number.isNaN(new Date(cursor.t).getTime())) return null;
		return cursor;
	} catch {
		return null;
	}
}

// ---------- delete post ----------

const KIND_TO_TABLE = {
	text: "texts",
	image: "images",
	video: "videos",
};

async function handleDeletePost(request, env, params) {
	if (request.method !== "DELETE") {
		return jsonResponse({ success: false, error: "Method not allowed. Use DELETE." }, 405);
	}

	const kind = params.kind;
	const table = KIND_TO_TABLE[kind];
	const id = params.id;

	if (!table) {
		return jsonResponse(
			{ success: false, error: "kind must be one of text, image, video." },
			400
		);
	}
	if (!Number.isInteger(id) || id <= 0) {
		return jsonResponse(
			{ success: false, error: "id must be a positive integer." },
			400
		);
	}

	const sessionId = getCookie(request, "session_id");
	if (!sessionId) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	const client = await createDbClient(env);

	try {
		await client.connect();

		// The JOIN also rejects sessions whose account has since been deleted.
		const session = await client.query(
			`SELECT s.user_id FROM sessions s
			 JOIN accounts a ON a.id = s.user_id
			 WHERE s.session_id = $1`,
			[sessionId]
		);

		if (session.rows.length === 0) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const userId = session.rows[0].user_id;

		// Try to delete with ownership check in one query.
		const delResult = await client.query(
			`DELETE FROM ${table} WHERE id = $1 AND user_id = $2 RETURNING id`,
			[id, userId]
		);

		if (delResult.rowCount === 0) {
			// Disambiguate: exists but not yours (403) vs missing (404).
			const exists = await client.query(
				`SELECT 1 FROM ${table} WHERE id = $1`,
				[id]
			);

			if (exists.rowCount > 0) {
				return jsonResponse(
					{ success: false, error: "You can only delete your own posts." },
					403
				);
			}

			return jsonResponse({ success: false, error: "Post not found." }, 404);
		}

		// For media, best-effort remove the R2 object after the row is gone.
		if (kind !== "text") {
			const key = `${table}/${userId}/${id}`;
			try {
				await env.MY_BUCKET.delete(key);
			} catch (e) {
				console.error("Media cleanup failed:", e.message || e);
			}
		}

		return jsonResponse({
			success: true,
			message: "Post deleted successfully.",
			kind,
			id,
		});
	} catch (err) {
		console.error("Delete post error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

async function handleMedia(request, env, params) {
	if (request.method !== "GET") {
		return jsonResponse({ success: false, error: "Method not allowed. Use GET." }, 405);
	}

	const sessionId = getCookie(request, "session_id");
	if (!sessionId) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	const kind = params.kind;
	const userId = params.userId;
	const id = params.id;

	const table = kind === "image" ? "images" : "videos";
	const key = `${table}/${userId}/${id}`;

	const client = await createDbClient(env);

	try {
		await client.connect();

		// Verify the session exists (any logged-in user can view any post's media).
		const session = await client.query(
			`SELECT 1 FROM sessions s
			 JOIN accounts a ON a.id = s.user_id
			 WHERE s.session_id = $1`,
			[sessionId]
		);

		if (session.rows.length === 0) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		// The object may not exist (old uploads before suffix removal, or deleted rows).
		const object = await env.MY_BUCKET.get(key);

		if (!object) {
			return jsonResponse({ success: false, error: "Not found." }, 404);
		}

		const headers = new Headers();
		if (object.httpMetadata?.contentType) {
			headers.set("Content-Type", object.httpMetadata.contentType);
		}
		headers.set("Cache-Control", "private, max-age=3600");
		if (object.size) {
			headers.set("Content-Length", String(object.size));
		}

		return new Response(object.body, {
			status: 200,
			headers,
		});
	} catch (err) {
		console.error("Media error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

async function handleFeed(request, env) {
	if (request.method !== "GET") {
		return jsonResponse({ success: false, error: "Method not allowed. Use GET." }, 405);
	}

	const sessionId = getCookie(request, "session_id");
	if (!sessionId) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	const url = new URL(request.url);
	const rawLimit = Number.parseInt(url.searchParams.get("limit") || "", 10);
	const limit = Number.isNaN(rawLimit)
		? DEFAULT_FEED_LIMIT
		: Math.min(Math.max(rawLimit, 1), MAX_FEED_LIMIT);

	const rawCursor = url.searchParams.get("cursor");
	let cursor = null;
	if (rawCursor) {
		cursor = decodeCursor(rawCursor);
		if (!cursor) {
			return jsonResponse({ success: false, error: "Invalid cursor." }, 400);
		}
	}

	// Optional type filter: text | image | video
	const rawType = url.searchParams.get("type");
	let kinds = FEED_KINDS;
	if (rawType) {
		if (!FEED_KINDS.includes(rawType)) {
			return jsonResponse(
				{ success: false, error: "type must be one of text, image, video." },
				400
			);
		}
		kinds = [rawType];
	}

	const client = await createDbClient(env);

	try {
		await client.connect();

		// The JOIN also rejects sessions whose account has since been deleted.
		const session = await client.query(
			`SELECT s.user_id FROM sessions s
			 JOIN accounts a ON a.id = s.user_id
			 WHERE s.session_id = $1`,
			[sessionId]
		);

		if (session.rows.length === 0) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const collected = [];
		for (const kind of kinds) {
			const { sql, params } = feedBranchQuery(kind, cursor, limit);
			const result = await client.query(sql, params);
			collected.push(...result.rows);
		}

		const page = collected.sort(compareFeedItems).slice(0, limit);

		const posts = page.map((row) => ({
			uid: `${row.kind}:${row.id}`,
			kind: row.kind,
			id: row.id,
			body: row.kind === "text" ? row.body : null,
			mediaUrl:
				row.kind === "text"
					? null
					: `/api/media/${row.kind}/${row.user_id}/${row.id}`,
			author: { id: row.user_id, username: row.username },
			createdAt: new Date(row.created_at).toISOString(),
		}));

		const nextCursor =
			page.length === limit ? encodeCursor(page[page.length - 1]) : null;

		return jsonResponse({ success: true, posts, nextCursor });
	} catch (err) {
		console.error("Feed error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

async function handleLogout(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}

	const sessionId = getCookie(request, "session_id");
	if (!sessionId) {
		return jsonResponse({ success: true, message: "Already logged out." });
	}

	const client = await createDbClient(env);

	try {
		await client.connect();

		await client.query(
			`DELETE FROM sessions WHERE session_id = $1`,
			[sessionId]
		);

		// Clear the cookie
		const cookie = `session_id=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;

		return jsonResponse(
			{ success: true, message: "Logged out successfully." },
			200,
			{ "Set-Cookie": cookie }
		);
	} catch (err) {
		console.error("Logout error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

async function handleAccountDeletion(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return jsonResponse({ success: false, error: "Invalid JSON body." }, 400);
	}

	const { username, password } = body || {};

	if (!username || typeof username !== "string") {
		return jsonResponse({ success: false, error: "username is required." }, 400);
	}
	if (!password || typeof password !== "string") {
		return jsonResponse({ success: false, error: "password is required." }, 400);
	}

	const client = await createDbClient(env);

	try {
		await client.connect();

		// Reauthenticate before deleting: the account id comes from the DB,
		// never from the client.
		const account = await client.query(
			`SELECT id, password FROM accounts WHERE username = $1`,
			[username]
		);

		if (
			account.rows.length === 0 ||
			!(await bcrypt.compare(password, account.rows[0].password))
		) {
			// Same message for an unknown user and a wrong password so we do
			// not reveal whether the account exists.
			return jsonResponse({ success: false, error: "Wrong username or password." }, 401);
		}

		await client.query(
			`DELETE FROM accounts WHERE id = $1`,
			[account.rows[0].id]
		);

		return jsonResponse({
			success: true,
			message: "User deleted successfully.",
		});
	} catch (err) {
		console.error("Deletion error:", err.message || err);
		return jsonResponse(
			{
				success: false,
				error: "Database error. Please try again later.",
			},
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}

}

// ---------- messaging (local-first, end-to-end encrypted relay) ----------

// The relay validates the *shape* of the encrypted payload but never decrypts
// it. Public keys are SPKI and ciphertext/IV are standard base64.
const MAX_PUBLIC_KEY_CHARS = 1024;
// 4000 UTF-8 characters can expand to ~16 KB before base64 (~21 KB after),
// so leave generous headroom for emoji / non-Latin text.
const MAX_CIPHERTEXT_CHARS = 24000;
const MAX_IV_CHARS = 64;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isBase64(value, maxChars) {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > maxChars ||
		value.length % 4 !== 0 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(value)
	) {
		return false;
	}
	try {
		atob(value);
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolve the current session to a user id. Returns null for missing or
 * invalid sessions. The caller owns the pg client's lifecycle.
 */
async function authenticatedUserId(request, client) {
	const sessionId = getCookie(request, "session_id");
	if (!sessionId) return null;

	const result = await client.query(
		`SELECT s.user_id FROM sessions s
		 JOIN accounts a ON a.id = s.user_id
		 WHERE s.session_id = $1`,
		[sessionId]
	);
	return result.rows.length > 0 ? result.rows[0].user_id : null;
}

/** POST /api/keys – publish a public key. First key wins (no silent takeover). */
async function handlePublishKey(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}
	if (!getCookie(request, "session_id")) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return jsonResponse({ success: false, error: "Invalid JSON body." }, 400);
	}

	const publicKey = body && body.publicKey;
	if (!isBase64(publicKey, MAX_PUBLIC_KEY_CHARS)) {
		return jsonResponse(
			{ success: false, error: "publicKey must be a base64-encoded SPKI key." },
			400
		);
	}

	// A P-256 SPKI key is ~91 bytes. Reject obviously invalid blobs early.
	const decodedLength = atob(publicKey).length;
	if (decodedLength < 64 || decodedLength > 512) {
		return jsonResponse({ success: false, error: "publicKey has an invalid length." }, 400);
	}

	const client = await createDbClient(env);
	try {
		await client.connect();
		const userId = await authenticatedUserId(request, client);
		if (userId === null) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const inserted = await client.query(
			`INSERT INTO identity_keys (user_id, public_key)
			 VALUES ($1, $2)
			 ON CONFLICT (user_id) DO NOTHING
			 RETURNING public_key`,
			[userId, publicKey]
		);

		if (inserted.rowCount === 0) {
			const existing = await client.query(
				`SELECT public_key FROM identity_keys WHERE user_id = $1`,
				[userId]
			);
			if (existing.rows[0]?.public_key === publicKey) {
				return jsonResponse({ success: true, message: "Messaging key already registered." });
			}
			return jsonResponse(
				{
					success: false,
					error:
						"A different messaging key is already registered for this account. " +
						"Restore your local backup to use messaging on this device.",
				},
				409
			);
		}

		return jsonResponse({ success: true, message: "Messaging key published." });
	} catch (err) {
		console.error("Publish key error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

/** GET /api/keys/:userId – public key for a known account id. */
async function handleGetKey(request, env, userId) {
	if (request.method !== "GET") {
		return jsonResponse({ success: false, error: "Method not allowed. Use GET." }, 405);
	}
	if (!getCookie(request, "session_id")) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}
	if (!Number.isInteger(userId) || userId <= 0) {
		return jsonResponse({ success: false, error: "Invalid user id." }, 400);
	}

	const client = await createDbClient(env);
	try {
		await client.connect();
		if ((await authenticatedUserId(request, client)) === null) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const result = await client.query(
			`SELECT a.username, k.public_key
			 FROM accounts a
			 JOIN identity_keys k ON k.user_id = a.id
			 WHERE a.id = $1`,
			[userId]
		);
		if (result.rows.length === 0) {
			return jsonResponse(
				{ success: false, error: "This user has not set up messaging yet." },
				404
			);
		}

		return jsonResponse({
			success: true,
			user: { id: userId, username: result.rows[0].username },
			publicKey: result.rows[0].public_key,
		});
	} catch (err) {
		console.error("Get key error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

/** GET /api/users/lookup?username=… – find a peer before starting a chat. */
async function handleUserLookup(request, env) {
	if (request.method !== "GET") {
		return jsonResponse({ success: false, error: "Method not allowed. Use GET." }, 405);
	}
	if (!getCookie(request, "session_id")) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	const username = new URL(request.url).searchParams.get("username")?.trim() || "";
	if (username.length < 3 || username.length > 32) {
		return jsonResponse(
			{ success: false, error: "username must be between 3 and 32 characters." },
			400
		);
	}

	const client = await createDbClient(env);
	try {
		await client.connect();
		const myId = await authenticatedUserId(request, client);
		if (myId === null) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const result = await client.query(
			`SELECT a.id, a.username, k.public_key
			 FROM accounts a
			 LEFT JOIN identity_keys k ON k.user_id = a.id
			 WHERE a.username = $1`,
			[username]
		);
		if (result.rows.length === 0) {
			return jsonResponse({ success: false, error: "No user with that username." }, 404);
		}

		const row = result.rows[0];
		return jsonResponse({
			success: true,
			user: {
				id: row.id,
				username: row.username,
				publicKey: row.public_key || null,
				isSelf: row.id === myId,
			},
		});
	} catch (err) {
		console.error("User lookup error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

/** POST /api/messages – store one encrypted envelope for a recipient. */
async function handleSendMessage(request, env) {
	if (request.method !== "POST") {
		return jsonResponse({ success: false, error: "Method not allowed. Use POST." }, 405);
	}
	if (!getCookie(request, "session_id")) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	let body;
	try {
		body = await request.json();
	} catch {
		return jsonResponse({ success: false, error: "Invalid JSON body." }, 400);
	}

	const payload = body || {};
	const recipientId = payload.recipientId;
	const { clientId, ciphertext, iv } = payload;

	if (!Number.isInteger(recipientId) || recipientId <= 0) {
		return jsonResponse({ success: false, error: "recipientId must be a positive integer." }, 400);
	}
	if (typeof clientId !== "string" || !UUID_RE.test(clientId)) {
		return jsonResponse({ success: false, error: "clientId must be a UUID." }, 400);
	}
	if (!isBase64(ciphertext, MAX_CIPHERTEXT_CHARS)) {
		return jsonResponse({ success: false, error: "ciphertext must be base64." }, 400);
	}
	if (!isBase64(iv, MAX_IV_CHARS)) {
		return jsonResponse({ success: false, error: "iv must be base64." }, 400);
	}

	const client = await createDbClient(env);
	try {
		await client.connect();
		const senderId = await authenticatedUserId(request, client);
		if (senderId === null) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}
		if (senderId === recipientId) {
			return jsonResponse({ success: false, error: "You cannot message yourself." }, 400);
		}

		// The recipient must have published a key, otherwise nobody could
		// ever decrypt the envelope.
		const recipient = await client.query(
			`SELECT 1 FROM accounts a
			 JOIN identity_keys k ON k.user_id = a.id
			 WHERE a.id = $1`,
			[recipientId]
		);
		if (recipient.rows.length === 0) {
			return jsonResponse(
				{ success: false, error: "This user has not set up messaging yet." },
				404
			);
		}

		// Idempotent retry: if the client crashed after a successful POST but
		// before saving the server id, resending the same UUID is harmless.
		const existing = await client.query(
			`SELECT id::text AS id, created_at FROM messages
			 WHERE sender_id = $1 AND client_id = $2`,
			[senderId, clientId]
		);
		if (existing.rows.length > 0) {
			return jsonResponse({
				success: true,
				duplicate: true,
				id: existing.rows[0].id,
				createdAt: new Date(existing.rows[0].created_at).toISOString(),
			});
		}

		let inserted = null;
		try {
			inserted = await client.query(
				`INSERT INTO messages (sender_id, recipient_id, client_id, ciphertext, iv)
				 VALUES ($1, $2, $3, $4, $5)
				 RETURNING id::text AS id, created_at`,
				[senderId, recipientId, clientId, ciphertext, iv]
			);
		} catch (err) {
			// Concurrent duplicate: look up the row that won the race.
			if (err.code !== "23505") throw err;
			const raced = await client.query(
				`SELECT id::text AS id, created_at FROM messages
				 WHERE sender_id = $1 AND client_id = $2`,
				[senderId, clientId]
			);
			inserted = raced;
		}

		const row = inserted.rows[0];
		return jsonResponse({
			success: true,
			id: row.id,
			createdAt: new Date(row.created_at).toISOString(),
		});
	} catch (err) {
		console.error("Send message error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

/** GET /api/messages – fetch the next batch of encrypted envelopes for me. */
async function handleListMessages(request, env) {
	if (request.method !== "GET") {
		return jsonResponse({ success: false, error: "Method not allowed. Use GET." }, 405);
	}
	if (!getCookie(request, "session_id")) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}

	const params = new URL(request.url).searchParams;
	const rawSince = params.get("since") || "0";
	if (!/^\d{1,19}$/.test(rawSince)) {
		return jsonResponse({ success: false, error: "since must be a non-negative integer." }, 400);
	}
	const rawLimit = Number.parseInt(params.get("limit") || "", 10);
	const limit = Number.isNaN(rawLimit) ? 50 : Math.min(Math.max(rawLimit, 1), 100);

	const client = await createDbClient(env);
	try {
		await client.connect();
		const myId = await authenticatedUserId(request, client);
		if (myId === null) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const result = await client.query(
			`SELECT id::text AS id, sender_id, client_id, ciphertext, iv, created_at
			 FROM messages
			 WHERE recipient_id = $1 AND id > $2::bigint
			 ORDER BY id ASC
			 LIMIT $3`,
			[myId, rawSince, limit]
		);

		const messages = result.rows.map((row) => ({
			id: row.id,
			senderId: row.sender_id,
			clientId: row.client_id,
			ciphertext: row.ciphertext,
			iv: row.iv,
			createdAt: new Date(row.created_at).toISOString(),
		}));
		const nextCursor = messages.length > 0 ? messages[messages.length - 1].id : rawSince;

		return jsonResponse({ success: true, messages, nextCursor });
	} catch (err) {
		console.error("List messages error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

/** DELETE /api/messages/:id – drop a relay copy after it is saved locally. */
async function handleDeleteMessage(request, env, messageId) {
	if (request.method !== "DELETE") {
		return jsonResponse({ success: false, error: "Method not allowed. Use DELETE." }, 405);
	}
	if (!getCookie(request, "session_id")) {
		return jsonResponse({ success: false, error: "Not logged in." }, 401);
	}
	if (!/^\d{1,19}$/.test(messageId)) {
		return jsonResponse({ success: false, error: "Invalid message id." }, 400);
	}

	const client = await createDbClient(env);
	try {
		await client.connect();
		const myId = await authenticatedUserId(request, client);
		if (myId === null) {
			return jsonResponse({ success: false, error: "Not logged in." }, 401);
		}

		const deleted = await client.query(
			`DELETE FROM messages WHERE id = $1::bigint AND recipient_id = $2 RETURNING id`,
			[messageId, myId]
		);
		if (deleted.rowCount === 0) {
			return jsonResponse({ success: false, error: "Message not found." }, 404);
		}

		return jsonResponse({ success: true, message: "Relay copy deleted." });
	} catch (err) {
		console.error("Delete message error:", err.message || err);
		return jsonResponse(
			{ success: false, error: "Database error. Please try again later." },
			500
		);
	} finally {
		try {
			await client.end();
		} catch {
			// ignore close errors
		}
	}
}

// ---------- main entry ----------

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const path = url.pathname;

		// Exact match for register / login
		if (path === "/api/register") {
			return handleRegister(request, env);
		}
		if (path === "/api/login") {
			return handleLogin(request, env);
		}
		if (path === "/api/delete") {
			return handleAccountDeletion(request, env)
		}

		// Exact match for upload
		if (path === "/api/upload") {
			return handleUpload(request, env);
		}

		// Exact match for text posts: GET reads the feed, POST creates a post.
		if (path === "/api/posts") {
			if (request.method === "GET") {
				return handleFeed(request, env);
			}
			if (request.method === "POST") {
				return handleCreateTextPost(request, env);
			}
			return jsonResponse(
				{ success: false, error: "Method not allowed. Use GET or POST." },
				405
			);
		}

		// Logout
		if (path === "/api/logout") {
			return handleLogout(request, env);
		}

		// ---- local-first messaging (end-to-end encrypted relay) ----
		if (path === "/api/keys") {
			return handlePublishKey(request, env);
		}
		if (path === "/api/users/lookup") {
			return handleUserLookup(request, env);
		}
		if (path === "/api/messages") {
			if (request.method === "GET") {
				return handleListMessages(request, env);
			}
			if (request.method === "POST") {
				return handleSendMessage(request, env);
			}
			return jsonResponse(
				{ success: false, error: "Method not allowed. Use GET or POST." },
				405
			);
		}

		const keyMatch = path.match(/^\/api\/keys\/(\d+)$/);
		if (keyMatch) {
			return handleGetKey(request, env, Number(keyMatch[1]));
		}

		const messageMatch = path.match(/^\/api\/messages\/(\d+)$/);
		if (messageMatch) {
			return handleDeleteMessage(request, env, messageMatch[1]);
		}

		// Media route: /api/media/:kind/:userId/:id
		const mediaMatch = path.match(/^\/api\/media\/(image|video)\/(\d+)\/(\d+)$/);
		if (mediaMatch) {
			const [, kind, userId, id] = mediaMatch;
			return handleMedia(request, env, { kind, userId: Number(userId), id: Number(id) });
		}

		// Delete post: /api/posts/:kind/:id
		const deleteMatch = path.match(/^\/api\/posts\/(text|image|video)\/(\d+)$/);
		if (deleteMatch) {
			const [, kind, id] = deleteMatch;
			return handleDeletePost(request, env, { kind, id: Number(id) });
		}

		// Unknown API route. Non-API requests are normally handled by the
		// static assets configured in wrangler.jsonc (public/index.html at "/").
		if (path.startsWith("/api/")) {
			return jsonResponse(
				{
					success: false,
					error:
						"Not found. Available endpoints: POST /api/register, POST /api/login, POST /api/logout, GET|POST /api/posts, DELETE /api/posts/:kind/:id, POST /api/upload, GET /api/media/:kind/:userId/:id, POST /api/delete, POST /api/keys, GET /api/keys/:userId, GET /api/users/lookup, GET|POST /api/messages, DELETE /api/messages/:id",
				},
				404
			);
		}

		// Forward anything that reaches the Worker to the assets binding,
		// which serves public/index.html for "/" and handles 404s.
		return env.ASSETS.fetch(request);
	},
};
