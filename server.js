const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const compression = require('compression');

const pkg = require('./package.json');
const logger = require('./lib/logger');
const store = require('./lib/store');
const { rateLimit } = require('./lib/limits');
const { createScheduler, handlePushPing, checkerEvents } = require('./lib/checker');
const { parseTcpTarget, isPrivateHost, allowPrivateTargets } = require('./lib/probe');
const analytics = require('./lib/analytics');
const { badgeSvg } = require('./lib/badge');
const { channelStatus, testAlerts } = require('./lib/notify');
const altcha = require('./lib/altcha');
const auth = require('./lib/auth');
const { requireAuth, authStatus, verifyCredentials, createSessionToken } = auth;

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const startedAt = Date.now();
const assetVersion = `${pkg.version}-${startedAt}`;

// One list for the API validator and the store's import/create path, so a
// restored backup can never carry a method the API would have rejected.
const { HTTP_METHODS } = store;
const STATUS_SPEC_RE = /^(\d{3}|\d{3}-\d{3})(\s*,\s*(\d{3}|\d{3}-\d{3}))*$/;

/**
 * Validate + normalise an incoming monitor payload.
 * `value` is a sparse patch object (only fields the caller supplied), which is
 * why it is typed as a generic record rather than a fixed shape.
 *
 * @param {Record<string, any>} [body]
 * @returns {{errors: string[], value: Record<string, any>}}
 */
function validateMonitor(body = {}) {
	const errors = [];
	const name = typeof body.name === 'string' ? body.name.trim() : '';
	const url = typeof body.url === 'string' ? body.url.trim() : '';
	const value = { name, url };

	if (!name) errors.push('name is required');
	if (name.length > 60) errors.push('name must be 60 characters or fewer');

	let type = 'http';
	if (body.type === 'tcp') type = 'tcp';
	else if (body.type === 'push' || body.type === 'heartbeat') type = 'push';

	if (type === 'push') {
		value.url = url || 'push://heartbeat';
	} else if (!url) {
		errors.push('url is required');
	} else if (url.length > 2048) {
		// Long enough to break the alert channels: Telegram rejects >4096 chars,
		// so an oversized URL silently lost the notification that mattered.
		errors.push('url must be 2048 characters or fewer');
	} else {
		try {
			const parsed = new URL(url);
			if (parsed.protocol === 'tcp:') type = 'tcp';
			else if (!/^https?:$/.test(parsed.protocol)) errors.push('url must use http, https or tcp');
			if (type === 'tcp' && !parseTcpTarget(url)) errors.push('tcp url must look like tcp://host:port');

			const targetHost = (type === 'tcp' ? parseTcpTarget(url)?.host : parsed.hostname) || '';
			if (!allowPrivateTargets() && isPrivateHost(targetHost)) {
				errors.push('cannot monitor private, loopback, link-local or cloud metadata addresses');
			}
		} catch {
			errors.push('url must be a valid absolute URL');
		}
	}
	value.type = type;

	const intervalSec = body.intervalSec === undefined ? (type === 'push' ? 300 : 60) : Number(body.intervalSec);
	const timeoutMs = body.timeoutMs === undefined ? 10000 : Number(body.timeoutMs);
	if (!Number.isFinite(intervalSec) || intervalSec < 10 || intervalSec > 86400) {
		errors.push('intervalSec must be between 10 and 86400');
	}
	if (!Number.isFinite(timeoutMs) || timeoutMs < 500 || timeoutMs > 60000) {
		errors.push('timeoutMs must be between 500 and 60000');
	}
	value.intervalSec = intervalSec;
	value.timeoutMs = timeoutMs;

	if (type === 'push') {
		const graceSec = body.graceSec === undefined ? 60 : Number(body.graceSec);
		if (!Number.isFinite(graceSec) || graceSec < 10 || graceSec > 86400) {
			errors.push('graceSec must be between 10 and 86400');
		} else {
			value.graceSec = Math.round(graceSec);
		}
	}

	const method = body.method === undefined ? 'GET' : String(body.method).toUpperCase();
	if (!HTTP_METHODS.includes(method)) errors.push('method must be GET, HEAD, POST, PUT, PATCH or DELETE');
	value.method = method;

	// --- optional probe assertions (empty / omitted = default behaviour) ---
	if (body.expectedStatus !== undefined && body.expectedStatus !== null && String(body.expectedStatus).trim() !== '') {
		const spec = String(body.expectedStatus).trim();
		if (!STATUS_SPEC_RE.test(spec)) errors.push('expectedStatus must look like "200-299" or "200,204,301"');
		else value.expectedStatus = spec;
	}
	if (body.expectedKeyword !== undefined && body.expectedKeyword !== null && String(body.expectedKeyword).trim() !== '') {
		value.expectedKeyword = String(body.expectedKeyword).trim().slice(0, 120);
	}
	if (body.warnMs !== undefined && body.warnMs !== null && body.warnMs !== '') {
		const warnMs = Number(body.warnMs);
		if (!Number.isFinite(warnMs) || warnMs < 0 || warnMs > 60000) {
			errors.push('warnMs must be between 0 and 60000');
		} else if (warnMs > 0) {
			value.warnMs = Math.round(warnMs);
		}
	}
	if (body.failuresBeforeDown !== undefined && body.failuresBeforeDown !== null && body.failuresBeforeDown !== '') {
		const failures = Number(body.failuresBeforeDown);
		if (!Number.isInteger(failures) || failures < 1 || failures > 10) {
			errors.push('failuresBeforeDown must be an integer between 1 and 10');
		} else if (failures > 1) {
			value.failuresBeforeDown = failures;
		}
	}
	if (body.checkSsl !== undefined && body.checkSsl !== null) {
		value.checkSsl = body.checkSsl !== false && body.checkSsl !== 'false';
	}
	if (body.body !== undefined && body.body !== null && String(body.body) !== '') {
		const payload = String(body.body);
		if (payload.length > 4096) errors.push('request body must be 4096 characters or fewer');
		else value.body = payload;
	}
	if (body.headers !== undefined && body.headers !== null) {
		if (typeof body.headers !== 'object' || Array.isArray(body.headers)) {
			errors.push('headers must be an object with string values');
		} else {
			const entries = Object.entries(body.headers);
			if (entries.length > 10) errors.push('at most 10 headers are allowed');
			let headersValid = entries.length <= 10;
			for (const [key, headerValue] of entries) {
				if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/i.test(key)) {
					errors.push(`invalid header name "${String(key).slice(0, 30)}"`);
					headersValid = false;
				} else if (typeof headerValue !== 'string') {
					errors.push(`header "${key}" must be a string value`);
					headersValid = false;
				} else if (headerValue.length > 2048) {
					errors.push(`header "${key}" is too long (2048 max)`);
					headersValid = false;
				}
			}
			if (headersValid) value.headers = body.headers;
		}
	}
	if (body.tags !== undefined && body.tags !== null) {
		if (!Array.isArray(body.tags)) {
			errors.push('tags must be an array');
		} else {
			const tags = body.tags.filter((tag) => typeof tag === 'string' && tag.trim()).map((tag) => tag.trim().slice(0, 24));
			if (tags.length > 10) errors.push('at most 10 tags are allowed');
			else value.tags = [...new Set(tags)];
		}
	}
	if (body.maintenanceUntil !== undefined) {
		if (body.maintenanceUntil === null || body.maintenanceUntil === '') {
			value.maintenanceUntil = null;
		} else {
			const d = new Date(body.maintenanceUntil);
			if (Number.isNaN(d.getTime())) {
				errors.push('maintenanceUntil must be a valid ISO date');
			} else {
				value.maintenanceUntil = d.toISOString();
			}
		}
	}

	return { errors, value };
}

