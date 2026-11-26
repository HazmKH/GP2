import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src";

// Mock `pg` so no real database connection is made.
const { queryMock, connectMock, endMock } = vi.hoisted(() => ({
	queryMock: vi.fn(),
	connectMock: vi.fn(),
	endMock: vi.fn(),
}));

vi.mock("pg", () => {
	class Client {
		connect(...args) {
			return connectMock(...args);
		}
		query(...args) {
			return queryMock(...args);
		}
		end(...args) {
			return endMock(...args);
		}
		on() {}
	}
	return { Client };
});

const env = { HYPERDRIVE: { connectionString: "postgres://fake" } };

const PUBLIC_KEY = btoa("x".repeat(91));
const CIPHERTEXT = btoa("ciphertext");
const IV = btoa("123456789012");
const CLIENT_ID = "123e4567-e89b-42d3-a456-426614174000";

async function call(path, { method = "GET", body, cookie = "session_id=abc" } = {}) {
	const headers = {};
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (cookie !== null) headers.Cookie = cookie;

	const request = new Request("http://example.com" + path, {
		method,
		headers,
		body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
	});
	const response = await worker.fetch(request, env);
	let data = null;
	try {
		data = await response.json();
	} catch {
		// ignore
	}
	return { status: response.status, body: data };
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);

	queryMock.mockImplementation((sql, params) => {
		if (typeof sql !== "string") return Promise.resolve({ rowCount: 0, rows: [] });

		if (sql.includes("FROM sessions")) {
			return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
		}
		if (sql.includes("INSERT INTO identity_keys")) {
			return Promise.resolve({ rowCount: 1, rows: [{ public_key: params[1] }] });
		}
		if (sql.includes("SELECT public_key FROM identity_keys")) {
			return Promise.resolve({ rowCount: 1, rows: [{ public_key: PUBLIC_KEY }] });
		}
		if (sql.includes("JOIN identity_keys k ON k.user_id = a.id") && sql.includes("a.id = $1")) {
			return Promise.resolve({
				rowCount: 1,
				rows: [{ username: "alice", public_key: PUBLIC_KEY }],
			});
		}
		if (sql.includes("LEFT JOIN identity_keys")) {
			return Promise.resolve({
				rowCount: 1,
				rows: [{ id: 7, username: "alice", public_key: PUBLIC_KEY }],
			});
		}
		if (sql.includes("INSERT INTO messages")) {
			return Promise.resolve({
				rowCount: 1,
				rows: [{ id: "99", created_at: new Date("2026-01-01T00:00:00Z") }],
			});
		}
		if (sql.includes("WHERE sender_id = $1 AND client_id = $2")) {
			return Promise.resolve({ rowCount: 0, rows: [] });
		}
		if (sql.includes("SELECT id::text AS id, sender_id")) {
			return Promise.resolve({
				rowCount: 1,
				rows: [
					{
						id: "12",
						sender_id: 7,
						client_id: CLIENT_ID,
						ciphertext: CIPHERTEXT,
						iv: IV,
						created_at: new Date("2026-01-02T00:00:00Z"),
					},
				],
			});
		}
		if (sql.includes("DELETE FROM messages")) {
			return Promise.resolve({ rowCount: 1, rows: [{ id: 12 }] });
		}
		return Promise.resolve({ rowCount: 1, rows: [] });
	});
});

