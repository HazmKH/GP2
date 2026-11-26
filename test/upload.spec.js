import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src";

// The upload handler lazily imports `pg` and creates a client. Mock the module
// so no real database connection is ever made.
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

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// Fake env with a mocked R2 bucket and Hyperdrive binding.
const env = {
	HYPERDRIVE: { connectionString: "postgres://fake" },
	MY_BUCKET: { put: vi.fn(), delete: vi.fn() },
};

async function postUpload({
	contentType = "image/png",
	cookie = "session_id=abc",
	body = new Uint8Array([1, 2, 3]),
} = {}) {
	const headers = {};
	if (contentType) headers["Content-Type"] = contentType;
	if (cookie !== null) headers.Cookie = cookie;

	const request = new Request("http://example.com/api/upload", {
		method: "POST",
		headers,
		body,
	});
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json() };
}

function insertQueries(table) {
	return queryMock.mock.calls.filter(
		([sql]) => typeof sql === "string" && sql.includes(`INSERT INTO ${table}`)
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);
	env.MY_BUCKET.put.mockResolvedValue(undefined);
	env.MY_BUCKET.delete.mockResolvedValue(undefined);

	// Default: a valid session for user 42, and inserts succeed.
	queryMock.mockImplementation((sql) => {
		if (typeof sql === "string" && sql.includes("FROM sessions")) {
			return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
		}
		return Promise.resolve({ rowCount: 1, rows: [] });
	});
});

describe("POST /api/upload", () => {
	it("returns 405 when the method is not POST", async () => {
		const request = new Request("http://example.com/api/upload", {
			method: "GET",
		});
		const response = await worker.fetch(request, env);

		expect(response.status).toBe(405);
		expect(await response.json()).toMatchObject({
			success: false,
			error: "Method not allowed. Use POST.",
		});
	});

	it("returns 401 when there is no session cookie", async () => {
		const { status, body } = await postUpload({ cookie: null });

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

		const { status, body } = await postUpload();

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Not logged in.",
		});
		expect(env.MY_BUCKET.put).not.toHaveBeenCalled();
	});

	it("returns 415 for an unsupported content type", async () => {
		const { status, body } = await postUpload({ contentType: "text/plain" });

		expect(status).toBe(415);
		expect(body).toMatchObject({
			success: false,
			error: "Unsupported media type. Upload an image or video.",
		});
		expect(env.MY_BUCKET.put).not.toHaveBeenCalled();
	});

	it("returns 413 when the file is larger than 10 MB", async () => {
		const { status, body } = await postUpload({
			body: new Uint8Array(MAX_UPLOAD_BYTES + 1),
		});

		expect(status).toBe(413);
		expect(body).toMatchObject({
			success: false,
			error: "File too large. Maximum allowed size is 10 MB.",
		});
		expect(env.MY_BUCKET.put).not.toHaveBeenCalled();
	});

	it("uploads an image and records it in the images table", async () => {
		const { status, body } = await postUpload({
			contentType: "image/png",
			body: new Uint8Array([1, 2, 3]),
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Image uploaded successfully.",
		});

		expect(env.MY_BUCKET.put).toHaveBeenCalledTimes(1);
		const [key, , options] = env.MY_BUCKET.put.mock.calls[0];
		expect(key).toMatch(/^images\/42\/\d+$/);
		expect(options).toMatchObject({
			httpMetadata: { contentType: "image/png" },
		});

		const [insertCall] = insertQueries("images");
		expect(insertCall).toBeDefined();
		const [id, userId] = insertCall[1];
		expect(userId).toBe(42);
		// The object key is derived from the same id stored in the DB.
		expect(key).toBe(`images/42/${id}`);
		expect(body.id).toBe(id);
		expect(body.key).toBe(key);
	});

	it("uploads a video and records it in the videos table", async () => {
		const { status, body } = await postUpload({
			contentType: "video/mp4",
			body: new Uint8Array([1, 2, 3]),
		});

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			message: "Video uploaded successfully.",
		});

		const [key] = env.MY_BUCKET.put.mock.calls[0];
		expect(key).toMatch(/^videos\/42\/\d+$/);
		expect(insertQueries("videos")).toHaveLength(1);
		expect(insertQueries("images")).toHaveLength(0);
	});

	it("returns 500 and removes the row when the R2 upload fails", async () => {
		env.MY_BUCKET.put.mockRejectedValueOnce(new Error("r2 down"));

		const { status, body } = await postUpload();

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});

		// The row is inserted first, then removed when the upload fails.
		const [insertCall] = insertQueries("images");
		expect(insertCall).toBeDefined();
		const [id] = insertCall[1];

		const deleteCall = queryMock.mock.calls.find(
			([sql]) =>
				typeof sql === "string" && sql.includes("DELETE FROM images")
		);
		expect(deleteCall).toBeDefined();
		expect(deleteCall[1]).toEqual([id]);
	});

	it("returns 500 and does not upload when the DB insert fails", async () => {
		queryMock.mockImplementation((sql) => {
			if (typeof sql === "string" && sql.includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			return Promise.reject(new Error("db down"));
		});

		const { status, body } = await postUpload();

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});
		expect(env.MY_BUCKET.put).not.toHaveBeenCalled();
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

		const { status, body } = await postUpload();

		expect(status).toBe(200);
		expect(body).toMatchObject({ success: true });

		const attempts = insertQueries("images");
		expect(attempts).toHaveLength(2);
		expect(attempts[0][1][0]).not.toBe(attempts[1][1][0]);
	});
});
