import { api } from './api.js';
import { icon } from './icons.js';
import { h, fmt, statusPill, openDrawer, toast } from './ui.js';
import { sparkline } from './charts.js';
import { buildMonitorBody, emptyState } from './views.js';

const STATUS_FILTERS = [
	['all', 'All'],
	['down', 'Down'],
	['degraded', 'Slow'],
	['maintenance', 'Maintenance'],
	['up', 'Up'],
	['paused', 'Paused'],
	['unknown', 'Unchecked'],
];

const STATUS_RANK = { down: 0, degraded: 1, maintenance: 2, unknown: 3, up: 4, paused: 5 };

let activeTag = 'all';
let sortKey = 'status';
let sortDir = 'asc';
const selectedIds = new Set();

function matches(monitor, search, filter, tag) {
	const status = !monitor.enabled ? 'paused' : monitor.status;
	if (filter !== 'all' && status !== filter) return false;
	if (tag !== 'all' && !(monitor.tags || []).includes(tag)) return false;
	if (!search) return true;
	const needle = search.toLowerCase();
	return (
		monitor.name.toLowerCase().includes(needle) ||
		monitor.url.toLowerCase().includes(needle) ||
		(monitor.tags || []).some((t) => t.toLowerCase().includes(needle))
	);
}

function compareMonitors(a, b) {
	const dir = sortDir === 'asc' ? 1 : -1;
	if (sortKey === 'ms') {
		const av = a.lastCheck?.ms ?? Number.POSITIVE_INFINITY;
		const bv = b.lastCheck?.ms ?? Number.POSITIVE_INFINITY;
		return (av - bv) * dir || a.name.localeCompare(b.name);
	}
	if (sortKey === 'uptime') {
		const av = a.uptime24h ?? -1;
		const bv = b.uptime24h ?? -1;
		return (av - bv) * dir || a.name.localeCompare(b.name);
	}
	if (sortKey === 'checked') {
		const av = a.lastCheck?.at ? Date.parse(a.lastCheck.at) : 0;
		const bv = b.lastCheck?.at ? Date.parse(b.lastCheck.at) : 0;
		return (av - bv) * dir || a.name.localeCompare(b.name);
	}
	const as = !a.enabled ? 'paused' : a.status;
	const bs = !b.enabled ? 'paused' : b.status;
	return ((STATUS_RANK[as] ?? 5) - (STATUS_RANK[bs] ?? 5)) * dir || a.name.localeCompare(b.name);
}

function toggleSort(key, ctx) {
	if (sortKey === key) {
		sortDir = sortDir === 'asc' ? 'desc' : 'asc';
	} else {
		sortKey = key;
		sortDir = key === 'uptime' || key === 'checked' ? 'desc' : 'asc';
	}
	ctx.render();
}

function sortHeader(label, key, ctx) {
	const active = sortKey === key;
	const arrow = active ? (sortDir === 'asc' ? ' ↑' : ' ↓') : '';
	return h('button', {
		class: 'sort-btn',
		type: 'button',
		'aria-label': `Sort by ${label}`,
		onclick: () => toggleSort(key, ctx),
	}, [`${label}${arrow}`]);
}

