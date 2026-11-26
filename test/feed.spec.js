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

async function getFeed({ cookie = "session_id=abc", query = "" } = {}) {
	const headers = {};
	if (cookie !== null) headers.Cookie = cookie;

	const request = new Request(`http://example.com/api/posts${query}`, {
		method: "GET",
		headers,
	});
	const response = await worker.fetch(request, env);
	return { status: response.status, body: await response.json() };
}

function textRow(id, createdAt, { userId = 42, username = "alice", body = "hello" } = {}) {
	return { kind: "text", id, user_id: userId, body, created_at: createdAt, username };
}

function mediaRow(kind, id, createdAt, { userId = 7, username = "bob" } = {}) {
	return { kind, id, user_id: userId, body: null, created_at: createdAt, username };
}

function mockBranches({
	text = [],
	image = [],
	video = [],
	session = [{ user_id: 42 }],
} = {}) {
	queryMock.mockImplementation((sql) => {
		if (typeof sql === "string" && sql.includes("FROM sessions")) {
			return Promise.resolve({ rowCount: session.length, rows: session });
		}
		if (typeof sql === "string" && sql.includes("FROM texts")) {
			return Promise.resolve({ rowCount: text.length, rows: text });
		}
		if (typeof sql === "string" && sql.includes("FROM images")) {
			return Promise.resolve({ rowCount: image.length, rows: image });
		}
		if (typeof sql === "string" && sql.includes("FROM videos")) {
			return Promise.resolve({ rowCount: video.length, rows: video });
		}
		return Promise.resolve({ rowCount: 0, rows: [] });
	});
}

function branchCall(table) {
	return queryMock.mock.calls.find(
		([sql]) => typeof sql === "string" && sql.includes(`FROM ${table} `)
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	connectMock.mockResolvedValue(undefined);
	endMock.mockResolvedValue(undefined);
	mockBranches();
});

