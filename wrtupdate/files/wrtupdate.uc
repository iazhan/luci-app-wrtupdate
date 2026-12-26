#!/usr/bin/env ucode
'use strict';
/*
 * wrtupdate - generic OpenWrt online firmware upgrade backend
 * SPDX-License-Identifier: MIT
 *
 * Core logic is intentionally made of small pure functions (device
 * normalization, version extraction/comparison, asset filtering, checksum
 * parsing) so it can be exercised with `wrtupdate selftest` and offline fixtures.
 * No eMMC-specific partition or /mnt/fwstore assumptions are made here.
 */

import {
	readfile, writefile, rename, unlink, stat, mkdir, dirname,
	basename, glob, popen, readlink
} from 'fs';
import { rand, srand } from 'math';

const DEFAULT_CONFIG_PATH = '/etc/config/wrtupdate';
const DEFAULT_STATE_DIR = '/tmp/wrtupdate';
const DEFAULT_VERSION_FILE = '/etc/wrtupdate-version';
const DEFAULT_RELEASE_FILE = '/etc/openwrt_release';
const DEFAULT_BOARD_NAME_FILE = '/tmp/sysinfo/board_name';
const DEFAULT_BOARD_JSON = '/etc/board.json';
const DEFAULT_SYSUPGRADE = '/sbin/sysupgrade';
const SYSUPGRADE_CANDIDATES = [
	'/sbin/sysupgrade',
	'/usr/sbin/sysupgrade',
	'/usr/libexec/sysupgrade'
];
let LOG_MAX_BYTES = 131072;
const LOG_MAX_BYTES_DEFAULT = 131072;
const LOG_MAX_BYTES_MIN = 4096;
const LOG_MAX_BYTES_MAX = 1048576;

const DEFAULT_CHECKSUM_FILES = 'sha256sums_pretty.txt sha256sums.txt sha256sums SHA256SUMS';
const MIRROR_PRESETS = [
	{ id: 'ghproxy', label: 'gh-proxy.com', template: 'https://gh-proxy.com/{url}' },
	{ id: 'ghfast', label: 'ghfast.top', template: 'https://ghfast.top/{url}' },
	{ id: 'mirror-ghproxy', label: 'mirror.ghproxy.com', template: 'https://mirror.ghproxy.com/{url}' },
	{ id: 'moeyy', label: 'github.moeyy.xyz', template: 'https://github.moeyy.xyz/{url}' }
];
const FIRMWARE_EXTS = ['.bin', '.itb', '.img', '.img.gz', '.tar.gz', '.trx'];
const REJECT_TOKENS = [
	'initramfs', 'recovery', 'factory', 'kernel', 'rootfs',
	'u-boot', 'uboot', 'sha256sums', 'packages.tar.gz',
	'.sha256', '.sig', '.asc', '.json', '.txt', '.manifest'
];

/* ------------------------------------------------------------------------- */
/* generic helpers                                                           */
/* ------------------------------------------------------------------------- */

function env_or(name, fallback) {
	let v = getenv(name);
	return (v != null && length(sprintf('%s', v)) > 0) ? sprintf('%s', v) : fallback;
}

function resolve_sysupgrade_bin() {
	let v = getenv('WRTUPDATE_SYSUPGRADE_BIN');
	if (v != null && length(sprintf('%s', v)) > 0)
		return sprintf('%s', v);
	for (let c in SYSUPGRADE_CANDIDATES) {
		if (stat(c))
			return c;
	}
	return DEFAULT_SYSUPGRADE;
}

function paths() {
	return {
		state_dir: env_or('WRTUPDATE_STATE_DIR', DEFAULT_STATE_DIR),
		config_file: env_or('WRTUPDATE_CONFIG_FILE', DEFAULT_CONFIG_PATH),
		version_file: env_or('WRTUPDATE_VERSION_FILE', DEFAULT_VERSION_FILE),
		release_file: env_or('WRTUPDATE_RELEASE_FILE', DEFAULT_RELEASE_FILE),
		board_name_file: env_or('WRTUPDATE_BOARD_NAME_FILE', DEFAULT_BOARD_NAME_FILE),
		board_json: env_or('WRTUPDATE_BOARD_JSON', DEFAULT_BOARD_JSON),
		sysupgrade: resolve_sysupgrade_bin(),
		selection_file: env_or('WRTUPDATE_SELECTION_FILE', '/etc/wrtupdate-selection.json'),
		log_file: env_or('WRTUPDATE_LOG_FILE', '/etc/wrtupdate.log'),
		ifdown: env_or('WRTUPDATE_IFDOWN_BIN', '/sbin/ifdown'),
		ifup: env_or('WRTUPDATE_IFUP_BIN', '/sbin/ifup')
	};
}

function ensure_dir(path) {
	if (!path || path == '/' || path == '.')
		return true;

	let st = stat(path);
	if (st && st.type == 'directory')
		return true;

	let parent = dirname(path);
	if (parent && parent != path)
		ensure_dir(parent);

	mkdir(path);
	st = stat(path);
	return st && st.type == 'directory';
}

function read_trim(path) {
	let c = readfile(path);
	return c != null ? trim(sprintf('%s', c)) : '';
}

function file_exists(path) {
	let st = stat(path);
	return st && st.type == 'file' ? true : false;
}

function read_json_file(path) {
	let c = readfile(path);
	if (c == null)
		return null;
	try {
		return json(c);
	} catch (e) {
		return null;
	}
}

function write_json_atomic(path, obj) {
	ensure_dir(dirname(path));
	let tmp = path + '.tmp';
	let data = sprintf('%J\n', obj);
	if (writefile(tmp, data) == null)
		return false;
	rename(tmp, path);
	return true;
}

function format_time(epoch) {
	if (epoch == null)
		return '';
	let t = localtime(int(epoch));
	return sprintf('%04d-%02d-%02d %02d:%02d:%02d',
		t.year, t.mon, t.mday, t.hour, t.min, t.sec);
}

function make_log_path(p) {
	return p.log_file;
}

function normalize_log_max_bytes(v) {
	let s = trim(sprintf('%s', v == null ? '' : v));
	if (!length(s))
		return LOG_MAX_BYTES_DEFAULT;
	let n = int(s);
	if (n <= 0)
		return LOG_MAX_BYTES_DEFAULT;
	if (n < LOG_MAX_BYTES_MIN)
		return LOG_MAX_BYTES_MIN;
	if (n > LOG_MAX_BYTES_MAX)
		return LOG_MAX_BYTES_MAX;
	return n;
}

function log_msg(p, msg) {
	let line = sprintf('[%s] %s', format_time(time()), sprintf('%s', msg));
	warn(line, '\n');
	let lp = make_log_path(p);
	if (!length(lp))
		return;
	ensure_dir(dirname(lp));
	let old = readfile(lp) || '';
	old += line + '\n';
	if (length(old) > LOG_MAX_BYTES) {
		let cut = length(old) - LOG_MAX_BYTES;
		let rest = substr(old, cut, length(old) - cut);
		let nl = index(rest, '\n');
		if (nl >= 0 && nl + 1 < length(rest))
			old = substr(rest, nl + 1, length(rest) - nl - 1);
		else
			old = rest;
	}
	writefile(lp, old);
}

function tail_lines(text, count) {
	if (!text)
		return [];
	let lines = split(replace(text, /\r\n?/g, '\n'), '\n');
	let want = count || 120;
	let rev = [];
	for (let i = length(lines) - 1; i >= 0 && length(rev) < want; i--) {
		if (length(lines[i]) > 0)
			push(rev, lines[i]);
	}
	let out = [];
	for (let j = length(rev) - 1; j >= 0; j--)
		push(out, rev[j]);
	return out;
}

function log_tail(p, count) {
	return tail_lines(readfile(make_log_path(p)) || '', count || 120);
}

function merge_obj(dst, src) {
	if (type(src) != 'object')
		return dst;
	for (let k, v in src)
		dst[k] = v;
	return dst;
}

function shellquote(s) {
	let v = s == null ? '' : sprintf('%s', s);
	return "'" + replace(v, "'", "'\\''") + "'";
}

function run_shell_string(cmd) {
	let proc = null;
	try {
		proc = popen(cmd, 'r');
	} catch (e) {
		return { code: -1, output: sprintf('%s', e) };
	}
	if (!proc)
		return { code: 127, output: '' };
	let out = proc.read('all') || '';
	let code = proc.close();
	return { code: (code == null ? -1 : code), output: out };
}

function run_argv(argv) {
	let cmd = '';
	for (let i = 0; i < length(argv); i++)
		cmd += (i ? ' ' : '') + shellquote(argv[i]);
	return run_shell_string(cmd + ' 2>&1');
}

function get_pid() {
	let pid = trim(readlink('/proc/self') || '');
	if (!match(pid, /^[0-9]+$/)) {
		let r = run_argv(['/bin/sh', '-c', 'echo $$']);
		pid = trim(r.output);
	}
	return pid;
}

function opt_bool(v, def) {
	if (v == null)
		return def;
	let s = lc(trim(sprintf('%s', v)));
	if (s == '1' || s == 'true' || s == 'yes' || s == 'on' || s == 'enabled')
		return true;
	if (s == '0' || s == 'false' || s == 'no' || s == 'off' || s == 'disabled')
		return false;
	return def;
}

function opt_str(v, def) {
	if (v == null)
		return def;
	if (type(v) == 'array')
		return join(' ', v);
	return sprintf('%s', v);
}

function strip_quotes(s) {
	let t = trim(sprintf('%s', s));
	if (length(t) >= 2) {
		let a = substr(t, 0, 1);
		let b = substr(t, length(t) - 1, 1);
		if ((a == "'" && b == "'") || (a == '"' && b == '"'))
			return substr(t, 1, length(t) - 2);
	}
	return t;
}

/* ------------------------------------------------------------------------- */
/* Mirror presets / URL chains                                               */
/* ------------------------------------------------------------------------- */

function mirror_presets() {
	let out = [];
	for (let m in MIRROR_PRESETS)
		push(out, { id: m.id, label: m.label, template: m.template });
	return out;
}

function mirror_preset_by_id(id) {
	let key = lc(trim(sprintf('%s', id || '')));
	if (!length(key))
		return null;
	for (let m in MIRROR_PRESETS)
		if (lc(sprintf('%s', m.id)) == key)
			return m;
	return null;
}

function normalize_mirror_mode(cfg) {
	let mode = lc(trim(sprintf('%s', (cfg && cfg.mirror_mode) ? cfg.mirror_mode : '')));
	if (mode == 'auto' || mode == 'direct' || mode == 'preset' || mode == 'custom')
		return mode;
	let custom = trim(sprintf('%s', (cfg && cfg.mirror) ? cfg.mirror : ''));
	return length(custom) ? 'custom' : 'direct';
}

function is_github_url(url) {
	let u = lc(trim(sprintf('%s', url || '')));
	return index(u, 'https://github.com/') == 0 ||
		index(u, 'http://github.com/') == 0 ||
		index(u, 'https://raw.githubusercontent.com/') == 0 ||
		index(u, 'https://objects.githubusercontent.com/') == 0;
}

function apply_mirror_template(template, url, asset_name) {
	let t = trim(sprintf('%s', template || ''));
	let u = sprintf('%s', url || '');
	let an = sprintf('%s', asset_name || '');
	if (!length(t) || !length(u))
		return '';
	if (index(t, '{url}') >= 0)
		return join(u, split(t, '{url}'));
	if (index(t, '{asset}') >= 0) {
		if (!length(an))
			return '';
		return join(an, split(t, '{asset}'));
	}
	if (!length(an))
		return '';
	if (substr(t, length(t) - 1, 1) != '/')
		t += '/';
	return t + an;
}

function mirror_source_label(source) {
	let s = trim(sprintf('%s', source || ''));
	if (s == 'direct')
		return 'GitHub direct';
	if (s == 'custom')
		return 'custom mirror';
	if (index(s, 'preset:') == 0) {
		let p = mirror_preset_by_id(substr(s, 7));
		if (p)
			return p.label;
	}
	return length(s) ? s : 'unknown';
}

function mirror_candidates(cfg, url, asset_name, opts) {
	opts = opts || {};
	let out = [];
	let raw = sprintf('%s', url || '');
	if (!length(raw))
		return out;
	let seen = {};
	let add = function(u, source) {
		let v = sprintf('%s', u || '');
		if (!length(v) || seen[v])
			return;
		seen[v] = true;
		push(out, { url: v, source: source });
	};
	let mode = normalize_mirror_mode(cfg);
	let custom = trim(sprintf('%s', (cfg && cfg.mirror) ? cfg.mirror : ''));
	let custom_url = length(custom) ? apply_mirror_template(custom, raw, asset_name) : '';
	let preset = mirror_preset_by_id((cfg && cfg.mirror_preset) ? cfg.mirror_preset : '');
	let page_only = opts.page_only ? true : false;
	let github_ok = is_github_url(raw);
	let add_preset = function(p) {
		if (!p || !github_ok)
			return;
		if (page_only && index(p.template, '{url}') < 0)
			return;
		add(apply_mirror_template(p.template, raw, asset_name), 'preset:' + p.id);
	};

	if (mode == 'direct') {
		add(raw, 'direct');
		return out;
	}
	if (mode == 'custom') {
		add(custom_url, 'custom');
		add(raw, 'direct');
		return out;
	}
	if (mode == 'preset') {
		add_preset(preset);
		add(raw, 'direct');
		return out;
	}
	/* auto: GitHub direct first, then optional preferred preset/custom, then built-in mirrors */
	add(raw, 'direct');
	add_preset(preset);
	add(custom_url, 'custom');
	for (let p in MIRROR_PRESETS) {
		if (preset && p.id == preset.id)
			continue;
		add_preset(p);
	}
	return out;
}

/* ------------------------------------------------------------------------- */
/* UCI configuration                                                         */
/* ------------------------------------------------------------------------- */

function config_defaults() {
	return {
		scheme: 'auto',
		repo: '',
		device: '',
		config_name: '',
		asset_match: '',
		asset_regex: '',
		manifest_name: 'wrtupdate.json',
		version_regex: '',
		checksum_files: DEFAULT_CHECKSUM_FILES,
		require_checksum: '1',
		include_prerelease: '0',
		auto_check: '1',
		auto_download: '0',
		auto_apply: '0',
		keep_config: '1',
		allow_downgrade: '0',
		mirror_mode: '',
		mirror_preset: '',
		mirror: '',
		log_max_bytes: '131072',
		release_wan_before_upgrade: '1',
		wan_interface: 'wan',
		proxy: '',
		api_url: '',
		web_url: '',
		token_file: '',
		current_version: '',
		version: ''
	};
}

function parse_uci_config_file(path) {
	let out = {};
	let txt = readfile(path) || '';
	for (let raw in split(txt, /\r?\n/)) {
		let line = trim(raw);
		if (!length(line) || substr(line, 0, 1) == '#')
			continue;
		if (match(line, /^config\s+/)) {
			continue;
		}
		let m = match(line, /^option\s+(\S+)\s+(.*)$/);
		if (m) {
			out[m[1]] = strip_quotes(m[2]);
			continue;
		}
		m = match(line, /^list\s+(\S+)\s+(.*)$/);
		if (m) {
			let val = strip_quotes(m[2]);
			if (out[m[1]] == null)
				out[m[1]] = [];
			if (type(out[m[1]]) != 'array')
				out[m[1]] = [sprintf('%s', out[m[1]])];
			push(out[m[1]], val);
		}
	}
	return out;
}