export function renderMonitorList({ monitors, ctx }) {
	const { search = '', statusFilter = 'all' } = ctx.state;

	// Prune stale selections after deletions
	const liveIds = new Set(monitors.map((m) => m.id));
	for (const id of [...selectedIds]) {
		if (!liveIds.has(id)) selectedIds.delete(id);
	}

	const allTags = [...new Set(monitors.flatMap((m) => m.tags || []))].sort();
	if (activeTag !== 'all' && !allTags.includes(activeTag)) activeTag = 'all';

	const visible = monitors
		.filter((m) => matches(m, search, statusFilter, activeTag))
		.sort(compareMonitors);

	const searchInput = h('input', {
		class: 'input',
		type: 'search',
		placeholder: 'Search name, URL, or tag…  (press /)',
		value: search,
		'aria-label': 'Search monitors',
		oninput: (event) => ctx.setSearch(event.target.value),
	});

	const searchWrap = h('div', { class: 'search' }, [
		{ html: icon('search') },
		searchInput,
	]);

	const counts = Object.fromEntries(
		STATUS_FILTERS.map(([value]) => [
			value,
			value === 'all'
				? monitors.length
				: monitors.filter((m) => (!m.enabled ? 'paused' : m.status) === value).length,
		]),
	);

	const chips = h(
		'div',
		{ class: 'toolbar', role: 'group', 'aria-label': 'Filter by status' },
		STATUS_FILTERS.map(([value, label]) =>
			h('button', {
				class: 'chip',
				'aria-pressed': String(statusFilter === value),
				onclick: () => ctx.setStatusFilter(value),
			}, [label, ' ', h('span', { class: 'count', text: `(${counts[value]})` })]),
		),
	);

	const toolbar = h('div', { class: 'toolbar' }, [
		searchWrap,
		chips,
		h('span', { class: 'muted', text: `${visible.length} shown` }),
	]);

	const tagBar = allTags.length
		? h(
				'div',
				{ class: 'tag-bar', role: 'group', 'aria-label': 'Filter by tag' },
				[
					h('span', { class: 'muted text-xs', text: 'Tags:' }),
					h('button', {
						class: 'chip chip-sm',
						'aria-pressed': String(activeTag === 'all'),
						onclick: () => {
							activeTag = 'all';
							ctx.render();
						},
					}, ['All tags']),
					...allTags.map((tag) =>
						h('button', {
							class: 'chip chip-sm',
							'aria-pressed': String(activeTag === tag),
							onclick: () => {
								activeTag = activeTag === tag ? 'all' : tag;
								ctx.render();
							},
						}, [`#${tag}`]),
					),
				],
			)
		: null;

	const runBulk = async (action) => {
		const ids = [...selectedIds];
		if (!ids.length) return;
		try {
			const res = await api.bulkMonitors(ids, action);
			selectedIds.clear();
			toast(`Bulk ${action}: ${res.count} monitor${res.count === 1 ? '' : 's'}`, { type: 'success' });
			await ctx.refresh({ silent: true });
		} catch (err) {
			toast('Bulk action failed', { type: 'error', description: err.message });
		}
	};

	const bulkBar =
		!ctx.readOnly && selectedIds.size > 0
			? h('div', { class: 'bulk-bar', role: 'region', 'aria-label': 'Bulk monitor actions' }, [
					h('span', { class: 'text-xs', text: `${selectedIds.size} selected` }),
					h('div', { class: 'bulk-bar-actions' }, [
						h('button', { class: 'btn btn-xs', type: 'button', text: 'Check now', onclick: () => runBulk('check') }),
						h('button', { class: 'btn btn-xs', type: 'button', text: 'Pause', onclick: () => runBulk('pause') }),
						h('button', { class: 'btn btn-xs', type: 'button', text: 'Resume', onclick: () => runBulk('resume') }),
						h('button', {
							class: 'btn btn-xs btn-ghost',
							type: 'button',
							text: 'Clear',
							onclick: () => {
								selectedIds.clear();
								ctx.render();
							},
						}),
					]),
				])
			: null;

	if (!monitors.length) {
		return h('div', { class: 'stack' }, [
			toolbar,
			h('div', { class: 'card' }, [
				emptyState({
					glyph: 'pulse',
					title: 'No monitors yet',
					message:
						'Add a URL and NovaPulse will start checking it immediately — autonomous GitOps telemetry active.',
					action: h('button', {
						class: 'btn btn-primary',
						text: 'New monitor',
						onclick: () => ctx.openMonitorForm(),
					}),
				}),
			]),
		]);
	}

	if (!visible.length) {
		return h('div', { class: 'stack' }, [
			toolbar,
			tagBar,
			h('div', { class: 'card' }, [
				emptyState({
					glyph: 'search',
					title: 'No matches',
					message: 'Try a different search term or clear the status/tag filter.',
					action: h('button', {
						class: 'btn',
						text: 'Clear filters',
						onclick: () => {
							activeTag = 'all';
							ctx.setSearch('');
							ctx.setStatusFilter('all');
						},
					}),
				}),
			]),
		]);
	}

	const allVisibleSelected = visible.length > 0 && visible.every((m) => selectedIds.has(m.id));
	const body = h('tbody', {}, visible.map((monitor) => monitorRow(monitor, ctx)));
	const table = h('table', { class: 'rows' }, [
		h('thead', {}, [
			h('tr', {}, [
				!ctx.readOnly
					? h('th', { class: 'hide-sm' }, [
							h('input', {
								type: 'checkbox',
								checked: allVisibleSelected,
								'aria-label': 'Select all visible monitors',
								onchange: (event) => {
									if (event.target.checked) {
										visible.forEach((m) => selectedIds.add(m.id));
									} else {
										visible.forEach((m) => selectedIds.delete(m.id));
									}
									ctx.render();
								},
							}),
						])
					: null,
				h('th', {}, [sortHeader('Status', 'status', ctx)]),
				h('th', { text: 'Monitor' }),
				h('th', { class: 'col-spark hide-sm', text: 'Recent checks' }),
				h('th', { class: 'num hide-sm' }, [sortHeader('Response', 'ms', ctx)]),
				h('th', { class: 'num hide-sm' }, [sortHeader('Uptime 24h', 'uptime', ctx)]),
				h('th', { class: 'hide-sm' }, [sortHeader('Last check', 'checked', ctx)]),
				h('th', { class: 'col-actions', text: 'Actions' }),
			]),
		]),
		body,
	]);

	return h('div', { class: 'stack' }, [
		toolbar,
		tagBar,
		bulkBar,
		h('div', { class: 'card table-wrap' }, [table]),
	]);
}

