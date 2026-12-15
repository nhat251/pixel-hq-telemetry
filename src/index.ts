import { env } from "cloudflare:workers";

type TelemetryEvent = "open" | "play" | "active";
type TelemetryOs = "windows" | "macos" | "linux" | "unknown";

interface WorkerEnv {
	DB: D1Database;
	STATS_TOKEN?: string;
}

interface PingPayload {
	id: string;
	event: TelemetryEvent;
	os: TelemetryOs;
	version: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[a-zA-Z0-9._-]{1,24}$/;
const MIN_VERSION_BY_EVENT: Record<TelemetryEvent, string> = { open: "1.8.22", play: "1.8.22", active: "1.8.26" };

function isVersionAtLeast(version: string, minimum: string): boolean {
	const parts = (value: string) => value.split(".").map((segment) => parseInt(segment, 10) || 0);
	const actual = parts(version);
	const floor = parts(minimum);
	for (let i = 0; i < Math.max(actual.length, floor.length); i++) {
		if ((actual[i] ?? 0) !== (floor[i] ?? 0)) return (actual[i] ?? 0) > (floor[i] ?? 0);
	}
	return true;
}

function mergeVersionBuckets(rows: { version: string; users: number }[], event: TelemetryEvent): { version: string; users: number }[] {
	const merged = new Map<string, number>();
	for (const row of rows) {
		const version = row.version !== "unknown" && isVersionAtLeast(row.version, MIN_VERSION_BY_EVENT[event]) ? row.version : "unknown";
		merged.set(version, (merged.get(version) ?? 0) + row.users);
	}
	return [...merged]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 15)
		.map(([version, users]) => ({ version, users }));
}

const ALLOWED_EVENTS = new Set<TelemetryEvent>(["open", "play", "active"]);
const ALLOWED_OS = new Set<TelemetryOs>(["windows", "macos", "linux", "unknown"]);

const CORS_HEADERS: Record<string, string> = {
	"access-control-allow-origin": "*",
	"access-control-allow-methods": "GET, POST, OPTIONS",
	"access-control-allow-headers": "content-type, authorization",
};

let schemaReadyPromise: Promise<void> | null = null;

async function ensureSchema(db: D1Database): Promise<void> {
	if (!schemaReadyPromise) {
		schemaReadyPromise = (async () => {
			await db.batch([
				db.prepare(`CREATE TABLE IF NOT EXISTS installs (
					install_id TEXT PRIMARY KEY,
					first_seen_day TEXT NOT NULL,
					last_seen_day TEXT NOT NULL,
					first_play_day TEXT,
					last_play_day TEXT,
					os TEXT NOT NULL,
					version TEXT NOT NULL,
					open_days INTEGER NOT NULL DEFAULT 0,
					play_days INTEGER NOT NULL DEFAULT 0
				)`),
				db.prepare(`CREATE TABLE IF NOT EXISTS daily_events (
					day TEXT NOT NULL,
					install_id TEXT NOT NULL,
					event TEXT NOT NULL,
					os TEXT NOT NULL,
					version TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					PRIMARY KEY (day, install_id, event)
				)`),
				db.prepare(`CREATE INDEX IF NOT EXISTS idx_daily_events_day_event ON daily_events (day, event)`),
				db.prepare(`CREATE INDEX IF NOT EXISTS idx_daily_events_install ON daily_events (install_id)`),
				db.prepare(`CREATE INDEX IF NOT EXISTS idx_installs_os ON installs (os)`),
				db.prepare(`CREATE INDEX IF NOT EXISTS idx_installs_version ON installs (version)`),
			]);
		})().catch((err) => {
			schemaReadyPromise = null;
			throw err;
		});
	}
	await schemaReadyPromise;
}

function utcDay(date = new Date()): string {
	return date.toISOString().slice(0, 10);
}

function daysAgo(days: number): string {
	const d = new Date();
	d.setUTCDate(d.getUTCDate() - days);
	return utcDay(d);
}

function jsonResponse(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
			...CORS_HEADERS,
		},
	});
}