function load_config(p) {
	let cfg = config_defaults();
	let path = p.config_file;

	if (path == DEFAULT_CONFIG_PATH) {
		try {
			let ucimod = require('uci');
			let ctx = ucimod.cursor();
			ctx.load('wrtupdate');
			let all = ctx.get_all('wrtupdate', 'main');
			ctx.unload();
			if (type(all) == 'object')
				merge_obj(cfg, all);
		} catch (e) {
			/* Fall back to a plain parser for test environments or missing uci module. */
			if (file_exists(path))
				merge_obj(cfg, parse_uci_config_file(path));
		}
	} else if (file_exists(path)) {
		merge_obj(cfg, parse_uci_config_file(path));
	}

	/* Normalise scalar/list values to strings. */
	for (let k, v in cfg) {
		if (type(v) == 'array') {
			let parts = [];
			for (let x in v)
				push(parts, sprintf('%s', x == null ? '' : x));
			cfg[k] = join(' ', parts);
		} else if (v == null)
			cfg[k] = '';
		else if (type(v) != 'string')
			cfg[k] = sprintf('%s', v);
	}
	cfg.mirror_mode = normalize_mirror_mode(cfg);
	LOG_MAX_BYTES = normalize_log_max_bytes(cfg.log_max_bytes);
	cfg.log_max_bytes = sprintf('%d', LOG_MAX_BYTES);
	return cfg;
}

function config_summary(cfg) {
	return {
		scheme: cfg.scheme || 'auto',
		repo: cfg.repo || '',
		device: cfg.device || '',
		config_name: cfg.config_name || '',
		asset_match: cfg.asset_match || '',
		asset_regex: cfg.asset_regex || '',
		manifest_name: cfg.manifest_name || 'wrtupdate.json',
		version_regex: cfg.version_regex || '',
		checksum_files: cfg.checksum_files || DEFAULT_CHECKSUM_FILES,
		require_checksum: opt_bool(cfg.require_checksum, true),
		include_prerelease: opt_bool(cfg.include_prerelease, false),
		auto_check: opt_bool(cfg.auto_check, true),
		auto_download: opt_bool(cfg.auto_download, false),
		auto_apply: opt_bool(cfg.auto_apply, false),
		keep_config: opt_bool(cfg.keep_config, true),
		allow_downgrade: opt_bool(cfg.allow_downgrade, false),
		mirror_mode: normalize_mirror_mode(cfg),
		mirror_preset: trim(sprintf('%s', cfg.mirror_preset || '')),
		mirror: cfg.mirror || '',
		mirror_presets: mirror_presets(),
		log_max_bytes: normalize_log_max_bytes(cfg.log_max_bytes),
		release_wan_before_upgrade: opt_bool(cfg.release_wan_before_upgrade, true),
		wan_interface: trim(sprintf('%s', cfg.wan_interface || 'wan')) || 'wan',
		proxy: cfg.proxy || '',
		api_url: cfg.api_url || '',
		web_url: cfg.web_url || '',
		token_configured: cfg.token_file && file_exists(cfg.token_file) ? true : false
	};
}

/* ------------------------------------------------------------------------- */
/* device identification                                                     */
/* ------------------------------------------------------------------------- */

function normalize_id(s) {
	if (s == null)
		return '';
	let t = lc(trim(sprintf('%s', s)));
	return replace(t, /[^a-z0-9]+/g, '');
}

function device_aliases(raw) {
	let out = [];
	if (raw == null)
		return out;
	let t = trim(sprintf('%s', raw));
	if (!length(t))
		return out;

	let add = function(s) {
		let n = normalize_id(s);
		if (length(n) >= 3 && index(out, n) < 0)
			push(out, n);
	};

	add(t);

	let comma = index(t, ',');
	if (comma >= 0)
		add(substr(t, comma + 1));

	let tokens = split(t, /[-_,.\s]+/);
	if (length(tokens) > 1 && !match(tokens[0], /^[0-9]/)) {
		let rest = join('', slice(tokens, 1));
		let nr = normalize_id(rest);
		if (length(nr) >= 6)
			add(nr);
	}
	return out;
}

function parse_release_file_content(txt) {
	let out = {};
	if (!txt)
		return out;
	for (let raw in split(txt, /\r?\n/)) {
		let line = trim(raw);
		if (!length(line) || substr(line, 0, 1) == '#')
			continue;
		let eq = index(line, '=');
		if (eq <= 0)
			continue;
		let key = trim(substr(line, 0, eq));
		let val = strip_quotes(trim(substr(line, eq + 1)));
		out[key] = val;
	}
	return out;
}

function parse_board_json_content(txt) {
	let out = { id: '', name: '', compatible: [] };
	if (!txt)
		return out;
	let j = null;
	try {
		j = json(txt);
	} catch (e) {
		return out;
	}
	if (type(j) != 'object')
		return out;

	let add_compat = function(v) {
		if (v == null)
			return;
		if (type(v) == 'array') {
			for (let x in v)
				if (x != null && length(sprintf('%s', x)) > 0)
					push(out.compatible, sprintf('%s', x));
		} else if (length(sprintf('%s', v)) > 0) {
			push(out.compatible, sprintf('%s', v));
		}
	};

	if (type(j.model) == 'object') {
		if (j.model.id != null)
			out.id = sprintf('%s', j.model.id);
		if (j.model.name != null)
			out.name = sprintf('%s', j.model.name);
		add_compat(j.model.compatible);
	}
	add_compat(j.compatible);
	return out;
}

function detect_device(cfg, p) {
	let board_name = read_trim(p.board_name_file);
	let bj = parse_board_json_content(file_exists(p.board_json) ? readfile(p.board_json) : '');
	let rel = parse_release_file_content(file_exists(p.release_file) ? readfile(p.release_file) : '');
	let override = trim(opt_str(cfg.device, ''));

	let aliases = [];
	let add_all = function(list) {
		for (let a in list)
			if (index(aliases, a) < 0)
				push(aliases, a);
	};

	if (length(override)) {
		add_all(device_aliases(override));
	} else {
		if (length(board_name))
			add_all(device_aliases(board_name));
		if (length(bj.id))
			add_all(device_aliases(bj.id));
		if (length(bj.name))
			add_all(device_aliases(bj.name));
		for (let c in bj.compatible)
			add_all(device_aliases(c));
	}

	let primary = length(override) ? override :
		(length(board_name) ? board_name :
		(length(bj.id) ? bj.id :
		(length(bj.name) ? bj.name : '')));

	return {
		board_name: board_name,
		board_json_id: bj.id,
		board_json_name: bj.name,
		override: override,
		primary: primary,
		identifiers: aliases,
		target: rel.DISTRIB_TARGET || '',
		release_description: rel.DISTRIB_DESCRIPTION || '',
		release_revision: rel.DISTRIB_REVISION || '',
		release_version: rel.DISTRIB_VERSION || ''
	};
}

function device_summary(device) {
	return {
		board_name: device.board_name,
		board_json_id: device.board_json_id,
		board_json_name: device.board_json_name,
		override: device.override,
		primary: device.primary,
		identifiers: device.identifiers,
		target: device.target,
		release_description: device.release_description,
		release_revision: device.release_revision
	};
}

function asset_matches_device(name, device) {
	if (!device || !length(device.identifiers))
		return false;
	let an = normalize_id(name);
	if (!length(an))
		return false;
	for (let a in device.identifiers)
		if (length(a) >= 3 && index(an, a) >= 0)
			return true;
	return false;
}

function manifest_device_matches(mdev, device) {
	if (!device || !length(device.identifiers))
		return false;
	let raw = trim(opt_str(mdev, ''));
	if (!length(raw))
		return false;
	let aliases = device_aliases(raw);
	for (let a in aliases)
		if (index(device.identifiers, a) >= 0)
			return true;
	let mn = normalize_id(raw);
	if (!length(mn))
		return false;
	for (let c in device.identifiers)
		if (length(c) >= 3 && (index(mn, c) >= 0 || index(c, mn) >= 0))
			return true;
	return false;
}

/* ------------------------------------------------------------------------- */
/* current version and version comparison                                    */
/* ------------------------------------------------------------------------- */

function valid_timestamp_digits(d) {
	if (!match(d, /^20[0-9]{6}([0-9]{4}([0-9]{2})?)?$/))
		return false;
	let mo = int(substr(d, 4, 2));
	let day = int(substr(d, 6, 2));
	if (mo < 1 || mo > 12 || day < 1 || day > 31)
		return false;
	if (length(d) >= 12) {
		let hh = int(substr(d, 8, 2));
		let mm = int(substr(d, 10, 2));
		if (hh > 23 || mm > 59)
			return false;
	}
	if (length(d) == 14) {
		let ss = int(substr(d, 12, 2));
		if (ss > 59)
			return false;
	}
	return true;
}

function digits_from_groups(m) {
	if (!m || length(m) < 4)
		return '';
	let d = '';
	for (let i = 1; i < length(m); i++) {
		if (m[i] == null)
			continue;
		d += sprintf('%s', m[i]);
	}
	if (length(d) != 8 && length(d) != 12 && length(d) != 14)
		return '';
	return valid_timestamp_digits(d) ? d : '';
}

function extract_timestamp_digits(text) {
	if (text == null)
		return '';
	let s = sprintf('%s', text);

	/* 20261217153209 or 20261217_153209 */
	let m = match(s, /(20[0-9]{2})([01][0-9])([0-3][0-9])[_-]?([0-2][0-9])([0-5][0-9])([0-5][0-9])/);
	let d = digits_from_groups(m);
	if (length(d) == 14)
		return d;

	/* 202612171532 */
	m = match(s, /(20[0-9]{2})([01][0-9])([0-3][0-9])[_-]?([0-2][0-9])([0-5][0-9])/);
	d = digits_from_groups(m);
	if (length(d) == 12)
		return d;

	/* 2026.12.17-15-32-09 or 2026-12-17T15:32:09 */
	m = match(s, /(20[0-9]{2})[.\-_]([01][0-9])[.\-_]([0-3][0-9])[T _.\-]+([0-2][0-9])[\-_.:]?([0-5][0-9])[\-_.:]?([0-5][0-9])/);
	d = digits_from_groups(m);
	if (length(d) == 14)
		return d;

	/* 2026.12.17-15-32 or 2026-12-17T15:32 */
	m = match(s, /(20[0-9]{2})[.\-_]([01][0-9])[.\-_]([0-3][0-9])[T _.\-]+([0-2][0-9])[\-_.:]?([0-5][0-9])/);
	d = digits_from_groups(m);
	if (length(d) == 12)
		return d;

	/* date only: 2026.12.17 / 2026-12-17 / 20261217 */
	m = match(s, /(20[0-9]{2})[.\-_]([01][0-9])[.\-_]([0-3][0-9])/);
	d = digits_from_groups(m);
	if (length(d) == 8)
		return d;
	m = match(s, /(20[0-9]{2})([01][0-9])([0-3][0-9])/);
	d = digits_from_groups(m);
	if (length(d) == 8)
		return d;

	return '';
}

function normalize_version(v) {
	if (v == null)
		return '';
	let s = trim(sprintf('%s', v));
	if (!length(s))
		return '';
	let ts = extract_timestamp_digits(s);
	if (length(ts))
		return ts;
	return lc(s);
}

function detect_current_version(cfg, p) {
	let v = read_trim(p.version_file);
	if (length(v)) {
		let first = trim(split(replace(v, /\r\n?/g, '\n'), '\n')[0] || '');
		if (length(first))
			return { version: normalize_version(first), raw: first, source: 'wrtupdate-version' };
	}
	let rel = parse_release_file_content(file_exists(p.release_file) ? readfile(p.release_file) : '');
	let rev = trim(rel.DISTRIB_REVISION || '');
	if (length(rev))
		return { version: normalize_version(rev), raw: rev, source: 'openwrt_release:DISTRIB_REVISION' };
	let cv = trim(opt_str(cfg.current_version || cfg.version, ''));
	if (length(cv))
		return { version: normalize_version(cv), raw: cv, source: 'config' };
	return { version: '', raw: '', source: 'none' };
}

function version_parts(v) {
	let s = normalize_version(v);
	if (!length(s))
		return null;
	if (match(s, /^20[0-9]{6}([0-9]{4}([0-9]{2})?)?$/))
		return { kind: 'timestamp', digits: s };
	let m = match(s, /^v?([0-9]+(\.[0-9]+){0,3})([-+._].*)?$/);
	if (m) {
		let parts = [];
		for (let x in split(m[1], '.'))
			push(parts, int(x));
		return { kind: 'numeric', parts: parts };
	}
	return { kind: 'text', text: s };
}

function compare_versions(a, b) {
	let pa = version_parts(a);
	let pb = version_parts(b);
	if (!pa || !pb)
		return null;

	if (pa.kind == 'timestamp' && pb.kind == 'timestamp') {
		let la = length(pa.digits);
		let lb = length(pb.digits);
		/* Asset timestamps carry seconds; Release tags may only carry minutes.
		 * Compare at the common precision so the same build never looks newer
		 * or older merely due to missing trailing digits. */
		let n = min(la, lb);
		let aa = substr(pa.digits, 0, n);
		let bb = substr(pb.digits, 0, n);
		if (int(aa) < int(bb))
			return -1;
		if (int(aa) > int(bb))
			return 1;
		if (la != lb)
			return 0;
		if (int(pa.digits) < int(pb.digits))
			return -1;
		if (int(pa.digits) > int(pb.digits))
			return 1;
		return 0;
	}

	if (pa.kind == 'numeric' && pb.kind == 'numeric') {
		let n = max(length(pa.parts), length(pb.parts));
		for (let i = 0; i < n; i++) {
			let x = i < length(pa.parts) ? pa.parts[i] : 0;
			let y = i < length(pb.parts) ? pb.parts[i] : 0;
			if (x < y)
				return -1;
			if (x > y)
				return 1;
		}
		return 0;
	}

	if (pa.kind == 'text' && pb.kind == 'text' && pa.text == pb.text)
		return 0;
	return null;
}

function compile_regex(pattern, flags) {
	if (pattern == null)
		return null;
	let pat = sprintf('%s', pattern);
	if (!length(trim(pat)))
		return null;
	try {
		return regexp(pat, flags || '');
	} catch (e) {
		return null;
	}
}

function extract_version_from_asset(name, cfg) {
	let asset = sprintf('%s', name || '');
	if (cfg && cfg.version_regex) {
		let re = compile_regex(cfg.version_regex, 'i');
		if (re) {
			let m = match(asset, re);
			if (m) {
				let raw = (length(m) > 1 && m[1] != null) ? m[1] : m[0];
				let nv = normalize_version(raw);
				if (length(nv))
					return { version: nv, raw: raw, source: 'version_regex' };
			}
		}
	}
	let ts = extract_timestamp_digits(asset);
	if (length(ts))
		return { version: ts, raw: ts, source: 'filename' };
	return { version: '', raw: '', source: 'none' };
}

function extract_version_from_tag(tag, cfg) {
	let t = sprintf('%s', tag || '');
	if (cfg && cfg.version_regex) {
		let re = compile_regex(cfg.version_regex, 'i');
		if (re) {
			let m = match(t, re);
			if (m) {
				let raw = (length(m) > 1 && m[1] != null) ? m[1] : m[0];
				let nv = normalize_version(raw);
				if (length(nv))
					return { version: nv, raw: raw, source: 'version_regex' };
			}
		}
	}
	let ts = extract_timestamp_digits(t);
	if (length(ts))
		return { version: ts, raw: ts, source: 'tag' };
	let m = match(t, /[vV]?([0-9]+(\.[0-9]+)+)/);
	if (m)
		return { version: normalize_version(m[1]), raw: m[1], source: 'tag' };
	return { version: '', raw: '', source: 'none' };
}

/* ------------------------------------------------------------------------- */
/* asset filtering                                                           */
/* ------------------------------------------------------------------------- */

function classify_asset_name(name, cfg) {
	let ln = lc(sprintf('%s', name || ''));
	if (!length(ln))
		return { ok: false, reason: 'empty_asset_name' };
	for (let tok in REJECT_TOKENS)
		if (index(ln, tok) >= 0)
			return { ok: false, reason: 'excluded_token:' + tok };
	let ext_ok = false;
	for (let e in FIRMWARE_EXTS) {
		if (length(ln) > length(e) && substr(ln, length(ln) - length(e)) == e) {
			ext_ok = true;
			break;
		}
	}
	if (!ext_ok)
		return { ok: false, reason: 'unsupported_extension' };
	return { ok: true, reason: null };
}