function monitorRow(monitor, ctx) {
	const status = !monitor.enabled ? 'paused' : monitor.status;
	const last = monitor.lastCheck;

	const row = h(
		'tr',
		{
			tabindex: '0',
			role: 'button',
			'aria-label': `Open ${monitor.name}`,
			onclick: (event) => {
				if (event.target.closest('button, a, input')) return;
				ctx.openMonitor(monitor);
			},
			onkeydown: (event) => {
				if (event.target.closest('button, a, input')) return;
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					ctx.openMonitor(monitor);
				}
			},
		},
		[
			!ctx.readOnly
				? h('td', { class: 'hide-sm' }, [
						h('input', {
							type: 'checkbox',
							checked: selectedIds.has(monitor.id),
							'aria-label': `Select ${monitor.name}`,
							onchange: (event) => {
								if (event.target.checked) selectedIds.add(monitor.id);
								else selectedIds.delete(monitor.id);
								ctx.render();
							},
						}),
					])
				: null,
			h('td', {}, [statusPill(status)]),
			h('td', {}, [
				h('div', { class: 'name-cell' }, [
					h('div', { class: 'name-title-row' }, [
						h('b', { text: monitor.name }),
						monitor.type === 'push'
							? h('span', { class: 'chip chip-sm text-xs', text: 'push' })
							: null,
						monitor.ssl && monitor.ssl.daysLeft <= 14
							? h('span', { class: 'chip chip-sm text-xs alert', text: `SSL ${monitor.ssl.daysLeft}d` })
							: null,
						monitor.maintenanceUntil && Date.now() < Date.parse(monitor.maintenanceUntil)
							? h('span', { class: 'chip chip-sm text-xs', text: 'maintenance' })
							: null,
					]),
					h('a', {
						href: monitor.url,
						text: monitor.url,
						target: '_blank',
						rel: 'noreferrer',
						onclick: (event) => event.stopPropagation(),
					}),
				]),
			]),
			h('td', { class: 'col-spark hide-sm' }, [spark(monitor.history)]),
			h('td', { class: 'num hide-sm', text: last ? fmt.ms(last.ms) : '—' }),
			h('td', { class: 'num hide-sm', text: fmt.percent(monitor.uptime24h) }),
			h('td', { class: 'hide-sm', text: last ? fmt.relative(last.at) : 'never' }),
			h('td', { class: 'col-actions' }, [
				ctx.readOnly
					? h('div', { class: 'row-actions' }, [
							actionBtn('chevron', 'Open details', (event) => {
								event.stopPropagation();
								ctx.openMonitor(monitor);
							}),
						])
					: h('div', { class: 'row-actions' }, [
							actionBtn('zap', 'Check now', async (event) => {
								event.stopPropagation();
								await ctx.check(monitor, event.currentTarget);
							}),
							actionBtn(monitor.enabled ? 'pause' : 'play', monitor.enabled ? 'Pause' : 'Resume', async (event) => {
								event.stopPropagation();
								await ctx.toggle(monitor);
							}),
							actionBtn('pencil', 'Edit', (event) => {
								event.stopPropagation();
								ctx.editMonitor(monitor);
							}),
							actionBtn('trash', 'Delete', async (event) => {
								event.stopPropagation();
								await ctx.remove(monitor);
							}, true),
						]),
			]),
		],
	);

	return row;
}