function parsePing(raw: unknown): { ok: true; data: PingPayload } | { ok: false; error: string } {
	if (!raw || typeof raw !== "object") {
		return { ok: false, error: "Invalid JSON body" };
	}
	const obj = raw as Record<string, unknown>;
	const id = typeof obj.id === "string" ? obj.id.trim().toLowerCase() : "";
	if (!UUID_RE.test(id)) {
		return { ok: false, error: "Invalid install id" };
	}
	const event = typeof obj.event === "string" ? (obj.event.trim().toLowerCase() as TelemetryEvent) : "open";
	if (!ALLOWED_EVENTS.has(event)) {
		return { ok: false, error: "Invalid event" };
	}
	const rawOs = typeof obj.os === "string" ? obj.os.trim().toLowerCase() : "unknown";
	const os: TelemetryOs = ALLOWED_OS.has(rawOs as TelemetryOs) ? (rawOs as TelemetryOs) : "unknown";
	const rawVersion = typeof obj.version === "string" ? obj.version.trim().replace(/^v/i, "") : "";
	const version =
		VERSION_RE.test(rawVersion) && isVersionAtLeast(rawVersion, MIN_VERSION_BY_EVENT[event]) ? rawVersion : "unknown";
	return { ok: true, data: { id, event, os, version } };
}

function isAuthorized(request: Request, workerEnv: WorkerEnv): boolean {
	const token = workerEnv.STATS_TOKEN?.trim();
	if (!token) return true;
	const auth = request.headers.get("authorization") ?? "";
	if (auth === `Bearer ${token}`) return true;
	const url = new URL(request.url);
	return url.searchParams.get("token") === token;
}