function asset_extra_match(name, cfg) {
	if (!cfg || !cfg.asset_match || !length(trim(sprintf('%s', cfg.asset_match))))
		return true;
	let pat = trim(sprintf('%s', cfg.asset_match));
	let re = compile_regex(pat, 'i');
	if (re) {
		if (match(name, re))
			return true;
		/* Malformed-looking regex is still accepted as a literal substring. */
	} else if (index(lc(name), lc(pat)) >= 0) {
		return true;
	}
	/* Also allow literal substring when the pattern is not a valid regex. */
	return index(lc(name), lc(pat)) >= 0;
}

function asset_matches_regex(name, cfg) {
	let re = compile_regex(cfg.asset_regex, 'i');
	if (!re)
		return { ok: false, error: 'invalid_asset_regex' };
	return match(name, re) ? { ok: true, error: null } : { ok: false, error: 'asset_regex_mismatch' };
}

function version_for_asset(name, release, cfg) {
	let v = extract_version_from_asset(name, cfg);
	if (v.source == 'none')
		v = extract_version_from_tag(release ? release.tag_name : '', cfg);
	return v;
}

/* Build a stable template for an asset name by replacing its version /
 * timestamp portion with "{version}".  This lets a manually remembered
 * firmware series match newer releases even when the device does not match
 * the currently auto-detected board. */
function asset_template(name, cfg) {
	let s = sprintf('%s', name || '');
	if (!length(s))
		return '';
	if (cfg && cfg.version_regex && length(trim(sprintf('%s', cfg.version_regex)))) {
		let re = compile_regex(cfg.version_regex, 'i');
		if (re) {
			let m = match(s, re);
			if (m) {
				let raw = (length(m) > 1 && m[1] != null) ? m[1] : m[0];
				if (length(raw))
					s = replace(s, raw, '{version}');
			}
		}
	}
	let before = s;
	s = replace(s, /20[0-9]{2}[._-]?[01][0-9][._-]?[0-3][0-9]([T _.-]?[0-2][0-9]([._:-]?[0-5][0-9]([._:-]?[0-5][0-9])?)?)?/g, '{version}');
	if (before == s) {
		let v = extract_version_from_asset(name, {});
		if (v.source != 'none' && length(v.raw))
			s = replace(s, v.raw, '{version}');
	}
	return s;
}

function pick_latest_candidate(list) {
	let best = null;
	for (let c in list) {
		if (!best) {
			best = c;
			continue;
		}
		let cmp = compare_versions(c.version, best.version);
		if (cmp != null && cmp > 0)
			best = c;
	}
	return best;
}

function choose_candidate(cand_all, cfg, device, preserved, remembered) {
	let chosen = null;
	let source = null;
	let dev_matches = 0;
	for (let c in cand_all)
		if (c.device_match === true)
			dev_matches++;

	if (preserved) {
		for (let c in cand_all)
			if (c.name == preserved) {
				chosen = c;
				source = 'preserved';
				break;
			}
	}
	if (!chosen && remembered && length(remembered.template)) {
		let mem_matches = [];
		for (let c in cand_all)
			if (asset_template(c.name, cfg) == remembered.template)
				push(mem_matches, c);
		if (length(mem_matches)) {
			chosen = pick_latest_candidate(mem_matches);
			source = 'remembered';
		}
	}
	if (!chosen && dev_matches == 1) {
		for (let c in cand_all)
			if (c.device_match === true) {
				chosen = c;
				source = 'device';
				break;
			}
	}
	return { candidate: chosen, source: source, device_matches: dev_matches };
}

function load_selection(p) {
	let j = read_json_file(p.selection_file);
	if (type(j) != 'object' || !j.template || !j.asset)
		return null;
	return {
		asset: sprintf('%s', j.asset),
		template: sprintf('%s', j.template),
		device: j.device ? sprintf('%s', j.device) : '',
		config_name: j.config_name ? sprintf('%s', j.config_name) : '',
		version: j.version ? sprintf('%s', j.version) : '',
		updated_at: j.updated_at ? int(j.updated_at) : 0
	};
}

function build_selection_record(cfg, device, cand) {
	if (!cand || !cand.name)
		return null;
	let tpl = asset_template(cand.name, cfg);
	if (!length(tpl))
		return null;
	let devi = '';
	if (cand.manifest_device)
		devi = cand.manifest_device;
	else if (cand.device_match && device)
		devi = device.primary || device.board_name || '';
	return {
		asset: cand.name,
		template: tpl,
		device: devi,
		config_name: (cand.device_match && cfg && cfg.config_name) ? cfg.config_name : '',
		version: cand.version || '',
		updated_at: time()
	};
}

function save_selection(p, rec) {
	if (!rec || !length(rec.template))
		return false;
	return write_json_atomic(p.selection_file, rec);
}

function validate_sha256(s) {
	if (s == null)
		return '';
	let t = lc(trim(sprintf('%s', s)));
	if (match(t, /^sha256:([0-9a-f]{64})$/))
		return match(t, /^sha256:([0-9a-f]{64})$/)[1];
	return match(t, /^[0-9a-f]{64}$/) ? t : '';
}

function normalize_asset(a) {
	if (type(a) != 'object' || !a.name)
		return null;
	let size = a.size != null ? int(a.size) : 0;
	return {
		name: sprintf('%s', a.name),
		size: size > 0 ? size : null,
		browser_download_url: a.browser_download_url ? sprintf('%s', a.browser_download_url) : '',
		digest: a.digest ? sprintf('%s', a.digest) : '',
		content_type: a.content_type ? sprintf('%s', a.content_type) : ''
	};
}

function normalize_release(j) {
	if (type(j) != 'object' || !j.tag_name)
		return null;
	let assets = [];
	if (type(j.assets) == 'array') {
		for (let raw in j.assets) {
			let a = normalize_asset(raw);
			if (a)
				push(assets, a);
		}
	}
	return {
		tag_name: sprintf('%s', j.tag_name),
		name: j.name ? sprintf('%s', j.name) : sprintf('%s', j.tag_name),
		published_at: j.published_at ? sprintf('%s', j.published_at) : '',
		body: j.body ? sprintf('%s', j.body) : '',
		html_url: j.html_url ? sprintf('%s', j.html_url) : '',
		prerelease: j.prerelease ? true : false,
		draft: j.draft ? true : false,
		assets: assets,
		source: 'api'
	};
}

function find_asset_by_name(release, name) {
	if (!release || !name)
		return null;
	for (let a in release.assets)
		if (a.name == name)
			return a;
	let low = lc(name);
	for (let a in release.assets)
		if (lc(a.name) == low)
			return a;
	return null;
}

/* ------------------------------------------------------------------------- */
/* selection from release                                                    */
/* ------------------------------------------------------------------------- */

function make_candidate(asset, version_info, cfg, extra) {
	extra = extra || {};
	return {
		name: asset.name,
		size: asset.size,
		version: version_info.version || '',
		version_raw: version_info.raw || '',
		version_source: version_info.source || 'none',
		download_url: asset.browser_download_url || '',
		digest: asset.digest || '',
		manifest_used: extra.manifest_used ? true : false,
		manifest_device: extra.manifest_device || '',
		manifest_notes: extra.manifest_notes || '',
		manifest_sha256: extra.manifest_sha256 || '',
		device_match: extra.device_match ? true : false,
		sha256: null,
		checksum_source: 'none',
		checksum_sources: [],
		checksum_conflict: null,
		blocked_reason: null,
		blocking_error: null
	};
}

function enrich_manifest_candidate(cand, m, release, cfg) {
	if (!cand || !m)
		return cand;
	let vi = { version: normalize_version(m.version || ''), raw: m.version || '', source: 'manifest' };
	if (!length(vi.version)) {
		vi = version_for_asset(cand.name, release, cfg);
		vi.source = 'manifest_asset';
	}
	if (length(vi.version)) {
		cand.version = vi.version;
		cand.version_raw = vi.raw || vi.version;
		cand.version_source = vi.source;
	}
	cand.manifest_used = true;
	cand.manifest_device = m.device || '';
	cand.manifest_notes = m.notes || '';
	cand.manifest_sha256 = validate_sha256(m.sha256);
	cand.notes = m.notes || '';
	if (m.sha256 && !length(cand.manifest_sha256)) {
		cand.blocked_reason = 'manifest_invalid_sha256';
		cand.blocking_error = 'manifest sha256 is not a valid 64-character hex digest';
	}
	return cand;
}

function select_from_release(release, cfg, device, manifest_info, p) {
	let scheme = lc(trim(sprintf('%s', cfg.scheme || 'auto')));
	if (scheme != 'auto' && scheme != 'filename' && scheme != 'manifest' && scheme != 'regex')
		return {
			scheme_used: scheme,
			candidates: [],
			rejected: [],
			error: 'unsupported_scheme',
			reason: 'unsupported_scheme'
		};

	let cands = [];
	let rejected = [];
	let scheme_used = scheme;
	let err = null;
	let reason = null;
	let used_manifest = null;

	let try_manifest = function(require_it) {
		if (!manifest_info || !manifest_info.found) {
			if (require_it) {
				err = 'manifest_missing';
				reason = 'manifest_missing';
			}
			return false;
		}
		if (!manifest_info.valid) {
			if (require_it) {
				err = manifest_info.error || 'manifest_invalid';
				reason = err;
			}
			return false;
		}
		let m = manifest_info.data;
		if (!manifest_device_matches(m.device, device)) {
			if (require_it) {
				err = 'manifest_device_mismatch';
				reason = err;
			}
			return false;
		}
		let asset = find_asset_by_name(release, m.asset);
		if (!asset) {
			if (require_it) {
				err = 'manifest_asset_missing';
				reason = err;
			}
			return false;
		}
		let mcls = classify_asset_name(asset.name, cfg);
		if (!mcls.ok) {
			if (require_it) {
				err = 'manifest_asset_rejected';
				reason = err;
			}
			return false;
		}
		let vi = version_for_asset(asset.name, release, cfg);
		let c = make_candidate(asset, vi, cfg, { device_match: true });
		enrich_manifest_candidate(c, m, release, cfg);
		c.scheme = 'manifest';
		push(cands, c);
		used_manifest = manifest_info;
		return true;
	};

	let try_filename = function() {
		let custom_regex = cfg.asset_regex && length(trim(sprintf('%s', cfg.asset_regex)));
		let asset_re = null;
		if (custom_regex) {
			asset_re = compile_regex(cfg.asset_regex, 'i');
			if (!asset_re) {
				err = 'invalid_asset_regex';
				reason = err;
				return;
			}
		}
		for (let a in release.assets) {
			let name = a.name;
			let cls = classify_asset_name(name, cfg);
			if (!cls.ok) {
				push(rejected, { name: name, reason: cls.reason });
				continue;
			}
			if (!custom_regex && index(lc(name), 'sysupgrade') < 0) {
				push(rejected, { name: name, reason: 'missing_sysupgrade' });
				continue;
			}
			if (custom_regex && !match(name, asset_re)) {
				push(rejected, { name: name, reason: 'asset_regex_mismatch' });
				continue;
			}
			if (!asset_extra_match(name, cfg)) {
				push(rejected, { name: name, reason: 'asset_match_mismatch' });
				continue;
			}
			let vi = version_for_asset(name, release, cfg);
			let c = make_candidate(a, vi, cfg, { device_match: asset_matches_device(name, device) });
			c.scheme = 'filename';
			push(cands, c);
		}
		if (!length(cands) && !err) {
			reason = 'no_matching_asset';
		}
	};

	let try_regex = function() {
		if (!cfg.asset_regex || !length(trim(sprintf('%s', cfg.asset_regex)))) {
			err = 'asset_regex_required';
			reason = err;
			return;
		}
		let ck = compile_regex(cfg.asset_regex, 'i');
		if (!ck) {
			err = 'invalid_asset_regex';
			reason = err;
			return;
		}
		for (let a in release.assets) {
			let name = a.name;
			let cls = classify_asset_name(name, cfg);
			if (!cls.ok) {
				push(rejected, { name: name, reason: cls.reason });
				continue;
			}
			if (!match(name, ck)) {
				push(rejected, { name: name, reason: 'asset_regex_mismatch' });
				continue;
			}
			if (!asset_extra_match(name, cfg)) {
				push(rejected, { name: name, reason: 'asset_match_mismatch' });
				continue;
			}
			let vi = version_for_asset(name, release, cfg);
			let c = make_candidate(a, vi, cfg, { device_match: asset_matches_device(name, device) });
			c.scheme = 'regex';
			push(cands, c);
		}
		if (!length(cands) && !err)
			reason = 'no_matching_asset';
	};

	if (scheme == 'manifest') {
		scheme_used = 'manifest';
		try_manifest(true);
	} else if (scheme == 'regex') {
		scheme_used = 'regex';
		try_regex();
	} else if (scheme == 'filename') {
		scheme_used = 'filename';
		try_filename();
	} else {
		/* auto: list all filename candidates, then enrich / add the manifest
		 * asset when the manifest matches the detected device.  Other-device
		 * assets stay visible for manual selection. */
		scheme_used = 'filename';
		try_filename();
		if (manifest_info && manifest_info.found && manifest_info.valid &&
		    manifest_device_matches(manifest_info.data.device, device)) {
			let m = manifest_info.data;
			let target = null;
			for (let c in cands)
				if (c.name == m.asset) {
					target = c;
					break;
				}
			if (!target) {
				let ma = find_asset_by_name(release, m.asset);
				if (ma && classify_asset_name(ma.name, cfg).ok && asset_extra_match(ma.name, cfg)) {
					let mvi = version_for_asset(ma.name, release, cfg);
					target = make_candidate(ma, mvi, cfg, { device_match: true });
					target.scheme = 'manifest';
					push(cands, target);
				}
			}
			if (target) {
				enrich_manifest_candidate(target, m, release, cfg);
				target.device_match = true;
				used_manifest = manifest_info;
				scheme_used = 'manifest';
			}
		}
	}

	return {
		scheme_used: scheme_used,
		candidates: cands,
		rejected: rejected,
		manifest: used_manifest,
		error: err,
		reason: reason
	};
}

/* ------------------------------------------------------------------------- */
/* checksum parsing and resolution                                           */
/* ------------------------------------------------------------------------- */

function parse_checksum_text(text) {
	let map = {};
	let singles = [];
	if (text == null)
		return { map: map, singles: singles };
	let txt = replace(sprintf('%s', text), /\r\n?/g, '\n');
	for (let raw in split(txt, '\n')) {
		let line = trim(raw);
		if (!length(line) || substr(line, 0, 1) == '#')
			continue;

		/* BSD style: SHA256 (filename) = hash */
		let m = match(line, /^SHA256\s*\((.+)\)\s*=\s*([0-9a-fA-F]{64})$/);
		if (m) {
			map[basename(trim(m[1]))] = lc(m[2]);
			continue;
		}

		/* GNU sha256sum style: hash [ *]filename */
		m = match(line, /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/);
		if (m) {
			let fn = basename(trim(m[2]));
			if (length(fn))
				map[fn] = lc(m[1]);
			continue;
		}

		/* Bare hash (single-hash files such as <asset>.sha256) */
		m = match(line, /^([0-9a-fA-F]{64})$/);
		if (m)
			push(singles, lc(m[1]));
	}
	return { map: map, singles: singles };
}

function lookup_checksum_for_asset(parsed, asset_name, checksum_file_name) {
	let base = basename(asset_name);
	if (parsed.map[base] != null)
		return parsed.map[base];
	if (length(parsed.singles) == 1) {
		let cfn = lc(sprintf('%s', checksum_file_name || ''));
		if (index(cfn, base) >= 0 || index(base, cfn) >= 0 || length(parsed.map) == 0)
			return parsed.singles[0];
	}
	return '';
}

function read_token(cfg) {
	if (!cfg.token_file || !length(trim(sprintf('%s', cfg.token_file))))
		return '';
	let path = trim(sprintf('%s', cfg.token_file));
	if (!file_exists(path))
		return '';
	let t = read_trim(path);
	return length(t) ? t : '';
}

function api_base(cfg) {
	let api = trim(sprintf('%s', cfg.api_url || ''));
	if (!length(api))
		return 'https://api.github.com';
	return substr(api, length(api) - 1) == '/' ? substr(api, 0, length(api) - 1) : api;
}