describe("GET /api/posts", () => {
	it("returns 401 when there is no session cookie", async () => {
		const { status, body } = await getFeed({ cookie: null });

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Not logged in.",
		});
		expect(queryMock).not.toHaveBeenCalled();
	});

	it("returns 401 when the session is invalid", async () => {
		mockBranches({ session: [] });

		const { status, body } = await getFeed();

		expect(status).toBe(401);
		expect(body).toMatchObject({
			success: false,
			error: "Not logged in.",
		});
		expect(branchCall("texts")).toBeUndefined();
	});

	it("returns 400 for an invalid cursor", async () => {
		const { status, body } = await getFeed({ query: "?cursor=***" });

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "Invalid cursor.",
		});
	});

	it("returns an empty feed when there are no posts", async () => {
		const { status, body } = await getFeed();

		expect(status).toBe(200);
		expect(body).toMatchObject({
			success: true,
			posts: [],
			nextCursor: null,
		});
	});

	it("merges the three tables newest first and builds media URLs", async () => {
		mockBranches({
			text: [textRow(1, "2026-11-26T10:00:00.000Z")],
			image: [mediaRow("image", 2, "2026-11-26T11:00:00.000Z")],
			video: [mediaRow("video", 3, "2026-11-26T09:00:00.000Z")],
		});

		const { status, body } = await getFeed();

		expect(status).toBe(200);
		expect(body.posts.map((post) => post.uid)).toEqual([
			"image:2",
			"text:1",
			"video:3",
		]);

		const [image, text, video] = body.posts;
		expect(image).toMatchObject({
			kind: "image",
			id: 2,
			body: null,
			mediaUrl: "/api/media/image/7/2",
			author: { id: 7, username: "bob" },
		});
		expect(text).toMatchObject({
			kind: "text",
			id: 1,
			body: "hello",
			mediaUrl: null,
			author: { id: 42, username: "alice" },
		});
		expect(video.mediaUrl).toBe("/api/media/video/7/3");
		// Only 3 rows, so the page is not full.
		expect(body.nextCursor).toBeNull();
	});

	it("breaks ties by kind then id, descending", async () => {
		const at = "2026-11-26T10:00:00.000Z";
		mockBranches({
			text: [textRow(5, at)],
			image: [mediaRow("image", 9, at)],
			video: [mediaRow("video", 2, at)],
		});

		const { body } = await getFeed();

		// "video" > "text" > "image" for equal timestamps.
		expect(body.posts.map((post) => post.uid)).toEqual([
			"video:2",
			"text:5",
			"image:9",
		]);
	});

	it("returns a next cursor and applies it to each branch", async () => {
		mockBranches({
			text: [
				textRow(1, "2026-11-26T10:00:00.000Z"),
				textRow(2, "2026-11-26T09:00:00.000Z"),
			],
			image: [mediaRow("image", 3, "2026-11-26T11:00:00.000Z")],
		});

		const first = await getFeed({ query: "?limit=2" });

		expect(first.status).toBe(200);
		expect(first.body.posts.map((post) => post.uid)).toEqual([
			"image:3",
			"text:1",
		]);
		expect(typeof first.body.nextCursor).toBe("string");

		// Second page: send the cursor back and inspect the generated queries.
		queryMock.mockClear();
		await getFeed({
			query: `?limit=5&cursor=${encodeURIComponent(first.body.nextCursor)}`,
		});

		const textCall = branchCall("texts");
		const imageCall = branchCall("images");
		const videoCall = branchCall("videos");

		// Cursor points at text:1 at 10:00.
		expect(textCall[0]).toContain(
			"WHERE (t.created_at, t.id) < ($1::timestamp, $2)"
		);
		expect(textCall[1]).toEqual(["2026-11-26T10:00:00.000Z", 1, 5]);

		expect(imageCall[0]).toContain("WHERE t.created_at <= $1::timestamp");
		expect(imageCall[1]).toEqual(["2026-11-26T10:00:00.000Z", 5]);

		expect(videoCall[0]).toContain("WHERE t.created_at < $1::timestamp");
		expect(videoCall[1]).toEqual(["2026-11-26T10:00:00.000Z", 5]);
	});

	it("clamps the limit between 1 and 50", async () => {
		await getFeed({ query: "?limit=999" });
		expect(branchCall("texts")[1]).toEqual([50]);

		queryMock.mockClear();
		await getFeed({ query: "?limit=0" });
		expect(branchCall("texts")[1]).toEqual([1]);

		queryMock.mockClear();
		await getFeed();
		expect(branchCall("texts")[1]).toEqual([20]);
	});

	it("returns 400 for an invalid type filter", async () => {
		const { status, body } = await getFeed({ query: "?type=photo" });

		expect(status).toBe(400);
		expect(body).toMatchObject({
			success: false,
			error: "type must be one of text, image, video.",
		});
	});

	it("filters the feed to text posts only", async () => {
		mockBranches({
			text: [textRow(1, "2026-11-26T10:00:00.000Z")],
			image: [mediaRow("image", 2, "2026-11-26T11:00:00.000Z")],
			video: [mediaRow("video", 3, "2026-11-26T09:00:00.000Z")],
		});

		const { status, body } = await getFeed({ query: "?type=text" });

		expect(status).toBe(200);
		expect(body.posts.map((post) => post.uid)).toEqual(["text:1"]);
		// Only the texts branch was queried.
		expect(branchCall("texts")).toBeDefined();
		expect(branchCall("images")).toBeUndefined();
		expect(branchCall("videos")).toBeUndefined();
	});

	it("filters the feed to images only", async () => {
		mockBranches({
			image: [mediaRow("image", 2, "2026-11-26T11:00:00.000Z")],
		});

		const { status, body } = await getFeed({ query: "?type=image" });

		expect(status).toBe(200);
		expect(body.posts.map((post) => post.uid)).toEqual(["image:2"]);
		expect(branchCall("images")).toBeDefined();
		expect(branchCall("texts")).toBeUndefined();
	});

	it("returns 500 when a branch query fails", async () => {
		queryMock.mockImplementation((sql) => {
			if (typeof sql === "string" && sql.includes("FROM sessions")) {
				return Promise.resolve({ rowCount: 1, rows: [{ user_id: 42 }] });
			}
			return Promise.reject(new Error("db down"));
		});

		const { status, body } = await getFeed();

		expect(status).toBe(500);
		expect(body).toMatchObject({
			success: false,
			error: "Database error. Please try again later.",
		});
	});
});
