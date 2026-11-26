import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src";

// The register handler lazily imports `pg` and creates a client. Mock the
// module so no real database connection is ever made.
const { queryMock, connectMock, endMock } = vi.hoisted(() => ({
	queryMock: vi.fn(),
	connectMock: vi.fn(),
	endMock: vi.fn(),
}));

vi.mock("pg", () => ({
	// Use a regular function so `new Client(...)` works.
	Client: vi.fn(function () {
		return {
			connect: connectMock,
			query: queryMock,
			end: endMock,
			// createDbClient registers an 'error' listener on the client.
			on: vi.fn(),
		};
	}),
}));

// Keep hashing fast and deterministic. The tests only care about the
// status code and response message, not the hash itself.
vi.mock("bcryptjs", () => ({
	default: {
		hash: vi.fn(async (password) => `hashed:${password}`),
		compare: vi.fn(async () => true),
	},
}));

// Fake env that satisfies the `env.HYPERDRIVE.connectionString` check.
const env = { HYPERDRIVE: { connectionString: "postgres://fake" } };

async function postRegister(payload) {
	const body = typeof payload === "string" ? payload : JSON.stringify(payload);
	const request = new Request("http://example.com/api/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
	});
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json() };
}

beforeEach(() => {
	vi.clearAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);
	// Default: a successful INSERT.
	queryMock.mockResolvedValue({ rowCount: 1, rows: [{ id: 1 }] });
});

describe("POST /api/register", () => {
	it("returns 405 when the method is not POST", async () => {
		const request = new Request("http://example.com/api/register", {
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
		const { status, body } = await postRegister("{not valid json");

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "Invalid JSON body.",
		});
	});

	it("returns 400 when username is missing", async () => {
		const { status, body } = await postRegister({
			password: "longenoughpassword",
		});

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "username is required and must be at least 3 characters.",
		});
	});

	it("returns 400 when username is too short", async () => {
		const { status, body } = await postRegister({
			username: "ab",
			password: "longenoughpassword",
		});

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "username is required and must be at least 3 characters.",
		});
	});

	it("returns 400 when password is missing", async () => {
		const { status, body } = await postRegister({ username: "alice" });

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "password is required and must be at least 8 characters.",
		});
	});

	it("returns 400 when password is too short", async () => {
		const { status, body } = await postRegister({
			username: "alice",
			password: "short",
		});

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "password is required and must be at least 8 characters.",
		});
	});

	it("returns 200 and a success message for a valid registration", async () => {
		const { status, body } = await postRegister({
			username: "alice",
			password: "password123",
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "User registered successfully.",
		});
	});

	it("returns 409 when the username is already taken", async () => {
		// ON CONFLICT DO NOTHING yields rowCount 0.
		queryMock.mockResolvedValueOnce({ rowCount: 0, rows: [] });

		const { status, body } = await postRegister({
			username: "alice",
			password: "password123",
		});

		expect(status).toBe(409);
		expect(body).toMatchObject({
			success: false,
			error: "Username already taken.",
		});
	});

	it("retries with a new id when the account id collides", async () => {
		// First INSERT hits the id primary key (23505), the second succeeds.
		const collision = Object.assign(new Error("duplicate key"), {
			code: "23505",
		});
		queryMock
			.mockRejectedValueOnce(collision)
			.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 2 }] });

		const { status, body } = await postRegister({
			username: "alice",
			password: "password123",
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "User registered successfully.",
		});

		const inserts = queryMock.mock.calls.filter(
			([sql]) =>
				typeof sql === "string" && sql.includes("INSERT INTO accounts")
		);
		expect(inserts).toHaveLength(2);
		// A fresh id was generated for the retry.
		expect(inserts[0][1][0]).not.toBe(inserts[1][1][0]);
	});

	it("returns 500 when the database query fails", async () => {
		queryMock.mockRejectedValueOnce(new Error("boom"));

		const { status, body } = await postRegister({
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