describe("POST /api/keys", () => {
	it("requires POST and a session", async () => {
		expect((await call("/api/keys", { method: "GET" })).status).toBe(405);
		expect((await call("/api/keys", { method: "POST", body: { publicKey: PUBLIC_KEY }, cookie: null })).status).toBe(401);
	});

	it("rejects an invalid public key", async () => {
		const { status, body } = await call("/api/keys", {
			method: "POST",
			body: { publicKey: "not base64!" },
		});
		expect(status).toBe(400);
		expect(body.success).toBe(false);
	});

	it("publishes a key", async () => {
		const { status, body } = await call("/api/keys", {
			method: "POST",
			body: { publicKey: PUBLIC_KEY },
		});
		expect(status).toBe(200);
		expect(body.success).toBe(true);
	});

	it("refuses to replace a different registered key", async () => {
		queryMock.mockImplementation((sql, params) => {
			if (String(sql).includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			if (String(sql).includes("INSERT INTO identity_keys")) {
				return Promise.resolve({ rowCount: 0, rows: [] });
			}
			if (String(sql).includes("SELECT public_key FROM identity_keys")) {
				return Promise.resolve({ rowCount: 1, rows: [{ public_key: "different" }] });
			}
			return Promise.resolve({ rowCount: 0, rows: [] });
		});

		const { status } = await call("/api/keys", {
			method: "POST",
			body: { publicKey: PUBLIC_KEY },
		});
		expect(status).toBe(409);
	});
});

describe("GET /api/keys/:userId and /api/users/lookup", () => {
	it("returns a public key", async () => {
		const { status, body } = await call("/api/keys/7");
		expect(status).toBe(200);
		expect(body.publicKey).toBe(PUBLIC_KEY);
		expect(body.user.username).toBe("alice");
	});

	it("returns 404 when the user has no key", async () => {
		queryMock.mockImplementation((sql) => {
			if (String(sql).includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			return Promise.resolve({ rowCount: 0, rows: [] });
		});
		expect((await call("/api/keys/7")).status).toBe(404);
	});

	it("looks up a username", async () => {
		const { status, body } = await call("/api/users/lookup?username=alice");
		expect(status).toBe(200);
		expect(body.user).toMatchObject({ id: 7, username: "alice", publicKey: PUBLIC_KEY });
	});

	it("rejects a too-short username", async () => {
		expect((await call("/api/users/lookup?username=ab")).status).toBe(400);
	});
});

describe("POST /api/messages", () => {
	const valid = {
		recipientId: 7,
		clientId: CLIENT_ID,
		ciphertext: CIPHERTEXT,
		iv: IV,
	};

	it("rejects bad payloads", async () => {
		expect((await call("/api/messages", { method: "POST", body: { ...valid, iv: "!!!" } })).status).toBe(400);
		expect((await call("/api/messages", { method: "POST", body: { ...valid, recipientId: 0 } })).status).toBe(400);
		expect((await call("/api/messages", { method: "POST", body: { ...valid, clientId: "nope" } })).status).toBe(400);
	});

	it("stores an encrypted envelope and returns a cursor id", async () => {
		const { status, body } = await call("/api/messages", {
			method: "POST",
			body: valid,
		});
		expect(status).toBe(200);
		expect(body).toMatchObject({ success: true, id: "99" });
	});

	it("is idempotent for the same client id", async () => {
		queryMock.mockImplementation((sql) => {
			if (String(sql).includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			if (String(sql).includes("SELECT 1 FROM accounts a")) {
				return Promise.resolve({ rowCount: 1, rows: [{ "1": 1 }] });
			}
			if (String(sql).includes("WHERE sender_id = $1 AND client_id = $2")) {
				return Promise.resolve({
					rowCount: 1,
					rows: [{ id: "55", created_at: new Date("2026-01-01T00:00:00Z") }],
				});
			}
			return Promise.resolve({ rowCount: 0, rows: [] });
		});

		const { status, body } = await call("/api/messages", {
			method: "POST",
			body: valid,
		});
		expect(status).toBe(200);
		expect(body).toMatchObject({ success: true, duplicate: true, id: "55" });
	});

	it("refuses to message a user without a key", async () => {
		queryMock.mockImplementation((sql) => {
			if (String(sql).includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			return Promise.resolve({ rowCount: 0, rows: [] });
		});
		const { status } = await call("/api/messages", { method: "POST", body: valid });
		expect(status).toBe(404);
	});
});

describe("GET /api/messages and DELETE /api/messages/:id", () => {
	it("lists envelopes with a next cursor", async () => {
		const { status, body } = await call("/api/messages?since=10&limit=50");
		expect(status).toBe(200);
		expect(body.messages).toHaveLength(1);
		expect(body.messages[0]).toMatchObject({ id: "12", senderId: 7, ciphertext: CIPHERTEXT });
		expect(body.nextCursor).toBe("12");
	});

	it("rejects an invalid cursor", async () => {
		expect((await call("/api/messages?since=abc")).status).toBe(400);
	});

	it("deletes a delivered relay copy", async () => {
		const { status, body } = await call("/api/messages/12", { method: "DELETE" });
		expect(status).toBe(200);
		expect(body.success).toBe(true);
	});
});