async function handlePing(request: Request, db: D1Database): Promise<Response> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return jsonResponse({ ok: false, error: "Malformed JSON" }, 400);
	}

	const parsed = parsePing(body);
	if (!parsed.ok) {
		return jsonResponse({ ok: false, error: parsed.error }, 400);
	}

	await ensureSchema(db);
	const { id, event, os, version } = parsed.data;
	const day = utcDay();
	const now = Math.floor(Date.now() / 1000);

	const insertEvent = await db
		.prepare(
			`INSERT OR IGNORE INTO daily_events (day, install_id, event, os, version, created_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
		)
		.bind(day, id, event, os, version, now)
		.run();

	const isNewDailyEvent = (insertEvent.meta?.changes ?? 0) > 0;
	const openInc = event === "open" && isNewDailyEvent ? 1 : 0;
	const playInc = event === "play" && isNewDailyEvent ? 1 : 0;
	const playDay = event === "play" ? day : null;

	await db
		.prepare(
			`INSERT INTO installs (
				install_id, first_seen_day, last_seen_day, first_play_day, last_play_day,
				os, version, open_days, play_days
			) VALUES (?1, ?2, ?2, ?3, ?3, ?4, ?5, ?6, ?7)
			ON CONFLICT(install_id) DO UPDATE SET
				last_seen_day = MAX(installs.last_seen_day, excluded.last_seen_day),
				first_play_day = COALESCE(installs.first_play_day, excluded.first_play_day),
				last_play_day = CASE
					WHEN excluded.last_play_day IS NULL THEN installs.last_play_day
					WHEN installs.last_play_day IS NULL THEN excluded.last_play_day
					ELSE MAX(installs.last_play_day, excluded.last_play_day)
				END,
				os = CASE WHEN excluded.os != 'unknown' THEN excluded.os ELSE installs.os END,
				version = CASE WHEN excluded.version != 'unknown' THEN excluded.version ELSE installs.version END,
				open_days = installs.open_days + excluded.open_days,
				play_days = installs.play_days + excluded.play_days`,
		)
		.bind(id, day, playDay, os, version, openInc, playInc)
		.run();

	return jsonResponse({ ok: true, deduplicated: !isNewDailyEvent }, 202);
}

interface DailyRow {
	day: string;
	openUsers: number;
	playUsers: number;
	activeUsers: number;
	appActiveUsers: number;
	musicUsers: number;
}

async function computeStats(db: D1Database) {
	await ensureSchema(db);
	const today = utcDay();
	const d6 = daysAgo(6);
	const d29 = daysAgo(29);

	const [todayRow, rollingRow, totalsRow, osRows, versionRows, activeOsRows, activeVersionRows, musicOsRows, musicVersionRows, dailyRows] = await Promise.all([
		db
			.prepare(
				`SELECT
					COUNT(DISTINCT CASE WHEN event = 'open' THEN install_id END) AS openDau,
					COUNT(DISTINCT CASE WHEN event = 'play' THEN install_id END) AS playDau,
					COUNT(DISTINCT CASE WHEN event = 'active' THEN install_id END) AS activeDau,
					COUNT(DISTINCT CASE WHEN event IN ('open', 'play') THEN install_id END) AS musicDau,
					COUNT(DISTINCT install_id) AS totalDau
				 FROM daily_events
				 WHERE day = ?1`,
			)
			.bind(today)
			.first<{ openDau: number; playDau: number; activeDau: number; musicDau: number; totalDau: number }>(),
		db
			.prepare(
				`SELECT
					COUNT(DISTINCT CASE WHEN day >= ?1 THEN install_id END) AS wau7d,
					COUNT(DISTINCT CASE WHEN day >= ?2 THEN install_id END) AS mau30d,
					COUNT(DISTINCT CASE WHEN day >= ?1 AND event = 'play' THEN install_id END) AS playWau7d,
					COUNT(DISTINCT CASE WHEN day >= ?2 AND event = 'play' THEN install_id END) AS playMau30d,
					COUNT(DISTINCT CASE WHEN day >= ?1 AND event = 'active' THEN install_id END) AS activeWau7d,
					COUNT(DISTINCT CASE WHEN day >= ?2 AND event = 'active' THEN install_id END) AS activeMau30d,
					COUNT(DISTINCT CASE WHEN day >= ?1 AND event IN ('open', 'play') THEN install_id END) AS musicWau7d,
					COUNT(DISTINCT CASE WHEN day >= ?2 AND event IN ('open', 'play') THEN install_id END) AS musicMau30d
				 FROM daily_events
				 WHERE day >= ?2`,
			)
			.bind(d6, d29)
			.first<{ wau7d: number; mau30d: number; playWau7d: number; playMau30d: number; activeWau7d: number; activeMau30d: number; musicWau7d: number; musicMau30d: number }>(),
		db
			.prepare(
				`SELECT
					COUNT(*) AS uniqueUsers,
					COUNT(CASE WHEN first_play_day IS NOT NULL THEN 1 END) AS uniqueListeners,
					(SELECT COUNT(DISTINCT install_id) FROM daily_events WHERE event = 'active') AS uniqueActiveUsers,
					(SELECT COUNT(DISTINCT install_id) FROM daily_events WHERE event IN ('open', 'play')) AS uniqueMusicUsers
				 FROM installs`,
			)
			.first<{ uniqueUsers: number; uniqueListeners: number; uniqueActiveUsers: number; uniqueMusicUsers: number }>(),
		db
			.prepare(
				`SELECT
					os,
					COUNT(*) AS users,
					COUNT(CASE WHEN first_play_day IS NOT NULL THEN 1 END) AS listeners
				 FROM installs
				 GROUP BY os
				 ORDER BY users DESC`,
			)
			.all<{ os: string; users: number; listeners: number }>(),
		db
			.prepare(
				`SELECT version, COUNT(*) AS users
				 FROM installs
				 GROUP BY version
				 ORDER BY users DESC
				 LIMIT 15`,
			)
			.all<{ version: string; users: number }>(),
		db
			.prepare(
				`SELECT os, COUNT(*) AS users
				 FROM (
					SELECT install_id, os,
						ROW_NUMBER() OVER (PARTITION BY install_id ORDER BY day DESC, created_at DESC, rowid DESC) AS rn
					 FROM daily_events
					 WHERE day >= ?1 AND event = 'active'
				 ) WHERE rn = 1
				 GROUP BY os
				 ORDER BY users DESC`,
			)
			.bind(d29)
			.all<{ os: string; users: number }>(),
		db
			.prepare(
				`SELECT version, COUNT(*) AS users
				 FROM (
					SELECT install_id, version,
						ROW_NUMBER() OVER (PARTITION BY install_id ORDER BY day DESC, created_at DESC, rowid DESC) AS rn
					 FROM daily_events
					 WHERE day >= ?1 AND event = 'active'
				 ) WHERE rn = 1
				 GROUP BY version
				 ORDER BY users DESC`,
			)
			.bind(d29)
			.all<{ version: string; users: number }>(),
		db
			.prepare(
				`SELECT os, COUNT(*) AS users, COUNT(CASE WHEN played THEN 1 END) AS listeners
				 FROM (
					SELECT install_id, os, played,
						ROW_NUMBER() OVER (PARTITION BY install_id ORDER BY day DESC, created_at DESC, rid DESC) AS rn
					 FROM (
						SELECT install_id, day, created_at, rowid AS rid, os, event,
							MAX(CASE WHEN event = 'play' THEN 1 ELSE 0 END) OVER (PARTITION BY install_id) AS played
						 FROM daily_events
						 WHERE day >= ?1 AND event IN ('open', 'play')
					 )
				 ) WHERE rn = 1
				 GROUP BY os
				 ORDER BY users DESC`,
			)
			.bind(d29)
			.all<{ os: string; users: number; listeners: number }>(),
		db
			.prepare(
				`SELECT version, COUNT(*) AS users
				 FROM (
					SELECT install_id, version,
						ROW_NUMBER() OVER (PARTITION BY install_id ORDER BY day DESC, created_at DESC, rowid DESC) AS rn
					 FROM daily_events
					 WHERE day >= ?1 AND event IN ('open', 'play')
				 ) WHERE rn = 1
				 GROUP BY version
				 ORDER BY users DESC`,
			)
			.bind(d29)
			.all<{ version: string; users: number }>(),
		db
			.prepare(
				`SELECT
					day,
					COUNT(DISTINCT CASE WHEN event = 'open' THEN install_id END) AS openUsers,
					COUNT(DISTINCT CASE WHEN event = 'play' THEN install_id END) AS playUsers,
					COUNT(DISTINCT install_id) AS activeUsers,
					COUNT(DISTINCT CASE WHEN event = 'active' THEN install_id END) AS appActiveUsers,
					COUNT(DISTINCT CASE WHEN event IN ('open', 'play') THEN install_id END) AS musicUsers
				 FROM daily_events
				 WHERE day >= ?1
				 GROUP BY day
				 ORDER BY day ASC`,
			)
			.bind(d29)
			.all<DailyRow>(),
	]);

	return {
		generatedAt: new Date().toISOString(),
		today: {
			day: today,
			openDau: Number(todayRow?.openDau ?? 0),
			playDau: Number(todayRow?.playDau ?? 0),
			activeDau: Number(todayRow?.activeDau ?? 0),
			musicDau: Number(todayRow?.musicDau ?? 0),
			totalDau: Number(todayRow?.totalDau ?? 0),
		},
		rolling: {
			wau7d: Number(rollingRow?.wau7d ?? 0),
			mau30d: Number(rollingRow?.mau30d ?? 0),
			playWau7d: Number(rollingRow?.playWau7d ?? 0),
			playMau30d: Number(rollingRow?.playMau30d ?? 0),
			activeWau7d: Number(rollingRow?.activeWau7d ?? 0),
			activeMau30d: Number(rollingRow?.activeMau30d ?? 0),
			musicWau7d: Number(rollingRow?.musicWau7d ?? 0),
			musicMau30d: Number(rollingRow?.musicMau30d ?? 0),
		},
		totals: {
			uniqueUsers: Number(totalsRow?.uniqueUsers ?? 0),
			uniqueListeners: Number(totalsRow?.uniqueListeners ?? 0),
			uniqueActiveUsers: Number(totalsRow?.uniqueActiveUsers ?? 0),
			uniqueMusicUsers: Number(totalsRow?.uniqueMusicUsers ?? 0),
		},
		byOs: osRows.results ?? [],
		byVersion: versionRows.results ?? [],
		byOsActive: activeOsRows.results ?? [],
		byVersionActive: mergeVersionBuckets(activeVersionRows.results ?? [], "active"),
		byOsMusic: musicOsRows.results ?? [],
		byVersionMusic: mergeVersionBuckets(musicVersionRows.results ?? [], "open"),
		daily: dailyRows.results ?? [],
	};
}

function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderDashboard(stats: Awaited<ReturnType<typeof computeStats>>): string {
	const maxDaily = Math.max(1, ...stats.daily.map((d) => Math.max(d.appActiveUsers, d.musicUsers, d.playUsers)));
	const bars = stats.daily
		.map((d) => {
			const hAppActive = d.appActiveUsers ? Math.max(4, Math.round((d.appActiveUsers / maxDaily) * 110)) : 0;
			const hPlay = Math.round((d.playUsers / maxDaily) * 110);
			return `<div class="bar-col" title="${escapeHtml(d.day)}: ${d.appActiveUsers} app active, ${d.musicUsers} musicbox (${d.playUsers} play, ${d.openUsers} open)">
				<div class="bar-wrap">
					<div class="bar-active" style="height:${hAppActive}px"></div>
					<div class="bar-play" style="height:${hPlay}px"></div>
				</div>
				<span>${escapeHtml(d.day.slice(5))}</span>
			</div>`;
		})
		.join("");

	const activeOsRows = stats.byOsActive
		.map((r) => `<tr><td>${escapeHtml(r.os)}</td><td>${r.users}</td></tr>`)
		.join("");

	const activeVersionRows = stats.byVersionActive
		.map((r) => `<tr><td>${escapeHtml(r.version)}</td><td>${r.users}</td></tr>`)
		.join("");

	const musicOsRows = stats.byOsMusic
		.map((r) => `<tr><td>${escapeHtml(r.os)}</td><td>${r.users}</td><td>${r.listeners}</td></tr>`)
		.join("");

	const musicVersionRows = stats.byVersionMusic
		.map((r) => `<tr><td>${escapeHtml(r.version)}</td><td>${r.users}</td></tr>`)
		.join("");

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Pixel HQ · Usage Telemetry</title>
<style>
  :root { color-scheme: dark; --bg:#11111b; --card:#181825; --line:#313244; --text:#cdd6f4; --muted:#a6adc8; --blue:#89b4fa; --green:#a6e3a1; --pink:#f38ba8; }
  * { box-sizing: border-box; }
  body { margin:0; padding:28px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background:var(--bg); color:var(--text); }
  .wrap { max-width:960px; margin:0 auto; display:grid; gap:18px; }
  h1 { margin:0; font-size:18px; display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
  .meta { font-size:12px; color:var(--muted); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; }
  .card { background:var(--card); border:1px solid var(--line); padding:14px; border-radius:6px; }
  .label { font-size:11px; color:var(--muted); text-transform:uppercase; }
  .val { font-size:26px; font-weight:700; margin-top:6px; }
  .sub { font-size:11px; color:var(--muted); margin-top:4px; }
  .chart { display:flex; align-items:flex-end; gap:6px; height:148px; padding-top:14px; overflow-x:auto; }
  .bar-col { display:flex; flex-direction:column; align-items:center; gap:6px; min-width:24px; font-size:10px; color:var(--muted); }
  .bar-wrap { position:relative; width:16px; height:112px; display:flex; align-items:flex-end; background:#1e1e2e; border-radius:2px; }
  .bar-active { width:100%; background:#45475a; border-radius:2px 2px 0 0; }
  .bar-play { position:absolute; bottom:0; left:0; right:0; background:var(--green); border-radius:2px 2px 0 0; }
  .two { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:12px; }
  table { width:100%; border-collapse:collapse; font-size:12px; margin-top:8px; }
  th, td { text-align:left; padding:6px 0; border-bottom:1px solid var(--line); }
  th { color:var(--muted); font-weight:600; }
  a { color:var(--blue); text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <h1><span>PIXEL HQ // USAGE STATS</span><span class="meta">Updated ${escapeHtml(stats.generatedAt)} · <a href="/stats">JSON</a></span></h1>
  <div class="label">Pixel HQ — App Active</div>
  <div class="grid">
    <div class="card"><div class="label">Today Active (DAU)</div><div class="val" style="color:var(--blue)">${stats.today.activeDau}</div><div class="sub">launched Pixel HQ today</div></div>
    <div class="card"><div class="label">7-Day Active (WAU)</div><div class="val" style="color:var(--blue)">${stats.rolling.activeWau7d}</div><div class="sub">launched Pixel HQ in 7 days</div></div>
    <div class="card"><div class="label">30-Day Active (MAU)</div><div class="val" style="color:var(--blue)">${stats.rolling.activeMau30d}</div><div class="sub">launched Pixel HQ in 30 days</div></div>
    <div class="card"><div class="label">All-Time Active Installs</div><div class="val" style="color:var(--blue)">${stats.totals.uniqueActiveUsers}</div><div class="sub">ever launched Pixel HQ</div></div>
  </div>
  <div class="label">MusicBox</div>
  <div class="grid">
    <div class="card"><div class="label">Today MusicBox (DAU)</div><div class="val" style="color:var(--green)">${stats.today.musicDau}</div><div class="sub">${stats.today.playDau} play · ${stats.today.openDau} open</div></div>
    <div class="card"><div class="label">7-Day MusicBox (WAU)</div><div class="val" style="color:var(--green)">${stats.rolling.musicWau7d}</div><div class="sub">${stats.rolling.playWau7d} listeners</div></div>
    <div class="card"><div class="label">30-Day MusicBox (MAU)</div><div class="val" style="color:var(--green)">${stats.rolling.musicMau30d}</div><div class="sub">${stats.rolling.playMau30d} listeners</div></div>
    <div class="card"><div class="label">All-Time MusicBox Installs</div><div class="val" style="color:var(--pink)">${stats.totals.uniqueMusicUsers}</div><div class="sub">${stats.totals.uniqueListeners} ever played</div></div>
  </div>
  <div class="card">
    <div class="label">Last 30 Days (Gray = Pixel HQ Active, Green = MusicBox Play)</div>
    <div class="chart">${bars || '<span class="meta">No events recorded yet.</span>'}</div>
  </div>
  <div class="two">
    <div class="card"><div class="label">By OS — App Active (30d)</div><table><thead><tr><th>OS</th><th>Users</th></tr></thead><tbody>${activeOsRows || '<tr><td colspan="2" class="meta">No data</td></tr>'}</tbody></table></div>
    <div class="card"><div class="label">By Version — App Active (30d)</div><table><thead><tr><th>Version</th><th>Users</th></tr></thead><tbody>${activeVersionRows || '<tr><td colspan="2" class="meta">No data</td></tr>'}</tbody></table></div>
    <div class="card"><div class="label">By OS — MusicBox (30d)</div><table><thead><tr><th>OS</th><th>Users</th><th>Played</th></tr></thead><tbody>${musicOsRows || '<tr><td colspan="3" class="meta">No data</td></tr>'}</tbody></table></div>
    <div class="card"><div class="label">By Version — MusicBox (30d)</div><table><thead><tr><th>Version</th><th>Users</th></tr></thead><tbody>${musicVersionRows || '<tr><td colspan="2" class="meta">No data</td></tr>'}</tbody></table></div>
  </div>
</div>
</body>
</html>`;
}

export default {
	async fetch(request: Request): Promise<Response> {
		const workerEnv = env as unknown as WorkerEnv;
		const url = new URL(request.url);
		const path = url.pathname;

		if (request.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: CORS_HEADERS });
		}

		if (path === "/health" && request.method === "GET") {
			return jsonResponse({ ok: true });
		}

		if ((path === "/ping" || path === "/v1/ping") && request.method === "POST") {
			return handlePing(request, workerEnv.DB);
		}

		if ((path === "/stats" || path === "/v1/stats") && request.method === "GET") {
			if (!isAuthorized(request, workerEnv)) {
				return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
			}
			const stats = await computeStats(workerEnv.DB);
			return jsonResponse(stats);
		}

		if (path === "/" && request.method === "GET") {
			if (!isAuthorized(request, workerEnv)) {
				return new Response("Unauthorized", { status: 401 });
			}
			const stats = await computeStats(workerEnv.DB);
			return new Response(renderDashboard(stats), {
				status: 200,
				headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
			});
		}

		return jsonResponse({ ok: false, error: "Not found" }, 404);
	},
} satisfies ExportedHandler;
