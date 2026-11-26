import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src";

// The handler lazily imports `pg` and creates a client. Mock the module so no
// real database connection is ever made.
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
		// createDbClient registers an 'error' listener on the client.
		on() {}
	}
	return { Client };
});

const MAX_POST_LENGTH = 1000;

// Fake env that satisfies the `env.HYPERDRIVE.connectionString` check.
const env = { HYPERDRIVE: { connectionString: "postgres://fake" } };

async function postText(payload, { cookie = "session_id=abc" } = {}) {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const headers = { "Content-Type": "application/json" };
	if (cookie !== null) headers.Cookie = cookie;

	const request = new Request("http://example.com/api/posts", {
		method: "POST",
		headers,
		body,
	});
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json() };
}

function insertQueries() {
	return queryMock.mock.calls.filter(
		([sql]) => typeof sql === "string" && sql.includes("INSERT INTO texts")
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);

	// Default: a valid session for user 42, and inserts succeed.
	queryMock.mockImplementation((sql) => {
		if (typeof sql === "string" && sql.includes("FROM sessions")) {
			return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
		}
		return Promise.resolve({ rowCount: 1, rows: [] });
	});
});

describe("POST /api/posts", () => {
	it("returns 405 when the method is neither GET nor POST", async () => {
		const request = new Request("http://example.com/api/posts", {
			method: "PUT",
		});
		const response = await worker.fetch(request, env);

		expect(response.status).toBe(405);
		expect(await response.json()).toMatchObject({
			success: false,
			error: "Method not allowed. Use GET or POST.",
		});
	});

	it("returns 401 when there is no session cookie", async () => {
		const { status, body } = await postText({ body: "hello" }, { cookie: null });

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Not logged in.",
		});
		expect(queryMock).not.toHaveBeenCalled();
	});

	it("returns 401 when the session is invalid", async () => {
		queryMock.mockImplementation((sql) => {
			if (typeof sql === "string" && sql.includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 0, rows: [] });
			}
			return Promise.resolve({ rowCount: 1, rows: [] });
		});

		const { status, body } = await postText({ body: "hello" });

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Not logged in.",
		});
		expect(insertQueries()).toHaveLength(0);
	});

	it("returns 400 for an invalid JSON body", async () => {
		const { status, body } = await postText("{not valid json");

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "Invalid JSON body.",
		});
	});

	it("returns 400 when body is missing", async () => {
		const { status, body } = await postText({});

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "body is required.",
		});
	});

	it("returns 400 when body is only whitespace", async () => {
		const { status, body } = await postText({ body: "   " });

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "body is required.",
		});
	});

	it("returns 400 when body is too long", async () => {
		const { status, body } = await postText({
			body: "a".repeat(MAX_POST_LENGTH + 1),
		});

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: `body must be at most ${MAX_POST_LENGTH} characters.`,
		});
		expect(insertQueries()).toHaveLength(0);
	});

	it("creates a text post for a logged-in user", async () => {
		const { status, body } = await postText({ body: "  Hello world  " });

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Post created successfully.",
		});

		const [insertCall] = insertQueries();
		expect(insertCall).toBeDefined();
		const [id, text, userId] = insertCall[1];
		expect(userId).toBe(42);
		// Stored text is trimmed.
		expect(text).toBe("Hello world");
		expect(body.id).toBe(id);
		expect(body.body).toBe("Hello world");
	});

	it("retries with a new id when the insert collides", async () => {
		let inserts = 0;
		queryMock.mockImplementation((sql) => {
			if (typeof sql === "string" && sql.includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			inserts += 1;
			// First attempt collides, second succeeds.
			return Promise.resolve({ rowCount: inserts === 1 ? 0 : 1, rows: [] });
		});

		const { status, body } = await postText({ body: "hello" });

		expect(status).toBe(200);
		expect(body).toMatchObject({ success: true });

		const attempts = insertQueries();
		expect(attempts).toHaveLength(2);
		expect(attempts[0][1][0]).not.toBe(attempts[1][1][0]);
	});

	it("returns 500 when the database query fails", async () => {
		queryMock.mockImplementation((sql) => {
			if (typeof sql === "string" && sql.includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			return Promise.reject(new Error("db down"));
		});

		const { status, body } = await postText({ body: "hello" });

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});
	});
});
