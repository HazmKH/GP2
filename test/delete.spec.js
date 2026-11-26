import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src";

// The delete handler lazily imports `pg` and creates a client. Mock the module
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

async function postDelete(payload) {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const request = new Request("http://example.com/api/delete", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
	});
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json() };
}

function deleteQueries() {
	return queryMock.mock.calls.filter(
		([sql]) =>
			typeof sql === "string" && sql.includes("DELETE FROM accounts")
	);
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
		rows: [{ id: 42, password: "stored-hash" }],
	});
});

describe("POST /api/delete", () => {
	it("returns 405 when the method is not POST", async () => {
		const request = new Request("http://example.com/api/delete", {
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
		const { status, body } = await postDelete("{not valid json");

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "Invalid JSON body.",
		});
	});

	it("returns 400 when username is missing", async () => {
		const { status, body } = await postDelete({ password: "password123" });

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "username is required.",
		});
	});

	it("returns 400 when password is missing", async () => {
		const { status, body } = await postDelete({ username: "alice" });

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "password is required.",
		});
	});

	it("returns 401 when the account does not exist", async () => {
		queryMock.mockResolvedValueOnce({ rowCount: 0, rows: [] });

		const { status, body } = await postDelete({
			username: "ghost",
			password: "password123",
		});

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Wrong username or password.",
		});
		// Reauthentication failed, so nothing may be deleted.
		expect(deleteQueries()).toHaveLength(0);
	});

	it("returns 401 when the password is wrong", async () => {
		compareMock.mockResolvedValueOnce(false);

		const { status, body } = await postDelete({
			username: "alice",
			password: "wrongpassword",
		});

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Wrong username or password.",
		});
		// Reauthentication failed, so nothing may be deleted.
		expect(deleteQueries()).toHaveLength(0);
	});

	it("returns 200 and deletes the account when the password matches", async () => {
		const { status, body } = await postDelete({
			username: "alice",
			password: "password123",
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "User deleted successfully.",
		});

		const [deleteCall] = deleteQueries();
		expect(deleteCall).toBeDefined();
		// Deleted by the id resolved from the SELECT (42), not client input.
		expect(deleteCall[1]).toEqual([42]);
	});

	it("returns 500 when the database query fails", async () => {
		queryMock.mockRejectedValueOnce(new Error("boom"));

		const { status, body } = await postDelete({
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
