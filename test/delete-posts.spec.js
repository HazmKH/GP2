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

const env = {
	HYPERDRIVE: { connectionString: "postgres://fake" },
	MY_BUCKET: { delete: vi.fn() },
};

async function deletePost(kind, id, { cookie = "session_id=abc" } = {}) {
	const headers = {};
	if (cookie !== null) headers.Cookie = cookie;

	const request = new Request(
		`http://example.com/api/posts/${kind}/${id}`,
		{
			method: "DELETE",
			headers,
		}
	);
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json() };
}

function mockSession(userId = 42, valid = true) {
	return valid
		? Promise.resolve({ rowCount: 1, rows: [{ user_id: userId }] })
		: Promise.resolve({ rowCount: 0, rows: [] });
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);
	env.MY_BUCKET.delete.mockResolvedValue(undefined);

	queryMock.mockImplementation((sql) => {
		if (typeof sql === "string" && sql.includes("FROM sessions")) {
			return mockSession();
		}
		return Promise.resolve({ rowCount: 0, rows: [] });
	});
});

describe("DELETE /api/posts/:kind/:id", () => {
	it("returns 405 when the method is not DELETE", async () => {
		const request = new Request("http://example.com/api/posts/text/123", {
			method: "POST",
		});
		const response = await worker.fetch(request, env);

		expect(response.status).toBe(405);
		expect(await response.json()).toMatchObject({
			success: false,
			error: "Method not allowed. Use DELETE.",
		});
	});

	it("returns 404 for an invalid kind (route doesn't match)", async () => {
		const { status, body } = await deletePost("photo", 123);

		expect(status).toBe(404);
		expect(body).toMatchObject({
			success: false,
		});
	});

	it("returns 404 for an invalid id (route doesn't match)", async () => {
		const { status, body } = await deletePost("text", "abc");

		expect(status).toBe(404);
		expect(body).toMatchObject({
			success: false,
		});
	});

	it("returns 404 for a negative id (route doesn't match)", async () => {
		const { status, body } = await deletePost("text", -5);

		expect(status).toBe(404);
		expect(body).toMatchObject({
			success: false,
		});
	});

	it("returns 401 when there is no session cookie", async () => {
		const { status, body } = await deletePost("text", 123, { cookie: null });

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
				return mockSession(42, false);
			}
			return Promise.resolve({ rowCount: 0, rows: [] });
		});

		const { status, body } = await deletePost("text", 123);

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Not logged in.",
		});
	});

	it("returns 404 when the post does not exist", async () => {
		// DELETE misses, then SELECT 1 FROM texts WHERE id = 123 also misses
		queryMock
			.mockImplementation((sql) => {
				if (sql.includes("FROM sessions")) return mockSession();
				if (sql.includes("DELETE FROM")) return Promise.resolve({ rowCount: 0, rows: [] });
				if (sql.includes("SELECT 1 FROM")) return Promise.resolve({ rowCount: 0, rows: [] });
				return Promise.resolve({ rowCount: 0, rows: [] });
			});

		const { status, body } = await deletePost("text", 123);

		expect(status).toBe(404);
		expect(body).toMatchObject({
			success: false,
			error: "Post not found.",
		});
		expect(env.MY_BUCKET.delete).not.toHaveBeenCalled();
	});

	it("returns 403 when the post exists but belongs to another user", async () => {
		queryMock
			.mockImplementation((sql) => {
				if (sql.includes("FROM sessions")) return mockSession(42);
				if (sql.includes("DELETE FROM")) return Promise.resolve({ rowCount: 0, rows: [] });
				if (sql.includes("SELECT 1 FROM")) return Promise.resolve({ rowCount: 1, rows: [{}] });
				return Promise.resolve({ rowCount: 0, rows: [] });
			});

		const { status, body } = await deletePost("text", 123);

		expect(status).toBe(403);
		expect(body).toMatchObject({
			success: false,
			error: "You can only delete your own posts.",
		});
		expect(env.MY_BUCKET.delete).not.toHaveBeenCalled();
	});

	it("deletes a text post and does not call R2", async () => {
		queryMock
			.mockImplementation((sql) => {
				if (sql.includes("FROM sessions")) return mockSession(42);
				if (sql.includes("DELETE FROM texts"))
					return Promise.resolve({ rowCount: 1, rows: [{ id: 123 }] });
				if (sql.includes("SELECT 1 FROM")) return Promise.resolve({ rowCount: 0, rows: [] });
				return Promise.resolve({ rowCount: 0, rows: [] });
			});

		const { status, body } = await deletePost("text", 123);

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Post deleted successfully.",
			kind: "text",
			id: 123,
		});

		const delCall = queryMock.mock.calls.find(([sql]) =>
			sql.includes("DELETE FROM texts")
		);
		expect(delCall).toBeDefined();
		expect(delCall[1]).toEqual([123, 42]);

		expect(env.MY_BUCKET.delete).not.toHaveBeenCalled();
	});

	it("deletes an image post and removes the R2 object", async () => {
		queryMock
			.mockImplementation((sql) => {
				if (sql.includes("FROM sessions")) return mockSession(42);
				if (sql.includes("DELETE FROM images"))
					return Promise.resolve({ rowCount: 1, rows: [{ id: 987654 }] });
				if (sql.includes("SELECT 1 FROM")) return Promise.resolve({ rowCount: 0, rows: [] });
				return Promise.resolve({ rowCount: 0, rows: [] });
			});

		const { status, body } = await deletePost("image", 987654);

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Post deleted successfully.",
			kind: "image",
			id: 987654,
		});

		expect(env.MY_BUCKET.delete).toHaveBeenCalledWith("images/42/987654");
	});

	it("deletes a video post and removes the R2 object", async () => {
		queryMock
			.mockImplementation((sql) => {
				if (sql.includes("FROM sessions")) return mockSession(42);
				if (sql.includes("DELETE FROM videos"))
					return Promise.resolve({ rowCount: 1, rows: [{ id: 555 }] });
				if (sql.includes("SELECT 1 FROM")) return Promise.resolve({ rowCount: 0, rows: [] });
				return Promise.resolve({ rowCount: 0, rows: [] });
			});

		const { status, body } = await deletePost("video", 555);

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Post deleted successfully.",
			kind: "video",
			id: 555,
		});

		expect(env.MY_BUCKET.delete).toHaveBeenCalledWith("videos/42/555");
	});

	it("succeeds even if the R2 delete throws (best-effort cleanup)", async () => {
		env.MY_BUCKET.delete.mockRejectedValueOnce(new Error("r2 down"));

		queryMock
			.mockImplementation((sql) => {
				if (sql.includes("FROM sessions")) return mockSession(42);
				if (sql.includes("DELETE FROM images"))
					return Promise.resolve({ rowCount: 1, rows: [{ id: 999 }] });
				if (sql.includes("SELECT 1 FROM")) return Promise.resolve({ rowCount: 0, rows: [] });
				return Promise.resolve({ rowCount: 0, rows: [] });
			});

		const { status, body } = await deletePost("image", 999);

		expect(status).toBe(200);
		expect(body.success).toBe(true);
		expect(env.MY_BUCKET.delete).toHaveBeenCalledWith("images/42/999");
	});

	it("returns 500 when the DB delete query fails", async () => {
		queryMock.mockImplementation((sql) => {
			if (sql.includes("FROM sessions")) return mockSession(42);
			return Promise.reject(new Error("db down"));
		});

		const { status, body } = await deletePost("text", 123);

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});
	});
});