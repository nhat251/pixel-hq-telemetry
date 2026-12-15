import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

const SAMPLE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const THIRD_ID = "33333333-3333-4333-8333-333333333333";

it("rejects malformed ping payloads", async () => {
	const badId = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: "not-a-uuid", event: "open", os: "windows", version: "1.8.21" }),
	});
	expect(badId.status).toBe(400);

	const badEvent = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: SAMPLE_ID, event: "hack", os: "windows", version: "1.8.21" }),
	});
	expect(badEvent.status).toBe(400);
});

it("deduplicates daily open/play events per install id and reports accurate stats", async () => {
	const firstOpen = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: SAMPLE_ID, event: "open", os: "windows", version: "1.8.21" }),
	});
	expect(firstOpen.status).toBe(202);
	expect(await firstOpen.json()).toEqual({ ok: true, deduplicated: false });

	const duplicateOpen = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: SAMPLE_ID, event: "open", os: "windows", version: "1.8.21" }),
	});
	expect(duplicateOpen.status).toBe(202);
	expect(await duplicateOpen.json()).toEqual({ ok: true, deduplicated: true });

	const play = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: SAMPLE_ID, event: "play", os: "windows", version: "1.8.22" }),
	});
	expect(play.status).toBe(202);
	expect(await play.json()).toEqual({ ok: true, deduplicated: false });

	const secondUserOpen = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: OTHER_ID, event: "open", os: "macos", version: "1.8.21" }),
	});
	expect(secondUserOpen.status).toBe(202);

	const active = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: SAMPLE_ID, event: "active", os: "windows", version: "1.8.26" }),
	});
	expect(active.status).toBe(202);
	expect(await active.json()).toEqual({ ok: true, deduplicated: false });

	const legacyVersionActive = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: THIRD_ID, event: "active", os: "linux", version: "1.8.13" }),
	});
	expect(legacyVersionActive.status).toBe(202);
	expect(await legacyVersionActive.json()).toEqual({ ok: true, deduplicated: false });

	const legacyVersionPlay = await exports.default.fetch("https://example.com/ping", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ id: OTHER_ID, event: "play", os: "macos", version: "1.8.6" }),
	});
	expect(legacyVersionPlay.status).toBe(202);
	expect(await legacyVersionPlay.json()).toEqual({ ok: true, deduplicated: false });

	const statsRes = await exports.default.fetch("https://example.com/stats");
	expect(statsRes.status).toBe(200);
	const stats = (await statsRes.json()) as {
		today: { openDau: number; playDau: number; activeDau: number; musicDau: number; totalDau: number };
		rolling: { wau7d: number; mau30d: number; activeWau7d: number; activeMau30d: number; musicWau7d: number; musicMau30d: number };
		totals: { uniqueUsers: number; uniqueListeners: number; uniqueActiveUsers: number; uniqueMusicUsers: number };
		byOs: { os: string; users: number; listeners: number }[];
		byOsActive: { os: string; users: number }[];
		byVersionActive: { version: string; users: number }[];
		byOsMusic: { os: string; users: number; listeners: number }[];
		byVersionMusic: { version: string; users: number }[];
		daily: { day: string; openUsers: number; playUsers: number; appActiveUsers: number; musicUsers: number }[];
	};

	expect(stats.today.openDau).toBe(2);
	expect(stats.today.playDau).toBe(2);
	expect(stats.today.activeDau).toBe(2);
	expect(stats.today.musicDau).toBe(2);
	expect(stats.today.totalDau).toBe(3);
	expect(stats.rolling.activeWau7d).toBe(2);
	expect(stats.rolling.activeMau30d).toBe(2);
	expect(stats.rolling.musicWau7d).toBe(2);
	expect(stats.rolling.musicMau30d).toBe(2);
	expect(stats.rolling.wau7d).toBe(3);
	expect(stats.rolling.mau30d).toBe(3);
	expect(stats.totals.uniqueUsers).toBe(3);
	expect(stats.totals.uniqueListeners).toBe(2);
	expect(stats.totals.uniqueActiveUsers).toBe(2);
	expect(stats.totals.uniqueMusicUsers).toBe(2);
	expect(stats.daily.at(-1)).toEqual(
		expect.objectContaining({ openUsers: 2, playUsers: 2, appActiveUsers: 2, musicUsers: 2 }),
	);
	expect(stats.byOs).toEqual(
		expect.arrayContaining([
			{ os: "windows", users: 1, listeners: 1 },
			{ os: "macos", users: 1, listeners: 1 },
		]),
	);
	expect(stats.byOsActive).toEqual(
		expect.arrayContaining([
			{ os: "windows", users: 1 },
			{ os: "linux", users: 1 },
		]),
	);
	expect(stats.byVersionActive).toEqual(
		expect.arrayContaining([
			{ version: "1.8.26", users: 1 },
			{ version: "unknown", users: 1 },
		]),
	);
	expect(stats.byOsMusic).toEqual(
		expect.arrayContaining([
			{ os: "windows", users: 1, listeners: 1 },
			{ os: "macos", users: 1, listeners: 1 },
		]),
	);
	expect(stats.byVersionMusic).toEqual(
		expect.arrayContaining([
			{ version: "1.8.22", users: 1 },
			{ version: "unknown", users: 1 },
		]),
	);
	expect(new Set(stats.byVersionMusic.map((r) => r.version)).size).toBe(stats.byVersionMusic.length);
	expect(new Set(stats.byVersionActive.map((r) => r.version)).size).toBe(stats.byVersionActive.length);

	const htmlRes = await exports.default.fetch("https://example.com/");
	expect(htmlRes.status).toBe(200);
	const html = await htmlRes.text();
	expect(html).toContain("PIXEL HQ // USAGE STATS");
	expect(html).toContain("Pixel HQ — App Active");
	expect(html).toContain("MusicBox");
	expect(html).toContain("Today MusicBox (DAU)");
	expect(html).toContain("By Version — App Active (30d)");
	expect(html).toContain("By Version — MusicBox (30d)");
});
