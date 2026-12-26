#!/usr/bin/env node
// Offline verification harness for wrtupdate pure logic.
// It loads the real ucode source, maps ucode builtins to JS, and runs the
// pure functions against simulated Release JSON, asset names and checksum files.
// This validates logic without requiring a ucode binary on the host.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UC_PATH = path.resolve(HERE, '..', 'wrtupdate', 'files', 'wrtupdate.uc');

function transformForIn(src) {
	let out = '';
	let i = 0;
	while (i < src.length) {
		if (src.startsWith('for', i) && !/[A-Za-z0-9_$]/.test(src[i - 1] || '') && /\s/.test(src[i + 3] || '')) {
			let j = i + 3;
			while (j < src.length && /\s/.test(src[j]))
				j++;
			if (src[j] === '(') {
				let depth = 0;
				let k = j;
				for (; k < src.length; k++) {
					if (src[k] === '(')
						depth++;
					else if (src[k] === ')') {
						depth--;
						if (depth === 0)
							break;
					}
				}
				const inner = src.slice(j + 1, k);
				const m = inner.match(/^\s*let\s+([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?\s+in\s+([\s\S]+)$/);
				if (m) {
					out += m[2]
						? `for (const [${m[1]}, ${m[2]}] of __entries(${m[3]}))`
						: `for (const ${m[1]} of __vals(${m[3]}))`;
					i = k + 1;
					continue;
				}
			}
		}
		out += src[i++];
	}
	return out;
}

function loadUcode() {
	let src = fs.readFileSync(UC_PATH, 'utf8');
	src = src.replace(/^#!.*\n/, '');
	src = src.replace(/import\s*\{[\s\S]*?\}\s*from\s*'fs';\s*/g, '');
	src = src.replace(/import\s*\{[\s\S]*?\}\s*from\s*'math';\s*/g, '');
	const cut = src.indexOf('\nlet rc = 1;');
	if (cut < 0)
		throw new Error('entry point not found');
	src = src.slice(0, cut);
	src = transformForIn(src);

	const files = new Map();
	const shim = {
		__vals: (x) => {
			if (x == null)
				return [];
			if (Array.isArray(x) || typeof x === 'string')
				return x;
			if (typeof x === 'object')
				return Object.values(x);
			return [];
		},
		__entries: (x) => {
			if (x == null)
				return [];
			if (typeof x === 'object')
				return Object.entries(x);
			return [];
		},
		type: (x) => {
			if (x === null || x === undefined)
				return 'null';
			if (Array.isArray(x))
				return 'array';
			if (typeof x === 'object')
				return 'object';
			if (typeof x === 'number')
				return Number.isInteger(x) ? 'int' : 'double';
			if (typeof x === 'boolean')
				return 'bool';
			return typeof x;
		},
		length: (x) => {
			if (x == null)
				return 0;
			if (typeof x === 'string' || Array.isArray(x))
				return x.length;
			if (typeof x === 'object')
				return Object.keys(x).length;
			return 0;
		},
		int: (x) => {
			if (x == null)
				return 0;
			const n = typeof x === 'number' ? x : parseInt(String(x), 10);
			return Number.isFinite(n) ? Math.trunc(n) : 0;
		},
		trim: (s) => (s == null ? '' : String(s).trim()),
		lc: (s) => (s == null ? '' : String(s).toLowerCase()),
		uc: (s) => (s == null ? '' : String(s).toUpperCase()),
		min: Math.min,
		max: Math.max,
		push: (arr, v) => {
			arr.push(v);
			return arr;
		},
		slice: (x, a, b) => x.slice(a, b),
		substr: (s, off, len) => {
			let str = String(s);
			if (off < 0)
				off = Math.max(0, str.length + off);
			return len == null ? str.substr(off) : str.substr(off, len);
		},
		index: (hay, needle) => {
			if (Array.isArray(hay)) {
				for (let i = 0; i < hay.length; i++)
					if (String(hay[i]) === String(needle))
						return i;
				return -1;
			}
			return hay == null ? -1 : String(hay).indexOf(String(needle));
		},
		rindex: (s, needle) => (s == null ? -1 : String(s).lastIndexOf(String(needle))),
		split: (s, sep) => {
			if (s == null)
				return [];
			if (sep instanceof RegExp)
				return String(s).split(new RegExp(sep.source, sep.flags.includes('g') ? sep.flags : sep.flags + 'g'));
			return String(s).split(String(sep));
		},
		join: (sep, arr) => (Array.isArray(arr) ? arr.join(sep == null ? '' : String(sep)) : ''),
		replace: (s, pat, repl) => {
			let str = s == null ? '' : String(s);
			if (pat instanceof RegExp) {
				let flags = pat.flags;
				if (!flags.includes('g'))
					return str.replace(new RegExp(pat.source, flags), repl);
				return str.replace(new RegExp(pat.source, flags), repl);
			}
			return str.split(String(pat)).join(String(repl));
		},
		match: (s, re) => {
			if (s == null || !(re instanceof RegExp))
				return null;
			const str = String(s);
			if (re.flags.includes('g')) {
				const out = [];
				const flags = re.flags.replace('g', '');
				const r = new RegExp(re.source, 'g' + flags);
				let m;
				while ((m = r.exec(str)) !== null) {
					out.push(m.slice(0));
					if (m[0].length === 0)
						r.lastIndex++;
				}
				return out;
			}
			const m = new RegExp(re.source, re.flags).exec(str);
			return m ? m.slice(0) : null;
		},
		regexp: (pat, flags) => new RegExp(String(pat), flags == null ? '' : String(flags)),
		json: (s) => {
			try {
				return JSON.parse(String(s));
			} catch (e) {
				return null;
			}
		},
		sprintf: (fmt, ...args) => {
			let ai = 0;
			return String(fmt).replace(/%(-)?(0)?(\d+)?([sdJj%])/g, (all, left, zero, width, conv) => {
				if (conv === '%')
					return '%';
				const v = args[ai++];
				let s;
				if (conv === 'J')
					s = JSON.stringify(v);
				else if (conv === 'd')
					s = String(v == null ? 0 : Math.trunc(Number(v)));
				else
					s = (v == null) ? '' : String(v);
				if (width) {
					const w = parseInt(width, 10);
					if (s.length < w)
						s = (zero ? '0' : ' ') .repeat(w - s.length) + s;
				}
				return s;
			});
		},
		printf: (fmt, ...args) => {
			let ai = 0;
			const line = String(fmt).replace(/%(-)?(0)?(\d+)?([sdJj%])/g, (all, left, zero, width, conv) => {
				if (conv === '%')
					return '%';
				const v = args[ai++];
				if (conv === 'J')
					return JSON.stringify(v);
				if (conv === 'd')
					return String(v == null ? 0 : Math.trunc(Number(v)));
				return v == null ? '' : String(v);
			});
			shim.__out = (shim.__out || '') + line;
		},
		warn: () => {},
		time: () => Math.floor(Date.now() / 1000),
		localtime: (epoch) => {
			const d = epoch == null ? new Date() : new Date(Number(epoch) * 1000);
			return {
				year: d.getFullYear(), mon: d.getMonth() + 1, mday: d.getDate(),
				hour: d.getHours(), min: d.getMinutes(), sec: d.getSeconds()
			};
		},
		getenv: (name) => process.env[name],
		basename: (p) => path.posix.basename(String(p || '')),
		dirname: (p) => path.posix.dirname(String(p || '')),
		sleep: () => {},
		readfile: (p) => {
			try {
				if (files.has(p))
					return files.get(p);
				return fs.readFileSync(p, 'utf8');
			} catch (e) {
				return null;
			}
		},
		writefile: (p, data) => {
			try {
				if (files.has(p) || String(p).startsWith('/virtual/')) {
					files.set(p, String(data));
					return 0;
				}
				fs.writeFileSync(p, data);
				return 0;
			} catch (e) {
				return null;
			}
		},
		stat: (p) => {
			try {
				if (files.has(p))
					return { type: 'file', size: Buffer.byteLength(files.get(p)) };
				const st = fs.statSync(p);
				return { type: st.isDirectory() ? 'directory' : 'file', size: st.size };
			} catch (e) {
				return null;
			}
		},
		mkdir: (p) => {
			try {
				if (String(p).startsWith('/virtual'))
					return 0;
				fs.mkdirSync(p, { recursive: true });
				return 0;
			} catch (e) { return null; }
		},
		rename: (a, b) => {
			try {
				if (files.has(b))
					files.set(b, files.get(a));
				else
					fs.renameSync(a, b);
				return 0;
			} catch (e) { return null; }
		},
		unlink: (p) => {
			try {
				if (files.has(p))
					files.delete(p);
				else
					fs.unlinkSync(p);
				return 0;
			} catch (e) { return null; }
		},
		glob: () => [],
		readlink: () => '',
		popen: () => null,
		require: () => { throw new Error('uci module unavailable in test'); },
		system: () => 0,
		exit: () => {}
	};

	const exportsList = [
		'device_aliases', 'normalize_id', 'asset_matches_device', 'manifest_device_matches',
		'parse_release_file_content', 'parse_board_json_content', 'detect_device', 'device_summary',
		'detect_current_version', 'normalize_version', 'extract_timestamp_digits', 'compare_versions',
		'extract_version_from_asset', 'extract_version_from_tag', 'classify_asset_name',
		'asset_extra_match', 'asset_matches_regex', 'select_from_release', 'config_defaults',
		'parse_uci_config_file', 'parse_checksum_text', 'lookup_checksum_for_asset',
		'validate_sha256', 'normalize_release', 'normalize_asset', 'find_asset_by_name',
		'make_candidate', 'finalize_checksum', 'check_digest', 'apply_selection',
		'candidate_still_valid', 'check_version_gate', 'resolve_asset_url', 'repo_path',
		'api_endpoint', 'web_base', 'parse_web_asset_links', 'html_unescape',
		'default_checksum_names', 'version_parts', 'safe_asset_name', 'opt_bool', 'selftest',
		'asset_template', 'pick_latest_candidate', 'choose_candidate',
		'build_selection_record', 'load_selection', 'save_selection', 'enrich_manifest_candidate',
		'mirror_presets', 'mirror_preset_by_id', 'normalize_mirror_mode', 'mirror_source_label',
		'apply_mirror_template', 'mirror_candidates', 'config_summary', 'resolve_sysupgrade_bin',
		'log_msg', 'paths', 'normalize_log_max_bytes', 'make_log_path', 'log_tail',
		'sysupgrade_reached_stage2', 'build_sysupgrade_args'
	];
	src += '\nreturn { ' + exportsList.join(', ') + ' };\n';
	const factory = new Function('__shim', 'with (__shim) {\n' + src + '\n}');
	const api = factory(shim);
	return { api, files, shim };
}

const { api, files, shim } = loadUcode();

let failures = 0;
let checks = 0;
function check(name, cond) {
	checks++;
	if (!cond) {
		failures++;
		console.log('FAIL: ' + name);
	}
}
function eq(name, actual, expected) {
	const ok = String(actual) === String(expected);
	if (!ok) {
		failures++;
		checks++;
		console.log(`FAIL: ${name}: got=${JSON.stringify(actual)} want=${JSON.stringify(expected)}`);
	} else {
		checks++;
	}
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const PT_ASSET = 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb';
const PT_RECOVERY = 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_initramfs-recovery_20261217_153209.itb';
const PT_FACTORY = 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_factory_20261217_153209.itb';
const ZN_ASSET = 'libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261217_153209.bin';

/* 1. device normalization and matching */
const ptDev = { identifiers: api.device_aliases('youhua,pt1500-h01-2p5g') };
check('normalize case/separators', ptDev.identifiers.includes(api.normalize_id('youhua_pt1500_h01_2p5g')));
check('vendor prefix stripped alias', ptDev.identifiers.includes(api.normalize_id('pt1500_h01_2p5g')));
check('PT asset matches device', api.asset_matches_device(PT_ASSET, ptDev));
check('PT recovery asset would also match device name (filtered separately)', api.asset_matches_device(PT_RECOVERY, ptDev));
check('reject sibling device H10', !api.asset_matches_device('immortalwrt_PT1500-H10_youhua_pt1500_h10_2p5g_sysupgrade_20261217_153209.itb', ptDev));
const znDev = { identifiers: api.device_aliases('zn_m2') };
check('ZN asset matches device', api.asset_matches_device(ZN_ASSET, znDev));
check('ZN manifest device match', api.manifest_device_matches('ZN_M2', znDev));
check('ZN rejects PT device', !api.manifest_device_matches('youhua_pt1500_h01_2p5g', znDev));

/* 2. device / version detection from files */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wrtupdate-test-'));
const boardFile = path.join(tmp, 'board_name');
const releaseFile = path.join(tmp, 'openwrt_release');
const boardJson = path.join(tmp, 'board.json');
const versionFile = path.join(tmp, 'wrtupdate-version');
const configFile = path.join(tmp, 'wrtupdate.config');
fs.writeFileSync(boardFile, 'youhua,pt1500-h01-2p5g\n');
fs.writeFileSync(releaseFile, "DISTRIB_ID='ImmortalWrt'\nDISTRIB_REVISION='r28000-abcdef'\nDISTRIB_TARGET='rtl9617c/generic'\nDISTRIB_DESCRIPTION='ImmortalWrt 25.12'\n");
fs.writeFileSync(boardJson, JSON.stringify({ model: { id: 'youhua,pt1500-h01-2p5g', name: 'PT1500-H01' }, compatible: ['youhua,pt1500-h01-2p5g'] }));
fs.writeFileSync(versionFile, '20261217153209\n');
fs.writeFileSync(configFile, "config wrtupdate 'main'\n\toption scheme 'filename'\n\toption repo 'iazhan/RTL9617C-WRT'\n\toption device 'youhua_pt1500_h01_2p5g'\n\toption checksum_files 'sha256sums_pretty.txt sha256sums.txt'\n\tlist extra 'a'\n\tlist extra 'b'\n");
const paths = {
	state_dir: path.join(tmp, 'state'),
	config_file: configFile,
	version_file: versionFile,
	release_file: releaseFile,
	board_name_file: boardFile,
	board_json: boardJson,
	sysupgrade: '/usr/sbin/sysupgrade'
};
const cfg = api.config_defaults();
eq('default manifest name', cfg.manifest_name, 'wrtupdate.json');
const parsedCfg = api.parse_uci_config_file(configFile);
eq('uci parse scheme', parsedCfg.scheme, 'filename');
eq('uci parse repo', parsedCfg.repo, 'iazhan/RTL9617C-WRT');
eq('uci parse list joined', String(parsedCfg.extra), 'a,b');

const dev = api.detect_device(api.config_defaults(), paths);
eq('auto detect board_name', dev.board_name, 'youhua,pt1500-h01-2p5g');
eq('auto detect target', dev.target, 'rtl9617c/generic');
eq('auto detect release revision', dev.release_revision, 'r28000-abcdef');
const devOverride = api.detect_device({ ...api.config_defaults(), device: 'zn_m2' }, paths);
eq('override primary', devOverride.primary, 'zn_m2');
eq('override identifiers', devOverride.identifiers.join(','), 'znm2');

const cur1 = api.detect_current_version(api.config_defaults(), paths);
eq('version priority wrtupdate-version', cur1.source, 'wrtupdate-version');
eq('version normalized', cur1.version, '20261217153209');
fs.unlinkSync(versionFile);
const cur2 = api.detect_current_version(api.config_defaults(), paths);
eq('version fallback DISTRIB_REVISION', cur2.source, 'openwrt_release:DISTRIB_REVISION');
eq('fallback revision raw', cur2.version, 'r28000-abcdef');
const cur3 = api.detect_current_version({ current_version: '20260101000000' }, { ...paths, release_file: path.join(tmp, 'no-release') });
eq('version fallback config', cur3.source, 'config');
eq('config version normalized', cur3.version, '20260101000000');

/* 3. version extraction and comparison */
const tag = 'PT1500-H01-2026.12.17-15-32';
eq('extract asset timestamp', api.extract_version_from_asset(PT_ASSET, {}).version, '20261217153209');
eq('extract tag timestamp', api.extract_version_from_tag(tag, {}).version, '202612171532');
eq('same version different precision', api.compare_versions('20261217153209', '202612171532'), 0);
eq('newer timestamp', api.compare_versions('20261217153210', '20261217153209'), 1);
eq('older timestamp', api.compare_versions('20261217153209', '20261217153210'), -1);
eq('numeric version compare', api.compare_versions('1.10.0', '1.2.0'), 1);
eq('incomparable version types', api.compare_versions('r28000-abcdef', '20261217153209'), null);
eq('version_regex override', api.extract_version_from_asset('fw-v2.3.4-sysupgrade.bin', { version_regex: 'v([0-9.]+)' }).version, '2.3.4');
eq('ZN asset timestamp', api.extract_version_from_asset(ZN_ASSET, {}).version, '20261217153209');

/* 4. schemes against simulated releases */
const release = {
	tag_name: tag,
	name: 'R2026-12-17 15:32 for PT1500-H01',
	published_at: '2026-12-17T15:32:09+08:00',
	body: 'firmware notes',
	html_url: 'https://github.com/iazhan/RTL9617C-WRT/releases/tag/' + tag,
	prerelease: false,
	draft: false,
	assets: [
		{ name: PT_ASSET, size: 12345678, browser_download_url: 'https://example.invalid/' + PT_ASSET, digest: 'sha256:' + SHA_A },
		{ name: PT_RECOVERY, size: 1000, browser_download_url: 'https://example.invalid/' + PT_RECOVERY, digest: '' },
		{ name: PT_FACTORY, size: 1000, browser_download_url: 'https://example.invalid/' + PT_FACTORY, digest: '' },
		{ name: 'sha256sums_pretty.txt', size: 64, browser_download_url: 'https://example.invalid/sha256sums_pretty.txt', digest: '' }
	],
	source: 'api'
};
const cfgFilename = { ...api.config_defaults(), scheme: 'filename', repo: 'iazhan/RTL9617C-WRT', device: 'youhua_pt1500_h01_2p5g', require_checksum: '1' };
const selFilename = api.select_from_release(release, cfgFilename, ptDev, { found: false }, null);
eq('filename scheme picks one sysupgrade', selFilename.candidates.length, 1);
eq('filename candidate name', selFilename.candidates[0].name, PT_ASSET);
eq('recovery is rejected', selFilename.rejected.some(r => r.name === PT_RECOVERY), true);
eq('factory is rejected', selFilename.rejected.some(r => r.name === PT_FACTORY), true);
eq('checksum file is rejected as candidate', selFilename.rejected.some(r => r.name === 'sha256sums_pretty.txt'), true);

const selZn = api.select_from_release(release, { ...cfgFilename, device: 'zn_m2' }, znDev, { found: false }, null);
eq('other device candidate stays listed', selZn.candidates.length, 1);
eq('other device candidate device_match false', selZn.candidates[0].device_match, false);
eq('other device candidate no error', selZn.error, null);

const manifestOk = {
	found: true, valid: true,
	data: { device: 'youhua_pt1500_h01_2p5g', version: '20261217153209', asset: PT_ASSET, sha256: SHA_A, notes: 'manifest notes' }
};
const selManifest = api.select_from_release(release, { ...cfgFilename, scheme: 'manifest' }, ptDev, manifestOk, null);
eq('manifest scheme picks one', selManifest.candidates.length, 1);
eq('manifest scheme used', selManifest.scheme_used, 'manifest');
eq('manifest version', selManifest.candidates[0].version, '20261217153209');
eq('manifest sha256', selManifest.candidates[0].manifest_sha256, SHA_A);

const manifestMismatch = { found: true, valid: true, data: { ...manifestOk.data, device: 'zn_m2' } };
eq('manifest device mismatch rejected', api.select_from_release(release, { ...cfgFilename, scheme: 'manifest' }, ptDev, manifestMismatch, null).error, 'manifest_device_mismatch');
const selAutoFallback = api.select_from_release(release, { ...cfgFilename, scheme: 'auto' }, ptDev, manifestMismatch, null);
eq('auto falls back to filename', selAutoFallback.scheme_used, 'filename');
eq('auto fallback still picks sysupgrade', selAutoFallback.candidates[0].name, PT_ASSET);
const selAutoManifest = api.select_from_release(release, { ...cfgFilename, scheme: 'auto' }, ptDev, manifestOk, null);
eq('auto prefers valid manifest', selAutoManifest.scheme_used, 'manifest');
eq('manifest scheme missing manifest', api.select_from_release(release, { ...cfgFilename, scheme: 'manifest' }, ptDev, { found: false }, null).error, 'manifest_missing');

const cfgRegex = { ...cfgFilename, scheme: 'regex', asset_regex: 'sysupgrade.*\\.(itb|bin)$' };
const selRegex = api.select_from_release(release, cfgRegex, ptDev, { found: false }, null);
eq('regex scheme selects one', selRegex.candidates.length, 1);
eq('regex requires pattern', api.select_from_release(release, { ...cfgFilename, scheme: 'regex', asset_regex: '' }, ptDev, { found: false }, null).error, 'asset_regex_required');
eq('invalid regex rejected', api.select_from_release(release, { ...cfgFilename, scheme: 'regex', asset_regex: '(' }, ptDev, { found: false }, null).error, 'invalid_asset_regex');
eq('asset_match filter works', api.select_from_release(release, { ...cfgFilename, asset_match: 'ZN_M2' }, ptDev, { found: false }, null).candidates.length, 0);
eq('unsupported scheme rejected', api.select_from_release(release, { ...cfgFilename, scheme: 'bogus' }, ptDev, { found: false }, null).error, 'unsupported_scheme');

const relMulti = { ...release, assets: release.assets.concat([{ name: 'immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261218_010000.itb', size: 12345678, browser_download_url: 'https://example.invalid/fw2.itb', digest: '' }]) };
const selMulti = api.select_from_release(relMulti, cfgFilename, ptDev, { found: false }, null);
eq('multiple candidates listed', selMulti.candidates.length, 2);

/* 4b. all-device listing, template identity and remembered selection */
const ZN_M2_ASSET = 'libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261220_201115.bin';
const ZN_M2_ASSET_NEXT = 'libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261221_010203.bin';
const multiRelease = {
	...release,
	tag_name: 'multi-2026.12.20-20-11',
	assets: [
		release.assets[0],
		release.assets[1],
		release.assets[2],
		{ name: ZN_M2_ASSET, size: 5000, browser_download_url: 'https://example.invalid/zn.bin', digest: 'sha256:' + SHA_A }
	]
};
const selAutoAll = api.select_from_release(multiRelease, { ...cfgFilename, scheme: 'auto' }, ptDev, manifestOk, null);
eq('auto lists all sysupgrade assets', selAutoAll.candidates.length, 2);
eq('auto marks current device match', selAutoAll.candidates.filter(c => c.device_match).length, 1);
eq('auto marks other device false', selAutoAll.candidates.find(c => c.name === ZN_M2_ASSET).device_match, false);
eq('auto enriches manifest asset', selAutoAll.candidates.find(c => c.name === PT_ASSET).manifest_used, true);
eq('auto manifest scheme used', selAutoAll.scheme_used, 'manifest');
eq('template strips timestamp', api.asset_template(ZN_M2_ASSET, {}), 'libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_{version}.bin');
eq('template stable across releases', api.asset_template(ZN_M2_ASSET, {}), api.asset_template(ZN_M2_ASSET_NEXT, {}));
check('template differs across devices', api.asset_template(ZN_M2_ASSET, {}) !== api.asset_template(PT_ASSET, {}));
eq('template respects version_regex', api.asset_template('myfw-v2.3.4-sysupgrade.bin', { version_regex: 'v([0-9.]+)' }), 'myfw-v{version}-sysupgrade.bin');

const remembered = { asset: ZN_M2_ASSET, template: api.asset_template(ZN_M2_ASSET, {}), device: 'zn_m2', config_name: 'ZN_M2-NOWiFi' };
const choiceMem = api.choose_candidate(selAutoAll.candidates, cfgFilename, ptDev, '', remembered);
eq('remembered selection found across device mismatch', choiceMem.source, 'remembered');
eq('remembered selects other-device asset', choiceMem.candidate.name, ZN_M2_ASSET);
const choiceDev = api.choose_candidate(selAutoAll.candidates, cfgFilename, ptDev, '', null);
eq('single device match chosen automatically', choiceDev.source, 'device');
eq('single device match is PT', choiceDev.candidate.name, PT_ASSET);
const noMatch = api.choose_candidate(selAutoAll.candidates.filter(c => !c.device_match), cfgFilename, ptDev, '', null);
eq('no device match requires manual selection', noMatch.candidate, null);
eq('device match count zero', noMatch.device_matches, 0);

const nextRelease = {
	...multiRelease,
	assets: multiRelease.assets.map(a => a.name === ZN_M2_ASSET ? { ...a, name: ZN_M2_ASSET_NEXT } : a)
};
const selNext = api.select_from_release(nextRelease, { ...cfgFilename, scheme: 'auto' }, ptDev, manifestOk, null);
const choiceNext = api.choose_candidate(selNext.candidates, cfgFilename, ptDev, '', remembered);
eq('remembered matches next version asset', choiceNext.candidate.name, ZN_M2_ASSET_NEXT);
const rec = api.build_selection_record(cfgFilename, ptDev, selAutoAll.candidates.find(c => c.name === ZN_M2_ASSET));
eq('remembered record template', rec.template, 'libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_{version}.bin');
eq('remembered record version', rec.version, '20261220201115');
const selPath = path.join(tmp, 'selection.json');
check('save remembered selection', api.save_selection({ selection_file: selPath }, rec));
const loadedSel = api.load_selection({ selection_file: selPath });
eq('load remembered asset', loadedSel.asset, ZN_M2_ASSET);
eq('load remembered template', loadedSel.template, rec.template);

/* 5. checksum parsing and resolution */
const pretty = `${SHA_A}  ${PT_ASSET}\n${SHA_B}  sha256sums_pretty.txt\n`;
const parsed = api.parse_checksum_text(pretty);
eq('gnu checksum exact filename', api.lookup_checksum_for_asset(parsed, PT_ASSET, 'sha256sums_pretty.txt'), SHA_A);
eq('gnu checksum parses multiple entries', Object.keys(parsed.map).length, 2);
const bsd = api.parse_checksum_text(`SHA256 (${PT_ASSET}) = ${SHA_A}\n`);
eq('bsd checksum', api.lookup_checksum_for_asset(bsd, PT_ASSET, 'SHA256SUMS'), SHA_A);
const bare = api.parse_checksum_text(`${SHA_A}\n`);
eq('bare checksum', api.lookup_checksum_for_asset(bare, PT_ASSET, PT_ASSET + '.sha256'), SHA_A);
eq('digest sha256 prefix normalized', api.validate_sha256('sha256:' + SHA_A), SHA_A);
eq('invalid sha rejected', api.validate_sha256('sha256:abc'), '');

const candMissing = api.make_candidate(release.assets[0], { version: '20261217153209' }, cfgFilename, {});
api.finalize_checksum(candMissing, [], true, ['sha256sums_pretty.txt:network_error']);
eq('missing checksum blocked by default', candMissing.blocked_reason, 'checksum_missing');
check('missing checksum message names cause', candMissing.blocking_error.includes('network_error'));
const candOptional = api.make_candidate(release.assets[0], { version: '20261217153209' }, cfgFilename, {});
api.finalize_checksum(candOptional, [], false, []);
eq('missing checksum allowed when require_checksum=0', candOptional.blocked_reason, null);
const candConflict = api.make_candidate(release.assets[0], { version: '20261217153209' }, cfgFilename, {});
api.finalize_checksum(candConflict, [{ source: 'manifest', sha256: SHA_A }, { source: 'github_digest', sha256: SHA_B }], true, []);
eq('conflicting checksum sources blocked', candConflict.blocked_reason, 'checksum_conflict');
const candDigest = api.make_candidate(release.assets[0], { version: '20261217153209' }, cfgFilename, {});
api.finalize_checksum(candDigest, [{ source: 'github_digest', sha256: SHA_A }], true, []);
eq('digest checksum assigned', candDigest.sha256, SHA_A);
eq('digest source recorded', candDigest.checksum_source, 'github_digest');
check('digest match accepted', api.check_digest(SHA_A, SHA_A, true).ok);
eq('digest mismatch rejected', api.check_digest(SHA_A, SHA_B, true).error, 'sha256_mismatch');
eq('digest missing rejected when required', api.check_digest('', SHA_A, true).error, 'checksum_missing');
check('digest missing allowed when optional', api.check_digest('', SHA_A, false).ok);

/* 6. selection state and version gate */
const stateSel = { release_version: '202612171532' };
api.apply_selection(stateSel, { name: PT_ASSET, version: '20261217153209', blocked_reason: null }, { version: '20261217153209' });
eq('same version marked same', stateSel.version_reason, 'same');
eq('same version not update', stateSel.update_available, false);
const stateNew = {};
api.apply_selection(stateNew, { name: PT_ASSET, version: '20261218000000' }, { version: '20261217153209' });
eq('newer version detected', stateNew.version_reason, 'newer');
eq('newer version update_available', stateNew.update_available, true);
const stateOld = {};
api.apply_selection(stateOld, { name: PT_ASSET, version: '20261217153209' }, { version: '20261218000000' });
eq('older version marked downgrade', stateOld.version_reason, 'older');
eq('older version downgrade flag', stateOld.downgrade, true);
const stateInc = {};
api.apply_selection(stateInc, { name: PT_ASSET, version: 'r28000-abc' }, { version: '20261217153209' });
eq('incomparable marked', stateInc.version_reason, 'incomparable');

const stNew = { selected: { version: '20261218000000' }, current_version: '20261217153209' };
eq('gate allows newer', api.check_version_gate(cfgFilename, stNew, false).ok, true);
const stInc2 = { selected: { version: 'r28000-abc' }, current_version: '20261217153209' };
eq('gate blocks incomparable', api.check_version_gate(cfgFilename, stInc2, false).error, 'version_incomparable');
eq('gate force overrides incomparable', api.check_version_gate(cfgFilename, stInc2, true).ok, true);
const stOld2 = { selected: { version: '20261217153209' }, current_version: '20261218000000' };
eq('gate blocks downgrade', api.check_version_gate(cfgFilename, stOld2, false).error, 'downgrade_refused');
eq('gate downgrade with allow_downgrade=1 ok', api.check_version_gate({ ...cfgFilename, allow_downgrade: '1' }, stOld2, false).ok, true);
const stSame = { selected: { version: '20261217153209' }, current_version: '20261217153209' };
eq('gate blocks same version', api.check_version_gate(cfgFilename, stSame, false).error, 'already_current');
eq('gate force allows same', api.check_version_gate(cfgFilename, stSame, true).ok, true);

check('candidate valid', api.candidate_still_valid({ ...selFilename.candidates[0], sha256: SHA_A, blocked_reason: null }, cfgFilename, ptDev).ok);
check('candidate allows explicit manual device mismatch', api.candidate_still_valid(selFilename.candidates[0], cfgFilename, znDev).ok);
eq('candidate rejects path traversal name', api.candidate_still_valid({ ...selFilename.candidates[0], name: '../evil.itb' }, cfgFilename, ptDev).error, 'invalid_asset_name');
eq('candidate rejects initramfs', api.candidate_still_valid({ ...selFilename.candidates[0], name: PT_RECOVERY }, cfgFilename, ptDev).error, 'asset_rejected:excluded_token:initramfs');
check('asset_match mismatch rejected', !api.candidate_still_valid({ ...selFilename.candidates[0], sha256: SHA_A }, { ...cfgFilename, asset_match: 'NOPE' }, ptDev).ok);

/* 7. GitHub URL / web fallback helpers */
eq('resolve mirror prefix', api.resolve_asset_url({ name: 'a.itb', browser_download_url: 'https://github.com/o/r/releases/download/t/a.itb' }, { mirror: 'https://mirror.example/fw' }), 'https://mirror.example/fw/a.itb');
eq('resolve mirror template url', api.resolve_asset_url({ name: 'a.itb', browser_download_url: 'https://github.com/o/r/releases/download/t/a.itb' }, { mirror: 'https://proxy.example/{url}' }), 'https://proxy.example/https://github.com/o/r/releases/download/t/a.itb');
eq('resolve mirror template asset', api.resolve_asset_url({ name: 'a.itb', browser_download_url: 'https://github.com/o/r/releases/download/t/a.itb' }, { mirror: 'https://mirror.example/{asset}' }), 'https://mirror.example/a.itb');
const mirrorUrl = 'https://github.com/o/r/releases/download/t/a.itb';
const presets = api.mirror_presets();
check('mirror presets available', presets.length >= 3 && presets.some(p => p.id === 'ghproxy' && p.template.includes('{url}')));
check('legacy mirror is custom mode', api.normalize_mirror_mode({ mirror: 'https://mirror.example/fw' }) === 'custom');
check('legacy empty mirror is direct mode', api.normalize_mirror_mode({}) === 'direct');
check('explicit auto mode kept', api.normalize_mirror_mode({ mirror_mode: 'auto', mirror: 'x' }) === 'auto');
const mAuto = api.mirror_candidates({ mirror_mode: 'auto' }, mirrorUrl, 'a.itb');
eq('auto chain starts direct', mAuto[0].source, 'direct');
check('auto chain has built-in presets', mAuto.some(x => x.source === 'preset:ghproxy' && x.url === 'https://gh-proxy.com/' + mirrorUrl));
eq('direct chain length', api.mirror_candidates({ mirror_mode: 'direct' }, mirrorUrl, 'a.itb').length, 1);
const mPreset = api.mirror_candidates({ mirror_mode: 'preset', mirror_preset: 'ghfast' }, mirrorUrl, 'a.itb');
eq('preset chain first url', mPreset[0].url, 'https://ghfast.top/' + mirrorUrl);
eq('preset chain falls back direct', mPreset[1].source, 'direct');
const mCustom = api.mirror_candidates({ mirror_mode: 'custom', mirror: 'https://mirror.example/{asset}' }, mirrorUrl, 'a.itb');
eq('custom mirror chain first url', mCustom[0].url, 'https://mirror.example/a.itb');
eq('custom mirror chain fallback direct', mCustom[1].source, 'direct');
const mAutoCustom = api.mirror_candidates({ mirror_mode: 'auto', mirror: 'https://mirror.example/{url}' }, mirrorUrl, 'a.itb');
check('auto chain includes custom mirror', mAutoCustom.some(x => x.source === 'custom'));
check('auto does not mirror non-github urls', api.mirror_candidates({ mirror_mode: 'auto' }, 'https://ghe.example/o/r/releases/download/a.itb', 'a.itb').length === 1);
const mPage = api.mirror_candidates({ mirror_mode: 'auto' }, 'https://github.com/o/r/releases/latest', '', { page_only: true });
check('page fallback chain mirrors github pages', mPage.length >= 3 && mPage[1].source.startsWith('preset:'));
const mSummary = api.config_summary({ repo: 'o/r', mirror: 'https://mirror.example/{url}' });
eq('config summary mirror mode', mSummary.mirror_mode, 'custom');
check('config summary provides presets', Array.isArray(mSummary.mirror_presets) && mSummary.mirror_presets.length >= 3);
eq('mirror source label', api.mirror_source_label('preset:ghproxy'), 'gh-proxy.com');
const oldSysupgradeEnv = process.env.WRTUPDATE_SYSUPGRADE_BIN;
process.env.WRTUPDATE_SYSUPGRADE_BIN = '/tmp/fake-sysupgrade';
eq('sysupgrade env override', api.resolve_sysupgrade_bin(), '/tmp/fake-sysupgrade');
delete process.env.WRTUPDATE_SYSUPGRADE_BIN;
check('sysupgrade resolves standard candidates', ['/sbin/sysupgrade', '/usr/sbin/sysupgrade', '/usr/libexec/sysupgrade'].includes(api.resolve_sysupgrade_bin()));
if (oldSysupgradeEnv != null)
	process.env.WRTUPDATE_SYSUPGRADE_BIN = oldSysupgradeEnv;

const oldLogEnv = process.env.WRTUPDATE_LOG_FILE;
process.env.WRTUPDATE_LOG_FILE = '/virtual/wu-persist.log';
const persistPaths = api.paths();
eq('log path env override', api.make_log_path(persistPaths), '/virtual/wu-persist.log');
for (let i = 0; i < 320; i++)
	api.log_msg(persistPaths, 'entry-' + i + '-' + 'x'.repeat(480));
const persisted = files.get('/virtual/wu-persist.log') || '';
check('persistent log capped at max bytes', persisted.length <= 131072 && persisted.length > 60000);
check('persistent log keeps latest entry', persisted.includes('entry-319-'));
check('persistent log trims oldest entries', !persisted.includes('entry-0-'));
check('persistent log starts on line boundary', /^\[[0-9]{4}-[0-9]{2}-[0-9]{2} /.test(persisted));
check('log tail returns latest lines', api.log_tail(persistPaths, 3).length === 3 &&
	api.log_tail(persistPaths, 3)[2].includes('entry-319-'));
eq('log max bytes default', api.normalize_log_max_bytes(''), 131072);
eq('log max bytes clamp min', api.normalize_log_max_bytes('100'), 4096);
eq('log max bytes clamp max', api.normalize_log_max_bytes('9999999'), 1048576);
eq('log max bytes valid', api.normalize_log_max_bytes('65536'), 65536);
check('stage2 detected on ubus connection failure exit',
	api.sysupgrade_reached_stage2('Commencing upgrade. Closing all shell sessions.\nCommand failed: ubus call system sysupgrade (Connection failed)', 246));
check('stage2 detected on ubus invocation', api.sysupgrade_reached_stage2('ubus call system sysupgrade ...', 1));
check('stage2 detected on success', api.sysupgrade_reached_stage2('', 0));
check('stage2 detected on signal exit', api.sysupgrade_reached_stage2('', -15));
check('stage2 not detected on validation failure', !api.sysupgrade_reached_stage2('Image check failed.', 1));
const fakePsup = { sysupgrade: '/sbin/sysupgrade', ifdown: '/sbin/ifdown', ifup: '/sbin/ifup' };
let supArgs = api.build_sysupgrade_args({ keep_config: '1' }, fakePsup, '/tmp/fw.bin', {});
eq('sysupgrade args default keep', supArgs.args.join('|'), '/sbin/sysupgrade|/tmp/fw.bin');
check('sysupgrade args keep flag', supArgs.keep === true);
supArgs = api.build_sysupgrade_args({ keep_config: '1' }, fakePsup, '/tmp/fw.bin', {
	no_keep: true, skip_unchanged: true, backup_packages: true, force: true
});
eq('sysupgrade args optional flags', supArgs.args.join('|'), '/sbin/sysupgrade|-n|-u|-k|--force|/tmp/fw.bin');
check('sysupgrade args no_keep flag', supArgs.keep === false);
supArgs = api.build_sysupgrade_args({ keep_config: '0' }, fakePsup, '/tmp/fw.bin', {});
eq('sysupgrade args config keep_config=0', supArgs.args.join('|'), '/sbin/sysupgrade|-n|/tmp/fw.bin');
if (oldLogEnv != null)
	process.env.WRTUPDATE_LOG_FILE = oldLogEnv;
eq('api endpoint default', api.api_endpoint({ repo: 'o/r' }, '/releases/latest'), 'https://api.github.com/repos/o/r/releases/latest');
eq('api endpoint GHE repo template', api.api_endpoint({ repo: 'o/r', api_url: 'https://ghe.example/api/v3/{repo}' }, '/releases/latest'), 'https://ghe.example/api/v3/o/r/releases/latest');
eq('web base from GHE', api.web_base({ api_url: 'https://ghe.example/api/v3' }), 'https://ghe.example');
const html = '<a href="/o/r/releases/download/tag/fw1.itb">x</a><a href="/o/r/releases/download/tag/fw2.itb?x=1">y</a><a href="/o/r/releases/download/tag/fw2.itb">dup</a>';
const links = api.parse_web_asset_links(html, 'https://github.com');
eq('web asset links parsed', links.length, 2);
eq('web asset link name', links[0].name, 'fw1.itb');
eq('web asset link absolute url', links[0].browser_download_url, 'https://github.com/o/r/releases/download/tag/fw1.itb');
eq('html unescape', api.html_unescape('a&amp;b&quot;c'), 'a&b"c');

/* 8. normalize release with API digest */
const norm = api.normalize_release(JSON.parse(JSON.stringify({ ...release, assets: [{ name: PT_ASSET, size: '123', browser_download_url: 'https://x', digest: 'sha256:' + SHA_A }] })));
eq('normalized release tag', norm.tag_name, tag);
eq('normalized asset digest kept', norm.assets[0].digest, 'sha256:' + SHA_A);
eq('normalized asset size int', norm.assets[0].size, 123);

/* 9. embedded ucode selftest */
const selftestRc = api.selftest();
if (selftestRc !== 0 && shim.__out)
	console.log('selftest output:\n' + shim.__out);
check('embedded selftest returns 0', selftestRc === 0);
check('embedded selftest reports OK', String(shim.__out || '').includes('wrtupdate selftest: OK'));

console.log(`\nwrtupdate core tests: ${checks - failures}/${checks} passed`);
if (failures > 0) {
	console.log(`FAILURES: ${failures}`);
	process.exit(1);
}
console.log('wrtupdate core tests: OK');
