import assert from "node:assert/strict";
import test from "node:test";
import worker from "./index.js";
import { isPublishedPost } from "./post-visibility.js";
import { syncPostsToGitHub } from "./sync.js";

const post = {
	slug: "public-note",
	title: "Public note",
	body: "A published article",
	author: "author",
	createdAt: 1700000000000,
	published: true,
};
const draft = {
	...post,
	slug: "private-note",
	title: "Private note",
	body: "Sample private text",
	draft: true,
	published: false,
};

function fixture(posts) {
	const entries = new Map(posts.map((record) => ["p:" + record.slug, JSON.stringify(record)]));
	for (const name of ["author", "reader"]) {
		entries.set("u:" + name, JSON.stringify({ name, role: "user" }));
		entries.set("s:" + name, JSON.stringify({ user: name, exp: Date.now() + 60_000 }));
	}
	const env = {
		STATS: {
			get: async (key) => entries.get(key) ?? null,
			put: async (key, value) => entries.set(key, value),
			delete: async (key) => entries.delete(key),
			list: async ({ prefix }) => ({
				keys: [...entries.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
				list_complete: true,
			}),
		},
	};
	const req = (path, user) =>
		worker.fetch(
			new Request("https://example.test" + path, { headers: user ? { cookie: "sid=" + user } : {} }),
			env,
			{},
		);
	return { env, req, entries };
}

test("only explicitly published records without the draft flag are public", () => {
	assert.equal(isPublishedPost(post), true);
	assert.equal(isPublishedPost({ ...post, draft: false }), true);
	assert.equal(isPublishedPost({ ...post, draft: true }), false);
	assert.equal(isPublishedPost({ ...post, published: false }), false);
	assert.equal(isPublishedPost({ ...post, published: undefined }), false);
});

test("public listings contain published posts only, even when signed in", async () => {
	const { req } = fixture([post, draft]);
	for (const user of [undefined, "author"]) {
		const list = await req("/api/posts", user);
		assert.deepEqual((await list.json()).posts.map(({ slug }) => slug), [post.slug]);
		for (const path of ["/p/", "/sitemap-dynamic.xml"]) {
			const response = await req(path, user);
			assert.equal(response.status, 200);
			const body = await response.text();
			assert.ok(body.includes(post.slug));
			assert.ok(!body.includes(draft.slug));
		}
	}
});

test("published posts remain readable and only the author can preview a draft", async () => {
	const { req } = fixture([post, draft]);
	assert.equal((await req("/p/" + post.slug + "/")).status, 200);
	const path = "/p/" + draft.slug + "/";
	assert.equal((await req(path)).status, 404);
	assert.equal((await req(path, "reader")).status, 404);
	const preview = await req(path, "author");
	assert.equal(preview.status, 200);
	assert.equal(preview.headers.get("cache-control"), "no-store");
	assert.ok((await preview.text()).includes(draft.body));
});

test("sync writes only published posts and leaves drafts in storage", async (t) => {
	const { env, entries } = fixture([post, draft]);
	env.GH_TOKEN = "test-token";
	const calls = [];
	const replies = [
		{ object: { sha: "head" } },
		{ tree: { sha: "base-tree" } },
		{ sha: "blob" },
		{ sha: "tree" },
		{ sha: "new-head" },
		{},
	];
	t.mock.method(globalThis, "fetch", async (url, options) => {
		calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
		assert.ok(replies.length, "unexpected GitHub request");
		return Response.json(replies.shift());
	});
	assert.equal((await syncPostsToGitHub(env)).synced, 1);
	assert.equal(replies.length, 0);
	const tree = calls.find(({ url }) => url.endsWith("/git/trees")).body.tree;
	assert.deepEqual(tree.map(({ path }) => path), ["src/content/posts/" + post.slug + ".md"]);
	assert.ok(!Buffer.from(calls[2].body.content, "base64").toString().includes(draft.body));
	assert.ok(entries.has("p:" + draft.slug));
	assert.ok(!entries.has("r:" + draft.slug));
	assert.ok(!entries.has("p:" + post.slug));
	assert.ok(entries.has("r:" + post.slug));

	// A subsequent run with only a draft must make no GitHub requests.
	assert.equal((await syncPostsToGitHub(env)).synced, 0);
	assert.equal(calls.length, 6);
});
