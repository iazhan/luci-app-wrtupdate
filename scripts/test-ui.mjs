#!/usr/bin/env node
// Runtime test for overview.js using a minimal DOM/RPC/UCI shim.
// It executes the real LuCI view code against simulated status and config data
// without a browser or a router.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
let statusResponse = {};
const rpcResponses = {};
const mutations = { save: 0, apply: 0 };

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
	createElement: (tag) => new MockNode(tag),
	getElementById: () => null
};

const localStorageData = new Map();
const localStorage = {
	getItem: (k) => (localStorageData.has(k) ? localStorageData.get(k) : null),
	setItem: (k, v) => { localStorageData.set(k, String(v)); },
	removeItem: (k) => { localStorageData.delete(k); },
	clear: () => { localStorageData.clear(); }
};

const mockWindow = {
	localStorage,
	location: { host: 'router.lan' },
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

const uciData = {
	wrtupdate: {
		main: {
			scheme: 'auto',
			repo: 'iazhan/RTL9617C-WRT',
			device: 'youhua_pt1500_h01_2p5g',
			config_name: 'PT1500-H01',
			manual_edit: '1'
		}
	}
};
const uci = {
	load: () => Promise.resolve(),
	unload: () => {},
	get: (conf, sid, opt) => {
		const section = uciData[conf] && uciData[conf][sid];
		if (section == null)
			return null;
		if (opt == null)
			return section;
		return Object.prototype.hasOwnProperty.call(section, opt) ? section[opt] : null;
	},
	set: (conf, sid, opt, val) => {
		if (!uciData[conf]) uciData[conf] = {};
		if (!uciData[conf][sid]) uciData[conf][sid] = {};
		uciData[conf][sid][opt] = String(val);
	},
	add: (conf, type, name) => {
		if (!uciData[conf]) uciData[conf] = {};
		if (!uciData[conf][name]) uciData[conf][name] = { '.type': type };
		return name;
	},
	save: () => { mutations.save++; return Promise.resolve(['wrtupdate']); },
	apply: () => { mutations.apply++; return Promise.resolve(0); }
};

const viewDef = { extend: (def) => def };
const rpc = {
	declare: (desc) => (...args) => {
		rpcCalls.push({ method: desc.method, args });
		if (desc.method === 'status')
			return Promise.resolve(JSON.parse(JSON.stringify(statusResponse)));
		return Promise.resolve(rpcResponses[desc.method] || { result: true });
	}
};
const poll = { add: (fn, interval) => { pollAdds.push({ fn, interval }); } };
const modals = [];
let hideModalCalls = 0;
let awaitReconnectCalls = 0;
const ui = {
	changes: {
		setIndicator: () => {}
	},
	addNotification: (_node, _content, type) => { notifications.push(type || 'info'); },
	showModal: (title, children) => {
		const wrap = new MockNode('div');
		for (const c of (Array.isArray(children) ? children : [children]))
			addUiChild(wrap, c);
		modals.push({ title, wrap });
		return wrap;
	},
	hideModal: () => { hideModalCalls++; },
	awaitReconnect: () => { awaitReconnectCalls++; }
};
function addUiChild(parent, c) {
	if (c == null || c === false)
		return;
	if (Array.isArray(c)) {
		for (const x of c)
			addUiChild(parent, x);
	} else if (c instanceof MockNode) {
		parent.appendChild(c);
	} else {
		const t = new MockNode('#text');
		t._text = String(c);
		parent.appendChild(t);
	}
}

async function loadView() {
	let src = fs.readFileSync(VIEW_PATH, 'utf8');
	src = src.replace(/^'require [^']+';\n/gm, '');
	const factory = new Function('view', 'rpc', 'poll', 'ui', 'E', 'window', 'document',
		'Blob', 'setTimeout', 'clearTimeout', 'uci', '_', src);
	return factory(viewDef, rpc, poll, ui, E, mockWindow, document, MockBlob,
		mockWindow.setTimeout, mockWindow.clearTimeout, uci, (s) => s);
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
			allow_downgrade: false, mirror_mode: 'direct', mirror_preset: '', mirror: '',
			log_max_bytes: 131072, release_wan_before_upgrade: true, wan_interface: 'wan',
			mirror_presets: [
				{ id: 'ghproxy', label: 'gh-proxy.com', template: 'https://gh-proxy.com/{url}' },
				{ id: 'ghfast', label: 'ghfast.top', template: 'https://ghfast.top/{url}' }
			],
			proxy: '', api_url: '', web_url: '', token_configured: false
		},
		release: { tag: 'PT1500-H01-2026.12.17-15-32', published_at: '2026-12-17T15:32:09+08:00', body: 'Release notes', notes: 'Release notes' },
		release_source: 'api',
		latest_version: '20261217153209', update_available: true, version_reason: 'newer',
		selected: { name: ASSET_A, version: '20261217153209', size: 12345678, checksum_source: 'github_digest', sha256: SHA_A, device_match: true },
		remembered: null,
		candidates: [
			{ name: ASSET_A, version: '20261217153209', size: 12345678, checksum_source: 'github_digest', sha256: SHA_A, device_match: true },
			{ name: ASSET_B, version: '20261218010000', size: 12349999, checksum_source: 'checksum_file:sha256sums_pretty.txt', sha256: SHA_A, device_match: false }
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

	statusResponse = baseStatus();
	const loaded = await view.load();
	const root = view.render(loaded);
	check('render returns root', root && root.tag === 'div');
	check('new page title rendered', textOf(root).includes('Firmware Online Upgrade'));
	check('no in-page language switcher', !root.querySelectorAll('select').slice(0, 1).some(() => false) &&
		!Object.prototype.hasOwnProperty.call(view, 'langSelect'));
	check('status banner shows update', textOf(view.nodes.statusBanner).includes('New version available: 20261217153209'));
	check('main status info shows device and versions', textOf(view.nodes.statusInfo).includes('youhua_pt1500_h01_2p5g') &&
		textOf(view.nodes.statusInfo).includes('Current Version') &&
		!textOf(view.nodes.statusInfo).includes(ASSET_A));
	check('diagnostic details contain asset', textOf(view.nodes.statusDetails).includes(ASSET_A));
	check('candidates collapsed by default', view.nodes.candidatesCard != null &&
		view.nodes.candidatesCard.open !== true);
	check('progress hidden while idle', view.nodes.progressBox.style.display === 'none');
	check('release notes rendered', textOf(view.nodes.statusNotes).includes('Release notes'));
	check('config form populated from uci', view.inputs.repo.value === 'iazhan/RTL9617C-WRT' &&
		view.inputs.device.value === 'youhua_pt1500_h01_2p5g' &&
		view.inputs.config_name.value === 'PT1500-H01' &&
		view.inputs.scheme.value === 'auto' &&
		view.inputs.keep_config.checked === true &&
		view.inputs.auto_apply.checked === false);
	check('advanced fields present', view.inputs.mirror != null && view.inputs.token_file != null);
	check('log max bytes field populated', view.inputs.log_max_bytes != null &&
		String(view.inputs.log_max_bytes.value) === '131072');
	check('wan release settings populated', view.inputs.wan_interface != null &&
		String(view.inputs.wan_interface.value) === 'wan' &&
		view.inputs.release_wan_before_upgrade != null &&
		view.inputs.release_wan_before_upgrade.checked === true);
	check('mirror settings fields present', view.inputs.mirror_mode != null &&
		view.inputs.mirror_preset != null && view.inputs.mirror_mode.value === 'direct');
	check('mirror fields hidden for direct mode', view.fieldWraps.mirror_preset.style.display === 'none' &&
		view.fieldWraps.mirror.style.display === 'none');
	check('mirror preset options loaded from status', view.inputs.mirror_preset.children.length === 3 &&
		view.inputs.mirror_preset.children[0].getAttribute('value') === '' &&
		view.inputs.mirror_preset.children[1].getAttribute('value') === 'ghproxy');
	view.inputs.mirror_mode.value = 'preset';
	view.inputs.mirror_mode.dispatch('change', { target: view.inputs.mirror_mode });
	check('preset mode shows preset select only', view.fieldWraps.mirror_preset.style.display === '' &&
		view.fieldWraps.mirror.style.display === 'none');
	check('preset mode auto-selects first preset when empty', view.inputs.mirror_preset.value === 'ghproxy');
	view.inputs.mirror_mode.value = 'auto';
	view.inputs.mirror_mode.dispatch('change', { target: view.inputs.mirror_mode });
	check('auto mode shows custom fallback input', view.fieldWraps.mirror_preset.style.display === 'none' &&
		view.fieldWraps.mirror.style.display === '');
	view.inputs.mirror_mode.value = 'direct';
	view.inputs.mirror_mode.dispatch('change', { target: view.inputs.mirror_mode });
	check('candidate table shows only detected device by default', textOf(view.nodes.candidates).includes(ASSET_A) &&
		!textOf(view.nodes.candidates).includes(ASSET_B) &&
		view.nodes.candCount.textContent === '1 / 2');
	check('only-device checkbox checked and enabled', view.onlyDeviceCb != null &&
		view.onlyDeviceCb.checked === true && view.onlyDeviceCb.disabled === false);
	view.onlyDeviceCb.checked = false;
	view.onlyDeviceCb.dispatch('change', { target: view.onlyDeviceCb });
	check('unchecking device filter shows all devices', textOf(view.nodes.candidates).includes(ASSET_A) &&
		textOf(view.nodes.candidates).includes(ASSET_B) &&
		view.nodes.candCount.textContent === '2 / 2');
	check('other device tag shown', textOf(view.nodes.candidates).includes('Other device'));
	check('log rendered', textOf(view.nodes.log).includes('检查完成'));
	check('verify disabled with no download', view.buttons.verify.disabled === true);
	check('cancel disabled when idle', view.buttons.cancel.disabled === true);
	check('poll registered', pollAdds.length === 2 && pollAdds[0].interval === 1 && pollAdds[1].interval === 2);
	check('tabs rendered with status active', view.tabButtons.status != null &&
		view.tabButtons.settings != null && view.tabButtons.logs != null &&
		view.tabPanels.status.style.display === 'block' &&
		view.tabPanels.settings.style.display === 'none' &&
		view.tabPanels.logs.style.display === 'none');
	view.switchTab('settings');
	check('settings tab activates', view.tabPanels.settings.style.display === 'block' &&
		view.tabPanels.status.style.display === 'none' &&
		view.tabButtons.settings.getAttribute('class').includes('active'));
	view.switchTab('logs');
	check('logs tab activates', view.tabPanels.logs.style.display === 'block' &&
		view.tabPanels.settings.style.display === 'none');
	view.switchTab('status');
	check('status tab restores', view.tabPanels.status.style.display === 'block' &&
		view.tabPanels.logs.style.display === 'none');

	// Save configuration through UCI
	const notifyBefore = notifications.length;
	view.inputs.repo.value = 'owner/newrepo';
	view.inputs.auto_apply.checked = true;
	view.inputs.mirror.value = 'https://mirror.example/';
	view.saveConfig();
	await flush();
	await flush();
	check('uci set called for edited fields', uciData.wrtupdate.main.repo === 'owner/newrepo' &&
		uciData.wrtupdate.main.auto_apply === '1' &&
		uciData.wrtupdate.main.mirror === 'https://mirror.example/' &&
		uciData.wrtupdate.main.mirror_mode === 'direct' &&
		uciData.wrtupdate.main.log_max_bytes === '131072' &&
		uciData.wrtupdate.main.release_wan_before_upgrade === '1' &&
		uciData.wrtupdate.main.wan_interface === 'wan');
	check('uci save and apply called', mutations.save === 1 && mutations.apply === 1);
	check('save notification shown once', notifications.length === notifyBefore + 1 &&
		notifications[notifications.length - 1] === 'info');
	check('save button restored', view.buttons.saveConfig.disabled === false);
	view.saveConfig();
	await flush();
	check('unchanged save skips uci apply', mutations.save === 1 && mutations.apply === 1 &&
		notifications[notifications.length - 1] === 'info');

	// Notify uses one LuCI banner only
	const notifyBefore2 = notifications.length;
	view.notify('single-banner-check', 'info');
	check('notify uses one LuCI banner only', notifications.length === notifyBefore2 + 1 &&
		!textOf(view.nodes.root).includes('single-banner-check'));

	// Search: keyword, multi-keyword, fuzzy, no match
	view.searchInput.value = '20261218';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('search filters to newer asset', view.nodes.candCount.textContent === '1 / 2');
	view.searchInput.value = 'sysupgrade 20261218';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('multi-keyword search matches', view.nodes.candCount.textContent === '1 / 2');
	view.searchInput.value = 'pt1500 20261218';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('fuzzy multi keyword matches newer', view.nodes.candCount.textContent === '1 / 2');
	view.searchInput.value = 'no-such-token';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('no-match hint shown', textOf(view.nodes.candidates).includes('No candidate matches the current filter.'));
	view.searchInput.value = '';
	view.searchInput.dispatch('input', { target: view.searchInput });
	check('clear search restores all candidates', view.nodes.candCount.textContent === '2 / 2');

	// Select candidate remembers it
	rpcResponses.select = { result: true };
	const selectButtons = findButtons(view.nodes.candidates, 'Select');
	check('select button exists for unselected candidate', selectButtons.length === 1);
	selectButtons[0].click();
	await flush();
	check('select RPC called with asset name', rpcCalls.some(c => c.method === 'select' && c.args[0] === ASSET_B));
	check('remembered asset stored', view.history[0] === ASSET_B &&
		localStorage.getItem('wrtupdate.history').includes(ASSET_B));
	statusResponse = Object.assign(baseStatus(), {
		remembered: { asset: ASSET_B, device: 'zn_m2', config_name: 'ZN_M2-NOWiFi' },
		selected: { name: ASSET_B, version: '20261218010000', size: 12349999, checksum_source: 'github_digest', sha256: SHA_A, device_match: false },
		latest_version: '20261218010000', version_reason: 'newer', update_available: true
	});
	await view.pollStatus();
	check('remembered device/config shown', textOf(view.nodes.candidates).includes('Last firmware: ' + ASSET_B) &&
		textOf(view.nodes.candidates).includes('Remembered device: zn_m2') &&
		textOf(view.nodes.candidates).includes('Remembered config: ZN_M2-NOWiFi'));
	check('other-device selection warning shown', textOf(view.nodes.statusBanner).includes('Selected firmware does not match the detected device'));

	// Preview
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
	check('preview table rendered', textOf(view.nodes.preview).includes('Preview Time') &&
		textOf(view.nodes.preview).includes('filename') && textOf(view.nodes.preview).includes(ASSET_A));

	// Downloading progress, countdown, locks
	statusResponse = Object.assign(baseStatus(), {
		running: true, phase: 'downloading', task: 'download', phase_started_at: NOW - 5,
		download_source: 'preset:ghproxy',
		download: {
			path: '/tmp/wrtupdate/' + ASSET_A, size: 1000, received: 500, percent: 50,
			rate_bps: 100, eta_seconds: 5, started_at: NOW - 5, updated_at: NOW,
			verified: false, sha256: null, downloaded_at: null, verified_at: null,
			source: 'preset:ghproxy'
		}
	});
	await view.pollStatus();
	view.tick();
	check('running locks action buttons', view.buttons.check.disabled && view.buttons.download.disabled &&
		view.buttons.upgrade.disabled && view.buttons.saveConfig.disabled);
	check('running enables cancel', view.buttons.cancel.disabled === false);
	check('progress shows 50 percent', view.nodes.phasePct.textContent === '50%' &&
		String(view.nodes.barFill.style.width).includes('50%') &&
		view.nodes.progressBox.style.display === '');
	check('progress meta shows received and rate',
		textOf(view.nodes.progressMeta).includes('Size: 1000 B') &&
		textOf(view.nodes.progressMeta).includes('500 B / 100 B/s'));
	check('progress meta shows mirror source', textOf(view.nodes.progressMeta).includes('Source: gh-proxy.com'));
	check('clock shows ETA and elapsed', textOf(view.nodes.clock).includes('Download ETA') &&
		textOf(view.nodes.clock).includes('Elapsed'));

	// Reboot countdown
	statusResponse = Object.assign(baseStatus(), {
		running: false, phase: 'applied', applied_at: NOW - 10, task: null,
		download: { path: '/tmp/x', size: 1000, received: 1000, percent: 100, rate_bps: 0, eta_seconds: 0, verified: true, sha256: SHA_A, downloaded_at: NOW, verified_at: NOW }
	});
	await view.pollStatus();
	view.tick();
	check('reboot countdown shown', textOf(view.nodes.clock).includes('Rebooting, about'));
	check('applied progress 100 percent', view.nodes.phasePct.textContent === '100%');
	check('verified meta shown', textOf(view.nodes.progressMeta).includes('Verified: ' + SHA_A));

	// Error state restores buttons
	statusResponse = Object.assign(baseStatus(), {
		phase: 'error', running: false, error: 'checksum_missing',
		selected: { name: ASSET_A, version: '20261217153209', checksum_source: 'none', sha256: null, blocked_reason: 'checksum_missing' },
		blocked_reason: 'checksum_missing'
	});
	await view.pollStatus();
	check('error localized in banner', textOf(view.nodes.statusBanner).includes('No verifiable SHA-256 checksum found'));
	check('error restores check button', view.buttons.check.disabled === false);
	check('blocked candidate disables upgrade/download', view.buttons.upgrade.disabled && view.buttons.download.disabled);

	// Backup download
	rpcResponses.backup = { ok: true, name: 'backup-20261217.tar.gz', base64: Buffer.from('firmware-backup-bytes').toString('base64') };
	view.status = Object.assign(baseStatus(), { running: false, phase: 'idle' });
	view.refresh();
	const downloadsBefore = downloads.length;
	view.doBackup();
	await flush();
	await flush();
	check('backup RPC called', rpcCalls.some(c => c.method === 'backup'));
	check('backup anchor download triggered', downloads.length === downloadsBefore + 1 &&
		downloads[downloads.length - 1].name === 'backup-20261217.tar.gz');

	// Pending action lock and failure recovery
	statusResponse = baseStatus();
	await view.pollStatus();
	view.refresh();
	check('idle unlocked before action', !view.isLocked());
	view.doAction('check', false);
	check('action pending locks immediately', view.busy === true && view.isLocked() === true);
	const actionCall = rpcCalls.filter(c => c.method === 'action').slice(-1)[0];
	check('action force passed as ubus string', actionCall && actionCall.args[0] === 'check' && actionCall.args[1] === '0');
	await flush();
	check('pending remains locked until status changes', view.pendingAction !== null && view.isLocked() === true);
	const nextStatus = baseStatus();
	nextStatus.last_check = NOW + 1;
	nextStatus.last_check_text = '2026-12-17 15:33:01';
	statusResponse = nextStatus;
	await view.pollStatus();
	check('pending clears on last_check change', view.pendingAction === null && view.isLocked() === false);
	rpcResponses.action = { result: false, error: 'task_busy' };
	view.doAction('preview', false);
	await flush();
	check('failed action clears pending and restores buttons', view.pendingAction === null &&
		view.busy === false && view.buttons.check.disabled === false);

	// Force gating for incomparable version
	statusResponse = Object.assign(baseStatus(), { version_reason: 'incomparable' });
	await view.pollStatus();
	check('incomparable requires force', view.buttons.upgrade.disabled === true);
	view.forceCb.checked = true;
	view.forceCb.dispatch('change', { target: view.forceCb });
	check('force enables manual upgrade', view.buttons.upgrade.disabled === false);

	// Confirmation modal and flashing wait modal
	modals.length = 0;
	hideModalCalls = 0;
	awaitReconnectCalls = 0;
	rpcResponses.action = { result: true };
	const actionsBefore = rpcCalls.filter(c => c.method === 'action').length;
	view.doAction('upgrade', true);
	check('upgrade opens LuCI confirmation modal', modals.length === 1 && modals[0].title === 'Flash firmware?');
	check('confirmation modal shows firmware details', textOf(modals[0].wrap).includes(ASSET_A) &&
		textOf(modals[0].wrap).includes('SHA-256') &&
		textOf(modals[0].wrap).includes('Keep settings and retain the current configuration'));
	const cancelBtns = findButtons(modals[0].wrap, 'Cancel');
	check('confirmation modal has Cancel and Continue', cancelBtns.length === 1 &&
		findButtons(modals[0].wrap, 'Continue').length === 1);
	cancelBtns[0].click();
	check('cancelled confirmation closes modal without RPC', hideModalCalls >= 1 &&
		rpcCalls.filter(c => c.method === 'action').length === actionsBefore);

	view.doAction('upgrade', true);
	const upModal = modals[modals.length - 1];
	const modalInputs = upModal.wrap.querySelectorAll('input');
	check('upgrade modal exposes three flash options', modalInputs.length === 3 && modalInputs[0].checked === true);
	modalInputs[1].checked = true;
	modalInputs[2].checked = true;
	const continueBtn = findButtons(upModal.wrap, 'Continue')[0];
	continueBtn.click();
	await flush();
	const upAction = rpcCalls.filter(c => c.method === 'action').slice(-1)[0];
	check('upgrade RPC passes flash options', upAction && upAction.args[0] === 'upgrade' &&
		upAction.args[1] === '1' && upAction.args[2] === '1' &&
		upAction.args[3] === '1' && upAction.args[4] === '1');

	statusResponse = Object.assign(baseStatus(), { phase: 'applying', running: true, task: 'upgrade' });
	view.flashModalShown = false;
	const modalCountBefore = modals.length;
	await view.pollStatus();
	check('applying phase shows flashing wait modal', modals.length === modalCountBefore + 1 &&
		modals[modals.length - 1].title === 'Flashing firmware…' &&
		textOf(modals[modals.length - 1].wrap).includes('DO NOT POWER OFF'));
	check('applying phase waits for reconnect', awaitReconnectCalls === 1);
	statusResponse = Object.assign(baseStatus(), { phase: 'applied', running: false, task: null, applied_at: NOW });
	await view.pollStatus();
	check('flashing wait modal shown only once', modals.length === modalCountBefore + 1 &&
		awaitReconnectCalls === 1);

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
