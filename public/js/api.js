import { APP_MODE } from './config.js';

export class ApiError extends Error {
	constructor(message, { status = 0, errors = [] } = {}) {
		super(message);
		this.name = 'ApiError';
		this.status = status;
		this.errors = errors;
	}
}

/** True when running as the GitHub Pages bundle (built by tools/gh-build.js). */
export const isStatic = APP_MODE === 'static';

async function request(path, options = {}) {
	let response;
	const headers = { ...(options.headers || {}) };
	if (options.body && !headers['content-type']) {
		headers['content-type'] = 'application/json';
	}
	try {
		const token = localStorage.getItem('novapulse.token');
		if (token && !headers['authorization']) {
			headers['authorization'] = `Bearer ${token}`;
		}
	} catch {
		/* localStorage blocked */
	}

	try {
		response = await fetch(path, {
			credentials: 'same-origin',
			...options,
			headers,
		});
	} catch {
		throw new ApiError('Network unreachable — server not responding', { status: 0 });
	}

	if (response.status === 204) return null;

	const data = await response.json().catch(() => ({}));
	if (!response.ok) {
		if (response.status === 401) {
			try {
				localStorage.removeItem('novapulse.token');
			} catch {
				/* ignore */
			}
			window.dispatchEvent(new CustomEvent('novapulse:unauthorized'));
		}
		const message = Array.isArray(data.errors)
			? data.errors.join(', ')
			: data.error || `Request failed (${response.status})`;
		throw new ApiError(message, { status: response.status, errors: data.errors || [] });
	}
	return data;
}

/* ---------------- static (GitHub Pages) mode ----------------
 * All reads come from one snapshot file; several api calls happen in the same
 * tick, so the fetch is memoised for a few seconds instead of firing 4×.
 */

const READONLY_HINT =
	'Read-only mode — add or edit monitors in config/monitors.json in the repository and commit. The dashboard refreshes about every 5 minutes.';

function readOnly() {
	return Promise.reject(new ApiError(READONLY_HINT, { status: 0 }));
}

let snapshotCache = null;

function snapshot() {
	const now = Date.now();
	if (!snapshotCache || now - snapshotCache.at > 4000) {
		snapshotCache = { at: now, promise: request('./data/state.json') };
	}
	return snapshotCache.promise;
}

/** Memoised fetch for derived static files (analytics change only on deploy). */
const fileCache = new Map();

function memoFile(path, ttl = 30_000) {
	const now = Date.now();
	const hit = fileCache.get(path);
	if (hit && now - hit.at < ttl) return hit.promise;
	const promise = request(path);
	fileCache.set(path, { at: now, promise });
	promise.catch(() => fileCache.delete(path));
	return promise;
}

function filterIncidents(items, params = {}) {
	let list = items;
	if (params.type) list = list.filter((i) => i.type === params.type);
	if (params.monitorId) list = list.filter((i) => i.monitorId === params.monitorId);
	return params.limit ? list.slice(0, Number(params.limit)) : list;
}

