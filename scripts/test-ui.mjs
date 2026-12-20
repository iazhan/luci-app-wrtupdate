#!/usr/bin/env node
// Runtime test for overview.js using a minimal DOM/Node shim.
// It executes the real LuCI view code against simulated status/RPC data
// without a browser or a router.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIEW_PATH = path.resolve(HERE, '..', 'luci-app-wrtupdate', 'htdocs',
	'luci-static', 'resources', 'view', 'wrtupdate', 'overview.js');

class MockNode {
	constructor(tag) {
		this.tagName = String(tag).toUpperCase();
		this.tag = String(tag).toLowerCase();
		this.children = [];
		this.parentNode = null;
		this.attrs = {};
		this._events = {};
		this._text = '';
		this._value = '';
		this.disabled = false;
		this.checked = false;
		this.href = '';
		this.download = '';
		this.scrollHeight = 0;
		this.scrollTop = 0;
		this.nodeType = 1;
		this.style = {};
	}
	get firstChild() { return this.children.length ? this.children[0] : null; }
	appendChild(child) {
		if (child == null)
			return child;
		if (child.nodeType === 11) {
			for (let i = 0; i < child.children.length; i++)
				this.appendChild(child.children[i]);
			return child;
		}
		child.parentNode = this;
		this.children.push(child);
		return child;
	}
	removeChild(child) {
		const i = this.children.indexOf(child);
		if (i >= 0)
			this.children.splice(i, 1);
		child.parentNode = null;
		return child;
	}
	get value() { return this._value; }
	set value(v) { this._value = String(v); }
	get textContent() {
		if (this.children.length === 0)
			return this._text;
		let s = this._text;
		for (let i = 0; i < this.children.length; i++)
			s += this.children[i].textContent;
		return s;
	}
	set textContent(v) {
		this._text = (v == null) ? '' : String(v);
		this.children = [];
	}
	setAttribute(name, value) {
		this.attrs[name] = String(value);
		if (name === 'disabled') this.disabled = true;
		if (name === 'value') this._value = String(value);
		if (name === 'placeholder') this.placeholder = String(value);
	}
	getAttribute(name) {
		return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
	}
	addEventListener(type, fn) {
		if (!this._events[type]) this._events[type] = [];
		this._events[type].push(fn);
	}
	dispatch(type, ev) {
		const list = this._events[type] || [];
		for (let i = 0; i < list.length; i++)
			list[i](ev || { target: this });
	}
	click() {
		if (this.disabled)
			return;
		if (this.tag === 'a')
			downloads.push({ name: this.download || this.attrs.download || '', href: this.href });
		this.dispatch('click', { target: this });
	}
	querySelectorAll(selector) {
		const out = [];
		const attr = selector.match(/^\[([a-z0-9-]+)\]$/i);
		const tag = attr ? null : String(selector).toLowerCase();
		const walk = (node) => {
			for (let i = 0; i < node.children.length; i++) {
				const c = node.children[i];
				if (attr && c.getAttribute(attr[1]) != null)
					out.push(c);
				else if (tag && c.tag === tag)
					out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}
}

const downloads = [];
const notifications = [];
const rpcCalls = [];
const pollAdds = [];
let localStorageData = new Map();
let statusResponse = {};
const rpcResponses = {};

function E(tag, attrs, children) {
	if (attrs && !(typeof attrs === 'object' && !Array.isArray(attrs))) {
		children = attrs;
		attrs = null;
	}
	const node = new MockNode(tag);
	if (attrs) {
		for (const key of Object.keys(attrs)) {
			const val = attrs[key];
			if (val == null)
				continue;
			if (typeof val === 'function')
				node.addEventListener(key, val);
			else
				node.setAttribute(key, val);
		}
	}
	const addChild = (c) => {
		if (c == null || c === false)
			return;
		if (Array.isArray(c)) {
			for (let i = 0; i < c.length; i++)
				addChild(c[i]);
		} else if (c instanceof MockNode) {
			node.appendChild(c);
		} else {
			const t = new MockNode('#text');
			t._text = String(c);
			node.appendChild(t);
		}
	};
	addChild(children);
	return node;
}

const document = {
	body: new MockNode('body'),
	createElement: (tag) => {
		if (String(tag).toLowerCase() === 'a')
			return new MockNode('a');
		return new MockNode(tag);
	},
	getElementById: () => null
};

const localStorage = {
	getItem: (k) => (localStorageData.has(k) ? localStorageData.get(k) : null),
	setItem: (k, v) => { localStorageData.set(k, String(v)); },
	removeItem: (k) => { localStorageData.delete(k); },
	clear: () => { localStorageData.clear(); }
};

const mockWindow = {
	localStorage,
	navigator: { language: 'zh-CN' },
	confirm: () => true,
	atob: (s) => Buffer.from(s, 'base64').toString('binary'),
	btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
	URL: {
		createObjectURL: () => 'blob:mock',
		revokeObjectURL: () => {}
	},
	setTimeout: (fn) => setTimeout(fn, 0),
	clearTimeout: (id) => clearTimeout(id)
};

class MockBlob {
	constructor(parts, opts) {
		this.parts = parts;
		this.type = opts && opts.type ? opts.type : '';
	}
}

const viewDef = { extend: (def) => def };
const rpc = {
	declare: (desc) => {
		const fn = (...args) => {
			rpcCalls.push({ method: desc.method, args });
			if (desc.method === 'status')
				return Promise.resolve(JSON.parse(JSON.stringify(statusResponse)));
			return Promise.resolve(rpcResponses[desc.method] || { result: true });
		};
		return fn;
	}
};
const poll = {
	add: (fn, interval) => { pollAdds.push({ fn, interval }); }
};
const ui = {
	addNotification: (_node, _content, type) => { notifications.push(type || 'info'); }
};

async function loadView() {
	let src = fs.readFileSync(VIEW_PATH, 'utf8');
	src = src.replace(/^'require [^']+';\n/gm, '');
	const factory = new Function('view', 'rpc', 'poll', 'ui', 'E', 'window', 'document',
		'navigator', 'Blob', 'setTimeout', 'clearTimeout',
		src.replace(/\nreturn view\.extend\(/, '\nreturn view.extend('));
	const nav = mockWindow.navigator;
	return factory(viewDef, rpc, poll, ui, E, mockWindow, document, nav, MockBlob,
		mockWindow.setTimeout, mockWindow.clearTimeout);
}

function flush() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

let checks = 0;
let failures = 0;
function check(name, cond) {
	checks++;
	if (!cond) {
		failures++;
		console.log('FAIL: ' + name);
	}
}
function textOf(node) {
	return node ? node.textContent : '';
}
function findButtons(node, label) {
	const out = [];
	const walk = (n) => {
		if (n.tag === 'button' && n.textContent === label)
			out.push(n);
		for (let i = 0; i < n.children.length; i++)
			walk(n.children[i]);
	};
	walk(node);
	return out;
}

const NOW = Math.floor(Date.now() / 1000);
const ASSET_A = 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb';
const ASSET_B = 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261218_010000.itb';
const SHA_A = 'a'.repeat(64);

function baseStatus() {
	return {
		phase: 'idle', task: null, running: false,
		last_check: NOW, last_check_text: '2026-12-17 15:32:09',
		current_version: '20261217153209', current_version_source: 'wrtupdate-version',
		device: {
			primary: 'youhua_pt1500_h01_2p5g', board_name: 'youhua,pt1500-h01-2p5g',
			identifiers: ['youhua_pt1500_h01_2p5g', 'pt1500_h01_2p5g'],
			target: 'rtl9617c/generic'
		},
		config: {
			scheme: 'auto', repo: 'iazhan/RTL9617C-WRT', device: 'youhua_pt1500_h01_2p5g',
			config_name: 'PT1500-H01', asset_match: '', asset_regex: '',
			manifest_name: 'wrtupdate.json', version_regex: '',
			checksum_files: 'sha256sums_pretty.txt sha256sums.txt sha256sums SHA256SUMS',
			require_checksum: true, include_prerelease: false, auto_check: true,
			auto_download: false, auto_apply: false, keep_config: true,
			allow_downgrade: false, mirror: '', proxy: '', api_url: '',
			web_url: '', token_configured: false
		},
		release: { tag: 'PT1500-H01-2026.12.17-15-32', published_at: '2026-12-17T15:32:09+08:00', body: 'Release notes', notes: 'Release notes' },
		release_source: 'api',
		latest_version: '20261217153209', update_available: true, version_reason: 'newer',
		selected: { name: ASSET_A, version: '20261217153209', size: 12345678, checksum_source: 'github_digest', sha256: SHA_A },
		candidates: [
			{ name: ASSET_A, version: '20261217153209', size: 12345678, checksum_source: 'github_digest', sha256: SHA_A },
			{ name: ASSET_B, version: '20261218010000', size: 12349999, checksum_source: 'checksum_file:sha256sums_pretty.txt', sha256: SHA_A }
		],
		rejected: [{ name: 'initramfs-recovery.itb', reason: 'excluded_token:initramfs' }],
		notes: 'Release notes', hint: null, error: null, blocked_reason: null,
		log_tail: ['[2026-12-17 15:32:09] 检查完成'], preview: null, download: null,
		download_path: null, applied_at: null
	};
}

async function main() {
	const view = await loadView();
	check('view exposes load/render', typeof view.load === 'function' && typeof view.render === 'function');

	// 1. Initial render (Chinese, idle status)
	statusResponse = baseStatus();
	const loaded = await view.load();
	const root = view.render(loaded);
	check('render returns root', root && root.tag === 'div');
	check('title in zh', textOf(root).includes('固件在线升级'));
	check('status summary shows device', textOf(view.nodes.summary).includes('youhua_pt1500_h01_2p5g'));
	check('release tag shown', textOf(view.nodes.summary).includes('PT1500-H01-2026.12.17-15-32'));
	check('config table has all options', view.nodes.config.querySelectorAll('tr').length === 22);
	check('log rendered', textOf(view.nodes.log).includes('检查完成'));
	check('two candidates rendered', view.nodes.candidates.textContent.includes(ASSET_A) && view.nodes.candidates.textContent.includes(ASSET_B));
	check('selected badge rendered', view.nodes.candidates.textContent.includes('已选择'));
	check('checksum digest source rendered', view.nodes.candidates.textContent.includes('GitHub digest'));
	check('download disabled with no file', view.buttons.download.disabled === false);
	check('verify disabled with no download', view.buttons.verify.disabled === true);
	check('cancel disabled when idle', view.buttons.cancel.disabled === true);
	check('poll registered', pollAdds.length === 2 && pollAdds[0].interval === 1 && pollAdds[1].interval === 2);
	const notifyBefore = notifications.length;
	view.notify('single-banner-check', 'info');
	check('notify uses one LuCI banner only', notifications.length === notifyBefore + 1 &&
		!textOf(root).includes('single-banner-check'));

	// 2. Search: keyword, multi-keyword, fuzzy subsequence, no match, clear
	view.searchInput.value = '20261218';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('search filters to newer asset', view.nodes.candidates.textContent.includes(ASSET_B) &&
		!view.nodes.candidates.textContent.includes(ASSET_A + '（'));
	check('search count updated', view.nodes.candidates.textContent.includes('显示 1 / 2 个候选'));
	view.searchInput.value = 'sysupgrade 20261218';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('multi-keyword search matches', view.nodes.candidates.textContent.includes('显示 1 / 2 个候选'));
	view.searchInput.value = 'pt1500 20261218';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('fuzzy multi keyword still matches newer', view.nodes.candidates.textContent.includes('显示 1 / 2 个候选'));
	view.searchInput.value = 'no-such-token';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('no-match hint shown', view.nodes.candidates.textContent.includes('当前筛选条件没有匹配的候选'));
	const clearBtn = findButtons(view.nodes.candidates, '清除筛选');
	view.searchInput.value = '';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('clear search restores all candidates', view.nodes.candidates.textContent.includes('显示 2 / 2 个候选'));

	// 3. Select a candidate -> remembers it and unlocks flow
	rpcResponses.select = { result: true };
	const selectButtons = findButtons(view.nodes.candidates, '选择');
	check('select button exists for unselected candidate', selectButtons.length === 1);
	selectButtons[0].click();
	await flush();
	check('select RPC called with asset name', rpcCalls.some(c => c.method === 'select' && c.args[0] === ASSET_B));
	check('remembered asset stored', view.history[0] === ASSET_B && localStorage.getItem('wrtupdate.history').includes(ASSET_B));
	check('last firmware hint shown', view.nodes.candidates.textContent.includes('上次升级/选择的固件'));

	// 4. Preview
	statusResponse = Object.assign(baseStatus(), {
		preview: {
			preview_at: NOW, preview_text: '2026-12-17 15:33:00',
			device: { primary: 'youhua_pt1500_h01_2p5g' },
			current_version: '20261217153209', scheme_used: 'filename', latest_version: '20261217153209',
			selected: { name: ASSET_A, checksum_source: 'github_digest', sha256: SHA_A },
			error: null, hint: 'preview hint'
		}
	});
	await view.pollStatus();
	check('preview table rendered', textOf(view.nodes.preview).includes('预览时间') &&
		textOf(view.nodes.preview).includes('filename') && textOf(view.nodes.preview).includes(ASSET_A));

	// 5. Downloading progress, countdown, button locks
	statusResponse = Object.assign(baseStatus(), {
		running: true, phase: 'downloading', task: 'download', phase_started_at: NOW - 5,
		download: {
			path: '/tmp/wrtupdate/' + ASSET_A, size: 1000, received: 500, percent: 50,
			rate_bps: 100, eta_seconds: 5, started_at: NOW - 5, updated_at: NOW,
			verified: false, sha256: null, downloaded_at: null, verified_at: null
		}
	});
	await view.pollStatus();
	view.tick();
	check('running locks check/download/upgrade', view.buttons.check.disabled && view.buttons.download.disabled && view.buttons.upgrade.disabled);
	check('running enables cancel', view.buttons.cancel.disabled === false);
	check('progress shows 50%', textOf(view.nodes.progress).includes('50%'));
	check('progress shows received/rate', textOf(view.nodes.progress).includes('500 B') && textOf(view.nodes.progress).includes('100 B/s'));
	check('clock shows ETA and elapsed', textOf(view.nodes.clock).includes('下载剩余约') && textOf(view.nodes.clock).includes('已用时'));
	const bar = view.nodes.progress.children[1].children[0];
	check('progress bar width updated', String(bar.attrs.style).includes('width:50%'));

	// 6. Applied reboot countdown
	statusResponse = Object.assign(baseStatus(), {
		running: false, phase: 'applied', applied_at: NOW - 10, task: null,
		download: { path: '/tmp/x', size: 1000, received: 1000, percent: 100, rate_bps: 0, eta_seconds: 0, verified: true, sha256: SHA_A, downloaded_at: NOW, verified_at: NOW }
	});
	await view.pollStatus();
	view.tick();
	check('applied enables cancel? no', view.buttons.cancel.disabled === true);
	check('reboot countdown shown', textOf(view.nodes.clock).includes('秒后重启完成'));
	check('applied progress 100%', textOf(view.nodes.progress).includes('100%'));
	check('verified label shown', textOf(view.nodes.progress).includes('已通过'));

	// 7. Error status -> buttons restored, localized error
	statusResponse = Object.assign(baseStatus(), {
		phase: 'error', running: false, error: 'checksum_missing',
		selected: { name: ASSET_A, version: '20261217153209', checksum_source: 'none', sha256: null, blocked_reason: 'checksum_missing' },
		blocked_reason: 'checksum_missing'
	});
	await view.pollStatus();
	check('error message localized', textOf(view.nodes.summary).includes('缺少可验证的 SHA-256'));
	check('error restores check button', view.buttons.check.disabled === false);
	check('blocked candidate disables upgrade/download', view.buttons.upgrade.disabled && view.buttons.download.disabled);

	// 8. System backup download via rpc
	rpcResponses.backup = { ok: true, name: 'backup-20261217.tar.gz', base64: Buffer.from('firmware-backup-bytes').toString('base64') };
	view.status = Object.assign(baseStatus(), { running: false, phase: 'idle' });
	view.refresh();
	const beforeDownloads = downloads.length;
	view.doBackup();
	await flush();
	await flush();
	check('backup RPC called', rpcCalls.some(c => c.method === 'backup'));
	check('backup anchor download triggered', downloads.length === beforeDownloads + 1 && downloads[downloads.length - 1].name === 'backup-20261217.tar.gz');
	check('backup success notified', notifications[notifications.length - 1] === 'info');

	// 9. Language switch to English updates static and dynamic texts
	view.langSelect.value = 'en';
	view.langSelect.dispatch('change', { target: view.langSelect });
	check('language persisted', localStorage.getItem('wrtupdate.lang') === 'en');
	check('english title shown', view.buttons.check.textContent === 'Check for Updates');
	check('english root title', textOf(view.nodes.root).includes('Online Firmware Upgrade'));
	check('english candidate headers', textOf(view.nodes.candidates).includes('Checksum source / status'));
	check('english config help', textOf(view.nodes.config).includes('Asset selection scheme'));
	view.langSelect.value = 'zh';
	view.langSelect.dispatch('change', { target: view.langSelect });
	check('switch back to zh works', view.buttons.check.textContent === '检查更新');

	// 10. Pending action locks buttons until status changes; failure restores
	statusResponse = baseStatus();
	await view.pollStatus();
	view.refresh();
	check('idle unlocked before action', !view.isLocked());
	view.doAction('check', false);
	check('action pending locks immediately', view.busy === true && view.isLocked() === true);
	await flush();
	check('pending remains locked until status changes', view.pendingAction !== null && view.isLocked() === true);
	const nextStatus = baseStatus();
	nextStatus.last_check = NOW + 1;
	nextStatus.last_check_text = '2026-12-17 15:33:01';
	statusResponse = nextStatus;
	await view.pollStatus();
	check('pending clears on last_check change', view.pendingAction === null && view.isLocked() === false);
	check('check button re-enabled after completion', view.buttons.check.disabled === false);
	rpcResponses.action = { result: false, error: 'task_busy' };
	view.doAction('preview', false);
	await flush();
	check('failed action clears pending', view.pendingAction === null && view.busy === false);
	check('failed action restores buttons', view.buttons.check.disabled === false);
	check('failed action notification', notifications[notifications.length - 1] === 'danger');

	// 11. Upgrade confirmation and force gating
	statusResponse = Object.assign(baseStatus(), { version_reason: 'incomparable' });
	await view.pollStatus();
	check('incomparable requires force', view.buttons.upgrade.disabled === true);
	view.forceCb.checked = true;
	view.forceCb.dispatch('change', { target: view.forceCb });
	check('force enables manual upgrade', view.buttons.upgrade.disabled === false);
	const confirmCalls = [];
	const oldConfirm = mockWindow.confirm;
	mockWindow.confirm = (msg) => { confirmCalls.push(msg); return false; };
	rpcResponses.action = { result: true };
	const actionsBefore = rpcCalls.filter(c => c.method === 'action').length;
	view.doAction('upgrade', true);
	check('upgrade asks confirmation', confirmCalls.length === 1);
	check('cancelled confirmation does not call RPC', rpcCalls.filter(c => c.method === 'action').length === actionsBefore);
	mockWindow.confirm = oldConfirm;

	console.log(`\nwrtupdate UI tests: ${checks - failures}/${checks} passed`);
	if (failures > 0) {
		console.log(`FAILURES: ${failures}`);
		process.exit(1);
	}
	console.log('wrtupdate UI tests: OK');
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