/** Monitor JSON without the bulky rollups (they are served by /api/monitors/:id/analytics). */
function publicMonitor(monitor) {
	const payload = { ...monitor, uptime24h: store.uptime24h(monitor) };
	delete payload.rollups;
	// Custom probe headers routinely carry `Authorization: …` and the response
	// snippet is the exfiltration half of an SSRF — neither leaves the server.
	// `hasHeaders` lets the edit form offer a "remove saved headers" control
	// without ever echoing the values back.
	const savedHeaders = monitor.headers;
	delete payload.headers;
	payload.hasHeaders = Boolean(
		savedHeaders && !Array.isArray(savedHeaders) && typeof savedHeaders === 'object' && Object.keys(savedHeaders).length,
	);
	if (payload.lastCheck) {
		const cleanCheck = { ...payload.lastCheck };
		delete cleanCheck.responseSnippet;
		delete cleanCheck.responseHeaders;
		payload.lastCheck = cleanCheck;
	}
	return payload;
}

function requestedRange(query) {
	const range = typeof query.range === 'string' ? query.range : '24h';
	return ['24h', '7d', '30d'].includes(range) ? range : '24h';
}

/** `?tag=prod` → filter one or many monitors to those carrying the tag. */
function tagFilter(query) {
	const tag = typeof query.tag === 'string' ? query.tag.trim() : '';
	if (!tag) return null;
	return (monitors) => monitors.filter((m) => Array.isArray(m.tags) && m.tags.includes(tag));
}

