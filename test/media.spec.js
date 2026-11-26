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
	MY_BUCKET: { get: vi.fn() },
};

async function getMedia(kind, userId, id, { cookie = "session_id=abc" } = {}) {
	const headers = {};
	if (cookie !== null) headers.Cookie = cookie;

	const request = new Request(
		`http://example.com/api/media/${kind}/${userId}/${id}`,
		{
			method: "GET",
			headers,
		}
	);
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json() };
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);
	env.MY_BUCKET.get.mockResolvedValue(null);

	queryMock.mockImplementation((sql) => {
		if (typeof sql === "string" && sql.includes("FROM sessions")) {
			return Promise.resolve({ rowCount: 1, rows: [{}] });
		}
		return Promise.resolve({ rowCount: 0, rows: [] });
	});
});

describe("GET /api/media/:kind/:userId/:id", () => {
	it("returns 405 when the method is not GET", async () => {
		const request = new Request(
			"http://example.com/api/media/image/42/123",
			{ method: "POST" }
		);
		const response = await worker.fetch(request, env);

		expect(response.status).toBe(405);
		expect(await response.json()).toMatchObject({
			success: false,
			error: "Method not allowed. Use GET.",
		});
	});

	it("returns 401 when there is no session cookie", async () => {
		const { status, body } = await getMedia("image", 42, 123, { cookie: null });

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
			return Promise.resolve({ rowCount: 0, rows: [] });
		});

		const { status, body } = await getMedia("image", 42, 123);

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Not logged in.",
		});
	});

	it("returns 404 when the object does not exist in R2", async () => {
		env.MY_BUCKET.get.mockResolvedValue(null);

		const { status, body } = await getMedia("image", 42, 123);

		expect(status).toBe(404);
		expect(body).toMatchObject({
			success: false,
			error: "Not found.",
		});
	});

	it("streams the object with the correct Content-Type and cache headers", async () => {
		const mockObject = {
			body: new ReadableStream(),
			httpMetadata: { contentType: "image/png" },
			size: 1234,
		};
		env.MY_BUCKET.get.mockResolvedValue(mockObject);

		const response = await worker.fetch(
			new Request("http://example.com/api/media/image/42/123", {
				method: "GET",
				headers: { Cookie: "session_id=abc" },
			}),
			env
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("image/png");
		expect(response.headers.get("Cache-Control")).toBe("private, max-age=3600");
		expect(response.headers.get("Content-Length")).toBe("1234");
		expect(env.MY_BUCKET.get).toHaveBeenCalledWith("images/42/123");
	});

	it("streams video with the correct content type", async () => {
		const mockObject = {
			body: new ReadableStream(),
			httpMetadata: { contentType: "video/mp4" },
			size: 5678,
		};
		env.MY_BUCKET.get.mockResolvedValue(mockObject);

		const response = await worker.fetch(
			new Request("http://example.com/api/media/video/7/999", {
				method: "GET",
				headers: { Cookie: "session_id=abc" },
			}),
			env
		);

		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("video/mp4");
		expect(response.headers.get("Content-Length")).toBe("5678");
		expect(env.MY_BUCKET.get).toHaveBeenCalledWith("videos/7/999");
	});

	it("returns 500 when the session query fails", async () => {
		queryMock.mockImplementation((sql) => {
			if (typeof sql === "string" && sql.includes("FROM sessions")) {
				return Promise.reject(new Error("db down"));
			}
			return Promise.resolve({ rowCount: 0, rows: [] });
		});

		const { status, body } = await getMedia("image", 42, 123);

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});
	});
});