export const api = {
	authMe: () =>
		isStatic
			? Promise.resolve({ authRequired: false, authenticated: true, user: 'admin' })
			: request('/api/auth/me'),
	login: (credentials) =>
		isStatic
			? Promise.resolve({ ok: true })
			: request('/api/auth/login', { method: 'POST', body: JSON.stringify(credentials) }),
	logout: () =>
		isStatic
			? Promise.resolve({ ok: true })
			: request('/api/auth/logout', { method: 'POST' }),
	getAltchaChallenge: () =>
		isStatic
			? Promise.resolve({ algorithm: 'SHA-256', challenge: '', salt: '', signature: '', maxnumber: 0 })
			: request('/api/auth/altcha'),
	testAlert: (channel = 'all') =>
		isStatic
			? Promise.resolve({ ok: true, channels: {}, results: [] })
			: request('/api/settings/test', { method: 'POST', body: JSON.stringify({ channel }) }),
	health: () => (isStatic ? snapshot().then((s) => s.health) : request('/api/health')),
	stats: () => (isStatic ? snapshot().then((s) => s.stats) : request('/api/stats')),
	monitors: (tag) => {
		if (isStatic) {
			return snapshot().then((s) =>
				tag ? s.monitors.filter((m) => Array.isArray(m.tags) && m.tags.includes(tag)) : s.monitors,
			);
		}
		const qs = tag ? `?tag=${encodeURIComponent(tag)}` : '';
		return request(`/api/monitors${qs}`);
	},
	monitor: (id) =>
		isStatic
			? snapshot().then((s) => s.monitors.find((m) => m.id === id) ?? null)
			: request(`/api/monitors/${encodeURIComponent(id)}`),
	createMonitor: (payload) =>
		isStatic
			? readOnly()
			: request('/api/monitors', { method: 'POST', body: JSON.stringify(payload) }),
	updateMonitor: (id, patch) =>
		isStatic
			? readOnly()
			: request(`/api/monitors/${encodeURIComponent(id)}`, {
					method: 'PATCH',
					body: JSON.stringify(patch),
				}),
	deleteMonitor: (id) =>
		isStatic
			? readOnly()
			: request(`/api/monitors/${encodeURIComponent(id)}`, { method: 'DELETE' }),
	checkMonitor: (id) =>
		isStatic
			? readOnly()
			: request(`/api/monitors/${encodeURIComponent(id)}/check`, { method: 'POST' }),
	cloneMonitor: (id) =>
		isStatic
			? readOnly()
			: request(`/api/monitors/${encodeURIComponent(id)}/clone`, { method: 'POST' }),
	bulkMonitors: (ids, action) =>
		isStatic
			? readOnly()
			: request('/api/monitors/bulk', {
					method: 'POST',
					body: JSON.stringify({ ids, action }),
				}),
	incidents: (params = {}) => {
		if (isStatic) return snapshot().then((s) => filterIncidents(s.incidents || [], params));
		const query = new URLSearchParams();
		if (params.limit) query.set('limit', params.limit);
		if (params.type) query.set('type', params.type);
		if (params.monitorId) query.set('monitorId', params.monitorId);
		if (params.q) query.set('q', params.q);
		if (params.acknowledged !== undefined) query.set('acknowledged', String(params.acknowledged));
		const suffix = query.toString() ? `?${query}` : '';
		return request(`/api/incidents${suffix}`);
	},
	updateIncident: (id, patch) =>
		isStatic
			? readOnly()
			: request(`/api/incidents/${encodeURIComponent(id)}`, {
					method: 'PATCH',
					body: JSON.stringify(patch),
				}),
	exportData: () => (isStatic ? snapshot() : request('/api/export')),
	importData: (payload, mode) =>
		isStatic
			? readOnly()
			: request(`/api/import?mode=${mode}`, { method: 'POST', body: JSON.stringify(payload) }),
	settings: () =>
		isStatic
			? snapshot().then(
					(s) => s.settings || { statusPage: { enabled: false, title: 'Service status', message: '' } },
				)
			: request('/api/settings'),
	updateSettings: (patch) =>
		isStatic
			? readOnly()
			: request('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
	/** Fleet summary for a range: {range, checks, uptime, avgMs, p50/p95/p99Ms, series, days, sla} */
	analytics: (range = '24h', tag) => {
		if (isStatic) {
			return memoFile('./data/analytics.json').then((data) => ({
				...(data.ranges?.[range] || data.ranges?.['24h'] || { range: 24, series: [] }),
				days: data.days || [],
				sla: data.sla || null,
			}));
		}
		const query = new URLSearchParams({ range });
		if (tag) query.set('tag', tag);
		return request(`/api/analytics?${query}`);
	},
	/** Per-monitor analytics: summary + histogram + 30-day buckets + SLA report. */
	monitorAnalytics: (id, range = '24h') => {
		if (isStatic) {
			return memoFile(`./data/analytics/${encodeURIComponent(id)}.json`).then((data) => ({
				...(data.ranges?.[range] || data.ranges?.['24h'] || { range: 24, series: [] }),
				histogram: data.histogram || null,
				days: data.days || [],
				sla: data.sla || null,
			}));
		}
		return request(`/api/monitors/${encodeURIComponent(id)}/analytics?range=${encodeURIComponent(range)}`);
	},
	/** Where the public status page lives in this mode. */
	statusPageUrl: () => (isStatic ? './status.html' : '/status'),
	badgeUrl: (id = 'fleet') =>
		isStatic ? `./badge/${encodeURIComponent(id)}.svg` : `/api/badge/${encodeURIComponent(id)}.svg`,
};