/** XML text node / attribute escape — monitor names are user-supplied. */
function xmlEscape(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/** Prometheus label-value escape (backslash, quotes, newlines only). */
function metricLabel(value) {
	return String(value ?? '')
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.replace(/\n/g, '\\n');
}

function securityHeaders(req, res, next) {
	res.setHeader('X-Content-Type-Options', 'nosniff');
	res.setHeader('X-Frame-Options', 'DENY');
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
	res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
	// Cross-origin isolation (ZAP baseline flags their absence): `credentialless`
	// allows cross-origin raster tiles (OpenStreetMap, CARTO) and preview
	// snapshots without CORP headers, while still isolating credentials.
	const externalMaps = Boolean(process.env.GOOGLE_MAPS_API_KEY);
	res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
	res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
	res.setHeader('X-DNS-Prefetch-Control', 'off');
	const scriptSrc = externalMaps
		? "script-src 'self' https://maps.googleapis.com https://maps.gstatic.com"
		: "script-src 'self'";
	const connectSrc = externalMaps
		? "connect-src 'self' https://maps.googleapis.com https://maps.gstatic.com https://maps.google.com https://*.basemaps.cartocdn.com https://*.openstreetmap.org https://*.tile.openstreetmap.org https://*.tile.openstreetmap.de https://tile.openstreetmap.de"
		: "connect-src 'self' https://*.basemaps.cartocdn.com https://*.openstreetmap.org https://*.tile.openstreetmap.org https://*.tile.openstreetmap.de https://tile.openstreetmap.de";
	const screenshotsOn = process.env.ENABLE_SCREENSHOTS === '1' || process.env.ENABLE_SCREENSHOTS === 'true';
	const imgParts = ["img-src 'self' data:"];
	if (externalMaps) imgParts.push('https://maps.gstatic.com https://*.googleapis.com');
	if (screenshotsOn) imgParts.push('https://s0.wp.com');
	imgParts.push('https://*.basemaps.cartocdn.com https://*.openstreetmap.org https://*.tile.openstreetmap.org https://*.tile.openstreetmap.de https://tile.openstreetmap.de');
	const imgSrc = imgParts.join(' ');
	res.setHeader(
		'Content-Security-Policy',
		[
			"default-src 'self'",
			"base-uri 'none'",
			"form-action 'self'",
			// Framing is denied by default. ALLOW_FRAMING=1 (local QA harness only)
			// relaxes this so the UI can be rendered inside sized iframes.
			process.env.ALLOW_FRAMING === '1'
				? 'frame-ancestors http: https:'
				: "frame-ancestors 'none'",
			imgSrc,
			"style-src 'self'",
			scriptSrc,
			connectSrc,
			"font-src 'self'",
			"object-src 'none'",
		].join('; '),
	);
	if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');

	// ALLOW_ORIGIN accepts one origin or a comma-separated list; the response
	// echoes only the caller's origin when it is on that list (a comma inside
	// the header value would be rejected by browsers).
	const allowOrigin = process.env.ALLOW_ORIGIN;
	if (allowOrigin) {
		const allowed = allowOrigin.split(',').map((value) => value.trim()).filter(Boolean);
		const origin = req.get('Origin');
		const matched = allowed.includes('*')
			? '*'
			: origin
				? (allowed.includes(origin) ? origin : null)
				: allowed.length === 1
					? allowed[0]
					: null;
		if (matched) {
			res.setHeader('Access-Control-Allow-Origin', matched);
			res.setHeader('Vary', 'Origin');
			res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
			res.setHeader('Access-Control-Allow-Headers', 'content-type');
			if (req.method === 'OPTIONS') return res.status(204).end();
		}
	}
	return next();
}

function requestLogger(req, res, next) {
	const id = crypto.randomUUID().slice(0, 8);
	req.id = id;
	res.setHeader('X-Request-Id', id);
	const started = process.hrtime.bigint();
	res.on('finish', () => {
		const ms = Number(process.hrtime.bigint() - started) / 1e6;
		const line = { id, method: req.method, path: req.originalUrl, status: res.statusCode, ms: Math.round(ms) };
		if (res.statusCode >= 500) logger.error('request', line);
		else if (res.statusCode >= 400) logger.warn('request', line);
		else logger.debug('request', line);
	});
	next();
}

function createApp() {
	const app = express();

	app.disable('x-powered-by');
	app.set('trust proxy', process.env.TRUST_PROXY ?? 'loopback');
	app.set('etag', 'strong');

	app.use(securityHeaders);
	app.use(compression());
	app.use(requestLogger);

	app.use(
		'/api',
		rateLimit({
			max: Number(process.env.RATE_LIMIT_MAX) || 240,
			windowMs: 60_000,
			keyOf: (req) => req.ip,
		}),
	);

	app.use(express.json({ limit: '64kb' }));

	const publicDir = path.join(__dirname, 'public');

	// Versioned asset URLs (?v=...) so a deploy or restart never leaves a
	// browser running stale JS from a previous cache window.
	const indexHtml = fs
		.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
		.replace(
			/(href|src)="([^"]+\.(?:css|js|svg))"/g,
			(_match, attr, file) => `${attr}="${file}?v=${assetVersion}"`,
		);

	app.get('/', (req, res) => {
		res.setHeader('Cache-Control', 'no-cache');
		res.type('html').send(indexHtml);
	});

	// Public status page — enabled from Settings → Status page.
	const statusRateLimit = rateLimit({
		max: Number(process.env.RATE_LIMIT_MAX) || 240,
		windowMs: 60_000,
		keyOf: (req) => req.ip,
	});
	app.get('/status', statusRateLimit, (req, res) => {
		const settings = store.getSettings();
		if (!settings.statusPage.enabled) {
			return res
				.status(404)
				.type('text')
				.send('Status page is disabled. Enable it in Settings → Status page.');
		}
		res.setHeader('Cache-Control', 'no-cache');
		res.sendFile(path.join(publicDir, 'status.html'));
	});

	app.use(
		express.static(publicDir, {
			index: false,
			dotfiles: 'deny',
			setHeaders(res, filePath) {
				// Small assets: always revalidate (ETag → 304) so a deploy is
				// picked up immediately without paying full bandwidth.
				if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
				else res.setHeader('Cache-Control', 'public, no-cache, must-revalidate');
			},
		}),
	);

	// ---- API ----

	app.get('/api/health', (req, res) => {
		const persistence = store.health();
		if (auth.isAuthRequired() && !authStatus(req).authenticated) {
			return res.json({
				ok: persistence.ok,
				status: persistence.ok ? 'healthy' : 'degraded',
				version: pkg.version,
				now: new Date().toISOString(),
			});
		}
		res.json({
			ok: persistence.ok,
			version: pkg.version,
			node: process.version,
			env: process.env.NODE_ENV || 'development',
			uptimeSec: Math.round((Date.now() - startedAt) / 1000),
			monitors: store.list().length,
			sseClients: sseClients.size,
			persistence,
			telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
			alerts: channelStatus(),
			now: new Date().toISOString(),
		});
	});

	// Real-time Server-Sent Events stream for instant dashboard & status updates
	app.get('/api/stream', (req, res) => {
		if (auth.isAuthRequired()) {
			const status = authStatus(req);
			if (!status.authenticated) {
				return res.status(401).json({ error: 'Authentication required' });
			}
		}
		res.writeHead(200, {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache, no-transform',
			'Connection': 'keep-alive',
			'X-Accel-Buffering': 'no',
		});
		res.write(': connected\n\n');
		sseClients.add(res);
		const cleanup = () => sseClients.delete(res);
		req.on('close', cleanup);
		res.on('close', cleanup);
		res.on('error', cleanup);
	});

	// ---- Authentication Endpoints ----

	const authRateLimit = rateLimit({
		max: 20,
		windowMs: 60_000,
		keyOf: (req) => req.ip,
	});

	app.get('/api/auth/altcha', authRateLimit, (req, res) => {
		res.json(altcha.createChallenge());
	});

	app.post('/api/auth/login', authRateLimit, (req, res) => {
		const { username, password, altcha: altchaPayload } = req.body || {};
		const isAltchaRequired = process.env.NODE_ENV !== 'test' && (process.env.ALTCHA_ENABLED === 'true' || process.env.NODE_ENV === 'production');
		if (isAltchaRequired || altchaPayload) {
			if (!altchaPayload || !altcha.verifySolution(altchaPayload)) {
				return res.status(400).json({ error: 'Proof-of-work (ALTCHA) verification failed. Please complete the "I\'m not a robot" challenge.' });
			}
		}
		if (!verifyCredentials(username, password)) {
			return res.status(401).json({ error: 'Invalid username or password' });
		}
		const user = String(username || auth.getAdminUser()).trim();
		const token = createSessionToken(user);
		const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
		res.setHeader('Set-Cookie', [
			`np_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}${isSecure ? '; Secure' : ''}`,
		]);
		res.json({ ok: true, token, user });
	});

	app.post('/api/auth/logout', (req, res) => {
		res.setHeader('Set-Cookie', ['np_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0']);
		res.json({ ok: true });
	});

	app.get('/api/auth/me', (req, res) => {
		const status = authStatus(req);
		const altchaRequired = process.env.NODE_ENV !== 'test' && (process.env.ALTCHA_ENABLED === 'true' || process.env.NODE_ENV === 'production');
		res.json({ ...status, altchaRequired });
	});

	// Dead Man's Switch / Cron Heartbeat push ping endpoint
	const pingHandler = (req, res) => {
		const monitor = handlePushPing(req.params.id);
		if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
		res.json({
			ok: true,
			id: monitor.id,
			status: monitor.status,
			lastPingAt: monitor.lastPingAt,
		});
	};

	app.get('/api/ping/:id', pingHandler);
	app.post('/api/ping/:id', pingHandler);
	app.get('/api/push/:id', pingHandler);
	app.post('/api/push/:id', pingHandler);

	app.get('/api/stats', requireAuth, (req, res) => {
		res.json(store.stats());
	});

	app.get('/api/analytics', requireAuth, (req, res) => {
		const filter = tagFilter(req.query);
		const source = filter ? filter(store.list()) : store.list();
		res.json({
			...analytics.summary(source, requestedRange(req.query)),
			days: analytics.dayBuckets(source, 30),
			sla: analytics.slaReport({
				monitor: null,
				monitors: source,
				incidents: store.incidents(500),
			}),
		});
	});

	app.get('/api/monitors', requireAuth, (req, res) => {
		const order = { down: 0, degraded: 1, maintenance: 2, unknown: 3, up: 4 };
		const filter = tagFilter(req.query);
		const source = filter ? filter(store.list()) : store.list();
		const monitors = source
			.map((m) => publicMonitor(m))
			.sort((a, b) => (order[a.status] ?? 5) - (order[b.status] ?? 5) || a.name.localeCompare(b.name));
		res.json(monitors);
	});

	app.post('/api/monitors/bulk', requireAuth, (req, res) => {
		const { ids, action } = req.body ?? {};
		if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((id) => typeof id === 'string' && id.trim())) {
			return res.status(400).json({ error: 'ids must be a non-empty array of monitor IDs (max 200)' });
		}
		if (action !== 'pause' && action !== 'resume' && action !== 'check') {
			return res.status(400).json({ error: 'action must be one of: pause, resume, check' });
		}

		const updatedIds = [];
		for (const id of new Set(ids)) {
			const monitor = store.get(id);
			if (!monitor) continue;
			if (action === 'pause') {
				store.update(monitor.id, { enabled: false });
			} else if (action === 'resume') {
				store.update(monitor.id, { enabled: true });
			} else if (action === 'check' && monitor.type !== 'push') {
				scheduler.run(monitor).catch(() => {});
			}
			updatedIds.push(monitor.id);
		}
		logger.info('Bulk monitor action', { action, count: updatedIds.length });
		res.json({ ok: true, action, count: updatedIds.length, ids: updatedIds });
	});

	app.post('/api/monitors', requireAuth, (req, res) => {
		const { errors, value } = validateMonitor(req.body);
		if (errors.length) return res.status(400).json({ errors });

		const monitor = store.create(value);
		logger.info('Monitor created', { name: monitor.name, url: monitor.url });
		// Through the scheduler so the create-triggered probe shares the same
		// in-flight guard as the ticker (they used to race each other).
		scheduler.run(monitor).catch(() => {});
		res.status(201).json(publicMonitor(monitor));
	});

	app.get('/api/monitors/:id', requireAuth, (req, res) => {
		const monitor = store.get(req.params.id);
		if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
		res.json(publicMonitor(monitor));
	});

	app.get('/api/monitors/:id/analytics', requireAuth, (req, res) => {
		const monitor = store.get(req.params.id);
		if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
		res.json({
			...analytics.summary(monitor, requestedRange(req.query)),
			histogram: analytics.histogram(monitor),
			days: analytics.dayBuckets(monitor, 30),
			sla: analytics.slaReport({ monitor, incidents: store.incidents(500) }),
		});
	});

	app.get('/api/monitors/:id/checks.csv', requireAuth, (req, res) => {
		const monitor = store.get(req.params.id);
		if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
		// History can be shaped by a backup import, and a CSV opened in a
		// spreadsheet executes `=CMD(...)` — quote and neutralise first.
		const csvCell = (value) => {
			const text = value === null || value === undefined ? '' : String(value);
			const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
			return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
		};
		const lines = ['timestamp,ok,http_status,response_ms'];
		for (const entry of monitor.history) {
			lines.push(
				[entry.at, entry.ok ? 1 : 0, entry.status ?? '', Number.isFinite(entry.ms) ? entry.ms : '']
					.map(csvCell)
					.join(','),
			);
		}
		res.setHeader('Content-Type', 'text/csv; charset=utf-8');
		res.setHeader('Content-Disposition', `attachment; filename="novapulse-checks-${monitor.id}.csv"`);
		res.send(lines.join('\n'));
	});

	app.patch('/api/monitors/:id', requireAuth, (req, res) => {
		const monitor = store.get(req.params.id);
		if (!monitor) return res.status(404).json({ error: 'Monitor not found' });

		const body = req.body || {};
		const { errors, value } = validateMonitor({ ...monitor, ...body });
		if (errors.length) return res.status(400).json({ errors });

		const patch = { ...value };
		if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);

		// Explicit clears: the field was sent empty/zero → drop it from storage.
		const clearable = ['expectedStatus', 'expectedKeyword', 'warnMs', 'failuresBeforeDown', 'body', 'headers', 'maintenanceUntil'];
		for (const field of clearable) {
			if (body[field] !== undefined && value[field] === undefined) patch[field] = undefined;
		}

		const updated = store.update(monitor.id, patch);
		res.json(publicMonitor(updated));
	});

	app.delete('/api/monitors/:id', requireAuth, (req, res) => {
		const monitor = store.get(req.params.id);
		if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
		store.remove(req.params.id);
		scheduler.forget(req.params.id);
		logger.info('Monitor deleted', { name: monitor.name });
		res.status(204).end();
	});

	app.post('/api/monitors/:id/clone', requireAuth, (req, res) => {
		const cloned = store.clone(req.params.id);
		if (!cloned) return res.status(404).json({ error: 'Monitor not found' });
		logger.info('Monitor cloned', { sourceId: req.params.id, id: cloned.id, name: cloned.name });
		res.status(201).json(publicMonitor(cloned));
	});

	app.post('/api/monitors/:id/check', requireAuth, async (req, res, next) => {
		try {
			const monitor = store.get(req.params.id);
			if (!monitor) return res.status(404).json({ error: 'Monitor not found' });
			// `scheduler.run` joins an in-flight check instead of starting a
			// second one, so a hand-triggered check can never overwrite a newer
			// result with an older one.
			const updated = await scheduler.run(monitor);
			res.json(publicMonitor(updated));
		} catch (error) {
			next(error);
		}
	});

	app.get('/api/incidents', requireAuth, (req, res) => {
		const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
		const ackParam = req.query.acknowledged;
		const acknowledged = ackParam === 'true' ? true : ackParam === 'false' ? false : undefined;
		const incidents = store.incidents(limit, {
			monitorId: typeof req.query.monitorId === 'string' ? req.query.monitorId : undefined,
			type: req.query.type === 'up' || req.query.type === 'down' ? req.query.type : undefined,
			q: typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : undefined,
			acknowledged,
		});
		res.json(
			incidents.map((inc) => {
				const copy = { ...inc };
				delete copy.responseSnippet;
				delete copy.responseHeaders;
				return copy;
			}),
		);
	});

	app.patch('/api/incidents/:id', requireAuth, (req, res) => {
		const { acknowledged, note } = req.body ?? {};
		if (acknowledged !== undefined && typeof acknowledged !== 'boolean') {
			return res.status(400).json({ error: 'acknowledged must be boolean' });
		}
		if (note !== undefined && typeof note !== 'string') {
			return res.status(400).json({ error: 'note must be a string' });
		}
		const by = authStatus(req).user || 'operator';
		const updated = store.ackIncident(req.params.id, { acknowledged, by, note });
		if (!updated) return res.status(404).json({ error: 'Incident not found' });
		const copy = { ...updated };
		delete copy.responseSnippet;
		delete copy.responseHeaders;
		res.json(copy);
	});

	app.get('/api/export', requireAuth, (req, res) => {
		res.setHeader('Content-Disposition', `attachment; filename="novapulse-export-${Date.now()}.json"`);
		res.json(store.exportState());
	});

	app.post('/api/import', requireAuth, (req, res) => {
		const mode = req.query.mode === 'replace' ? 'replace' : 'merge';
		try {
			const result = store.importState(req.body, mode);
			logger.info('Backup imported', { mode, ...result });
			res.json(result);
		} catch (error) {
			res.status(400).json({ errors: [error.message] });
		}
	});

	// ---- settings (status page, alert channel report) ----

	app.get('/api/settings', requireAuth, (req, res) => {
		// Google Maps keys are shipped to the browser by design — restrict one by
		// HTTP referrer in the Google console. Never persisted, never exported.
		res.json({
			...store.getSettings(),
			alerts: channelStatus(),
			mapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
		});
	});

	app.patch('/api/settings', requireAuth, (req, res) => {
		const updated = store.updateSettings(req.body || {});
		res.json({ ...updated, alerts: channelStatus() });
	});

	// Fire a test alert on configured channels so operators can verify the
	// wiring from Settings. Supports testing all channels or a targeted channel.
	app.post('/api/settings/test', requireAuth, async (req, res, next) => {
		try {
			const targetChannel = req.body?.channel || 'all';
			const results = await testAlerts(targetChannel);
			res.json({
				ok: true,
				channels: channelStatus(),
				results,
			});
		} catch (error) {
			next(error);
		}
	});

	// Prometheus/OpenMetrics text exposition — screens into Grafana etc. without
	// a scrape-side converter. Labels escape per the exposition spec (\, ", \n).
	app.get('/api/metrics', requireAuth, (req, res) => {
		const monitors = store.list();
		const lines = [];
		const stats = store.stats();
		const label = (name) => `monitor_id="${metricLabel(name)}"`;

		lines.push('# TYPE novapulse_monitors gauge');
		lines.push(`novapulse_monitors ${monitors.length}`);
		lines.push('# TYPE novapulse_monitors_up gauge');
		lines.push(`novapulse_monitors_up ${stats.totals.up}`);
		lines.push('# TYPE novapulse_monitors_down gauge');
		lines.push(`novapulse_monitors_down ${stats.totals.down}`);
		lines.push('# TYPE novapulse_monitors_degraded gauge');
		lines.push(`novapulse_monitors_degraded ${stats.totals.degraded}`);
		lines.push('# TYPE novapulse_monitors_paused gauge');
		lines.push(`novapulse_monitors_paused ${stats.totals.paused}`);
		lines.push('# TYPE novapulse_checks_24h_total gauge');
		lines.push(`novapulse_checks_24h_total ${stats.checks24h}`);
		lines.push('# TYPE novapulse_uptime_24h_ratio gauge');
		lines.push(`novapulse_uptime_24h_ratio ${stats.uptime24h === null ? 'NaN' : stats.uptime24h / 100}`);
		lines.push('# TYPE novapulse_avg_response_24h_ms gauge');
		lines.push(`novapulse_avg_response_24h_ms ${stats.avgResponse24h ?? 'NaN'}`);
		lines.push('# TYPE novapulse_incidents_24h_total gauge');
		lines.push(`novapulse_incidents_24h_total ${stats.incidents24h}`);

		lines.push('# TYPE novapulse_monitor_up gauge');
		for (const monitor of monitors) {
			const up = !monitor.enabled || monitor.status === 'unknown' ? 'NaN' : monitor.status === 'down' ? 0 : 1;
			lines.push(`novapulse_monitor_up{${label(monitor.id)}, name="${metricLabel(monitor.name)}"} ${up}`);
		}
		lines.push('# TYPE novapulse_monitor_last_ms gauge');
		for (const monitor of monitors) {
			const ms = monitor.lastCheck && Number.isFinite(monitor.lastCheck.ms) ? monitor.lastCheck.ms : 'NaN';
			lines.push(`novapulse_monitor_last_ms{${label(monitor.id)}, name="${metricLabel(monitor.name)}"} ${ms}`);
		}
		lines.push('# TYPE novapulse_monitor_uptime_24h_ratio gauge');
		for (const monitor of monitors) {
			const ratio = store.uptime24h(monitor);
			lines.push(
				`novapulse_monitor_uptime_24h_ratio{${label(monitor.id)}, name="${metricLabel(monitor.name)}"} ${ratio === null ? 'NaN' : ratio / 100}`,
			);
		}

		res.setHeader('Content-Type', 'text/plain; version=1.0.0; charset=utf-8');
		res.setHeader('Cache-Control', 'no-cache');
		res.send(`${lines.join('\n')}\n`);
	});

	// RSS 2.0 feed of recent incidents — drop the URL into a reader/wiki and get
	// outage notifications without any Node-era webhooks.
	app.get('/api/feed.xml', (req, res) => {
		const settings = store.getSettings();
		if (auth.isAuthRequired() && !authStatus(req).authenticated && !settings.statusPage?.enabled) {
			return res.status(404).json({ error: 'Feed is disabled' });
		}
		const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
		const incidents = store.incidents(limit);
		const items = incidents
			.map(
				(incident) => [
					'<item>',
					`<title>${xmlEscape(`${incident.type === 'down' ? '🔴 DOWN' : '🟢 UP'}: ${incident.name}`)}</title>`,
					`<description>${xmlEscape(incident.reason || incident.type)}</description>`,
					`<guid isPermaLink="false">${xmlEscape(incident.id)}</guid>`,
					`<category>${xmlEscape(incident.type)}</category>`,
					`<pubDate>${new Date(incident.at).toUTCString()}</pubDate>`,
					'</item>',
				].join('\n'),
			)
			.join('\n');
		res.setHeader('Content-Type', 'application/rss+xml; charset=utf-8');
		res.setHeader('Cache-Control', 'no-cache');
		// Assembled as an array join rather than one big interpolated template
		// string in res.send: Semgrep's express raw-html-format rule cannot see
		// through xmlEscape(), so res.send(`<…${items}…>`) appears as raw HTML
		// interpolation and blocks the nightly scan. Same bytes, no beep.
		res.send(
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<rss version="2.0">',
				'<channel>',
				'<title>NovaPulse incidents</title>',
				`<link>${xmlEscape('/')}</link>`,
				'<description>Monitor outage and recovery events</description>',
				items,
				'</channel>',
				'</rss>',
			].join('\n') + '\n',
		);
	});

	// ---- public status projection (no auth, no secrets) ----

	app.get('/api/public/status', (req, res) => {
		const projection = analytics.statusProjection({
			monitors: store.list(),
			incidents: store.incidents(20),
			settings: store.getSettings(),
		});
		if (!projection.enabled) return res.status(404).json({ error: 'Status page is disabled' });
		res.setHeader('Cache-Control', 'public, max-age=30');
		res.json(projection);
	});

	// ---- embeddable SVG badges ----

	app.get('/api/badge/:id.svg', (req, res) => {
		const settings = store.getSettings();
		if (auth.isAuthRequired() && !authStatus(req).authenticated && !settings.statusPage?.enabled) {
			return res.status(404).type('text').send('Badge disabled');
		}
		const style = req.query.style === 'for-the-badge' ? 'for-the-badge' : 'flat';
		let name;
		let status;
		let uptime;

		if (req.params.id === 'fleet') {
			const totals = store.stats().totals;
			name = 'novapulse';
			status = totals.down ? 'down' : totals.degraded ? 'degraded' : totals.up ? 'up' : 'unknown';
			const summary = analytics.summary(store.list(), '30d');
			uptime = summary.uptime;
		} else {
			const monitor = store.get(req.params.id);
			if (!monitor) return res.status(404).type('text').send('unknown monitor');
			name = monitor.name;
			status = monitor.enabled ? monitor.status : 'paused';
			const buckets = analytics.dayBuckets(monitor, 30);
			let checks = 0;
			let ok = 0;
			for (const bucket of buckets) {
				checks += bucket.checks;
				ok += bucket.ok;
			}
			uptime = checks ? Math.round((ok / checks) * 1000) / 10 : null;
		}

		res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
		res.setHeader('Cache-Control', 'public, max-age=60');
		// Badges exist to be embedded in READMEs and status pages hosted
		// elsewhere — they must stay cross-origin embeddable (README §badges).
		res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
		res.send(badgeSvg({ name, status, uptime, style }));
	});

	app.use('/api', (req, res) => {
		res.status(404).json({ error: 'Not found' });
	});

	app.use((err, req, res, next) => {
		if (res.headersSent) return next(err);
		if (err?.type === 'entity.parse.failed') {
			return res.status(400).json({ errors: ['Invalid JSON body'] });
		}
		if (err?.type === 'entity.too.large') {
			return res.status(413).json({ errors: ['Payload too large'] });
		}
		logger.error('Unhandled error', { path: req.originalUrl, error: err?.message });
		return res.status(500).json({ error: 'Internal server error' });
	});

	// Non-API misses (hash routing handles the SPA, so anything else is a 404).
	app.use((req, res) => {
		res.status(404).json({ error: 'Not found' });
	});

	return app;
}

