import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src";

// The login handler lazily imports `pg` and creates a client. Mock the module
// so no real database connection is ever made.
const { queryMock, connectMock, endMock, compareMock, hashMock } = vi.hoisted(
	() => ({
		queryMock: vi.fn(),
		connectMock: vi.fn(),
		endMock: vi.fn(),
		compareMock: vi.fn(),
		hashMock: vi.fn(),
	})
);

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

vi.mock("bcryptjs", () => ({
	default: {
		hash: hashMock,
		compare: compareMock,
	},
}));

// Fake env that satisfies the `env.HYPERDRIVE.connectionString` check.
const env = { HYPERDRIVE: { connectionString: "postgres://fake" } };

async function postLogin(payload) {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const request = new Request("http://example.com/api/login", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
	});
	const response = await worker.fetch(request, env);
	return {
		status: response.status,
		body: await response.json(),
		setCookie: response.headers.get("Set-Cookie"),
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);
	hashMock.mockResolvedValue("hashed");
	compareMock.mockResolvedValue(true);
	// Default: SELECT finds the account.
	queryMock.mockResolvedValue({
		rowCount: 1,
		rows: [{ id: 42, username: "alice", password: "stored-hash" }],
	});
});

describe("POST /api/login", () => {
	it("returns 405 when the method is not POST", async () => {
		const request = new Request("http://example.com/api/login", {
			method: "GET",
		});
		const response = await worker.fetch(request, env);

		expect(response.status).toBe(405);
		expect(await response.json()).toMatchObject({
			success: false,
			error: "Method not allowed. Use POST.",
		});
	});

	it("returns 400 for an invalid JSON body", async () => {
		const { status, body } = await postLogin("{not valid json");

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "Invalid JSON body.",
		});
	});

	it("returns 409 when the account does not exist", async () => {
		queryMock.mockResolvedValueOnce({ rowCount: 0, rows: [] });

		const { status, body } = await postLogin({
			username: "ghost",
			password: "password123",
		});

		expect(status).toBe(409);
		expect(body).toMatchObject({
			success: false,
			error: "Wrong username or password.",
		});
	});

	it("returns 409 when the password is wrong", async () => {
		compareMock.mockResolvedValueOnce(false);

		const { status, body, setCookie } = await postLogin({
			username: "alice",
			password: "wrongpassword",
		});

		expect(status).toBe(409);
		expect(body).toMatchObject({
			success: false,
			error: "Wrong username or password.",
		});
		expect(setCookie).toBeNull();
	});

	it("returns 200 with a success message and a session cookie when credentials are valid", async () => {
		const { status, body, setCookie } = await postLogin({
			username: "alice",
			password: "password123",
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "User login successful.",
		});
		// Session ids are UUIDs, not guessable numbers.
		expect(body.sessionId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
		);
		expect(setCookie).toContain(`session_id=${body.sessionId}`);
		expect(setCookie).toContain("HttpOnly");
		// Login now returns the user's id so the frontend can show delete buttons.
		expect(body.userId).toBe(42);
		// And the username for the account menu dropdown.
		expect(body.username).toBe("alice");
		expect(setCookie).toContain("SameSite=Lax");
		expect(setCookie).toContain("Max-Age=604800");
		// Tests run over http, so Secure must not be set.
		expect(setCookie).not.toContain("Secure");
	});

	it("does not require user_id and ties the session to the account id from the DB", async () => {
		// No user_id in the payload.
		const { status, body } = await postLogin({
			username: "alice",
			password: "password123",
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "User login successful.",
		});

		const insertCall = queryMock.mock.calls.find(
			([sql]) =>
				typeof sql === "string" && sql.includes("INSERT INTO sessions")
		);
		expect(insertCall).toBeDefined();
		// Second query parameter is the account id resolved from the SELECT (42),
		// not something supplied by the client.
		expect(insertCall[1][1]).toBe(42);
	});

	it("returns 500 when the database query fails", async () => {
		queryMock.mockRejectedValueOnce(new Error("boom"));

		const { status, body } = await postLogin({
			username: "alice",
			password: "password123",
		});

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});
	});
});
