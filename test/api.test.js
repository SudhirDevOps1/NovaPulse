const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');

// Keep tests away from real monitor data.
process.env.UPTIME_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-test-'));
process.env.LOG_LEVEL = 'silent';
process.env.NODE_ENV = 'test';

const { createApp } = require('../server');
const store = require('../lib/store');

let server;
let base;

before(async () => {
	server = createApp().listen(0);
	await new Promise((resolve) => {
		server.once('listening', resolve);
	});
	base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('health endpoint reports monitor count', async () => {
	const response = await fetch(`${base}/api/health`);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.ok, true);
	assert.equal(body.monitors, 0);
});

test('rejects a monitor without a valid url', async () => {
	const response = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'Bad', url: 'ftp://example.com' }),
	});
	assert.equal(response.status, 400);
	const body = await response.json();
	assert.match(body.errors.join(' '), /http, https or tcp/);
});

test('monitor lifecycle: create, list, fetch, delete', async () => {
	const created = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'Local', url: 'https://example.com/lifecycle', intervalSec: 60 }),
	});
	assert.equal(created.status, 201);
	const monitor = await created.json();
	assert.equal(monitor.status, 'unknown');
	assert.equal(monitor.uptime24h, null);

	const list = await (await fetch(`${base}/api/monitors`)).json();
	assert.equal(list.length, 1);
	assert.equal(list[0].id, monitor.id);

	const single = await fetch(`${base}/api/monitors/${monitor.id}`);
	assert.equal(single.status, 200);

	const removed = await fetch(`${base}/api/monitors/${monitor.id}`, { method: 'DELETE' });
	assert.equal(removed.status, 204);

	const empty = await (await fetch(`${base}/api/monitors`)).json();
	assert.equal(empty.length, 0);
});

test('unknown API routes return JSON 404', async () => {
	const response = await fetch(`${base}/api/nope`);
	assert.equal(response.status, 404);
	assert.equal((await response.json()).error, 'Not found');
});

test('sends hardened security headers', async () => {
	const response = await fetch(`${base}/api/health`);
	assert.match(response.headers.get('content-security-policy') || '', /default-src 'self'/);
	assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
	assert.equal(response.headers.get('x-frame-options'), 'DENY');
	assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
	assert.equal(response.headers.get('cross-origin-embedder-policy'), 'credentialless');
	assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
	assert.equal(response.headers.get('x-powered-by'), null);
	assert.ok(response.headers.get('x-request-Id') || response.headers.get('x-request-id'));
});

test('stats and export endpoints report consistent shape', async () => {
	const stats = await (await fetch(`${base}/api/stats`)).json();
	assert.deepEqual(Object.keys(stats.totals).sort(), [
		'degraded',
		'down',
		'monitors',
		'paused',
		'unknown',
		'up',
	]);
	assert.equal(stats.totals.monitors, 0);

	const exported = await (await fetch(`${base}/api/export`)).json();
	assert.equal(exported.version, 2);
	assert.ok(Array.isArray(exported.monitors));
	assert.ok(exported.settings);
});