function web_base(cfg) {
	let web = trim(sprintf('%s', cfg.web_url || ''));
	if (length(web))
		return substr(web, length(web) - 1) == '/' ? substr(web, 0, length(web) - 1) : web;
	let api = trim(sprintf('%s', cfg.api_url || ''));
	if (length(api)) {
		let m = match(api, /^(https?:\/\/[^\/]+)/);
		if (m) {
			let host = m[1];
			if (lc(host) == 'https://api.github.com')
				return 'https://github.com';
			return host;
		}
	}
	return 'https://github.com';
}

function repo_path(cfg) {
	let repo = trim(sprintf('%s', cfg.repo || ''));
	if (!match(repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/))
		return '';
	return repo;
}

function api_endpoint(cfg, path) {
	let base = api_base(cfg);
	let repo = repo_path(cfg);
	if (index(base, '{repo}') >= 0)
		base = replace(base, /\{repo\}/g, repo);
	else
		base = base + '/repos/' + repo;
	return base + path;
}

function resolve_asset_url(asset, cfg) {
	let url = asset && asset.browser_download_url ? sprintf('%s', asset.browser_download_url) : '';
	if (!length(url))
		return '';
	let list = mirror_candidates(cfg, url, asset && asset.name ? asset.name : '', {});
	return length(list) ? list[0].url : url;
}

function curl_common_args(cfg, opts) {
	opts = opts || {};
	let argv = ['curl', '-sS', '-L', '--connect-timeout', '15', '--max-time', sprintf('%d', opts.max_time || 60)];
	if (cfg.proxy && length(trim(sprintf('%s', cfg.proxy))))
		push(argv, '-x', trim(sprintf('%s', cfg.proxy)));
	if (opts.token) {
		let tok = read_token(cfg);
		if (length(tok))
			push(argv, '-H', 'Authorization: Bearer ' + tok);
	}
	return argv;
}

function curl_fetch_text(url, cfg, opts) {
	opts = opts || {};
	let argv = curl_common_args(cfg, opts);
	if (opts.api) {
		push(argv, '-H', 'Accept: application/vnd.github+json');
		push(argv, '-H', 'X-GitHub-Api-Version: 2022-11-28');
	}
	push(argv, '-H', 'User-Agent: wrtupdate/1.0');
	if (!opts.api)
		push(argv, '-H', 'Accept: */*');
	push(argv, '-w', '\n__WRTUPDATE_HTTP__:%{http_code}');
	push(argv, url);
	let r = run_argv(argv);
	let out = r.output || '';
	let marker = '__WRTUPDATE_HTTP__:';
	let pos = rindex(out, marker);
	let http = 0;
	let body = out;
	if (pos >= 0) {
		body = substr(out, 0, pos);
		let code_str = trim(substr(out, pos + length(marker)));
		if (match(code_str, /^[0-9]+/))
			http = int(code_str);
	}
	if (r.code != 0)
		return { ok: false, error: 'network_error', detail: trim(out), http: http };
	if (http < 200 || http >= 300)
		return {
			ok: false,
			error: (http == 403 || http == 429) ? 'api_rate_limited' : ('http_' + http),
			http: http,
			detail: substr(trim(body), 0, 300)
		};
	return { ok: true, body: body, http: http };
}

function curl_fetch_with_mirrors(url, cfg, opts) {
	opts = opts || {};
	let cands = mirror_candidates(cfg, url, opts.asset_name || '', { page_only: opts.page_only ? true : false });
	if (!length(cands))
		return { ok: false, error: 'no_url' };
	let errors = [];
	let last = null;
	for (let c in cands) {
		let res = curl_fetch_text(c.url, cfg, opts);
		res.source = c.source;
		res.url_used = c.url;
		if (res.ok)
			return res;
		push(errors, c.source + ':' + (res.error || 'failed'));
		last = res;
		if (res.http >= 400 && res.http < 500 && res.http != 403 && res.http != 429)
			break;
	}
	if (last)
		last.mirror_errors = errors;
	return last || { ok: false, error: 'network_error', mirror_errors: errors };
}

function fetch_api_release(cfg) {
	let repo = repo_path(cfg);
	if (!length(repo))
		return { ok: false, error: 'repo_not_configured' };

	let include_pre = opt_bool(cfg.include_prerelease, false);
	if (!include_pre) {
		let res = curl_fetch_text(api_endpoint(cfg, '/releases/latest'), cfg, { api: true, token: true, max_time: 45 });
		if (!res.ok) {
			return { ok: false, error: res.error, detail: res.detail, status: res.http };
		}
		let j = null;
		try {
			j = json(res.body);
		} catch (e) {
			return { ok: false, error: 'invalid_api_json', detail: sprintf('%s', e) };
		}
		let rel = normalize_release(j);
		if (!rel)
			return { ok: false, error: 'invalid_release_json' };
		return { ok: true, release: rel };
	}

	let res = curl_fetch_text(api_endpoint(cfg, '/releases?per_page=20'), cfg, { api: true, token: true, max_time: 45 });
	if (!res.ok)
		return { ok: false, error: res.error, detail: res.detail, status: res.http };
	let arr = null;
	try {
		arr = json(res.body);
	} catch (e) {
		return { ok: false, error: 'invalid_api_json', detail: sprintf('%s', e) };
	}
	if (type(arr) == 'object' && arr.tag_name)
		arr = [arr];
	if (type(arr) != 'array')
		return { ok: false, error: 'invalid_release_json' };
	for (let item in arr) {
		if (type(item) != 'object' || item.draft)
			continue;
		let rel = normalize_release(item);
		if (rel)
			return { ok: true, release: rel };
	}
	return { ok: false, error: 'no_release_found' };
}