function spark(history) {
	const node = h('span', {});
	node.innerHTML = sparkline(history, { bars: 32 });
	return node;
}

function actionBtn(glyph, label, handler, danger = false) {
	const button = h('button', {
		class: `icon-btn bare${danger ? ' danger' : ''}`,
		'aria-label': label,
		title: label,
		onclick: handler,
	});
	button.innerHTML = icon(glyph);
	return button;
}

/* ---------------- drawer ---------------- */

export function openMonitorDrawer(monitor, ctx) {
	const headActions = h('div', { class: 'foot-row' });
	let drawer = null;

	const rebuild = (updated) => drawer?.setBody(buildMonitorBody(updated, ctx));

	if (!ctx.readOnly) {
		const checkBtn = h('button', { class: 'btn btn-sm', 'aria-label': 'Check now' });
		checkBtn.innerHTML = `${icon('zap')}<span>Check now</span>`;
		checkBtn.addEventListener('click', async () => {
			checkBtn.disabled = true;
			try {
				const updated = await ctx.check(monitor);
				if (updated) rebuild(updated);
			} finally {
				checkBtn.disabled = false;
			}
		});

		const toggleBtn = h('button', {
			class: 'btn btn-sm',
			text: monitor.enabled ? 'Pause' : 'Resume',
		});
		toggleBtn.addEventListener('click', async () => {
			const updated = await ctx.toggle(monitor);
			if (updated) {
				toggleBtn.textContent = updated.enabled ? 'Pause' : 'Resume';
				rebuild(updated);
			}
		});

		const editBtn = h('button', { class: 'btn btn-sm', text: 'Edit' });
		editBtn.addEventListener('click', () => ctx.editMonitor(monitor));

		const deleteBtn = h('button', { class: 'btn btn-sm btn-danger', text: 'Delete' });
		deleteBtn.addEventListener('click', async () => {
			const removed = await ctx.remove(monitor);
			if (removed) drawer?.close();
		});

		headActions.append(checkBtn, toggleBtn, editBtn, deleteBtn);
	}

	drawer = openDrawer({
		title: monitor.name,
		subtitle: `${monitor.url} · every ${monitor.intervalSec}s`,
		body: buildMonitorBody(monitor, ctx),
		actions: headActions,
		onClose: () => ctx.clearSelected(),
	});

	ctx.onMonitorUpdated = (updated) => {
		if (updated.id === monitor.id) rebuild(updated);
	};

	return drawer;
}