test('export → import preserves the probe method (merge and replace)', async () => {
	// importState used to hard-code `m.method === 'POST' ? 'POST' : 'GET'`, so a
	// restored backup silently downgraded HEAD/PUT/PATCH/DELETE (TODO NOW-6).
	const created = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'Headroom', url: 'https://example.com/', method: 'HEAD' }),
	});
	assert.equal(created.status, 201);
	const createdBody = await created.json();
	assert.equal(createdBody.method, 'HEAD');
	assert.equal(typeof createdBody.id, 'string');

	const backup = await (await fetch(`${base}/api/export`)).json();

	try {
		for (const mode of ['merge', 'replace']) {
			const response = await fetch(`${base}/api/import?mode=${mode}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(backup),
			});
			assert.equal(response.status, 200, `${mode}: import accepted`);

			const list = await (await fetch(`${base}/api/monitors`)).json();
			const restored = list.find((monitor) => monitor.name === 'Headroom');
			assert.ok(restored, `${mode}: monitor restored`);
			assert.equal(restored.method, 'HEAD', `${mode}: method survives the round trip`);
		}
	} finally {
		// Leave the store as we found it: later specs assume a fleet of zero.
		await fetch(`${base}/api/monitors/${createdBody.id}`, { method: 'DELETE' });
	}
});

test('advanced monitor fields validate and can be cleared', async () => {
	// invalid expectedStatus is rejected
	const badSpec = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'Bad spec', url: 'https://example.com', expectedStatus: 'two-hundred' }),
	});
	assert.equal(badSpec.status, 400);

	// tcp without a port is rejected
	const badTcp = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ name: 'Bad tcp', url: 'tcp://example.com' }),
	});
	assert.equal(badTcp.status, 400);

	// a fully specified monitor is accepted
	const created = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			name: 'API',
			url: 'tcp://example.com:443',
			type: 'tcp',
			expectedStatus: '200-299,304',
			expectedKeyword: 'ok',
			warnMs: 800,
			failuresBeforeDown: 3,
			tags: ['prod', 'api', 'prod'],
		}),
	});
	assert.equal(created.status, 201);
	const monitor = await created.json();
	assert.equal(monitor.type, 'tcp');
	assert.equal(monitor.expectedStatus, '200-299,304');
	assert.equal(monitor.expectedKeyword, 'ok');
	assert.equal(monitor.warnMs, 800);
	assert.equal(monitor.failuresBeforeDown, 3);
	assert.deepEqual(monitor.tags, ['prod', 'api']); // de-duplicated

	// rollups are never leaked in the list payload
	assert.equal(monitor.rollups, undefined);

	// analytics endpoint answers for a fresh monitor (the create-triggered check
	// may already have recorded one point, so only assert the shape)
	const analytics = await (await fetch(`${base}/api/monitors/${monitor.id}/analytics?range=7d`)).json();
	assert.equal(analytics.range, 168);
	assert.ok(Array.isArray(analytics.series));
	assert.ok(analytics.series.length <= 1);
	assert.equal(analytics.sla.target, 99.9);

	// csv export works
	const csv = await fetch(`${base}/api/monitors/${monitor.id}/checks.csv`);
	assert.equal(csv.status, 200);
	assert.match(csv.headers.get('content-type') || '', /text\/csv/);
	assert.match(await csv.text(), /timestamp,ok,http_status,response_ms/);

	// clearing an assertion with an empty value removes it
	const cleared = await fetch(`${base}/api/monitors/${monitor.id}`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ expectedKeyword: '', warnMs: 0, tags: [] }),
	});
	const afterClear = await cleared.json();
	assert.equal(cleared.status, 200);
	assert.equal(afterClear.expectedKeyword, undefined);
	assert.equal(afterClear.warnMs, undefined);
	assert.deepEqual(afterClear.tags, []);

	const removed = await fetch(`${base}/api/monitors/${monitor.id}`, { method: 'DELETE' });
	assert.equal(removed.status, 204);
});

test('fleet analytics endpoint reports a range summary', async () => {
	const response = await fetch(`${base}/api/analytics?range=30d`);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.range, 720);
	assert.ok(Array.isArray(body.series));
	assert.equal(body.checks, 0);
	assert.equal(body.uptime, null);
});

test('status page is disabled by default', async () => {
	const page = await fetch(`${base}/status`);
	assert.equal(page.status, 404);
	const projection = await fetch(`${base}/api/public/status`);
	assert.equal(projection.status, 404);
});

test('settings can enable the status page and projection renders', async () => {
	const patched = await fetch(`${base}/api/settings`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ statusPage: { enabled: true, title: 'Acme status', message: 'All good' } }),
	});
	assert.equal(patched.status, 200);
	const settings = await patched.json();
	assert.equal(settings.statusPage.enabled, true);
	assert.equal(settings.statusPage.title, 'Acme status');
	assert.ok(settings.alerts);

	const page = await fetch(`${base}/status`);
	assert.equal(page.status, 200);
	assert.match(page.headers.get('content-type') || '', /text\/html/);

	const projection = await fetch(`${base}/api/public/status`);
	assert.equal(projection.status, 200);
	const body = await projection.json();
	assert.equal(body.enabled, true);
	assert.equal(body.title, 'Acme status');
	assert.equal(body.overall, 'unknown');
	assert.deepEqual(body.services, []);
});

test('svg badges render for the fleet', async () => {
	const badge = await fetch(`${base}/api/badge/fleet.svg?style=for-the-badge`);
	assert.equal(badge.status, 200);
	assert.match(badge.headers.get('content-type') || '', /image\/svg/);
	// badges are documented as cross-origin embeddable (README §badges)
	assert.equal(badge.headers.get('cross-origin-resource-policy'), 'cross-origin');
	const text = await badge.text();
	assert.match(text, /<svg/);
	assert.match(text, /NOVAPULSE/); // for-the-badge uppercases the label
	assert.match(text, /UPTIME|UNKNOWN/);

	const missing = await fetch(`${base}/api/badge/nope.svg`);
	assert.equal(missing.status, 404);
});

// ALLOW_ORIGIN is read per request, so the env can be toggled inside one test.
test('ALLOW_ORIGIN honours a comma-separated list of origins', async () => {
	process.env.ALLOW_ORIGIN = 'https://app.example, https://status.example';
	try {
		const listed = await fetch(`${base}/api/health`, { headers: { Origin: 'https://app.example' } });
		assert.equal(listed.headers.get('access-control-allow-origin'), 'https://app.example');

		const second = await fetch(`${base}/api/health`, { headers: { Origin: 'https://status.example' } });
		assert.equal(second.headers.get('access-control-allow-origin'), 'https://status.example');

		// A caller that is not on the list gets no CORS grant at all.
		const stranger = await fetch(`${base}/api/health`, { headers: { Origin: 'https://evil.example' } });
		assert.equal(stranger.headers.get('access-control-allow-origin'), null);

		// Preflight succeeds only for a listed origin; a stray preflight is not
		// answered with 204, so the browser blocks the real request.
		const preflight = await fetch(`${base}/api/monitors`, {
			method: 'OPTIONS',
			headers: { Origin: 'https://app.example', 'Access-Control-Request-Method': 'POST' },
		});
		assert.equal(preflight.status, 204);
		const stray = await fetch(`${base}/api/monitors`, {
			method: 'OPTIONS',
			headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
		});
		assert.notEqual(stray.status, 204);
		assert.equal(stray.headers.get('access-control-allow-origin'), null);

		// No Origin header (server-to-server call) keeps the single-origin grant.
		process.env.ALLOW_ORIGIN = 'https://app.example';
		const noOrigin = await fetch(`${base}/api/health`);
		assert.equal(noOrigin.headers.get('access-control-allow-origin'), 'https://app.example');
	} finally {
		delete process.env.ALLOW_ORIGIN;
	}
});

test('probe helpers parse status specs and tcp targets', () => {
	const { parseStatusSpec, parseTcpTarget, statusMatches, generateScreenshotUrl } = require('../lib/probe');
	assert.deepEqual(parseStatusSpec('200,204'), [[200, 200], [204, 204]]);
	assert.deepEqual(parseStatusSpec('500-599'), [[500, 599]]);
	assert.ok(statusMatches(204, parseStatusSpec('200-299')));
	assert.ok(!statusMatches(404, parseStatusSpec('200-299')));
	// malformed spec falls back to the historical 200-399 default
	assert.deepEqual(parseStatusSpec('nonsense'), [[200, 399]]);
	assert.deepEqual(parseTcpTarget('tcp://db.internal:5432'), { host: 'db.internal', port: 5432 });
	assert.equal(parseTcpTarget('db.internal'), null);
	assert.equal(generateScreenshotUrl('https://example.com/api/test'), null);
	assert.equal(generateScreenshotUrl('tcp://db.internal:5432'), null);
});

test('public endpoint sanitizes internal responseSnippet and headers', async () => {
	const created = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			name: 'Sanitized Check',
			url: 'https://example.com/check',
			headers: { authorization: 'Bearer secret-token' },
		}),
	});
	assert.equal(created.status, 201);
	const data = await created.json();
	// custom request headers must NOT be returned in public monitor representation
	assert.equal(data.headers, undefined);

	// GET /api/incidents must not leak responseSnippet
	const incidentsRes = await fetch(`${base}/api/incidents`);
	assert.equal(incidentsRes.status, 200);
	const incidents = await incidentsRes.json();
	for (const inc of incidents) {
		assert.equal(inc.responseSnippet, undefined);
		assert.equal(inc.responseHeaders, undefined);
	}
});

test('push / heartbeat monitor lifecycle and /api/ping endpoint', async () => {
	const created = await fetch(`${base}/api/monitors`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			name: 'Backup Cron Job',
			type: 'push',
			intervalSec: 300,
			graceSec: 60,
		}),
	});
	assert.equal(created.status, 201);
	const monitor = await created.json();
	assert.equal(monitor.type, 'push');
	assert.equal(monitor.url, 'push://heartbeat');

	const pingRes = await fetch(`${base}/api/ping/${monitor.id}`, { method: 'POST' });
	assert.equal(pingRes.status, 200);
	const pingData = await pingRes.json();
	assert.equal(pingData.ok, true);
	assert.equal(pingData.status, 'up');
	assert.ok(pingData.lastPingAt);

	const fetched = await (await fetch(`${base}/api/monitors/${monitor.id}`)).json();
	assert.equal(fetched.status, 'up');
	assert.equal(fetched.lastPingAt, pingData.lastPingAt);

	const delRes = await fetch(`${base}/api/monitors/${monitor.id}`, { method: 'DELETE' });
	assert.equal(delRes.status, 204);
});

test('SSE stream endpoint /api/stream returns event-stream', async () => {
	const ac = new AbortController();
	const streamRes = await fetch(`${base}/api/stream`, { signal: ac.signal });
	assert.equal(streamRes.status, 200);
	assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);
	ac.abort();
});

test('POST /api/monitors/bulk validates input and pauses/resumes monitors', async () => {
	const badAction = await fetch(`${base}/api/monitors/bulk`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ids: ['abc'], action: 'nuke' }),
	});
	assert.equal(badAction.status, 400);

	const m1 = await (
		await fetch(`${base}/api/monitors`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Bulk A', type: 'push', intervalSec: 60 }),
		})
	).json();
	const m2 = await (
		await fetch(`${base}/api/monitors`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ name: 'Bulk B', type: 'push', intervalSec: 60 }),
		})
	).json();

	const pauseRes = await fetch(`${base}/api/monitors/bulk`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ids: [m1.id, m2.id], action: 'pause' }),
	});
	assert.equal(pauseRes.status, 200);
	const pauseBody = await pauseRes.json();
	assert.equal(pauseBody.ok, true);
	assert.equal(pauseBody.count, 2);

	const m1Paused = await (await fetch(`${base}/api/monitors/${m1.id}`)).json();
	assert.equal(m1Paused.enabled, false);

	const resumeRes = await fetch(`${base}/api/monitors/bulk`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ ids: [m1.id, m2.id], action: 'resume' }),
	});
	assert.equal(resumeRes.status, 200);
	const m1Resumed = await (await fetch(`${base}/api/monitors/${m1.id}`)).json();
	assert.equal(m1Resumed.enabled, true);

	await fetch(`${base}/api/monitors/${m1.id}`, { method: 'DELETE' });
	await fetch(`${base}/api/monitors/${m2.id}`, { method: 'DELETE' });
});

test('COEP header is credentialless so keyless OSM map tiles load cleanly', async () => {
	const res = await fetch(`${base}/`);
	assert.equal(res.headers.get('cross-origin-embedder-policy'), 'credentialless');
});

test('POST /api/monitors/:id/clone duplicates monitor config with clean history', async () => {
	const created = await (
		await fetch(`${base}/api/monitors`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				name: 'Clone Source',
				type: 'push',
				intervalSec: 120,
				tags: ['prod'],
			}),
		})
	).json();

	const cloneRes = await fetch(`${base}/api/monitors/${created.id}/clone`, { method: 'POST' });
	assert.equal(cloneRes.status, 201);
	const cloned = await cloneRes.json();
	assert.notEqual(cloned.id, created.id);
	assert.equal(cloned.name, 'Clone Source (copy)');
	assert.deepEqual(cloned.tags, ['prod']);
	assert.equal(cloned.status, 'unknown');

	await fetch(`${base}/api/monitors/${created.id}`, { method: 'DELETE' });
	await fetch(`${base}/api/monitors/${cloned.id}`, { method: 'DELETE' });
});

test('PATCH /api/incidents/:id supports acknowledgement, notes, and ?q= filtering', async () => {
	store.pushIncident({
		monitorId: 'mon-ack-test',
		name: 'Checkout API',
		url: 'https://example.com/checkout',
		type: 'down',
		reason: 'HTTP 503',
	});
	const list = await (await fetch(`${base}/api/incidents?q=Checkout`)).json();
	const target = list.find((i) => i.monitorId === 'mon-ack-test');
	assert.ok(target);

	const patchRes = await fetch(`${base}/api/incidents/${target.id}`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ acknowledged: true, note: 'Upstream DB failover in progress' }),
	});
	assert.equal(patchRes.status, 200);
	const patched = await patchRes.json();
	assert.ok(patched.acknowledgedAt);
	assert.equal(patched.note, 'Upstream DB failover in progress');

	const ackedOnly = await (await fetch(`${base}/api/incidents?acknowledged=true&q=failover`)).json();
	assert.ok(ackedOnly.some((i) => i.id === target.id));
});

test('generateScreenshotUrl is opt-in and skips private/authenticated monitors', () => {
	const { generateScreenshotUrl } = require('../lib/probe');
	const prev = process.env.ENABLE_SCREENSHOTS;
	try {
		delete process.env.ENABLE_SCREENSHOTS;
		assert.equal(generateScreenshotUrl('https://example.com'), null);

		process.env.ENABLE_SCREENSHOTS = '1';
		assert.match(generateScreenshotUrl('https://example.com') || '', /^https:\/\/s0\.wp\.com\/mshots\/v1\//);
		assert.equal(generateScreenshotUrl('http://127.0.0.1:8080'), null);
		assert.equal(generateScreenshotUrl('https://internal.local/health'), null);
		assert.equal(
			generateScreenshotUrl('https://example.com', { headers: { Authorization: 'Bearer secret' } }),
			null,
		);
	} finally {
		if (prev === undefined) delete process.env.ENABLE_SCREENSHOTS;
		else process.env.ENABLE_SCREENSHOTS = prev;
	}
});
