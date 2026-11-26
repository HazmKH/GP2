import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src";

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

async function postLogout({ cookie = "session_id=abc" } = {}) {
	const headers = {};
	if (cookie !== null) headers.Cookie = cookie;

	const request = new Request("http://example.com/api/logout", {
		method: "POST",
		headers,
	});
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json(), setCookie: response.headers.get("Set-Cookie") };
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);
	queryMock.mockResolvedValue({ rowCount: 1, rows: [] });
});

describe("POST /api/logout", () => {
	it("returns 405 when the method is not POST", async () => {
		const request = new Request("http://example.com/api/logout", { method: "GET" });
		const response = await worker.fetch(request, env);

		expect(response.status).toBe(405);
		expect(await response.json()).toMatchObject({
			success: false,
			error: "Method not allowed. Use POST.",
		});
	});

	it("returns 200 and clears the cookie when there is a session", async () => {
		const { status, body, setCookie } = await postLogout();

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Logged out successfully.",
		});
		expect(setCookie).toContain("session_id=");
		expect(setCookie).toContain("Max-Age=0");
		expect(queryMock).toHaveBeenCalledWith(
			"DELETE FROM sessions WHERE session_id = $1",
			["abc"]
		);
	});

	it("returns 200 even when there is no session cookie", async () => {
		const { status, body } = await postLogout({ cookie: null });

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Already logged out.",
		});
		expect(queryMock).not.toHaveBeenCalled();
	});

	it("returns 500 when the DB query fails", async () => {
		queryMock.mockRejectedValueOnce(new Error("db down"));

		const { status, body } = await postLogout();

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});
	});
});