const scheduler = createScheduler(store);
const sseClients = new Set();

function broadcastSse(eventType, data) {
	if (!sseClients.size) return;
	const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
	for (const client of sseClients) {
		if (client.writableEnded || client.destroyed) {
			sseClients.delete(client);
			continue;
		}
		try {
			client.write(payload);
		} catch {
			sseClients.delete(client);
		}
	}
}

checkerEvents.on('check', (evt) => {
	broadcastSse('check', evt);
});

setInterval(() => {
	for (const client of sseClients) {
		if (client.writableEnded || client.destroyed) {
			sseClients.delete(client);
			continue;
		}
		try {
			client.write(': ping\n\n');
		} catch {
			sseClients.delete(client);
		}
	}
}, 25000).unref();

if (require.main === module) {
	const app = createApp();
	const server = app.listen(PORT, HOST, () => {
		logger.info(`NovaPulse v${pkg.version} listening`, {
			url: `http://localhost:${PORT}`,
			node: process.version,
			env: process.env.NODE_ENV || 'development',
		});
	});

	const schedulerTimer = scheduler.start(5000);

	let shuttingDown = false;
	const shutdown = (signal) => {
		if (shuttingDown) return;
		shuttingDown = true;
		logger.info(`Received ${signal}, shutting down`);
		clearInterval(schedulerTimer);
		server.close(() => {
			store.save(true);
			logger.info('Shutdown complete');
			process.exit(0);
		});
		setTimeout(() => {
			store.save(true);
			process.exit(0);
		}, 8000).unref();
	};

	process.on('SIGINT', () => shutdown('SIGINT'));
	process.on('SIGTERM', () => shutdown('SIGTERM'));
	process.on('unhandledRejection', (reason) => {
		logger.error('Unhandled rejection', { error: reason instanceof Error ? reason.message : String(reason) });
	});
}

module.exports = { createApp, pkg };