function html_unescape(s) {
	if (s == null)
		return '';
	let t = sprintf('%s', s);
	t = replace(t, /&amp;/g, '&');
	t = replace(t, /&quot;/g, '"');
	t = replace(t, /&#39;/g, "'");
	t = replace(t, /&lt;/g, '<');
	t = replace(t, /&gt;/g, '>');
	return t;
}

function absolute_web_url(base, href) {
	let h = html_unescape(trim(sprintf('%s', href)));
	if (match(h, /^https?:\/\//))
		return h;
	if (length(h) && substr(h, 0, 1) == '/')
		return base + h;
	return base + '/' + h;
}

function parse_web_asset_links(html, base) {
	let assets = [];
	let seen = {};
	if (!html)
		return assets;
	let matches = match(html, /href="([^"]*\/releases\/download\/[^"]*\/[^"?#\/]+)"/g);
	if (type(matches) != 'array')
		return assets;
	for (let m in matches) {
		let href = type(m) == 'array' ? m[1] : null;
		if (!href)
			continue;
		let path = split(html_unescape(href), '?')[0];
		let parts = split(path, '/');
		let name = html_unescape(parts[length(parts) - 1] || '');
		if (!length(name) || seen[name])
			continue;
		seen[name] = true;
		push(assets, {
			name: name,
			size: null,
			browser_download_url: absolute_web_url(base, href),
			digest: '',
			content_type: ''
		});
	}
	return assets;
}

function web_release_tag(cfg, web) {
	let repo = repo_path(cfg);
	let include_pre = opt_bool(cfg.include_prerelease, false);
	let tag = null;

	/* Use the /releases/latest redirect first; it does not consume API quota. */
	if (!include_pre) {
		let argv = curl_common_args(cfg, { max_time: 30 });
		push(argv, '-o', '/dev/null', '-w', '%{url_effective}');
		push(argv, web + '/' + repo + '/releases/latest');
		let r = run_argv(argv);
		let effective = trim(r.output || '');
		let m = match(effective, /\/releases\/tag\/([^\/?#\s]+)/);
		if (r.code == 0 && m && length(m[1]))
			return { tag: m[1], redirect: effective };
	}

	let page_url = include_pre ? (web + '/' + repo + '/releases') : (web + '/' + repo + '/releases/latest');
	let page = curl_fetch_with_mirrors(page_url, cfg, { max_time: 45, page_only: true });
	if (page.ok) {
		let matches = match(page.body, /\/releases\/tag\/([^"?#\s<]+)/g);
		if (type(matches) == 'array') {
			for (let item in matches) {
				let m = type(item) == 'array' ? match(sprintf('%s', item[0]), /\/releases\/tag\/([^"?#\s<]+)/) : null;
				if (m && length(m[1])) {
					tag = m[1];
					break;
				}
			}
		}
	}
	return tag ? { tag: tag } : { tag: '', error: 'web_tag_not_found' };
}

function fetch_web_release(cfg) {
	let repo = repo_path(cfg);
	if (!length(repo))
		return { ok: false, error: 'repo_not_configured' };
	let web = web_base(cfg);
	let tagres = web_release_tag(cfg, web);
	if (!tagres.tag)
		return { ok: false, error: tagres.error || 'web_tag_not_found' };
	let tag = tagres.tag;

	let expanded_url = web + '/' + repo + '/releases/expanded_assets/' + tag;
	let exp = curl_fetch_with_mirrors(expanded_url, cfg, { max_time: 45, page_only: true });
	let assets = [];
	if (exp.ok)
		assets = parse_web_asset_links(exp.body, web);
	if (!length(assets)) {
		let page = curl_fetch_with_mirrors(web + '/' + repo + '/releases/tag/' + tag, cfg, { max_time: 45, page_only: true });
		if (page.ok)
			assets = parse_web_asset_links(page.body, web);
	}
	if (!length(assets))
		return { ok: false, error: 'web_assets_not_found' };

	return {
		ok: true,
		release: {
			tag_name: tag,
			name: tag,
			published_at: '',
			body: '',
			html_url: web + '/' + repo + '/releases/tag/' + tag,
			prerelease: false,
			draft: false,
			assets: assets,
			source: 'web'
		}
	};
}

function fetch_release(cfg, p, log) {
	let api = fetch_api_release(cfg);
	if (api.ok)
		return { ok: true, source: 'api', release: api.release };
	if (log)
		log_msg(p, sprintf('GitHub API 失败（%s），尝试网页兜底', api.error || 'unknown'));

	let web = fetch_web_release(cfg);
	if (web.ok)
		return { ok: true, source: 'web', release: web.release };

	let hint = '检查网络连接与镜像/代理设置后重试';
	if (api.error == 'api_rate_limited')
		hint = 'GitHub API 已限流，可配置 token_file 或稍后重试；网页兜底也失败';
	else if (api.error == 'repo_not_configured')
		hint = '请先在 /etc/config/wrtupdate 设置 option repo';
	return {
		ok: false,
		error: sprintf('release_fetch_failed: api=%s web=%s', api.error || 'unknown', web.error || 'unknown'),
		hint: hint
	};
}

function fetch_manifest(release, cfg, p) {
	let name = trim(sprintf('%s', cfg.manifest_name || 'wrtupdate.json'));
	if (!length(name))
		name = 'wrtupdate.json';
	let asset = find_asset_by_name(release, name);
	if (!asset)
		return { found: false, valid: false, error: 'manifest_missing' };
	let res = curl_fetch_with_mirrors(asset.browser_download_url || '', cfg, { max_time: 30, asset_name: asset.name });
	if (!res.ok)
		return { found: true, valid: false, error: 'manifest_fetch_failed', detail: res.error };
	let j = null;
	try {
		j = json(res.body);
	} catch (e) {
		return { found: true, valid: false, error: 'manifest_invalid_json', detail: sprintf('%s', e) };
	}
	if (type(j) != 'object')
		return { found: true, valid: false, error: 'manifest_invalid_json' };
	let data = {
		device: j.device ? sprintf('%s', j.device) : '',
		version: j.version != null ? sprintf('%s', j.version) : '',
		asset: j.asset ? sprintf('%s', j.asset) : '',
		sha256: j.sha256 ? sprintf('%s', j.sha256) : '',
		published_at: j.published_at ? sprintf('%s', j.published_at) : '',
		notes: j.notes ? sprintf('%s', j.notes) : ''
	};
	if (!length(data.device))
		return { found: true, valid: false, error: 'manifest_device_missing' };
	if (!length(data.asset))
		return { found: true, valid: false, error: 'manifest_asset_missing' };
	return { found: true, valid: true, data: data };
}

function default_checksum_names(cfg, asset_name) {
	let names = [];
	let raw = opt_str(cfg.checksum_files, DEFAULT_CHECKSUM_FILES);
	for (let x in split(trim(raw), /\s+/)) {
		let n = trim(x);
		if (length(n) && index(names, n) < 0)
			push(names, n);
	}
	let extras = [asset_name + '.sha256', asset_name + '.sha256sum'];
	for (let e in extras)
		if (index(names, e) < 0)
			push(names, e);
	return names;
}

function finalize_checksum(cand, hashes, require_checksum, checksum_errors) {
	if (length(hashes)) {
		let distinct = [];
		for (let h in hashes)
			if (index(distinct, h.sha256) < 0)
				push(distinct, h.sha256);
		cand.checksum_sources = [];
		for (let h in hashes)
			push(cand.checksum_sources, { source: h.source, sha256: h.sha256 });
		cand.sha256 = distinct[0];
		cand.checksum_source = hashes[0].source;
		if (length(distinct) > 1) {
			cand.checksum_conflict = 'checksum_conflict';
			cand.blocked_reason = 'checksum_conflict';
			cand.blocking_error = '不同来源的 SHA-256 不一致，已拒绝升级';
		}
		return;
	}

	cand.sha256 = null;
	cand.checksum_source = 'none';
	cand.checksum_sources = [];
	if (require_checksum) {
		cand.blocked_reason = 'checksum_missing';
		cand.blocking_error = '未找到 SHA-256 校验值；请发布 sha256sums_pretty.txt/sha256sums.txt，或在 /etc/config/wrtupdate 设置 require_checksum=0 后仅做 sysupgrade -T 检查';
		if (checksum_errors && length(checksum_errors))
			cand.blocking_error += ' (' + join(', ', checksum_errors) + ')';
	}
}

function check_digest(expected, actual, require_checksum) {
	let exp = lc(trim(sprintf('%s', expected || '')));
	let act = lc(trim(sprintf('%s', actual || '')));
	if (!length(act))
		return { ok: false, error: 'sha256_unavailable', expected: exp, actual: act };
	if (length(exp)) {
		if (act != exp)
			return { ok: false, error: 'sha256_mismatch', expected: exp, actual: act };
		return { ok: true, error: null, expected: exp, actual: act };
	}
	if (require_checksum)
		return { ok: false, error: 'checksum_missing', expected: exp, actual: act };
	return { ok: true, error: null, expected: exp, actual: act };
}

function attach_checksum(cand, release, cfg, cache, p) {
	let hashes = [];

	let manifest_hash = validate_sha256(cand.manifest_sha256 || '');
	if (length(manifest_hash))
		push(hashes, { source: 'manifest', sha256: manifest_hash });

	let digest_hash = validate_sha256(cand.digest || '');
	if (length(digest_hash))
		push(hashes, { source: 'github_digest', sha256: digest_hash });

	let names = default_checksum_names(cfg, cand.name);
	let checksum_errors = [];
	for (let cfname in names) {
		let asset = find_asset_by_name(release, cfname);
		if (!asset)
			continue;
		let cache_key = 'checksum:' + asset.name;
		let content = cache[cache_key];
		if (content == null) {
			let res = curl_fetch_with_mirrors(asset.browser_download_url || '', cfg, { max_time: 30, asset_name: asset.name });
			if (!res.ok) {
				push(checksum_errors, asset.name + ':' + (res.error || 'fetch_failed'));
				cache[cache_key] = '';
				continue;
			}
			content = res.body;
			cache[cache_key] = content;
		}
		if (!length(content))
			continue;
		let parsed = parse_checksum_text(content);
		let hash = lookup_checksum_for_asset(parsed, cand.name, asset.name);
		if (length(hash))
			push(hashes, { source: 'checksum_file:' + asset.name, sha256: hash });
	}

	finalize_checksum(cand, hashes, opt_bool(cfg.require_checksum, true), checksum_errors);
}

function apply_selection(result, cand, current) {
	result.selected = cand;
	result.needs_selection = false;
	result.downgrade = false;
	let cmp = compare_versions(cand.version, current.version);
	result.version_comparable = (cmp != null);
	if (cmp == null) {
		result.update_available = null;
		result.version_reason = 'incomparable';
	} else if (cmp > 0) {
		result.update_available = true;
		result.version_reason = 'newer';
	} else if (cmp < 0) {
		result.update_available = false;
		result.version_reason = 'older';
		result.downgrade = true;
	} else {
		result.update_available = false;
		result.version_reason = 'same';
	}
	result.latest_version = cand.version || result.release_version || '';
	result.blocked_reason = cand.blocked_reason || null;
	result.blocking_error = cand.blocking_error || null;
	if (cand.manifest_notes && (!result.release || !length(result.release.notes || '')))
		result.notes = cand.manifest_notes;
}

/* ------------------------------------------------------------------------- */
/* state and locking                                                         */
/* ------------------------------------------------------------------------- */

function state_path(p) {
	return p.state_dir + '/state.json';
}

function preview_path(p) {
	return p.state_dir + '/preview.json';
}

function lock_path(p) {
	return p.state_dir + '/task.pid';
}

function pid_alive(pid) {
	if (!match(pid, /^[0-9]+$/))
		return false;
	let st = stat('/proc/' + pid);
	if (!st)
		return false;
	let cmdline = readfile('/proc/' + pid + '/cmdline') || '';
	if (length(cmdline) && index(cmdline, 'wrtupdate') < 0 && index(cmdline, 'ucode') < 0)
		return false;
	return true;
}

function task_running(p) {
	let lp = lock_path(p);
	if (!file_exists(lp))
		return false;
	let pid = trim(readfile(lp) || '');
	if (length(pid) && pid_alive(pid))
		return true;
	unlink(lp);
	return false;
}

function acquire_lock(p) {
	ensure_dir(p.state_dir);
	if (task_running(p))
		return false;
	writefile(lock_path(p), get_pid() + '\n');
	return true;
}

function release_lock(p) {
	let lp = lock_path(p);
	let own = trim(readfile(lp) || '');
	let mine = get_pid();
	if (!length(own) || own == mine)
		unlink(lp);
}

function load_state(p) {
	let j = read_json_file(state_path(p));
	return type(j) == 'object' ? j : null;
}

function save_state(p, st) {
	if (type(st) == 'object')
		st.updated_at = time();
	return write_json_atomic(state_path(p), st);
}

function base_state(cfg, p) {
	let device = detect_device(cfg, p);
	let cur = detect_current_version(cfg, p);
	return {
		schema: 1,
		phase: 'idle',
		phase_started_at: null,
		updated_at: time(),
		task: null,
		running: false,
		last_check: null,
		last_check_text: '',
		current_version: cur.version,
		current_version_raw: cur.raw,
		current_version_source: cur.source,
		device: device_summary(device),
		config: config_summary(cfg),
		release: null,
		release_source: null,
		release_version: '',
		latest_version: '',
		update_available: null,
		version_comparable: false,
		version_reason: null,
		downgrade: false,
		scheme: cfg.scheme || 'auto',
		scheme_used: null,
		candidates: [],
		rejected: [],
		selected: null,
		remembered: null,
		needs_selection: false,
		blocked_reason: null,
		blocking_error: null,
		error: null,
		hint: null,
		download: null,
		download_path: null,
		download_source: null,
		download_url: null,
		applied_at: null,
		notes: ''
	};
}

function merge_live_status(st, cfg, p) {
	let device = detect_device(cfg, p);
	let cur = detect_current_version(cfg, p);
	st.device = device_summary(device);
	st.current_version = cur.version;
	st.current_version_raw = cur.raw;
	st.current_version_source = cur.source;
	st.config = config_summary(cfg);
	st.scheme = cfg.scheme || 'auto';
	st.remembered = load_selection(p);
	st.running = task_running(p);
	if (!st.running && index(['checking', 'downloading', 'verifying', 'precheck', 'applying'], st.phase) >= 0) {
		st.phase = 'error';
		if (!st.error)
			st.error = 'task_interrupted';
	}
	st.log_tail = log_tail(p, 120);
	let pv = read_json_file(preview_path(p));
	st.preview = type(pv) == 'object' ? pv : null;
	return st;
}

function safe_asset_name(name) {
	let n = sprintf('%s', name || '');
	if (!length(n) || index(n, '/') >= 0 || index(n, '\\') >= 0 || index(n, '..') >= 0)
		return '';
	if (!match(n, /^[A-Za-z0-9._+-]+$/))
		return '';
	return n;
}

function image_path(p, asset_name) {
	let safe = safe_asset_name(asset_name);
	if (!length(safe))
		return '';
	return p.state_dir + '/' + safe;
}

function cleanup_part_files(p) {
	let parts = glob(p.state_dir + '/*.part');
	if (type(parts) == 'array')
		for (let f in parts)
			unlink(f);
}

function cleanup_image(p, asset_name) {
	let path = image_path(p, asset_name);
	if (length(path))
		unlink(path);
	let parts = glob(p.state_dir + '/' + (asset_name || '') + '.part');
	if (type(parts) == 'array')
		for (let f in parts)
			unlink(f);
}

function candidate_still_valid(cand, cfg, device) {
	if (!cand || !cand.name)
		return { ok: false, error: 'no_selected_candidate' };
	let safe = safe_asset_name(cand.name);
	if (!length(safe))
		return { ok: false, error: 'invalid_asset_name' };
	let cls = classify_asset_name(cand.name, cfg);
	if (!cls.ok)
		return { ok: false, error: 'asset_rejected:' + cls.reason };
	/* Device mismatch is no longer a hard rejection here: all release assets
	 * are listed and the user may explicitly select another device/config.
	 * Automatic tasks still only auto-download / auto-apply device matches. */
	if (!asset_extra_match(cand.name, cfg))
		return { ok: false, error: 'asset_match_mismatch' };
	let scheme = cand.scheme || '';
	if (scheme == 'regex') {
		let rr = asset_matches_regex(cand.name, cfg);
		if (!rr.ok)
			return { ok: false, error: rr.error || 'asset_regex_mismatch' };
	} else if (scheme == 'filename') {
		if (cfg.asset_regex && length(trim(sprintf('%s', cfg.asset_regex)))) {
			let rr = asset_matches_regex(cand.name, cfg);
			if (!rr.ok)
				return { ok: false, error: rr.error || 'asset_regex_mismatch' };
		} else if (index(lc(cand.name), 'sysupgrade') < 0) {
			return { ok: false, error: 'missing_sysupgrade' };
		}
	}
	return { ok: true, error: null };
}

/* ------------------------------------------------------------------------- */
/* update check                                                              */
/* ------------------------------------------------------------------------- */

function summarize_release(rel) {
	if (!rel)
		return null;
	return {
		tag: rel.tag_name || '',
		name: rel.name || '',
		published_at: rel.published_at || '',
		body: rel.body || '',
		notes: rel.body || '',
		html_url: rel.html_url || '',
		prerelease: rel.prerelease ? true : false,
		asset_count: length(rel.assets || []),
		source: rel.source || 'api'
	};
}

function check_impl(cfg, p, opts) {
	opts = opts || {};
	let save = opts.save_state !== false;
	let task = opts.task || 'check';
	let prev = load_state(p);
	let state = base_state(cfg, p);
	state.task = task;
	state.phase = 'checking';
	state.running = true;
	state.error = null;
	state.hint = null;
	if (save)
		save_state(p, state);
	log_msg(p, sprintf('开始检查更新: scheme=%s repo=%s', state.scheme, cfg.repo || '(未配置)'));

	let device = detect_device(cfg, p);
	let current = detect_current_version(cfg, p);
	let remembered = load_selection(p);
	state.device = device_summary(device);
	state.remembered = remembered;
	state.current_version = current.version;
	state.current_version_raw = current.raw;
	state.current_version_source = current.source;

	let rel_res = fetch_release(cfg, p, true);
	if (!rel_res.ok) {
		let err_state = prev ? merge_obj(prev, {}) : state;
		err_state.phase = 'error';
		err_state.task = task;
		err_state.running = false;
		err_state.error = rel_res.error;
		err_state.hint = rel_res.hint || null;
		err_state.last_check = prev && prev.last_check ? prev.last_check : null;
		err_state.last_check_error = time();
		err_state.device = device_summary(device);
		err_state.current_version = current.version;
		err_state.current_version_raw = current.raw;
		err_state.current_version_source = current.source;
		err_state.config = config_summary(cfg);
		err_state.remembered = remembered;
		err_state.log_tail = log_tail(p, 120);
		if (save)
			save_state(p, err_state);
		log_msg(p, '检查失败: ' + rel_res.error);
		return err_state;
	}

	let rel = rel_res.release;
	rel.source = rel_res.source;
	state.release = summarize_release(rel);
	state.release_source = rel_res.source;
	state.notes = rel.body || '';
	let relver = extract_version_from_tag(rel.tag_name, cfg);
	state.release_version = relver.version || '';

	let manifest_info = { found: false, valid: false, error: 'manifest_missing' };
	if (lc(trim(cfg.scheme || 'auto')) == 'manifest' || lc(trim(cfg.scheme || 'auto')) == 'auto') {
		manifest_info = fetch_manifest(rel, cfg, p);
	}
	let sel = select_from_release(rel, cfg, device, manifest_info, p);
	state.scheme_used = sel.scheme_used;
	state.candidates = sel.candidates;
	state.rejected = sel.rejected;
	state.manifest_found = manifest_info.found ? true : false;
	state.manifest_used = sel.manifest ? true : false;
	state.manifest_error = (manifest_info.found && !manifest_info.valid) ? (manifest_info.error || 'manifest_invalid') : null;
	state.selection_hint = null;

	let cache = {};
	for (let cand in state.candidates)
		attach_checksum(cand, rel, cfg, cache, p);

	let cand_all = state.candidates;
	if (sel.error) {
		state.error = sel.error;
		state.hint = '请检查设备/资产匹配配置，或查看候选与排除原因列表';
	} else if (!length(cand_all)) {
		state.error = sel.reason || 'no_matching_asset';
		state.hint = '未找到可用的固件资产；可在 /etc/config/wrtupdate 设置 asset_match 或 asset_regex';
	} else {
		let preserved = opts.preserve_selection || '';
		let choice = choose_candidate(cand_all, cfg, device, preserved, remembered);
		let chosen = choice.candidate;
		let chosen_source = choice.source;
		let dev_matches = choice.device_matches;
		if (chosen) {
			apply_selection(state, chosen, current);
			if (state.selected && state.selected.version && !state.latest_version)
				state.latest_version = state.selected.version;
			if (save && chosen_source == 'remembered') {
				let rec = build_selection_record(cfg, device, chosen);
				if (rec && save_selection(p, rec))
					state.remembered = rec;
			}
		} else {
			let latest_cand = pick_latest_candidate(cand_all);
			state.needs_selection = true;
			state.selected = null;
			state.update_available = null;
			state.latest_version = (latest_cand && latest_cand.version) ? latest_cand.version : (state.release_version || '');
			state.error = null;
			if (dev_matches == 0 && length(device.identifiers)) {
				state.version_reason = 'no_device_match_candidates';
				state.hint = '当前识别设备未匹配到候选固件，已列出全部候选固件，请手动选择';
			} else if (dev_matches > 1 || length(cand_all) > 1) {
				state.version_reason = 'multiple_candidates';
				state.hint = '匹配到多个候选固件，请先在页面选择要升级的固件';
			} else {
				state.version_reason = 'manual_selection_required';
				state.hint = '请先在页面选择要升级的固件';
			}
		}
	}

	if (state.selected && state.selected.manifest_used) {
		if (state.selected.manifest_notes && length(state.selected.manifest_notes))
			state.notes = state.selected.manifest_notes;
		if (sel.manifest && sel.manifest.data && sel.manifest.data.published_at && state.release && !length(state.release.published_at))
			state.release.published_at = sel.manifest.data.published_at;
	}

	/* Preserve an already downloaded image when it still targets the same asset. */
	if (save && prev && prev.selected && state.selected &&
	    prev.selected.name == state.selected.name && prev.download) {
		let ipath = image_path(p, state.selected.name);
		if (length(ipath) && file_exists(ipath) && stat(ipath).size > 0) {
			state.download = {
				path: ipath,
				size: stat(ipath).size,
				verified: false,
				sha256: null,
				downloaded_at: prev.download.downloaded_at || null,
				verified_at: null,
				source: prev.download.source || prev.download_source || null,
				url_used: prev.download.url_used || prev.download_url || null
			};
			state.download_path = ipath;
			state.download_source = state.download.source;
			state.download_url = state.download.url_used;
		}
	}
	if (save && prev && prev.download && prev.download.path &&
	    (!state.download || prev.download.path != state.download.path)) {
		let old_path = prev.download.path;
		if (length(old_path) && index(old_path, p.state_dir + '/') == 0)
			unlink(old_path);
	}
	if (save)
		cleanup_part_files(p);

	state.last_check = time();
	state.last_check_text = format_time(state.last_check);
	state.phase = state.error ? 'error' : (opts.in_progress ? 'checking' : 'idle');
	state.running = false;
	state.task = task;
	state.log_tail = log_tail(p, 120);
	if (state.selected && state.selected.blocked_reason) {
		state.blocked_reason = state.selected.blocked_reason;
		state.blocking_error = state.selected.blocking_error;
	}
	if (save)
		save_state(p, state);
	if (state.error)
		log_msg(p, '检查结束但有错误: ' + state.error);
	else if (state.needs_selection)
		log_msg(p, sprintf('检查完成: 需要从 %d 个候选中选择', length(cand_all)));
	else if (state.selected)
		log_msg(p, sprintf('检查完成: 当前=%s 候选=%s 更新=%s%s',
			state.current_version || '?', state.selected.version || '?',
			state.version_reason || '?',
			state.blocked_reason ? (' blocked=' + state.blocked_reason) : ''));
	return state;
}

/* ------------------------------------------------------------------------- */
/* download / verify / precheck / apply                                      */
/* ------------------------------------------------------------------------- */

function head_content_length(url, cfg) {
	let argv = curl_common_args(cfg, { max_time: 30 });
	push(argv, '-H', 'User-Agent: wrtupdate/1.0');
	push(argv, '-I', url);
	let r = run_argv(argv);
	let out = r.output || '';
	let m = match(out, /[Cc]ontent-[Ll]ength:[ \t]*([0-9]+)/);
	return (m && length(m[1])) ? int(m[1]) : 0;
}

function cleanup_download_control(p) {
	for (let suffix in ['.pid', '.child', '.rc', '.err']) {
		let f = p.state_dir + '/download' + suffix;
		if (file_exists(f))
			unlink(f);
	}
}

function fail_task(p, state, message, cleanup_cand_name) {
	if (cleanup_cand_name)
		cleanup_image(p, cleanup_cand_name);
	else if (state && state.selected && state.selected.name)
		cleanup_image(p, state.selected.name);
	cleanup_download_control(p);
	if (state) {
		state.phase = 'error';
		state.phase_started_at = time();
		state.error = message;
		state.download = null;
		state.download_path = null;
		state.download_source = null;
		state.download_url = null;
		state.running = false;
		state.log_tail = log_tail(p, 120);
		save_state(p, state);
	}
	log_msg(p, '失败: ' + message);
}

function free_space_bytes(path) {
	let r = run_argv(['df', '-kP', path]);
	if (r.code != 0)
		return -1;
	let lines = split(replace(r.output || '', /\r\n?/g, '\n'), '\n');
	for (let i = length(lines) - 1; i >= 0; i--) {
		let line = trim(lines[i]);
		if (!length(line) || index(line, 'Filesystem') >= 0)
			continue;
		let m = match(line, /^(\S+)\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)\s+([0-9]+)%/);
		if (m)
			return int(m[4]) * 1024;
	}
	return -1;
}

function relax_missing_checksum(cand, cfg) {
	if (cand && cand.blocked_reason == 'checksum_missing' && !opt_bool(cfg.require_checksum, true)) {
		cand.blocked_reason = null;
		cand.blocking_error = null;
		cand.sha256 = null;
		cand.checksum_source = 'none';
		cand.checksum_sources = [];
	}
}

function download_impl(cfg, p, state, cand, task) {
	relax_missing_checksum(cand, cfg);
	let valid = candidate_still_valid(cand, cfg, detect_device(cfg, p));
	if (!valid.ok) {
		fail_task(p, state, '候选校验失败: ' + valid.error, cand ? cand.name : null);
		return false;
	}
	if (cand.blocked_reason) {
		fail_task(p, state, '候选被阻止: ' + (cand.blocking_error || cand.blocked_reason), cand.name);
		return false;
	}
	let safe = safe_asset_name(cand.name);
	if (!length(safe)) {
		fail_task(p, state, '非法资产文件名', cand.name);
		return false;
	}
	let url_opts = mirror_candidates(cfg, cand.download_url || '', cand.name, {});
	if (!length(url_opts)) {
		fail_task(p, state, '缺少资产下载地址', cand.name);
		return false;
	}

	let size = cand.size && int(cand.size) > 0 ? int(cand.size) : 0;
	let head_tried = [];
	if (!size) {
		for (let u in url_opts) {
			size = head_content_length(u.url, cfg);
			if (size > 0)
				break;
			push(head_tried, u.source);
		}
	}
	if (!size || size <= 0) {
		fail_task(p, state, sprintf('无法确定资产大小，放弃下载（已尝试: %s）', join(', ', head_tried)), cand.name);
		return false;
	}

	let free = free_space_bytes(p.state_dir);
	if (free < 0) {
		fail_task(p, state, '无法读取 /tmp 可用空间', cand.name);
		return false;
	}
	let need = size + 1024 * 1024;
	if (free < need) {
		fail_task(p, state, sprintf('空间不足: 需要 %d 字节，/tmp 可用 %d 字节', need, free), cand.name);
		return false;
	}

	let target = image_path(p, cand.name);
	let part = target + '.part';
	cleanup_image(p, cand.name);
	cleanup_download_control(p);

	let started = time();
	state.selected = cand;
	state.phase = 'downloading';
	state.phase_started_at = started;
	state.task = task || 'download';
	state.running = true;
	state.error = null;
	state.blocked_reason = cand.blocked_reason || null;
	state.blocking_error = cand.blocking_error || null;
	state.download = {
		path: target,
		size: size,
		received: 0,
		percent: 0,
		rate_bps: 0,
		eta_seconds: null,
		started_at: started,
		updated_at: started,
		verified: false,
		sha256: null,
		downloaded_at: null,
		verified_at: null,
		source: url_opts[0].source,
		url_used: url_opts[0].url,
		attempt: 1,
		attempts_total: length(url_opts),
		attempts: []
	};
	state.download_path = target;
	state.download_source = url_opts[0].source;
	state.download_url = url_opts[0].url;
	save_state(p, state);
	log_msg(p, sprintf('开始下载 %s (%d 字节)', cand.name, size));

	let pidfile = p.state_dir + '/download.pid';
	let childfile = p.state_dir + '/download.child';
	let rcfile = p.state_dir + '/download.rc';
	let errfile = p.state_dir + '/download.err';

	let tried = [];
	let curl_rc = -1;
	let final_source = url_opts[0].source;
	let final_url = url_opts[0].url;
	let attempt_idx = 0;
	while (attempt_idx < length(url_opts)) {
		let cur = url_opts[attempt_idx];
		curl_rc = -1;
		final_source = cur.source;
		final_url = cur.url;
		cleanup_download_control(p);
		unlink(part);
		state.download = {
			path: target,
			size: size,
			received: 0,
			percent: 0,
			rate_bps: 0,
			eta_seconds: null,
			started_at: started,
			updated_at: time(),
			verified: false,
			sha256: null,
			downloaded_at: null,
			verified_at: null,
			source: cur.source,
			url_used: cur.url,
			attempt: attempt_idx + 1,
			attempts_total: length(url_opts),
			attempts: tried
		};
		state.download_source = cur.source;
		state.download_url = cur.url;
		save_state(p, state);
		log_msg(p, sprintf('下载尝试 %d/%d: %s', attempt_idx + 1, length(url_opts), cur.source));

		let argv = ['curl', '-fsSL', '--connect-timeout', '20', '--retry', '2', '--retry-delay', '3',
			'--speed-time', '60', '--speed-limit', '1024', '--max-time', '3600', '-o', part];
		if (cfg.proxy && length(trim(sprintf('%s', cfg.proxy))))
			push(argv, '-x', trim(sprintf('%s', cfg.proxy)));
		push(argv, '-H', 'User-Agent: wrtupdate/1.0');
		push(argv, cur.url);
		let curl_cmd = '';
		for (let i = 0; i < length(argv); i++)
			curl_cmd += (i ? ' ' : '') + shellquote(argv[i]);
		let script = 'echo $$ > ' + shellquote(pidfile) +
			'; ' + curl_cmd + ' 2>' + shellquote(errfile) +
			' & cpid=$!; echo $cpid > ' + shellquote(childfile) +
			'; wait $cpid; echo $? > ' + shellquote(rcfile);
		run_shell_string('/bin/sh -c ' + shellquote(script) + ' >/dev/null 2>&1 </dev/null &');

		let attempt_start = time();
		let last_log_pct = -10;
		let last_persist = 0;
		while (true) {
			if (file_exists(rcfile)) {
				curl_rc = int(trim(readfile(rcfile) || '-1'));
				break;
			}
			let stp = stat(part);
			let recv = (stp && stp.type == 'file') ? int(stp.size) : 0;
			let elapsed = time() - attempt_start;
			let pct = size > 0 ? int(recv * 100 / size) : 0;
			if (pct > 100)
				pct = 100;
			let rate = elapsed > 0 ? int(recv / elapsed) : 0;
			let eta = (rate > 0 && size > recv) ? int((size - recv) / rate) : null;
			state.download.received = recv;
			state.download.percent = pct;
			state.download.rate_bps = rate;
			state.download.eta_seconds = eta;
			state.download.updated_at = time();
			if (pct >= last_log_pct + 10 && pct < 100) {
				log_msg(p, sprintf('下载进度: %d%% (%d/%d 字节, %d B/s)', pct, recv, size, rate));
				last_log_pct = pct;
			}
			if (time() - last_persist >= 1) {
				save_state(p, state);
				last_persist = time();
			}
			if (elapsed > 3600) {
				let cpid = trim(readfile(childfile) || '');
				if (match(cpid, /^[0-9]+$/))
					run_argv(['kill', cpid]);
				curl_rc = -2;
				break;
			}
			sleep(500);
		}
		if (curl_rc == 0)
			break;
		let err = file_exists(errfile) ? trim(readfile(errfile) || '') : '';
		if (length(err))
			log_msg(p, 'curl: ' + substr(err, 0, 500));
		push(tried, sprintf('%s(curl=%d)', cur.source, curl_rc));
		state.download.attempts = tried;
		unlink(part);
		cleanup_download_control(p);
		attempt_idx++;
		if (attempt_idx < length(url_opts))
			log_msg(p, sprintf('来源 %s 下载失败，切换下一个来源', cur.source));
	}
	if (curl_rc != 0) {
		unlink(part);
		cleanup_download_control(p);
		let summary = length(tried) ? join(', ', tried) : 'no_source';
		fail_task(p, state, sprintf('下载失败（所有来源均失败: %s）', summary), cand.name);
		return false;
	}
	cleanup_download_control(p);
	state.download.attempts = tried;
	let st = stat(part);
	if (!st || st.type != 'file' || st.size <= 0) {
		unlink(part);
		fail_task(p, state, '下载文件为空或不存在', cand.name);
		return false;
	}
	if (size && int(st.size) != int(size)) {
		unlink(part);
		fail_task(p, state, sprintf('下载大小不一致: 期望 %d，实际 %d', size, int(st.size)), cand.name);
		return false;
	}
	rename(part, target);
	let fst = stat(target);
	if (!fst || fst.type != 'file' || fst.size <= 0) {
		unlink(target);
		fail_task(p, state, '下载文件落盘失败', cand.name);
		return false;
	}
	state.phase = 'downloaded';
	state.phase_started_at = time();
	state.download = {
		path: target,
		size: fst.size,
		received: int(fst.size),
		percent: 100,
		rate_bps: state.download ? (state.download.rate_bps || 0) : 0,
		eta_seconds: 0,
		started_at: started,
		updated_at: time(),
		verified: false,
		sha256: null,
		downloaded_at: time(),
		verified_at: null,
		source: final_source,
		url_used: final_url,
		attempt: attempt_idx + 1,
		attempts_total: length(url_opts),
		attempts: tried
	};
	state.download_path = target;
	state.download_source = final_source;
	state.download_url = final_url;
	state.running = false;
	state.log_tail = log_tail(p, 120);
	save_state(p, state);
	log_msg(p, sprintf('下载完成: %s (%d 字节)', cand.name, fst.size));
	return true;
}

function compute_sha256(path) {
	let r = run_argv(['sha256sum', path]);
	if (r.code != 0)
		return '';
	let m = match(trim(r.output || ''), /^([0-9a-fA-F]{64})/);
	return m ? lc(m[1]) : '';
}

function verify_impl(cfg, p, state, task) {
	let cand = state.selected;
	relax_missing_checksum(cand, cfg);
	if (!cand) {
		fail_task(p, state, '尚未选择候选固件', null);
		return false;
	}
	let valid = candidate_still_valid(cand, cfg, detect_device(cfg, p));
	if (!valid.ok) {
		fail_task(p, state, '候选校验失败: ' + valid.error, cand.name);
		return false;
	}
	if (cand.blocked_reason == 'checksum_conflict') {
		fail_task(p, state, cand.blocking_error || '校验值冲突', cand.name);
		return false;
	}
	if (cand.blocked_reason == 'manifest_invalid_sha256') {
		fail_task(p, state, cand.blocking_error || 'manifest sha256 无效', cand.name);
		return false;
	}
	let require = opt_bool(cfg.require_checksum, true);
	if (require && !cand.sha256) {
		fail_task(p, state, cand.blocking_error || '缺少校验值，拒绝校验/升级', cand.name);
		return false;
	}

	let ipath = image_path(p, cand.name);
	if (!length(ipath) || !file_exists(ipath)) {
		fail_task(p, state, '固件文件尚未下载或已不存在', cand.name);
		return false;
	}

	state.phase = 'verifying';
	state.phase_started_at = time();
	state.task = task || 'verify';
	state.running = true;
	state.error = null;
	save_state(p, state);
	log_msg(p, sprintf('开始校验 %s', cand.name));

	let st = stat(ipath);
	if (!st || st.type != 'file' || st.size <= 0) {
		fail_task(p, state, '固件文件为空', cand.name);
		return false;
	}
	if (cand.size && int(cand.size) > 0 && int(st.size) != int(cand.size)) {
		fail_task(p, state, sprintf('文件大小不一致: 期望 %d，实际 %d', int(cand.size), int(st.size)), cand.name);
		return false;
	}

	let actual = compute_sha256(ipath);
	if (!length(actual)) {
		fail_task(p, state, '无法计算固件 SHA-256（sha256sum 失败）', cand.name);
		return false;
	}
	let digest = check_digest(cand.sha256, actual, require);
	if (!digest.ok) {
		if (digest.error == 'sha256_mismatch')
			fail_task(p, state, sprintf('SHA-256 校验失败: 期望 %s，实际 %s', digest.expected, digest.actual), cand.name);
		else
			fail_task(p, state, '缺少校验值，拒绝校验/升级', cand.name);
		return false;
	}
	if (!cand.sha256 && !require) {
		log_msg(p, '警告: 未配置 require_checksum=0 以外校验值，仅依赖 sysupgrade -T 格式检查');
	}

	state.phase = 'verified';
	state.phase_started_at = time();
	state.download = {
		path: ipath,
		size: st.size,
		received: int(st.size),
		percent: 100,
		verified: true,
		sha256: actual,
		downloaded_at: state.download ? (state.download.downloaded_at || null) : null,
		verified_at: time(),
		source: state.download ? (state.download.source || null) : null,
		url_used: state.download ? (state.download.url_used || null) : null
	};
	state.download_path = ipath;
	state.running = false;
	state.log_tail = log_tail(p, 120);
	save_state(p, state);
	log_msg(p, sprintf('校验通过: %s (%s)', cand.name, actual));
	return true;
}

function sysupgrade_help(cfg, p) {
	let r = run_argv([p.sysupgrade, '--help']);
	return r.output || '';
}

function keep_config_supported(p) {
	let h = sysupgrade_help(null, p);
	if (match(h, /(^|\s)-n(\s|,|$)/))
		return true;
	if (match(h, /(do not|don't|without)\s+preserv/i))
		return true;
	return false;
}

function precheck_impl(cfg, p, state, task) {
	let cand = state.selected;
	if (!cand) {
		fail_task(p, state, '尚未选择候选固件', null);
		return false;
	}
	let ipath = image_path(p, cand.name);
	if (!length(ipath) || !file_exists(ipath)) {
		fail_task(p, state, '固件文件尚未校验或不存在', cand.name);
		return false;
	}

	state.phase = 'precheck';
	state.phase_started_at = time();
	state.task = task || 'upgrade';
	state.running = true;
	state.error = null;
	save_state(p, state);
	log_msg(p, '执行 sysupgrade -T 预检');

	let r = run_argv([p.sysupgrade, '-T', ipath]);
	if (length(r.output))
		log_msg(p, 'sysupgrade -T: ' + substr(trim(r.output), 0, 1500));
	if (r.code != 0) {
		fail_task(p, state, sprintf('sysupgrade -T 预检失败（退出码 %d），镜像不会被写入', r.code), cand.name);
		return false;
	}
	state.phase = 'prechecked';
	state.phase_started_at = time();
	state.running = false;
	save_state(p, state);
	log_msg(p, 'sysupgrade -T 预检通过');
	return true;
}

function release_wan_for_upgrade(cfg, p) {
	if (!opt_bool(cfg.release_wan_before_upgrade, true))
		return '';
	let iface = trim(sprintf('%s', cfg.wan_interface || 'wan'));
	if (!length(iface))
		return '';
	let r = run_argv([p.ifdown, iface]);
	let out = trim(sprintf('%s', r.output || ''));
	if (r.code != 0) {
		log_msg(p, sprintf('升级前断开 WAN 接口 %s 失败（退出码 %d）：%s', iface, r.code, substr(out, 0, 300)));
		return '';
	}
	log_msg(p, sprintf('升级前已断开 WAN 接口 %s，等待释放 PPPoE 会话', iface));
	if (length(out))
		log_msg(p, 'ifdown: ' + substr(out, 0, 300));
	sleep(4000);
	return iface;
}

function restore_wan_after_failed_upgrade(p, iface) {
	if (!length(iface))
		return;
	let r = run_argv([p.ifup, iface]);
	log_msg(p, sprintf('sysupgrade 未进入写入阶段，已尝试重新拉起 WAN 接口 %s（退出码 %d）', iface, r.code));
}

function sysupgrade_reached_stage2(output, code) {
	let out = sprintf('%s', output || '');
	if (code == 0 || code < 0)
		return true;
	if (index(out, 'Commencing upgrade') >= 0)
		return true;
	if (index(out, 'ubus call system sysupgrade') >= 0)
		return true;
	return false;
}

function build_sysupgrade_args(cfg, p, ipath, opts) {
	opts = opts || {};
	let args = [p.sysupgrade];
	let keep = opt_bool(cfg.keep_config, true);
	if (opts.no_keep)
		keep = false;
	if (!keep)
		push(args, '-n');
	if (opts.skip_unchanged)
		push(args, '-u');
	if (opts.backup_packages)
		push(args, '-k');
	if (opts.force)
		push(args, '--force');
	push(args, ipath);
	return { args: args, keep: keep };
}

function apply_impl(cfg, p, state, task, opts) {
	opts = opts || {};
	let cand = state.selected;
	if (!cand) {
		fail_task(p, state, '尚未选择候选固件', null);
		return false;
	}
	let ipath = image_path(p, cand.name);
	if (!length(ipath) || !file_exists(ipath)) {
		fail_task(p, state, '固件文件不存在，无法刷写', cand.name);
		return false;
	}

	let plan = build_sysupgrade_args(cfg, p, ipath, opts);
	let args = plan.args;
	let keep = plan.keep;
	if (!keep && !keep_config_supported(p)) {
		fail_task(p, state, '当前固件的 sysupgrade 不支持 -n（不保留配置），已拒绝刷写', cand.name);
		return false;
	}

	state.phase = 'applying';
	state.phase_started_at = time();
	state.task = task || 'upgrade';
	state.running = true;
	state.error = null;
	save_state(p, state);
	log_msg(p, '开始执行 sysupgrade' + (keep ? '（保留配置）' : '（不保留配置）'));
	let released_wan = release_wan_for_upgrade(cfg, p);

	let r = run_argv(args);
	let out = sprintf('%s', r.output || '');
	if (length(trim(out)))
		log_msg(p, 'sysupgrade: ' + substr(trim(out), 0, 1500));
	if (sysupgrade_reached_stage2(out, r.code)) {
		if (r.code != 0)
			log_msg(p, sprintf('sysupgrade 已进入后台写入阶段（返回码 %d，按正常重启流程处理，不清理已下载镜像）', r.code));
		state.phase = 'applied';
		state.phase_started_at = time();
		state.applied_at = time();
		state.running = false;
		state.log_tail = log_tail(p, 120);
		save_state(p, state);
		log_msg(p, 'sysupgrade 已触发，系统即将重启');
		return true;
	}
	restore_wan_after_failed_upgrade(p, released_wan);
	fail_task(p, state, sprintf('sysupgrade 执行失败（退出码 %d）', r.code), cand.name);
	return false;
}

function check_version_gate(cfg, state, force) {
	let cand = state.selected;
	let current = state.current_version || '';
	if (!cand) {
		return { ok: false, error: 'no_selected_candidate' };
	}
	let cmp = compare_versions(cand.version, current);
	if (force)
		return { ok: true, comparison: cmp };
	if (cmp == null) {
		return {
			ok: false,
			error: 'version_incomparable',
			message: '无法可靠比较当前版本与候选版本，已禁止自动刷写；确认无误后请使用 --force 显式强制'
		};
	}
	if (cmp < 0 && !opt_bool(cfg.allow_downgrade, false)) {
		return {
			ok: false,
			error: 'downgrade_refused',
			message: '候选版本低于当前版本，禁止降级；如确需降级请设置 allow_downgrade=1 或使用 --force'
		};
	}
	if (cmp == 0) {
		return {
			ok: false,
			error: 'already_current',
			message: '当前已是最新版本；如需重新刷写同一版本请使用 --force'
		};
	}
	return { ok: true, comparison: cmp };
}

function upgrade_impl(cfg, p, state, opts) {
	opts = opts || {};
	let force = opts.force ? true : false;
	let task = 'upgrade';
	let prev = load_state(p);
	let preserved = prev && prev.selected && prev.selected.name ? prev.selected.name : '';

	state = check_impl(cfg, p, {
		task: task,
		in_progress: true,
		preserve_selection: preserved,
		save_state: true
	});
	if (state.error) {
		fail_task(p, state, state.error, null);
		return false;
	}
	if (!state.selected) {
		fail_task(p, state, state.needs_selection ? '存在多个候选固件，请先在页面选择要升级的资产' : '没有可升级的候选固件', null);
		return false;
	}
	let cand = state.selected;
	if (cand.blocked_reason) {
		fail_task(p, state, cand.blocking_error || ('候选被阻止: ' + cand.blocked_reason), cand.name);
		return false;
	}

	state = merge_obj(load_state(p) || state, state);
	let gate = check_version_gate(cfg, state, force);
	if (!gate.ok) {
		fail_task(p, state, gate.message || gate.error, null);
		return false;
	}

	/* Prepare/verify the image. */
	let ipath = image_path(p, cand.name);
	let have = length(ipath) && file_exists(ipath) && stat(ipath).size > 0;
	if (!have) {
		if (!download_impl(cfg, p, state, cand, task))
			return false;
	}
	state = load_state(p) || state;
	state.selected = cand;
	if (!verify_impl(cfg, p, state, task))
		return false;
	state = load_state(p) || state;
	if (!precheck_impl(cfg, p, state, task))
		return false;
	state = load_state(p) || state;
	return apply_impl(cfg, p, state, task, opts);
}

/* ------------------------------------------------------------------------- */
/* public CLI commands                                                       */
/* ------------------------------------------------------------------------- */

function backup_impl(cfg, p, opts) {
	opts = opts || {};
	ensure_dir(p.state_dir);
	let t = localtime(time());
	let stamp = sprintf('%04d%02d%02d-%02d%02d%02d',
		t.year, t.mon, t.mday, t.hour, t.min, t.sec);
	let out = trim(sprintf('%s', opts.output || ''));
	if (!length(out))
		out = p.state_dir + '/backup-' + stamp + '.tar.gz';
	ensure_dir(dirname(out));
	if (file_exists(out))
		unlink(out);

	let r = run_argv([p.sysupgrade, '--create-backup', out]);
	if (r.code != 0) {
		if (file_exists(out))
			unlink(out);
		return {
			ok: false,
			error: 'backup_failed',
			detail: substr(trim(r.output || ''), 0, 500)
		};
	}
	let st = stat(out);
	if (!st || st.type != 'file' || st.size <= 0) {
		if (file_exists(out))
			unlink(out);
		return { ok: false, error: 'backup_empty' };
	}
	let res = {
		ok: true,
		path: out,
		name: basename(out),
		size: int(st.size),
		created_at: time()
	};
	if (opts.base64) {
		if (st.size > 2 * 1024 * 1024)
			return { ok: false, error: 'backup_too_large' };
		let enc = run_shell_string('base64 ' + shellquote(out) + ' 2>/dev/null');
		if (enc.code != 0) {
			res.ok = false;
			res.error = 'base64_failed';
			res.detail = substr(trim(enc.output || ''), 0, 200);
			return res;
		}
		let b64 = replace(enc.output || '', /[^A-Za-z0-9+\/=]/g, '');
		if (!length(b64)) {
			res.ok = false;
			res.error = 'base64_failed';
			return res;
		}
		res.base64 = b64;
	}
	return res;
}

function cmd_backup(p, opts) {
	let cfg = load_config(p);
	let res = backup_impl(cfg, p, opts || {});
	printf('%J\n', res);
	return res.ok ? 0 : 1;
}

function cmd_status(p) {
	let cfg = load_config(p);
	let st = load_state(p);
	if (!st)
		st = base_state(cfg, p);
	st = merge_live_status(st, cfg, p);
	printf('%J\n', st);
}

function cmd_check(p, opts) {
	opts = opts || {};
	if (!acquire_lock(p)) {
		let st = merge_live_status(base_state(load_config(p), p), load_config(p), p);
		st.phase = 'error';
		st.error = 'task_busy';
		printf('%J\n', st);
		return 1;
	}
	let cfg = load_config(p);
	let st = check_impl(cfg, p, { task: 'check' });
	st.task = null;
	st.running = false;
	st.log_tail = log_tail(p, 120);
	save_state(p, st);
	release_lock(p);
	printf('%J\n', st);
	return st.error ? 1 : 0;
}

function cmd_preview(p) {
	if (!acquire_lock(p)) {
		printf('%J\n', { phase: 'error', error: 'task_busy' });
		return 1;
	}
	let cfg = load_config(p);
	let st = check_impl(cfg, p, { task: 'preview', in_progress: false, save_state: false });
	st.task = 'preview';
	st.phase = st.error ? 'error' : 'idle';
	st.preview_at = time();
	st.preview_text = format_time(st.preview_at);
	st.running = false;
	st.log_tail = log_tail(p, 120);
	write_json_atomic(preview_path(p), st);
	release_lock(p);
	printf('%J\n', st);
	return st.error ? 1 : 0;
}

function load_for_task(cfg, p) {
	let st = load_state(p);
	if (!st)
		st = base_state(cfg, p);
	merge_live_status(st, cfg, p);
	st.running = true;
	return st;
}

function cmd_download(p) {
	if (!acquire_lock(p)) {
		printf('%J\n', { phase: 'error', error: 'task_busy' });
		return 1;
	}
	let cfg = load_config(p);
	let st = load_for_task(cfg, p);
	st.task = 'download';
	save_state(p, st);

	if (!st.selected) {
		if (st.needs_selection) {
			fail_task(p, st, '存在多个候选固件，请先执行选择', null);
			release_lock(p);
			printf('%J\n', load_state(p) || st);
			return 1;
		}
		let prevsel = '';
		st = check_impl(cfg, p, { task: 'download', in_progress: true, preserve_selection: prevsel });
		if (st.error || !st.selected) {
			if (!st.error)
				fail_task(p, st, st.needs_selection ? '存在多个候选固件，请先执行选择' : '没有可下载的候选固件', null);
			release_lock(p);
			printf('%J\n', load_state(p) || st);
			return 1;
		}
	}
	let cand = st.selected;
	if (!candidate_still_valid(cand, cfg, detect_device(cfg, p)).ok) {
		fail_task(p, st, '候选校验失败', cand ? cand.name : null);
		release_lock(p);
		printf('%J\n', load_state(p) || st);
		return 1;
	}
	let ok = download_impl(cfg, p, st, cand, 'download');
	if (ok) {
		let vst = load_state(p) || st;
		vst.selected = cand;
		ok = verify_impl(cfg, p, vst, 'download');
	}
	let fin = load_state(p) || st;
	fin.task = null;
	fin.running = false;
	fin.log_tail = log_tail(p, 120);
	save_state(p, fin);
	release_lock(p);
	printf('%J\n', fin);
	return ok ? 0 : 1;
}

function cmd_verify(p) {
	if (!acquire_lock(p)) {
		printf('%J\n', { phase: 'error', error: 'task_busy' });
		return 1;
	}
	let cfg = load_config(p);
	let st = load_for_task(cfg, p);
	st.task = 'verify';
	save_state(p, st);
	let ok = verify_impl(cfg, p, st, 'verify');
	let fin = load_state(p) || st;
	fin.task = null;
	fin.running = false;
	fin.log_tail = log_tail(p, 120);
	save_state(p, fin);
	release_lock(p);
	printf('%J\n', fin);
	return ok ? 0 : 1;
}

function cmd_upgrade(p, opts) {
	if (!acquire_lock(p)) {
		printf('%J\n', { phase: 'error', error: 'task_busy' });
		return 1;
	}
	let cfg = load_config(p);
	let st = load_for_task(cfg, p);
	save_state(p, st);
	let ok = upgrade_impl(cfg, p, st, opts || {});
	let fin = load_state(p) || st;
	if (!fin.phase || fin.phase == 'checking' || fin.phase == 'downloading' ||
	    fin.phase == 'verifying' || fin.phase == 'precheck' || fin.phase == 'applying') {
		fin.phase = ok ? 'applied' : 'error';
	}
	fin.task = null;
	fin.running = false;
	fin.log_tail = log_tail(p, 120);
	save_state(p, fin);
	release_lock(p);
	printf('%J\n', fin);
	return ok ? 0 : 1;
}

function cmd_select(p, args) {
	let asset = args && length(args) ? sprintf('%s', args[0]) : '';
	if (!length(asset)) {
		printf('%J\n', { result: false, error: 'asset_required' });
		return 1;
	}
	let cfg = load_config(p);
	let st = load_state(p);
	if (!st || type(st.candidates) != 'array' || !length(st.candidates)) {
		printf('%J\n', { result: false, error: 'no_candidates' });
		return 1;
	}
	let found = null;
	for (let c in st.candidates)
		if (c.name == asset) {
			found = c;
			break;
		}
	if (!found) {
		printf('%J\n', { result: false, error: 'asset_not_in_candidates' });
		return 1;
	}
	let device = detect_device(cfg, p);
	let valid = candidate_still_valid(found, cfg, device);
	if (!valid.ok) {
		printf('%J\n', { result: false, error: valid.error || 'invalid_candidate' });
		return 1;
	}
	let cur = detect_current_version(cfg, p);
	if (st.selected && st.selected.name && st.selected.name != found.name)
		cleanup_image(p, st.selected.name);
	if (!st.selected || st.selected.name != found.name) {
		st.download = null;
		st.download_path = null;
	}
	st.selected = found;
	st.needs_selection = false;
	st.version_comparable = false;
	st.update_available = null;
	st.error = null;
	st.hint = null;
	apply_selection(st, found, cur);
	st.latest_version = found.version || st.release_version || '';
	let rec = build_selection_record(cfg, device, found);
	if (rec) {
		save_selection(p, rec);
		st.remembered = rec;
	}
	if (found.manifest_notes && length(found.manifest_notes))
		st.notes = found.manifest_notes;
	st.log_tail = log_tail(p, 120);
	save_state(p, st);
	printf('%J\n', st);
	return 0;
}

function cmd_cancel(p) {
	let killed = false;
	let lp = lock_path(p);
	if (file_exists(lp)) {
		let pid = trim(readfile(lp) || '');
		if (length(pid) && pid_alive(pid)) {
			run_argv(['kill', pid]);
			killed = true;
		}
		unlink(lp);
	}
	for (let suffix in ['.child', '.pid']) {
		let cf = p.state_dir + '/download' + suffix;
		let cpid = trim(readfile(cf) || '');
		if (match(cpid, /^[0-9]+$/))
			run_argv(['kill', cpid]);
	}
	let st = load_state(p);
	if (st) {
		if (st.selected && st.selected.name)
			cleanup_image(p, st.selected.name);
		cleanup_part_files(p);
		cleanup_download_control(p);
		st.download = null;
		st.download_path = null;
		st.task = null;
		st.running = false;
		st.phase = 'cancelled';
		st.phase_started_at = time();
		st.error = null;
		st.log_tail = log_tail(p, 120);
		save_state(p, st);
	} else {
		cleanup_part_files(p);
		cleanup_download_control(p);
	}
	log_msg(p, killed ? '已取消当前任务并清理临时文件' : '当前没有运行中的任务，已清理临时文件');
	printf('%J\n', { result: true, killed: killed });
	return 0;
}

function sleep_ms(ms) {
	if (ms > 0)
		sleep(ms);
}

function daemon_cycle(p, cfg) {
	if (!acquire_lock(p)) {
		log_msg(p, '自动检查跳过: 已有任务运行');
		return;
	}
	let st = check_impl(cfg, p, { task: 'daemon', in_progress: true });
	let cand = st.selected;
	let can_download = cand && cand.device_match === true && !cand.blocked_reason && !st.error && !st.needs_selection;
	let cmp_now = cand ? compare_versions(cand.version, st.current_version || '') : null;
	let is_newer = (cmp_now != null && cmp_now > 0);

	if (can_download && opt_bool(cfg.auto_apply, false) && is_newer) {
		st = upgrade_impl(cfg, p, st, { force: false });
	} else if (can_download && opt_bool(cfg.auto_download, false) && (is_newer || cmp_now == null)) {
		let s2 = load_state(p) || st;
		s2.selected = cand;
		s2.task = 'daemon';
		s2.running = true;
		save_state(p, s2);
		if (download_impl(cfg, p, s2, cand, 'daemon')) {
			let s3 = load_state(p) || s2;
			verify_impl(cfg, p, s3, 'daemon');
		}
	}
	let fin = load_state(p) || st;
	fin.task = null;
	fin.running = false;
	/* A plain daemon check finishes with phase 'checking' left over from
	 * check_impl(in_progress=true); mark it idle so merge_live_status does
	 * not misreport a successful automatic check as task_interrupted. */
	if (fin.phase == 'checking')
		fin.phase = 'idle';
	fin.log_tail = log_tail(p, 120);
	save_state(p, fin);
	release_lock(p);
}

function cmd_daemon(p) {
	srand(time());
	log_msg(p, 'wrtupdate 守护进程启动');
	let first = true;
	while (true) {
		let cfg = load_config(p);
		if (opt_bool(cfg.auto_check, true)) {
			if (first) {
				let jitter = 30 + (rand() % 600);
				log_msg(p, sprintf('自动检查将在 %d 秒后进行', jitter));
				sleep_ms(jitter * 1000);
				first = false;
			}
			daemon_cycle(p, cfg);
			let day_jitter = 3600 + (rand() % 7200);
			let wait_s = 86400 + day_jitter - 3600;
			log_msg(p, sprintf('下次自动检查将在约 %d 秒后', wait_s));
			sleep_ms(wait_s * 1000);
		} else {
			first = true;
			sleep_ms(300 * 1000);
		}
	}
}

/* ------------------------------------------------------------------------- */
/* self test (pure functions; run on a host/device with ucode)               */
/* ------------------------------------------------------------------------- */

function selftest() {
	let fails = [];
	let ck = function(name, cond) {
		if (!cond)
			push(fails, name);
	};
	let eq = function(name, a, b) {
		let same = (a == null && b == null) || (a != null && b != null && sprintf('%s', a) == sprintf('%s', b));
		if (!same)
			push(fails, sprintf('%s: got=%s want=%s', name, sprintf('%s', a), sprintf('%s', b)));
	};

	/* device normalization / matching */
	ck('normalize case/separators', index(device_aliases('Youhua,PT1500-H01-2P5G'), normalize_id('youhua_pt1500_h01_2p5g')) >= 0);
	ck('normalize board_name alias', index(device_aliases('youhua,pt1500-h01-2p5g'), normalize_id('pt1500_h01_2p5g')) >= 0);
	let dev = { identifiers: device_aliases('youhua,pt1500-h01-2p5g') };
	ck('asset matches device', asset_matches_device('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', dev));
	ck('asset rejects other device', !asset_matches_device('immortalwrt_PT1500-H10_youhua_pt1500_h10_2p5g_sysupgrade_20261217_153209.itb', dev));
	let devzn = { identifiers: device_aliases('zn_m2') };
	ck('zn asset matches', asset_matches_device('libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261217_153209.bin', devzn));

	/* version extraction / comparison */
	eq('asset ts', extract_version_from_asset('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', {}).version, '20261217153209');
	eq('tag ts', extract_version_from_tag('PT1500-H01-2026.12.17-15-32', {}).version, '202612171532');
	eq('same version precision', compare_versions('20261217153209', '202612171532'), 0);
	eq('newer version', compare_versions('20261217153210', '20261217153209'), 1);
	eq('older version', compare_versions('20261217153209', '20261217153210'), -1);
	eq('semver compare', compare_versions('1.10.0', '1.2.0'), 1);
	eq('incomparable', compare_versions('r28000-abcdef', '20261217153209'), null);

	/* asset classification */
	let cfg0 = config_defaults();
	eq('sysupgrade itb ok', classify_asset_name('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', cfg0).ok, true);
	eq('recovery itb rejected', classify_asset_name('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_recovery_20261217_153209.itb', cfg0).ok, false);
	eq('recovery initramfs rejected', classify_asset_name('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_initramfs-recovery_20261217_153209.itb', cfg0).ok, false);

	/* checksum parsing */
	let sha = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
	let pcs = parse_checksum_text(sha + '  firmware.bin\n' + sha + ' *other.itb\n');
	eq('gnu checksum parse', lookup_checksum_for_asset(pcs, 'firmware.bin', 'sha256sums'), sha);
	eq('gnu star checksum parse', lookup_checksum_for_asset(pcs, 'other.itb', 'sha256sums'), sha);
	let pcs2 = parse_checksum_text('SHA256 (firmware.bin) = ' + sha + '\n');
	eq('bsd checksum parse', lookup_checksum_for_asset(pcs2, 'firmware.bin', 'SHA256SUMS'), sha);
	let pcs3 = parse_checksum_text(sha + '\n');
	eq('bare checksum parse', lookup_checksum_for_asset(pcs3, 'firmware.bin', 'firmware.bin.sha256'), sha);
	eq('invalid sha256 rejected', validate_sha256('sha256:abc'), '');
	eq('valid digest accepted', validate_sha256('sha256:' + sha), sha);

	/* scheme selection with a simulated release */
	let release = {
		tag_name: 'PT1500-H01-2026.12.17-15-32',
		name: 'test',
		published_at: '2026-12-17T15:32:09+08:00',
		body: 'notes',
		assets: [
			{ name: 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', size: 123, browser_download_url: 'https://example.invalid/fw.itb', digest: 'sha256:' + sha },
			{ name: 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_recovery_20261217_153209.itb', size: 124, browser_download_url: 'https://example.invalid/rec.itb', digest: '' },
			{ name: 'sha256sums_pretty.txt', size: 50, browser_download_url: 'https://example.invalid/sums.txt', digest: '' }
		]
	};
	let c1 = merge_obj(config_defaults(), { scheme: 'filename', repo: 'x/y', device: 'youhua_pt1500_h01_2p5g' });
	let s1 = select_from_release(release, c1, dev, { found: false }, null);
	eq('filename selects one', length(s1.candidates), 1);
	eq('filename candidate', s1.candidates[0].name, 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb');

	let c2 = merge_obj(config_defaults(), { scheme: 'manifest', repo: 'x/y', device: 'youhua_pt1500_h01_2p5g' });
	let mf = { found: true, valid: true, data: { device: 'youhua_pt1500_h01_2p5g', version: '20261217153209', asset: 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', sha256: sha, notes: 'manifest notes' } };
	let s2 = select_from_release(release, c2, dev, mf, null);
	eq('manifest selects one', length(s2.candidates), 1);
	eq('manifest version', s2.candidates[0].version, '20261217153209');
	eq('manifest sha', s2.candidates[0].manifest_sha256, sha);

	let bad_mf = { found: true, valid: true, data: { device: 'zn_m2', version: '20261217153209', asset: 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', sha256: sha } };
	let s3 = select_from_release(release, c2, dev, bad_mf, null);
	eq('manifest device mismatch rejects', length(s3.candidates), 0);
	eq('manifest device mismatch reason', s3.error, 'manifest_device_mismatch');

	let c4 = merge_obj(config_defaults(), { scheme: 'auto', repo: 'x/y', device: 'youhua_pt1500_h01_2p5g' });
	let s4 = select_from_release(release, c4, dev, bad_mf, null);
	eq('auto fallback filename', s4.scheme_used, 'filename');
	eq('auto fallback candidates', length(s4.candidates), 1);

	let c5 = merge_obj(config_defaults(), { scheme: 'filename', repo: 'x/y', device: 'youhua_pt1500_h01_2p5g', asset_regex: 'sysupgrade.*\\.itb$' });
	let s5 = select_from_release(release, c5, dev, { found: false }, null);
	eq('filename asset_regex', length(s5.candidates), 1);

	let c6 = merge_obj(config_defaults(), { scheme: 'regex', repo: 'x/y', device: 'youhua_pt1500_h01_2p5g', asset_regex: 'sysupgrade.*\\.itb$' });
	let s6 = select_from_release(release, c6, dev, { found: false }, null);
	eq('regex scheme', length(s6.candidates), 1);

	let rel2 = merge_obj(release, { assets: slice(release.assets, 0) });
	push(rel2.assets, { name: 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261218_010000.itb', size: 125, browser_download_url: 'https://example.invalid/fw2.itb', digest: '' });
	let s7 = select_from_release(rel2, c1, dev, { found: false }, null);
	eq('multiple candidates', length(s7.candidates), 2);

	/* cross-source checksum conflict */
	let other_sha = '';
	for (let i = 0; i < 64; i++)
		other_sha += 'f';
	let hashes = [{ source: 'manifest', sha256: sha }, { source: 'github_digest', sha256: other_sha }];
	let distinct = [];
	for (let h in hashes)
		if (index(distinct, h.sha256) < 0)
			push(distinct, h.sha256);
	eq('checksum conflict detection', length(distinct), 2);

	/* cleanup part files */
	eq('default manifest name', config_defaults().manifest_name, 'wrtupdate.json');
	let murl = 'https://github.com/o/r/releases/download/t/a.itb';
	let mc_auto = mirror_candidates({ mirror_mode: 'auto' }, murl, 'a.itb', {});
	eq('mirror auto starts with direct', mc_auto[0].source, 'direct');
	let mc_sources = [];
	for (let me in mc_auto)
		push(mc_sources, me.source);
	ck('mirror auto has preset fallback', index(mc_sources, 'preset:ghproxy') >= 0);
	let mc_direct = mirror_candidates({ mirror_mode: 'direct' }, murl, 'a.itb', {});
	eq('mirror direct only one', length(mc_direct), 1);
	let mc_preset = mirror_candidates({ mirror_mode: 'preset', mirror_preset: 'ghfast' }, murl, 'a.itb', {});
	eq('mirror preset first', mc_preset[0].url, 'https://ghfast.top/' + murl);
	eq('mirror preset fallback direct', mc_preset[1].source, 'direct');
	let mc_custom = mirror_candidates({ mirror_mode: 'custom', mirror: 'https://mirror.example/{asset}' }, murl, 'a.itb', {});
	eq('mirror custom template', mc_custom[0].url, 'https://mirror.example/a.itb');
	let mc_legacy = normalize_mirror_mode({ mirror: 'https://mirror.example/fw' });
	eq('legacy mirror treated as custom', mc_legacy, 'custom');
	eq('legacy empty mirror treated as direct', normalize_mirror_mode({}), 'direct');
	let mc_auto_custom = mirror_candidates({ mirror_mode: 'auto', mirror: 'https://mirror.example/{url}' }, murl, 'a.itb', {});
	ck('auto includes custom mirror after direct', mc_auto_custom[1].source == 'custom' && mc_auto_custom[1].url == 'https://mirror.example/' + murl);
	let mc_page = mirror_candidates({ mirror_mode: 'auto' }, 'https://github.com/o/r/releases/latest', '', { page_only: true });
	ck('page mirror chain uses url templates', length(mc_page) >= 3 && index(mc_page[0].url, '/releases/latest') >= 0);
	eq('mirror label preset', mirror_source_label('preset:ghproxy'), 'gh-proxy.com');
	eq('factory asset rejected', classify_asset_name('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_factory_20261217_153209.itb', cfg0).ok, false);
	eq('manifest missing rejected in manifest scheme', select_from_release(release, c2, dev, { found: false }, null).error, 'manifest_missing');
	eq('auto uses valid manifest', select_from_release(release, c4, dev, mf, null).scheme_used, 'manifest');
	eq('regex missing asset_regex', select_from_release(release, merge_obj(config_defaults(), { scheme: 'regex', repo: 'x/y', device: 'youhua_pt1500_h01_2p5g' }), dev, { found: false }, null).error, 'asset_regex_required');
	eq('unknown scheme rejected', select_from_release(release, merge_obj(config_defaults(), { scheme: 'bogus' }), dev, { found: false }, null).error, 'unsupported_scheme');
	let s8 = select_from_release(release, c1, devzn, { found: false }, null);
	eq('other device candidates stay listed', length(s8.candidates), 2);
	eq('other device candidate flagged false', s8.candidates[0].device_match, false);
	let s9 = select_from_release(release, c1, dev, { found: false }, null);
	eq('matching device candidate flagged true', s9.candidates[0].device_match, true);
	eq('template strips timestamp', asset_template('libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261220_201115.bin', {}), 'libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_{version}.bin');
	eq('template stable across versions', asset_template('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', {}), asset_template('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261218_010000.itb', {}));
	ck('template differs across devices', asset_template('libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261220_201115.bin', {}) != asset_template('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', {}));
	let ch1 = choose_candidate(s8.candidates, c1, devzn, '', { template: asset_template('immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb', {}) });
	eq('remembered candidate chosen across device mismatch', ch1.source, 'remembered');
	eq('remembered newest template candidate', ch1.candidate.version, '20261218010000');
	eq('version_regex override', extract_version_from_asset('myfw-v2.3.4-sysupgrade.bin', { version_regex: 'v([0-9.]+)' }).version, '2.3.4');

	/* checksum finalization: missing / conflict / source priority */
	let cmiss = make_candidate(release.assets[0], { version: '20261217153209' }, cfg0, {});
	finalize_checksum(cmiss, [], true, ['sha256sums_pretty.txt:network_error']);
	eq('missing checksum blocked when required', cmiss.blocked_reason, 'checksum_missing');
	ck('missing checksum message mentions error', index(cmiss.blocking_error, 'network_error') >= 0);
	let copt = make_candidate(release.assets[0], { version: '20261217153209' }, cfg0, {});
	finalize_checksum(copt, [], false, []);
	eq('missing checksum allowed when require_checksum=0', copt.blocked_reason, null);
	let cconf = make_candidate(release.assets[0], { version: '20261217153209' }, cfg0, {});
	finalize_checksum(cconf, [{ source: 'manifest', sha256: sha }, { source: 'github_digest', sha256: other_sha }], true, []);
	eq('conflicting checksum sources blocked', cconf.blocked_reason, 'checksum_conflict');
	let cok = make_candidate(release.assets[0], { version: '20261217153209' }, cfg0, {});
	finalize_checksum(cok, [{ source: 'github_digest', sha256: sha }], true, []);
	eq('digest checksum selected', cok.sha256, sha);
	eq('digest source recorded', cok.checksum_source, 'github_digest');
	let csame = make_candidate(release.assets[0], { version: '1' }, cfg0, {});
	finalize_checksum(csame, [{ source: 'manifest', sha256: sha }, { source: 'github_digest', sha256: sha }], true, []);
	eq('same hash multiple sources ok', csame.blocked_reason, null);
	eq('digest match accepted', check_digest(sha, sha, true).ok, true);
	eq('digest mismatch rejected', check_digest(sha, other_sha, true).error, 'sha256_mismatch');
	eq('digest missing rejected', check_digest('', sha, true).error, 'checksum_missing');
	eq('digest missing allowed when optional', check_digest('', sha, false).ok, true);

	if (length(fails) == 0) {
		printf('wrtupdate selftest: OK\n');
		return 0;
	}
	for (let f in fails)
		printf('FAIL: %s\n', f);
	return 1;
}

/* ------------------------------------------------------------------------- */
/* entry point                                                               */
/* ------------------------------------------------------------------------- */

function usage() {
	printf('Usage: wrtupdate <status|check|preview|download|verify|upgrade|select <asset>|cancel|backup|daemon|selftest> [--force] [--no-keep] [--skip-unchanged] [--backup-packages] [--base64] [--output FILE]\n');
}

function main(argv) {
	let args = type(argv) == 'array' ? argv : [];
	let cmd = length(args) ? sprintf('%s', args[0]) : '';
	let p = paths();
	let force = false;
	let no_keep = false;
	let skip_unchanged = false;
	let backup_packages = false;
	let base64 = false;
	let output = '';
	let rest = [];
	for (let i = 1; i < length(args); i++) {
		if (args[i] == '--force') {
			force = true;
		} else if (args[i] == '--no-keep') {
			no_keep = true;
		} else if (args[i] == '--skip-unchanged') {
			skip_unchanged = true;
		} else if (args[i] == '--backup-packages') {
			backup_packages = true;
		} else if (args[i] == '--base64') {
			base64 = true;
		} else if (args[i] == '--output' && i + 1 < length(args)) {
			i++;
			output = sprintf('%s', args[i]);
		} else {
			push(rest, args[i]);
		}
	}

	if (!ensure_dir(p.state_dir) && cmd != 'selftest' && cmd != 'status') {
		warn(sprintf('wrtupdate: cannot create state dir %s\n', p.state_dir));
		return 1;
	}

	switch (cmd) {
	case 'status':
		cmd_status(p);
		return 0;
	case 'check':
		return cmd_check(p);
	case 'preview':
		return cmd_preview(p);
	case 'download':
		return cmd_download(p);
	case 'verify':
		return cmd_verify(p);
	case 'upgrade':
		return cmd_upgrade(p, {
			force: force,
			no_keep: no_keep,
			skip_unchanged: skip_unchanged,
			backup_packages: backup_packages
		});
	case 'select':
		return cmd_select(p, rest);
	case 'cancel':
		return cmd_cancel(p);
	case 'backup':
		return cmd_backup(p, { output: output, base64: base64 });
	case 'daemon':
		cmd_daemon(p);
		return 0;
	case 'selftest':
		return selftest();
	default:
		usage();
		return 1;
	}
}

let rc = 1;
try {
	rc = int(main(ARGV));
} catch (e) {
	warn(sprintf('wrtupdate: fatal: %s\n', sprintf('%s', e)));
	rc = 1;
}
if (rc != 0)
	exit(rc);
