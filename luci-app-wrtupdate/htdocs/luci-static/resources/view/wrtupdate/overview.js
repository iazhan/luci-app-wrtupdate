'use strict';
'require view';
'require rpc';
'require poll';
'require ui';
'require uci';

var callStatus = rpc.declare({
	object: 'luci.wrtupdate',
	method: 'status'
});

var callAction = rpc.declare({
	object: 'luci.wrtupdate',
	method: 'action',
	params: ['action', 'force', 'keep', 'skip_orig', 'backup_pkgs']
});

var callSelect = rpc.declare({
	object: 'luci.wrtupdate',
	method: 'select',
	params: ['asset']
});

var callCancel = rpc.declare({
	object: 'luci.wrtupdate',
	method: 'cancel'
});

var callBackup = rpc.declare({
	object: 'luci.wrtupdate',
	method: 'backup'
});

var PHASE_PERCENT = {
	idle: 0,
	checking: 8,
	downloading: 35,
	downloaded: 50,
	verifying: 62,
	verified: 75,
	precheck: 84,
	prechecked: 92,
	applying: 100,
	applied: 100,
	error: 100,
	cancelled: 100
};

var PHASE_MSG = {
	idle: 'Idle',
	checking: 'Checking for updates',
	downloading: 'Downloading firmware',
	downloaded: 'Downloaded, waiting for verification',
	verifying: 'Verifying SHA-256',
	verified: 'Verified, waiting for precheck',
	precheck: 'Running sysupgrade -T precheck',
	prechecked: 'Precheck passed, waiting to flash',
	applying: 'Running sysupgrade, do not power off',
	applied: 'Flash triggered, system is rebooting',
	error: 'Task failed',
	cancelled: 'Task cancelled'
};

var ERROR_MSG = {
	repo_not_configured: 'Repository is not configured; set the GitHub repository in Basic Configuration',
	task_busy: 'Another background task is running; wait or cancel it',
	checksum_missing: 'No verifiable SHA-256 checksum found; publish sha256sums_pretty.txt or disable Require checksum',
	checksum_conflict: 'SHA-256 values from different sources conflict; upgrade refused',
	no_matching_asset: 'No asset matches the current device; check device, asset match or asset regex',
	device_mismatch: 'Asset does not match this device; refused',
	manifest_device_mismatch: 'The device in wrtupdate.json does not match this device',
	manifest_asset_missing: 'The asset referenced by wrtupdate.json is missing from the release',
	manifest_missing: 'No usable wrtupdate.json manifest found',
	multiple_candidates: 'Multiple candidate firmwares found; select one first',
	version_incomparable: 'Versions are not reliably comparable; automatic flashing is disabled',
	downgrade_refused: 'Automatic downgrade refused',
	already_current: 'Already on the latest version',
	asset_regex_required: 'Scheme regex requires an asset regex',
	invalid_asset_regex: 'Asset regex is not a valid regular expression',
	unsupported_scheme: 'Unsupported asset scheme',
	task_interrupted: 'Previous task did not finish cleanly (reboot or process interruption); click Check for Updates again'
};

var CONFIG_FIELDS = [
	{ key: 'repo', label: 'GitHub Repository', desc: 'Repository in owner/repo form', placeholder: 'owner/repo', full: true },
	{ key: 'device', label: 'Device ID', desc: 'Override detected device; leave empty to auto-detect' },
	{ key: 'config_name', label: 'Config Name', desc: 'Build config hint, e.g. PT1500-H01' },
	{
		key: 'scheme', type: 'select', label: 'Asset Scheme', desc: 'How release assets are selected',
		options: [
			{ value: 'auto', label: 'auto (manifest, then filename)' },
			{ value: 'filename', label: 'filename' },
			{ value: 'manifest', label: 'manifest' },
			{ value: 'regex', label: 'regex' }
		]
	},
	{ key: 'manifest_name', label: 'Manifest Name', desc: 'Optional manifest asset name, default wrtupdate.json' },
	{ key: 'asset_match', label: 'Asset Match', desc: 'Extra asset substring or regex filter' },
	{ key: 'asset_regex', label: 'Asset Regex', desc: 'Custom asset regex (required for regex scheme)' },
	{ key: 'version_regex', label: 'Version Regex', desc: 'Regex to extract version from asset name or tag' },
	{ key: 'checksum_files', label: 'Checksum Files', desc: 'Space-separated checksum asset names', full: true }
];

var ADVANCED_FIELDS = [
	{
		key: 'mirror_mode', type: 'select', label: 'Mirror Mode',
		desc: 'Mirror behavior: auto uses GitHub first, then falls back to built-in mirrors; direct never uses mirrors',
		options: [
			{ value: 'auto', label: 'auto (GitHub first, then mirrors)' },
			{ value: 'direct', label: 'direct (no mirror)' },
			{ value: 'preset', label: 'preset (selected built-in mirror)' },
			{ value: 'custom', label: 'custom (custom template or prefix)' }
		]
	},
	{
		key: 'mirror_preset', type: 'select', label: 'Built-in Mirror',
		desc: 'Built-in mirror tried first; falls back to GitHub direct if it fails',
		dynamic: 'mirror_presets'
	},
	{ key: 'mirror', label: 'Custom Mirror', desc: 'Custom mirror prefix or template ({url} / {asset}); used by Custom mode or as Auto fallback', full: true },
	{ key: 'log_max_bytes', label: 'Log Max Bytes', desc: 'Maximum persistent log size in bytes (4096-1048576); oldest lines are trimmed when exceeded' },
	{ key: 'wan_interface', label: 'WAN Interface', desc: 'WAN interface to release before sysupgrade (default wan)' },
	{ key: 'proxy', label: 'HTTP Proxy', desc: 'curl proxy URL, e.g. http://127.0.0.1:7890' },
	{ key: 'api_url', label: 'API URL', desc: 'GitHub Enterprise API base (may contain {repo})' },
	{ key: 'web_url', label: 'Web URL', desc: 'Optional web fallback base override' },
	{ key: 'token_file', label: 'Token File', desc: 'Read-only GitHub token file path; never logged', full: true }
];

var CHECK_FIELDS = [
	{ key: 'keep_config', type: 'checkbox', label: 'Keep configuration', desc: 'Preserve configuration during sysupgrade' },
	{ key: 'require_checksum', type: 'checkbox', label: 'Require SHA-256 checksum', desc: 'Refuse upgrade when no checksum source exists' },
	{ key: 'allow_downgrade', type: 'checkbox', label: 'Allow manual downgrade', desc: 'Allow manual upgrade to an older version' },
	{ key: 'include_prerelease', type: 'checkbox', label: 'Include pre-releases', desc: 'Include prerelease releases when checking updates' },
	{ key: 'auto_check', type: 'checkbox', label: 'Daily automatic check', desc: 'procd daily check with jitter; never flashes silently' },
	{ key: 'auto_download', type: 'checkbox', label: 'Auto download after check', desc: 'Download and verify after finding a candidate' },
	{ key: 'auto_apply', type: 'checkbox', label: 'Auto flash after checks', desc: 'Explicit opt-in; still runs device match, SHA-256 and sysupgrade -T' },
	{ key: 'release_wan_before_upgrade', type: 'checkbox', label: 'Release WAN before upgrade', desc: 'Disconnect WAN before flashing so PPPoE/ISP sessions are released cleanly' }
];

var CSS = [
	'.wu-page{--wu-accent:var(--mf-accent,var(--primary-color-high,#2563eb));--wu-border:var(--mf-border,var(--border-color-low,rgba(127,127,127,.16)));--wu-panel:var(--mf-card,var(--background-color-high,#ffffff));--wu-surface:var(--mf-card-subtle,var(--background-color-medium,#f1f3f5));--wu-text:var(--mf-ink,var(--text-color-high,#111827));--wu-muted:var(--mf-muted,var(--text-color-medium,#6b7280));--wu-info-bg:var(--mf-info-bg,var(--background-color-medium,#e6f6fa));--wu-info-fg:var(--mf-info-fg,var(--primary-color-high,#117a8c));--wu-ok-bg:var(--mf-ok-bg,var(--background-color-medium,#e7f8ee));--wu-ok-fg:var(--mf-ok-fg,var(--success-color-high,#1d8f4c));--wu-warn-bg:var(--mf-warn-bg,var(--background-color-medium,#fff5d6));--wu-warn-fg:var(--mf-warn-fg,#9a6700);--wu-danger-bg:var(--mf-danger-bg,var(--background-color-medium,#ffebec));--wu-danger-fg:var(--mf-danger-fg,var(--error-color-high,#dc2626));--wu-muted-bg:var(--mf-muted-bg,var(--background-color-medium,#eef0f3));--wu-shadow:var(--mf-shadow,0 4px 16px rgba(15,23,42,.04));color:var(--wu-text);}',
	'.wu-tabs{display:inline-flex;flex-wrap:wrap;gap:3px;padding:4px;margin:0 0 16px 0;border-radius:12px;background:var(--wu-surface);border:1px solid var(--wu-border);}',
	'.wu-tab{border:0;background:transparent;color:var(--wu-muted);font-size:13px;font-weight:500;padding:7px 16px;border-radius:9px;cursor:pointer;line-height:1.4;transition:background .15s,color .15s;}',
	'.wu-tab:hover{color:var(--wu-text);}',
	'.wu-tab.active{background:var(--wu-text);color:var(--wu-panel);box-shadow:0 1px 2px rgba(0,0,0,.12);}',
	'.wu-tabpanel{display:none;}',
	'.wu-tabpanel.active{display:block;}',
	'.wu-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin:0 0 14px 0;}',
	'.wu-header h2{margin:0 0 5px 0;font-size:24px;line-height:1.2;font-weight:700;letter-spacing:.1px;color:var(--wu-text);}',
	'.wu-sub{font-size:12.5px;color:var(--wu-muted);line-height:1.5;max-width:760px;}',
	'.wu-version{font-size:11px;color:var(--wu-accent);background:var(--wu-panel);border:1px solid var(--wu-border);border-radius:999px;padding:3px 10px;white-space:nowrap;margin-top:3px;}',
	'.wu-panel{background:transparent;border:0;border-radius:0;padding:0;box-shadow:none;}',
	'.wu-top{display:grid;grid-template-columns:minmax(0,1.22fr) minmax(0,.78fr);gap:14px;align-items:stretch;}',
	'.wu-settings{display:grid;grid-template-columns:minmax(0,1.25fr) minmax(0,.75fr);gap:14px;align-items:start;}',
	'.wu-card{background:var(--wu-panel);border:1px solid var(--wu-border);border-radius:12px;padding:14px;min-width:0;}',
	'.wu-card + .wu-card{margin-top:14px;}',
	'.wu-top .wu-card + .wu-card,.wu-settings .wu-card + .wu-card{margin-top:0;}',
	'.wu-top + .wu-card{margin-top:14px;}',
	'.wu-card-title{display:flex;align-items:center;gap:8px;margin:0 0 12px 0;font-size:13px;font-weight:600;color:var(--wu-text);}',
	'.wu-badge{font-size:11px;font-weight:500;color:var(--wu-muted);background:var(--wu-panel);border:1px solid var(--wu-border);border-radius:7px;padding:2px 8px;margin-left:auto;white-space:nowrap;}',
	'.wu-banner{display:flex;align-items:center;gap:8px;border-radius:10px;padding:11px 14px;font-size:13px;font-weight:500;margin-bottom:12px;border:1px solid var(--wu-border);word-break:break-word;}',
	'.wu-banner.info{background:var(--wu-info-bg);color:var(--wu-info-fg);}',
	'.wu-banner.success{background:var(--wu-ok-bg);color:var(--wu-ok-fg);}',
	'.wu-banner.warning{background:var(--wu-warn-bg);color:var(--wu-warn-fg);}',
	'.wu-banner.error{background:var(--wu-danger-bg);color:var(--wu-danger-fg);}',
	'.wu-banner.muted{background:var(--wu-muted-bg);color:var(--wu-muted);}',
	'.wu-banner .wu-dot{width:8px;height:8px;border-radius:50%;background:currentColor;flex:0 0 auto;opacity:.75;}',
	'.wu-info-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px;}',
	'.wu-info{border:1px solid var(--wu-border);border-radius:10px;padding:10px 12px;min-width:0;background:var(--wu-panel);}',
	'.wu-info.full{grid-column:1/-1;}',
	'.wu-info-label{font-size:11px;color:var(--wu-muted);margin-bottom:4px;}',
	'.wu-info-value{font-size:12px;font-weight:600;line-height:1.45;word-break:break-word;overflow-wrap:anywhere;color:var(--wu-text);}',
	'.wu-notes{margin-top:10px;border-radius:10px;border:1px solid var(--wu-border);background:var(--wu-panel);padding:10px 12px;}',
	'.wu-notes-title{font-size:11px;color:var(--wu-muted);margin-bottom:4px;}',
	'.wu-notes-body{font-size:12px;white-space:pre-wrap;word-break:break-word;max-height:110px;overflow:auto;color:var(--wu-text);}',
	'.wu-progress{margin-top:10px;border-radius:10px;border:1px solid var(--wu-border);background:var(--wu-panel);padding:10px 12px;}',
	'.wu-progress-head{display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:500;margin-bottom:8px;color:var(--wu-text);}',
	'.wu-bar{height:8px;border-radius:999px;background:var(--wu-muted-bg);overflow:hidden;}',
	'.wu-bar>div{height:8px;border-radius:999px;background:var(--wu-accent);transition:width .3s ease;}',
	'.wu-clock{font-size:12px;color:var(--wu-muted);margin-top:7px;min-height:16px;font-variant-numeric:tabular-nums;}',
	'.wu-progress-meta{font-size:11.5px;color:var(--wu-muted);margin-top:4px;word-break:break-all;}',
	'.wu-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:12px;}',
	'.wu-actions .btn{width:100%;}',
	'.wu-actions-secondary{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-top:10px;}',
	'.wu-actions-secondary .btn{width:100%;}',
	'.wu-advanced-label{font-size:12px;font-weight:600;margin:14px 0 8px 0;color:var(--wu-text);}',
	'.wu-subsection-title{margin:14px 0 8px 0;font-size:12px;font-weight:600;color:var(--wu-text);}',
	'.wu-cand-card{padding:0;}',
	'.wu-cand-card>summary{padding:12px 14px;cursor:pointer;list-style:none;margin:0;}',
	'.wu-cand-card>summary::-webkit-details-marker{display:none;}',
	'.wu-cand-card>summary:after{content:"▾";margin-left:auto;color:var(--wu-muted);font-size:12px;}',
	'.wu-cand-card[open]>summary:after{content:"▴";}',
	'.wu-cand-card .wu-card-title{margin:0;width:100%;}',
	'.wu-cand-body{padding:0 14px 14px;}',
	'.wu-btn-sm{min-height:26px;padding:3px 10px;font-size:12px;line-height:1.4;}',
	'.wu-force{display:flex;align-items:center;gap:6px;margin-top:12px;padding-top:10px;border-top:1px solid var(--wu-border);font-size:12px;color:var(--wu-muted);}',
	'.wu-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;}',
	'.wu-field{min-width:0;}',
	'.wu-field.full{grid-column:1/-1;}',
	'.wu-field label{display:block;font-size:12px;font-weight:500;margin-bottom:4px;color:var(--wu-text);}',
	'.wu-input,.wu-select{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid var(--wu-border);border-radius:8px;background:var(--wu-panel);color:var(--wu-text);font-size:12.5px;outline:none;transition:border-color .15s,box-shadow .15s;}',
	'.wu-select option{background:var(--wu-panel);color:var(--wu-text);}',
	'.wu-input::placeholder{color:var(--wu-muted);opacity:.75;}',
	'.wu-input:focus,.wu-select:focus{border-color:var(--wu-accent);box-shadow:0 0 0 2px var(--wu-muted-bg);}',
	'.wu-help{font-size:11px;color:var(--wu-muted);margin-top:3px;line-height:1.35;}',
	'.wu-checks{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px 10px;margin-top:10px;}',
	'.wu-settings .wu-checks{grid-template-columns:minmax(0,1fr);}',
	'.wu-check{display:flex;align-items:flex-start;gap:7px;font-size:12px;color:var(--wu-text);min-width:0;line-height:1.4;}',
	'.wu-check input,.wu-check-opt input,.wu-force input{accent-color:var(--wu-accent);margin-top:1px;}',
	'.wu-details{margin-top:12px;border-top:1px dashed var(--wu-border);padding-top:10px;}',
	'.wu-details summary{cursor:pointer;font-size:12px;font-weight:500;color:var(--wu-accent);outline:none;}',
	'.wu-details .wu-form-grid{margin-top:10px;}',
	'.wu-config-actions{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap;}',
	'.wu-config-actions .btn{flex:1 1 auto;}',
	'.wu-search-row{display:flex;gap:8px;align-items:center;margin-bottom:8px;}',
	'.wu-search-row .wu-input{flex:1 1 auto;min-width:160px;}',
	'.wu-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:6px 0;font-size:11px;}',
	'.wu-chip{font-size:11px;padding:3px 9px;border-radius:999px;border:1px solid var(--wu-border);background:var(--wu-panel);color:var(--wu-text);cursor:pointer;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
	'.wu-chip:hover{border-color:var(--wu-accent);}',
	'.wu-table{width:100%;border-collapse:collapse;font-size:12px;}',
	'.wu-table th{text-align:left;font-weight:500;color:var(--wu-muted);font-size:11px;padding:6px 8px;border-bottom:1px solid var(--wu-border);white-space:nowrap;}',
	'.wu-table td{padding:8px;border-bottom:1px solid var(--wu-border);vertical-align:top;word-break:break-all;color:var(--wu-text);}',
	'.wu-table tr:last-child td{border-bottom:none;}',
	'.wu-table tr.selected{background:var(--wu-muted-bg);}',
	'.wu-tag{display:inline-block;font-size:10.5px;padding:1px 6px;border-radius:999px;margin-left:5px;vertical-align:middle;}',
	'.wu-tag.sel{background:var(--wu-info-bg);color:var(--wu-info-fg);}',
	'.wu-tag.rem{background:var(--wu-ok-bg);color:var(--wu-ok-fg);}',
	'.wu-filter-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:2px 0 8px 0;font-size:12px;color:var(--wu-muted);}',
	'.wu-check-opt{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--wu-text);}',
	'.wu-filter-device{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--wu-muted);}',
	'.wu-tag.other{background:var(--wu-muted-bg);color:var(--wu-muted);}',
	'.wu-hint{margin:-6px 0 10px 2px;font-size:11px;line-height:1.4;color:var(--wu-warn-fg);}',
	'.wu-muted{color:var(--wu-muted);font-size:12px;}',
	'.wu-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;word-break:break-all;}',
	'.wu-log{margin:0;padding:14px 16px;border-radius:10px;background:#111827;color:#e5e7eb;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.65;max-height:460px;min-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;}',
	'.wu-empty{padding:18px 10px;text-align:center;color:var(--wu-muted);font-size:12px;border:1px dashed var(--wu-border);border-radius:8px;background:var(--wu-surface);}',
	'.wu-preview-table{width:100%;border-collapse:collapse;font-size:12px;}',
	'.wu-preview-table td{padding:7px 0;vertical-align:top;border-bottom:1px dashed var(--wu-border);word-break:break-all;color:var(--wu-text);}',
	'.wu-preview-table tr:last-child td{border-bottom:none;}',
	'.wu-preview-table td:first-child{width:38%;color:var(--wu-muted);padding-right:8px;}',
	'@media(max-width:880px){.wu-top,.wu-settings{grid-template-columns:minmax(0,1fr);}}',
	'@media(max-width:640px){.wu-form-grid,.wu-checks,.wu-info-grid{grid-template-columns:minmax(0,1fr);}.wu-field.full,.wu-info.full{grid-column:auto;}.wu-panel{padding:12px;}.wu-actions-secondary{grid-template-columns:repeat(2,minmax(0,1fr));}}',
	'@media(max-width:440px){.wu-actions{grid-template-columns:minmax(0,1fr);}.wu-header{flex-direction:column;}}'
].join('\n');

function fmt(msg) {
	var s = _(msg);
	for (var i = 1; i < arguments.length; i++) {
		var v = arguments[i];
		s = s.replace('%s', (v == null) ? '' : String(v));
	}
	return s;
}

function trimStr(s) {
	return (s == null ? '' : String(s)).replace(/^\s+|\s+$/g, '');
}

function toBool(v) {
	if (v === true || v === 1)
		return true;
	var s = String(v == null ? '' : v).toLowerCase();
	return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function getHistory() {
	var raw = null;
	try {
		raw = window.localStorage.getItem('wrtupdate.history');
	} catch (e) {}
	if (!raw)
		return [];
	var arr = null;
	try {
		arr = JSON.parse(raw);
	} catch (e) {}
	if (!Array.isArray(arr))
		return [];
	var out = [];
	for (var i = 0; i < arr.length; i++) {
		var v = String(arr[i] || '');
		if (v && out.indexOf(v) < 0)
			out.push(v);
	}
	return out.slice(0, 10);
}

function saveHistory(arr) {
	try {
		window.localStorage.setItem('wrtupdate.history', JSON.stringify(arr.slice(0, 10)));
	} catch (e) {}
}

function getOnlyDevicePref() {
	try {
		var v = window.localStorage.getItem('wrtupdate.only_device');
		if (v === '0' || v === '1')
			return v;
	} catch (e) {}
	return null;
}

function saveOnlyDevicePref(val) {
	try {
		window.localStorage.setItem('wrtupdate.only_device', val ? '1' : '0');
	} catch (e) {}
}

function fuzzyMatch(text, token) {
	if (text.indexOf(token) >= 0)
		return true;
	var pos = 0;
	for (var i = 0; i < token.length; i++) {
		var idx = text.indexOf(token.charAt(i), pos);
		if (idx < 0)
			return false;
		pos = idx + 1;
	}
	return true;
}

function tokenMatches(name, version, token) {
	if (name.indexOf(token) >= 0 || version.indexOf(token) >= 0)
		return true;
	if (/^[0-9._-]+$/.test(token))
		return false;
	return fuzzyMatch(name, token) || fuzzyMatch(version, token);
}

function matchQuery(cand, query) {
	var q = trimStr(query).toLowerCase();
	if (!q)
		return true;
	var tokens = q.split(/\s+/);
	var name = String(cand.name || '').toLowerCase();
	var version = String(cand.version || '').toLowerCase();
	for (var i = 0; i < tokens.length; i++) {
		if (!tokenMatches(name, version, tokens[i]))
			return false;
	}
	return true;
}

function fmtBytes(n) {
	if (n == null || n === '')
		return '-';
	n = Number(n);
	if (!isFinite(n))
		return String(n);
	if (n < 1024)
		return n + ' B';
	if (n < 1024 * 1024)
		return (n / 1024).toFixed(1) + ' KiB';
	if (n < 1024 * 1024 * 1024)
		return (n / 1024 / 1024).toFixed(1) + ' MiB';
	return (n / 1024 / 1024 / 1024).toFixed(2) + ' GiB';
}

function fmtDuration(sec) {
	sec = Math.max(0, Math.round(Number(sec) || 0));
	var m = Math.floor(sec / 60);
	var s = sec % 60;
	return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
}

function fmtTime(epoch) {
	if (!epoch)
		return '-';
	try {
		return new Date(Number(epoch) * 1000).toLocaleString();
	} catch (e) {
		return String(epoch);
	}
}

function clearNode(node) {
	if (!node)
		return;
	while (node.firstChild)
		node.removeChild(node.firstChild);
}

function infoTile(label, value, full) {
	var text = (value == null || value === '') ? '-' : String(value);
	return E('div', { 'class': 'wu-info' + (full ? ' full' : '') }, [
		E('div', { 'class': 'wu-info-label' }, [ label ]),
		E('div', { 'class': 'wu-info-value' }, [ text ])
	]);
}

return view.extend({
	status: {},
	tab: 'status',
	history: [],
	search: '',
	busy: false,
	saving: false,
	pendingAction: null,
	etaBase: null,
	forceFlag: false,
	onlyDevice: true,
	flashModalShown: false,
	nodes: {},
	buttons: {},
	inputs: {},

	load: function() {
		var pStatus = callStatus().catch(function(err) {
			return { error: 'status_rpc_failed', detail: (err && err.message) ? err.message : String(err) };
		});
		var pUci = uci.load('wrtupdate').catch(function() {});
		return Promise.all([ pStatus, pUci ]).then(function(res) {
			return res[0];
		});
	},

	notify: function(msg, type) {
		if (ui && typeof ui.addNotification === 'function')
			ui.addNotification(null, E('p', {}, [ msg ]), type || 'info');
	},

	isLocked: function() {
		var st = this.status || {};
		if (st.running || this.busy || this.saving)
			return true;
		if (this.pendingAction && (Date.now() - this.pendingAction.at) < 20000)
			return true;
		return false;
	},

	applyStatus: function(st) {
		if (st && typeof st === 'object')
			this.status = st;
		var s = this.status || {};
		if (this.pendingAction) {
			var p = this.pendingAction;
			var previewAt = (s.preview && s.preview.preview_at) ? s.preview.preview_at : null;
			var changed = !!s.running || s.phase !== p.phase || s.last_check !== p.lastCheck || previewAt !== p.previewAt;
			if (p.action === 'preview')
				changed = (previewAt !== p.previewAt) || (s.error && s.error !== p.error);
			if (changed || (Date.now() - p.at) > 20000)
				this.pendingAction = null;
		}
	},

	pollStatus: function() {
		var self = this;
		return callStatus().then(function(st) {
			self.applyStatus(st);
			self.refresh();
		}).catch(function() {
			/* keep last known state on transient rpc errors */
		});
	},

	rememberAsset: function(name) {
		if (!name)
			return;
		var h = this.history.slice(0);
		var idx = h.indexOf(name);
		if (idx >= 0)
			h.splice(idx, 1);
		h.unshift(name);
		this.history = h.slice(0, 10);
		saveHistory(this.history);
	},

	doAction: function(action, force, opts) {
		var self = this;
		if (this.busy || this.isLocked())
			return;
		opts = opts || {};
		if (action === 'upgrade' && !opts.confirmed) {
			this.openUpgradeModal();
			return;
		}
		var st = this.status || {};
		if (action === 'upgrade')
			this.flashModalShown = false;
		this.pendingAction = {
			action: action,
			at: Date.now(),
			phase: st.phase,
			lastCheck: st.last_check || null,
			previewAt: (st.preview && st.preview.preview_at) ? st.preview.preview_at : null,
			error: st.error || null
		};
		if (action === 'upgrade' && st.selected && st.selected.name)
			this.rememberAsset(st.selected.name);
		this.busy = true;
		this.refreshButtons();
		var keepArg = action === 'upgrade' ? (opts.no_keep ? '0' : '1') : '';
		var skipArg = action === 'upgrade' ? (opts.skip_orig ? '1' : '0') : '';
		var pkgArg = action === 'upgrade' ? (opts.backup_pkgs ? '1' : '0') : '';
		callAction(action, force ? '1' : '0', keepArg, skipArg, pkgArg).then(function(res) {
			self.busy = false;
			if (!res || res.result !== true) {
				self.pendingAction = null;
				self.notify(fmt('Operation failed: %s', (res && res.error) ? res.error : 'unknown'), 'danger');
			} else {
				self.notify(fmt('Background task started: %s', action), 'info');
			}
			self.refreshButtons();
			return self.pollStatus();
		}).catch(function(err) {
			self.busy = false;
			self.pendingAction = null;
			self.notify(fmt('RPC failed: %s', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	openUpgradeModal: function() {
		var self = this;
		if (this.busy || this.isLocked())
			return;
		var st = this.status || {};
		var sel = st.selected || null;
		var keepCb = E('input', { 'type': 'checkbox' });
		keepCb.checked = toBool(this.cfgValue('keep_config'));
		var skipCb = E('input', { 'type': 'checkbox' });
		var pkgCb = E('input', { 'type': 'checkbox' });
		var lines = [];
		if (sel) {
			lines.push(E('li', {}, [ _('Target Asset') + ': ' + String(sel.name || '-') ]));
			lines.push(E('li', {}, [ _('Candidate Version') + ': ' + String(sel.version || st.latest_version || '-') ]));
			lines.push(E('li', {}, [ _('Size') + ': ' + fmtBytes(sel.size) ]));
			if (sel.sha256)
				lines.push(E('li', {}, [ 'SHA-256: ' + String(sel.sha256) ]));
			if (sel.device_match === false)
				lines.push(E('li', {}, [ _('Selected firmware does not match the detected device; manual selection, sysupgrade -T precheck still required.') ]));
		} else {
			lines.push(E('li', {}, [ _('No firmware downloaded yet; check, download and verify first') ]));
		}
		var body = [
			E('p', {}, [ _('Review the firmware details and click Continue to start flashing. Never power off during flashing.') ]),
			E('ul', {}, lines)
		];
		if (this.forceFlag)
			body.push(E('p', { 'class': 'alert-message danger' }, [ _('Force flash even though the version may be older or incomparable? Never power off during flashing.') ]));
		if (toBool(this.cfgValue('release_wan_before_upgrade')))
			body.push(E('p', { 'class': 'alert-message' }, [ _('WAN/PPPoE will be disconnected briefly before flashing to release the old session.') ]));
		body.push(E('p', {}, E('label', { 'class': 'btn' }, [
			keepCb, ' ', _('Keep settings and retain the current configuration')
		])));
		body.push(E('p', {}, E('label', { 'class': 'btn' }, [
			skipCb, ' ', _('Skip from backup files that are equal to those in /rom')
		])));
		body.push(E('p', {}, E('label', { 'class': 'btn' }, [
			pkgCb, ' ', _('Include in backup a list of current installed packages at /etc/backup/installed_packages.txt')
		])));
		body.push(E('div', { 'class': 'right' }, [
			E('button', {
				'class': 'btn',
				'type': 'button',
				'click': function() { if (ui && typeof ui.hideModal === 'function') ui.hideModal(); }
			}, [ _('Cancel') ]),
			' ',
			E('button', {
				'class': 'btn cbi-button-action important',
				'type': 'button',
				'click': function() {
					if (ui && typeof ui.hideModal === 'function') ui.hideModal();
					self.doAction('upgrade', self.forceFlag, {
						confirmed: true,
						no_keep: !keepCb.checked,
						skip_orig: skipCb.checked,
						backup_pkgs: pkgCb.checked
					});
				}
			}, [ _('Continue') ])
		]));
		if (ui && typeof ui.showModal === 'function') {
			ui.showModal(_('Flash firmware?'), body);
		} else if (window.confirm(_('Review the firmware details and click Continue to start flashing. Never power off during flashing.'))) {
			this.doAction('upgrade', this.forceFlag, {
				confirmed: true,
				no_keep: !keepCb.checked,
				skip_orig: skipCb.checked,
				backup_pkgs: pkgCb.checked
			});
		}
	},

	showFlashingModal: function() {
		if (this.flashModalShown)
			return;
		this.flashModalShown = true;
		var msg = _('The system is flashing the firmware now. DO NOT POWER OFF THE DEVICE! Wait a few minutes before reconnecting.');
		if (ui && typeof ui.showModal === 'function')
			ui.showModal(_('Flashing firmware…'), [
				E('p', {}, [ E('span', { 'class': 'spinning' }, [ msg ]) ])
			]);
		else
			this.notify(msg, 'info');
		if (ui && typeof ui.awaitReconnect === 'function')
			ui.awaitReconnect(window.location.host);
	},

	doSelect: function(asset) {
		var self = this;
		if (this.busy || this.isLocked())
			return;
		var st = this.status || {};
		var cands = Array.isArray(st.candidates) ? st.candidates : [];
		var target = null;
		for (var ci = 0; ci < cands.length; ci++)
			if (cands[ci].name === asset) {
				target = cands[ci];
				break;
			}
		if (target && target.device_match === false &&
		    !window.confirm(_('This firmware does not match the currently detected device. Select it anyway? sysupgrade -T precheck is still required before flashing.')))
			return;
		this.busy = true;
		this.refreshButtons();
		callSelect(asset).then(function(res) {
			self.busy = false;
			if (!res || res.result === false) {
				self.notify(fmt('Selecting candidate failed: %s', (res && res.error) ? res.error : 'unknown'), 'danger');
			} else {
				self.rememberAsset(asset);
				self.notify(fmt('Candidate selected: %s', asset), 'info');
			}
			self.refreshButtons();
			return self.pollStatus();
		}).catch(function(err) {
			self.busy = false;
			self.notify(fmt('RPC failed: %s', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	doCancel: function() {
		var self = this;
		if (this.busy)
			return;
		this.busy = true;
		this.refreshButtons();
		callCancel().then(function(res) {
			self.busy = false;
			if (res && res.result === false)
				self.notify(fmt('Cancel failed: %s', res.error || 'unknown'), 'danger');
			else
				self.notify(_('Task cancelled'), 'info');
			self.refreshButtons();
			return self.pollStatus();
		}).catch(function(err) {
			self.busy = false;
			self.notify(fmt('RPC failed: %s', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	doBackup: function() {
		var self = this;
		if (this.busy || this.isLocked())
			return;
		this.busy = true;
		this.refreshButtons();
		callBackup().then(function(res) {
			self.busy = false;
			if (!res || !res.ok || !res.base64) {
				self.notify(fmt('Backup download failed: %s', (res && res.error) ? res.error : 'unknown'), 'danger');
				self.refreshButtons();
				return;
			}
			try {
				var bin = window.atob(res.base64);
				var bytes = new Uint8Array(bin.length);
				for (var i = 0; i < bin.length; i++)
					bytes[i] = bin.charCodeAt(i);
				var blob = new Blob([ bytes ], { type: 'application/gzip' });
				var url = window.URL.createObjectURL(blob);
				var a = document.createElement('a');
				a.href = url;
				a.download = res.name || 'wrtupdate-backup.tar.gz';
				document.body.appendChild(a);
				a.click();
				document.body.removeChild(a);
				window.setTimeout(function() { window.URL.revokeObjectURL(url); }, 3000);
				self.notify(fmt('System backup downloaded: %s', a.download), 'info');
			} catch (e) {
				self.notify(fmt('Backup download failed: %s', (e && e.message) ? e.message : e), 'danger');
			}
			self.refreshButtons();
		}).catch(function(err) {
			self.busy = false;
			self.notify(fmt('RPC failed: %s', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	errorText: function(code) {
		if (!code)
			return '';
		var msg = ERROR_MSG[code];
		return msg ? (_(msg) + ' [' + code + ']') : String(code);
	},

	phaseText: function(phase) {
		return _(PHASE_MSG[phase || 'idle'] || PHASE_MSG.idle);
	},

	checksumText: function(c) {
		var cs = (c && c.checksum_source) ? c.checksum_source : 'none';
		if (cs === 'none')
			return _('No checksum');
		if (cs === 'manifest')
			return _('Manifest');
		if (cs === 'github_digest')
			return _('GitHub digest');
		if (cs.indexOf('checksum_file:') === 0)
			return fmt('Checksum file: %s', cs.substring('checksum_file:'.length));
		return cs;
	},

	needsForce: function(st) {
		if (!st.selected)
			return false;
		return st.version_reason === 'incomparable' || st.version_reason === 'older' || st.version_reason === 'same';
	},

	cfgValue: function(key) {
		var v = null;
		try {
			v = uci.get('wrtupdate', 'main', key);
		} catch (e) {}
		if (v == null && this.status && this.status.config)
			v = this.status.config[key];
		return v;
	},

	formSnapshot: function() {
		var all = CONFIG_FIELDS.concat(ADVANCED_FIELDS, CHECK_FIELDS);
		var snap = {};
		for (var i = 0; i < all.length; i++) {
			var f = all[i];
			var el = this.inputs[f.key];
			if (!el)
				continue;
			snap[f.key] = (f.type === 'checkbox') ? (el.checked ? '1' : '0') : trimStr(el.value);
		}
		return snap;
	},

	sameSnapshot: function(a, b) {
		for (var k in a)
			if (a[k] !== b[k])
				return false;
		return true;
	},

	fillConfigForm: function() {
		for (var i = 0; i < CONFIG_FIELDS.length; i++)
			this.fillField(CONFIG_FIELDS[i]);
		for (var j = 0; j < ADVANCED_FIELDS.length; j++)
			this.fillField(ADVANCED_FIELDS[j]);
		for (var k = 0; k < CHECK_FIELDS.length; k++)
			this.fillField(CHECK_FIELDS[k]);
		this.updateMirrorVisibility();
		this.formOriginal = this.formSnapshot();
	},

	mirrorPresets: function() {
		var st = this.status || {};
		if (st.config && Array.isArray(st.config.mirror_presets))
			return st.config.mirror_presets;
		if (Array.isArray(st.mirror_presets))
			return st.mirror_presets;
		return [];
	},

	mirrorSourceText: function(source) {
		var s = source ? String(source) : '';
		if (!s || s === 'direct')
			return _('GitHub direct');
		if (s === 'custom')
			return _('Custom mirror');
		if (s.indexOf('preset:') === 0) {
			var id = s.substring(7);
			var list = this.mirrorPresets();
			for (var i = 0; i < list.length; i++)
				if (String(list[i].id) === id)
					return String(list[i].label || id);
			return id;
		}
		return s;
	},

	updateMirrorVisibility: function() {
		var mode = this.inputs.mirror_mode ? String(this.inputs.mirror_mode.value || '') : '';
		if (!mode)
			mode = 'direct';
		var set = function(wrap, visible) {
			if (wrap && wrap.style)
				wrap.style.display = visible ? '' : 'none';
		};
		if (!this.fieldWraps)
			return;
		set(this.fieldWraps.mirror_preset, mode === 'preset');
		set(this.fieldWraps.mirror, mode === 'custom' || mode === 'auto');
	},

	fillField: function(f) {
		var el = this.inputs[f.key];
		if (!el)
			return;
		var v = this.cfgValue(f.key);
		if (f.type === 'checkbox')
			el.checked = toBool(v);
		else if (f.type === 'select') {
			var fallback = (f.key === 'scheme') ? 'auto' : (f.key === 'mirror_mode' ? 'direct' : '');
			el.value = (v == null || v === '') ? fallback : String(v);
		} else
			el.value = (v == null) ? '' : String(v);
	},

	saveConfig: function() {
		var self = this;
		if (this.busy || this.saving)
			return;
		if (this.formOriginal && this.sameSnapshot(this.formOriginal, this.formSnapshot())) {
			this.notify(_('No changes to save'), 'info');
			return;
		}
		this.busy = true;
		this.saving = true;
		this.refreshButtons();
		var all = CONFIG_FIELDS.concat(ADVANCED_FIELDS, CHECK_FIELDS);
		uci.load('wrtupdate').catch(function() {}).then(function() {
			if (uci.get('wrtupdate', 'main') == null)
				uci.add('wrtupdate', 'wrtupdate', 'main');
			for (var i = 0; i < all.length; i++) {
				var f = all[i];
				var el = self.inputs[f.key];
				if (!el)
					continue;
				var val;
				if (f.type === 'checkbox')
					val = el.checked ? '1' : '0';
				else
					val = trimStr(el.value);
				uci.set('wrtupdate', 'main', f.key, val);
			}
			return uci.save();
		}).then(function() {
			return uci.apply();
		}).then(function() {
			if (ui && ui.changes && typeof ui.changes.setIndicator === 'function')
				ui.changes.setIndicator(0);
			self.busy = false;
			self.saving = false;
			self.formOriginal = self.formSnapshot();
			self.notify(_('Configuration saved'), 'info');
			self.refreshButtons();
			return self.pollStatus();
		}).catch(function(err) {
			self.busy = false;
			self.saving = false;
			self.notify(fmt('Failed to save configuration: %s', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	reloadConfigForm: function() {
		var self = this;
		if (this.busy || this.saving)
			return;
		this.saving = true;
		this.refreshButtons();
		uci.unload('wrtupdate');
		uci.load('wrtupdate').then(function() {
			self.fillConfigForm();
			self.saving = false;
			self.notify(_('Configuration reloaded'), 'info');
			self.refreshButtons();
		}).catch(function(err) {
			self.saving = false;
			self.notify(fmt('Failed to reload configuration: %s', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	refreshButtons: function() {
		var st = this.status || {};
		var selected = st.selected || null;
		var locked = this.isLocked();
		var b = this.buttons;
		if (!b.check)
			return;
		b.check.disabled = locked;
		b.preview.disabled = locked;
		b.backup.disabled = locked;
		b.download.disabled = locked || !selected || !!st.needs_selection || !!st.blocked_reason;
		b.verify.disabled = locked || !selected || !st.download || !st.download.path;
		var needForce = this.needsForce(st);
		b.upgrade.disabled = locked || !selected || !!st.needs_selection || !!st.blocked_reason || (needForce && !this.forceFlag);
		b.cancel.disabled = !st.running;
		if (b.saveConfig)
			b.saveConfig.disabled = locked;
		if (b.reloadConfig)
			b.reloadConfig.disabled = locked;
		if (this.forceCb)
			this.forceCb.disabled = locked;
	},

	mkBtn: function(label, variant, handler) {
		var cls;
		if (variant === 'primary')
			cls = 'btn cbi-button cbi-button-action important';
		else if (variant === 'danger')
			cls = 'btn cbi-button cbi-button-negative';
		else if (variant === 'small')
			cls = 'btn cbi-button cbi-button-neutral wu-btn-sm';
		else
			cls = 'btn cbi-button cbi-button-neutral';
		return E('button', {
			'class': cls,
			'type': 'button',
			'click': handler
		}, [ label ]);
	},

	switchTab: function(key) {
		if (!this.tabPanels || !this.tabPanels[key])
			return;
		this.tab = key;
		for (var k in this.tabPanels) {
			var active = (k === key);
			this.tabPanels[k].style.display = active ? 'block' : 'none';
			this.tabPanels[k].setAttribute('class', 'wu-tabpanel' + (active ? ' active' : ''));
			if (this.tabButtons && this.tabButtons[k])
				this.tabButtons[k].setAttribute('class', 'wu-tab' + (active ? ' active' : ''));
		}
	},

	defaultOnlyDevice: function() {
		var st = this.status || {};
		var dev = st.device || {};
		var canFilter = !!(dev.identifiers && dev.identifiers.length);
		if (!canFilter)
			return false;
		var pref = getOnlyDevicePref();
		if (pref !== null)
			return pref === '1';
		var sel = st.selected || null;
		if (sel && sel.device_match === false)
			return false;
		var cands = Array.isArray(st.candidates) ? st.candidates : [];
		for (var i = 0; i < cands.length; i++)
			if (cands[i].device_match === true)
				return true;
		return false;
	},

	makeField: function(f) {
		var self = this;
		var input;
		if (f.type === 'checkbox') {
			input = E('input', { 'type': 'checkbox' });
			self.inputs[f.key] = input;
			return E('label', { 'class': 'wu-check', 'title': f.desc ? _(f.desc) : null }, [
				input,
				E('span', {}, [ _(f.label) ])
			]);
		}
		if (f.type === 'select') {
			var opts = f.options || [];
			if (f.dynamic === 'mirror_presets') {
				var presets = self.mirrorPresets();
				opts = [ { value: '', label: '-' } ].concat(presets.map(function(p) {
					return { value: p.id, label: p.label || p.id };
				}));
			}
			input = E('select', { 'class': 'wu-select' }, opts.map(function(opt) {
				return E('option', { 'value': opt.value }, [ _(opt.label) ]);
			}));
			if (f.key === 'mirror_mode') {
				input.addEventListener('change', function() {
					if (String(input.value) === 'preset' && self.inputs.mirror_preset && !self.inputs.mirror_preset.value) {
						var plist = self.mirrorPresets();
						if (plist.length)
							self.inputs.mirror_preset.value = plist[0].id;
					}
					self.updateMirrorVisibility();
				});
			}
		} else {
			input = E('input', {
				'type': 'text',
				'class': 'wu-input',
				'placeholder': f.placeholder ? _(f.placeholder) : ''
			});
		}
		self.inputs[f.key] = input;
		var wrap = E('div', { 'class': 'wu-field' + (f.full ? ' full' : '') }, [
			E('label', {}, [ _(f.label) ]),
			input,
			f.desc ? E('div', { 'class': 'wu-help' }, [ _(f.desc) ]) : ''
		]);
		if (self.fieldWraps)
			self.fieldWraps[f.key] = wrap;
		return wrap;
	},

	buildStatic: function() {
		var self = this;
		this.inputs = {};
		this.buttons = {};
		this.nodes = {};
		this.fieldWraps = {};

		this.nodes.statusBanner = E('div', {});
		this.nodes.statusInfo = E('div', { 'class': 'wu-info-grid' });
		this.nodes.statusDetails = E('div', { 'class': 'wu-info-grid' });
		this.nodes.statusNotes = E('div', {});
		this.nodes.phaseLabel = E('span', {}, [ _('Progress') ]);
		this.nodes.phasePct = E('span', {}, [ '0%' ]);
		this.nodes.barFill = E('div', { 'style': 'width:0%;' });
		this.nodes.clock = E('div', { 'class': 'wu-clock' });
		this.nodes.progressMeta = E('div', { 'class': 'wu-progress-meta' });
		this.nodes.progressBox = E('div', { 'class': 'wu-progress', 'style': 'display:none;' }, [
			E('div', { 'class': 'wu-progress-head' }, [
				this.nodes.phaseLabel,
				this.nodes.phasePct
			]),
			E('div', { 'class': 'wu-bar' }, [
				this.nodes.barFill
			]),
			this.nodes.clock,
			this.nodes.progressMeta
		]);
		this.nodes.candidates = E('div', {});
		this.nodes.candCount = E('span', { 'class': 'wu-badge' }, [ '-' ]);
		this.nodes.preview = E('div', {});
		this.nodes.log = E('pre', { 'class': 'wu-log' });

		this.buttons.check = this.mkBtn(_('Check for Updates'), 'primary', function() { self.doAction('check', false); });
		this.buttons.preview = this.mkBtn(_('Preview Detection'), 'soft', function() { self.doAction('preview', false); });
		this.buttons.download = this.mkBtn(_('Download'), 'soft', function() { self.doAction('download', false); });
		this.buttons.verify = this.mkBtn(_('Verify SHA-256'), 'soft', function() { self.doAction('verify', false); });
		this.buttons.upgrade = this.mkBtn(_('Upgrade'), 'primary', function() { self.doAction('upgrade', self.forceFlag); });
		this.buttons.cancel = this.mkBtn(_('Cancel Task'), 'danger', function() { self.doCancel(); });
		this.buttons.backup = this.mkBtn(_('Download System Backup'), 'soft', function() { self.doBackup(); });
		this.buttons.saveConfig = this.mkBtn(_('Save Configuration'), 'primary', function() { self.saveConfig(); });
		this.buttons.reloadConfig = this.mkBtn(_('Reload'), 'soft', function() { self.reloadConfigForm(); });

		this.forceCb = E('input', {
			'type': 'checkbox',
			'change': function(ev) {
				self.forceFlag = !!(ev.target && ev.target.checked);
				self.refreshButtons();
			}
		});

		this.searchInput = E('input', {
			'type': 'text',
			'class': 'wu-input',
			'placeholder': _('Search assets (space separated keywords)'),
			'input': function(ev) {
				self.search = ev.target.value || '';
				self.refreshCandidates();
			}
		});

		this.onlyDeviceCb = E('input', {
			'type': 'checkbox',
			'change': function(ev) {
				self.onlyDevice = !!(ev.target && ev.target.checked);
				saveOnlyDevicePref(self.onlyDevice);
				self.refreshCandidates();
			}
		});
		this.nodes.onlyDeviceName = E('code', { 'class': 'wu-filter-device' }, [ '' ]);
		var onlyDeviceWrap = E('label', { 'class': 'wu-check-opt' }, [
			this.onlyDeviceCb,
			E('span', {}, [ _('Only show current detected device') ]),
			this.nodes.onlyDeviceName
		]);

		var formGrid = E('div', { 'class': 'wu-form-grid' }, CONFIG_FIELDS.map(function(f) {
			return self.makeField(f);
		}));
		var advGrid = E('div', { 'class': 'wu-form-grid' }, ADVANCED_FIELDS.map(function(f) {
			return self.makeField(f);
		}));
		var checks = E('div', { 'class': 'wu-checks' }, CHECK_FIELDS.map(function(f) {
			return self.makeField(f);
		}));

		var statusCard = E('section', { 'class': 'wu-card' }, [
			E('h3', { 'class': 'wu-card-title' }, [ _('System and Release Status') ]),
			this.nodes.statusInfo,
			this.nodes.statusNotes,
			this.nodes.progressBox,
			E('div', { 'class': 'wu-actions' }, [
				this.buttons.check,
				this.buttons.upgrade
			]),
			E('details', { 'class': 'wu-details' }, [
				E('summary', {}, [ _('Advanced Actions') ]),
				E('div', { 'class': 'wu-actions-secondary' }, [
					this.buttons.preview,
					this.buttons.download,
					this.buttons.verify,
					this.buttons.backup,
					this.buttons.cancel
				]),
				E('label', { 'class': 'wu-force' }, [
					this.forceCb,
					E('span', {}, [ _('Allow forced flash or downgrade (manual upgrades only; automatic tasks never force)') ])
				]),
				E('div', { 'class': 'wu-advanced-label' }, [ _('More Information') ]),
				this.nodes.statusDetails,
				E('h4', { 'class': 'wu-subsection-title' }, [ _('Detection Preview') ]),
				this.nodes.preview
			])
		]);

		var configCard = E('section', { 'class': 'wu-card' }, [
			E('h3', { 'class': 'wu-card-title' }, [ _('Basic Configuration') ]),
			formGrid,
			E('details', { 'class': 'wu-details' }, [
				E('summary', {}, [ _('Network and Mirror (optional)') ]),
				advGrid
			])
		]);

		var optionsCard = E('section', { 'class': 'wu-card' }, [
			E('h3', { 'class': 'wu-card-title' }, [ _('Upgrade Options') ]),
			checks,
			E('div', { 'class': 'wu-config-actions' }, [
				this.buttons.saveConfig,
				this.buttons.reloadConfig
			])
		]);

		this.nodes.candidatesCard = E('details', { 'class': 'wu-card wu-cand-card' }, [
			E('summary', { 'class': 'wu-card-title' }, [
				_('Candidates'),
				this.nodes.candCount
			]),
			E('div', { 'class': 'wu-cand-body' }, [
				E('div', { 'class': 'wu-search-row' }, [
					this.searchInput,
					this.mkBtn(_('Clear'), 'soft small', function() {
						self.searchInput.value = '';
						self.search = '';
						self.refreshCandidates();
					})
				]),
				E('div', { 'class': 'wu-filter-row' }, [ onlyDeviceWrap ]),
				this.nodes.candidates
			])
		]);
		var candidatesCard = this.nodes.candidatesCard;

		var logCard = E('section', { 'class': 'wu-card' }, [
			E('h3', { 'class': 'wu-card-title' }, [ _('Live Log') ]),
			this.nodes.log
		]);

		var tabs = [
			{ key: 'status', label: _('Firmware Status') },
			{ key: 'settings', label: _('Firmware Settings') },
			{ key: 'logs', label: _('Firmware Logs') }
		];
		this.tabButtons = {};
		var tabBar = E('div', { 'class': 'wu-tabs', 'role': 'tablist' });
		for (var ti = 0; ti < tabs.length; ti++) {
			(function(t) {
				var btn = E('button', {
					'class': 'wu-tab' + (self.tab === t.key ? ' active' : ''),
					'type': 'button',
					'role': 'tab',
					'click': function() { self.switchTab(t.key); }
				}, [ t.label ]);
				self.tabButtons[t.key] = btn;
				tabBar.appendChild(btn);
			})(tabs[ti]);
		}

		var statusPanel = E('div', {
			'class': 'wu-tabpanel' + (this.tab === 'status' ? ' active' : ''),
			'style': this.tab === 'status' ? 'display:block;' : 'display:none;'
		}, [
			this.nodes.statusBanner,
			statusCard,
			candidatesCard
		]);
		var settingsPanel = E('div', {
			'class': 'wu-tabpanel' + (this.tab === 'settings' ? ' active' : ''),
			'style': this.tab === 'settings' ? 'display:block;' : 'display:none;'
		}, [
			E('div', { 'class': 'wu-settings' }, [ configCard, optionsCard ])
		]);
		var logsPanel = E('div', {
			'class': 'wu-tabpanel' + (this.tab === 'logs' ? ' active' : ''),
			'style': this.tab === 'logs' ? 'display:block;' : 'display:none;'
		}, [
			logCard
		]);
		this.tabPanels = { status: statusPanel, settings: settingsPanel, logs: logsPanel };
		this.switchTab(this.tab);

		this.nodes.root = E('div', { 'class': 'wu-page' }, [
			E('style', {}, [ CSS ]),
			tabBar,
			E('div', { 'class': 'wu-header' }, [
				E('div', {}, [
					E('h2', {}, [ _('Firmware Online Upgrade') ]),
					E('div', { 'class': 'wu-sub' }, [ _('Generic OpenWrt / ImmortalWrt online upgrade with device detection, asset matching, SHA-256 verification and sysupgrade -T precheck.') ])
				]),
				E('span', { 'class': 'wu-version' }, [ 'wrtupdate' ])
			]),
			E('div', { 'class': 'wu-panel' }, [
				statusPanel,
				settingsPanel,
				logsPanel
			])
		]);
		return this.nodes.root;
	},

	render: function(data) {
		var self = this;
		this.history = getHistory();
		this.status = (data && typeof data === 'object') ? data : {};
		if (this.status && this.status.error === 'status_rpc_failed')
			this.notify(fmt('Failed to read wrtupdate status: %s', this.status.detail || ''), 'danger');
		if (this.status && this.status.selected && this.status.selected.name)
			this.rememberAsset(this.status.selected.name);
		this.forceFlag = false;
		this.onlyDevice = this.defaultOnlyDevice();
		this.flashModalShown = false;
		this.busy = false;
		this.saving = false;
		this.pendingAction = null;

		this.buildStatic();
		this.fillConfigForm();
		this.refresh();

		poll.add(function() {
			self.tick();
			return Promise.resolve();
		}, 1);
		poll.add(function() {
			return self.pollStatus();
		}, 2);

		return this.nodes.root;
	},

	tick: function() {
		this.updateClock();
		if (this.pendingAction && (Date.now() - this.pendingAction.at) >= 20000) {
			this.pendingAction = null;
			this.refreshButtons();
		}
	},

	updateClock: function() {
		if (!this.nodes.clock)
			return;
		var st = this.status || {};
		var now = Date.now();
		var parts = [];
		if (st.phase === 'downloading' && st.download) {
			if (this.etaBase && this.etaBase.seconds != null) {
				var left = Math.max(0, this.etaBase.seconds - (now - this.etaBase.at) / 1000);
				parts.push(fmt('Download ETA %s', fmtDuration(left)));
			}
		}
		if (st.running && st.phase_started_at) {
			var elapsed = Math.max(0, now / 1000 - Number(st.phase_started_at));
			parts.push(fmt('Elapsed %s', fmtDuration(elapsed)));
		}
		if (st.phase === 'applying')
			parts.push(_('Writing firmware, do not power off'));
		if (st.phase === 'applied' && st.applied_at) {
			var rebootLeft = 60 - (now / 1000 - Number(st.applied_at));
			if (rebootLeft > 0)
				parts.push(fmt('Rebooting, about %s seconds left', Math.ceil(rebootLeft)));
			else
				parts.push(_('Device is rebooting, refresh shortly'));
		}
		this.nodes.clock.textContent = parts.join(' · ');
	},

	refresh: function() {
		this.refreshSummary();
		this.refreshProgress();
		this.refreshCandidates();
		this.refreshPreview();
		this.refreshLog();
		this.refreshButtons();
		this.updateClock();
	},

	refreshSummary: function() {
		var st = this.status || {};
		var dev = st.device || {};
		var rel = st.release || {};
		var sel = st.selected || null;
		var tone = 'muted';
		var text = _('Not checked yet');
		if (st.running) {
			tone = 'info';
			text = fmt('Task in progress: %s', this.phaseText(st.phase || st.task));
		} else if (st.error) {
			tone = 'error';
			text = fmt('Check or task error: %s', this.errorText(st.error));
		} else if (st.needs_selection) {
			tone = 'warning';
			text = _('Please select a firmware from the candidate list');
		} else if (st.blocked_reason) {
			tone = 'error';
			text = fmt('Candidate blocked: %s', this.errorText(st.blocked_reason));
		} else if (st.update_available === true) {
			tone = 'success';
			text = fmt('New version available: %s', st.latest_version || rel.tag || '');
		} else if (sel && st.version_reason === 'incomparable') {
			tone = 'warning';
			text = _('Candidate found, but versions cannot be compared reliably (auto flash disabled)');
		} else if (sel && st.version_reason === 'same') {
			tone = 'muted';
			text = _('Already running the latest version');
		} else if (sel && st.version_reason === 'older') {
			tone = 'warning';
			text = _('Candidate version is older than the current version (downgrade refused unless forced)');
		} else if (st.phase === 'applied') {
			tone = 'success';
			text = _('Flash triggered, system is rebooting');
		}

		clearNode(this.nodes.statusBanner);
		this.nodes.statusBanner.appendChild(E('div', { 'class': 'wu-banner ' + tone }, [
			E('span', { 'class': 'wu-dot' }),
			E('span', {}, [ text ])
		]));
		if (st.hint && (st.error || st.blocked_reason)) {
			this.nodes.statusBanner.appendChild(E('div', { 'class': 'wu-help', 'style': 'margin:-6px 0 10px 2px;' }, [ String(st.hint) ]));
		}
		if (st.needs_selection) {
			var selHint = (st.version_reason === 'no_device_match_candidates') ?
				_('No firmware matched the detected device; all candidates are shown for manual selection.') :
				_('Please select a firmware from the candidate list');
			this.nodes.statusBanner.appendChild(E('div', { 'class': 'wu-hint' }, [ selHint ]));
		}
		if (sel && sel.device_match === false) {
			this.nodes.statusBanner.appendChild(E('div', { 'class': 'wu-hint' }, [
				_('Selected firmware does not match the detected device; manual selection, sysupgrade -T precheck still required.')
			]));
		}

		clearNode(this.nodes.statusInfo);
		this.nodes.statusInfo.appendChild(infoTile(_('Device ID'), dev.primary || dev.board_name || '-'));
		this.nodes.statusInfo.appendChild(infoTile(_('Current Version'), (st.current_version || '-') + (st.current_version_source ? ' (' + st.current_version_source + ')' : '')));
		this.nodes.statusInfo.appendChild(infoTile(_('Candidate Version'), st.latest_version || rel.tag || '-'));
		this.nodes.statusInfo.appendChild(infoTile(_('Last Check'), st.last_check_text || fmtTime(st.last_check)));

		clearNode(this.nodes.statusDetails);
		this.nodes.statusDetails.appendChild(infoTile(_('Published At'), rel.published_at || '-'));
		this.nodes.statusDetails.appendChild(infoTile(_('Checksum Source'), sel ? (this.checksumText(sel) + (sel.sha256 ? ' / ' + String(sel.sha256).substring(0, 16) + '...' : '')) : '-'));
		this.nodes.statusDetails.appendChild(infoTile(_('Target Asset'), sel ? sel.name : '-', true));

		clearNode(this.nodes.statusNotes);
		var notes = st.notes || rel.notes || rel.body || '';
		if (notes) {
			this.nodes.statusNotes.appendChild(E('div', { 'class': 'wu-notes' }, [
				E('div', { 'class': 'wu-notes-title' }, [ _('Release Notes') ]),
				E('div', { 'class': 'wu-notes-body' }, [ String(notes) ])
			]));
		}
	},

	refreshProgress: function() {
		var st = this.status || {};
		var phase = st.phase || 'idle';
		var pct;
		if (phase === 'downloading' && st.download && st.download.percent != null)
			pct = Number(st.download.percent);
		else
			pct = (PHASE_PERCENT[phase] != null) ? PHASE_PERCENT[phase] : 0;
		if (!isFinite(pct))
			pct = 0;
		pct = Math.max(0, Math.min(100, Math.round(pct)));

		var labelNode = this.nodes.phaseLabel;
		var pctNode = this.nodes.phasePct;
		var barNode = this.nodes.barFill;
		if (labelNode)
			labelNode.textContent = this.phaseText(phase) + (st.task ? ' [' + st.task + ']' : '');
		if (pctNode)
			pctNode.textContent = pct + '%';
		if (barNode)
			barNode.style.width = pct + '%';

		clearNode(this.nodes.progressMeta);
		if (this.nodes.progressBox) {
			var showProgress = !!st.running || !!st.download ||
				phase === 'checking' || phase === 'downloading' || phase === 'downloaded' ||
				phase === 'verifying' || phase === 'verified' || phase === 'precheck' ||
				phase === 'prechecked' || phase === 'applying' || phase === 'applied';
			this.nodes.progressBox.style.display = showProgress ? '' : 'none';
		}
		if (phase === 'applying' || phase === 'applied')
			this.showFlashingModal();
		if (st.download) {
			var recv = Number(st.download.received || 0);
			var rate = Number(st.download.rate_bps || 0);
			var parts = [
				fmt('File: %s', st.download.path || '-'),
				fmt('Size: %s', fmtBytes(st.download.size))
			];
			if (phase === 'downloading' || st.download.received != null)
				parts.push(fmt('Received: %s', fmtBytes(recv) + (rate > 0 ? ' / ' + fmtBytes(rate) + '/s' : '')));
			if (st.download.verified)
				parts.push(fmt('Verified: %s', st.download.sha256 || ''));
			var src = st.download_source || st.download.source || (st.selected && st.selected.download_source) || '';
			if (src)
				parts.push(fmt('Source: %s', this.mirrorSourceText(src)));
			this.nodes.progressMeta.appendChild(E('div', {}, [ parts.join(' · ') ]));
		}

		this.etaBase = null;
		if (phase === 'downloading' && st.download && st.download.eta_seconds != null)
			this.etaBase = { seconds: Number(st.download.eta_seconds), at: Date.now() };
	},

	refreshCandidates: function() {
		var self = this;
		var st = this.status || {};
		var cands = Array.isArray(st.candidates) ? st.candidates : [];
		var dev = st.device || {};
		var canFilter = !!(dev.identifiers && dev.identifiers.length);
		if (this.onlyDeviceCb) {
			this.onlyDeviceCb.checked = canFilter && !!this.onlyDevice;
			this.onlyDeviceCb.disabled = !canFilter;
		}
		if (this.nodes.onlyDeviceName)
			this.nodes.onlyDeviceName.textContent = canFilter ? (dev.primary || dev.board_name || '') : _('not detected');
		if (this.nodes.candidatesCard && (st.needs_selection || st.version_reason === 'no_device_match_candidates'))
			this.nodes.candidatesCard.open = true;
		var query = this.searchInput ? (this.searchInput.value || '') : '';
		this.search = query;
		var filtered = [];
		for (var i = 0; i < cands.length; i++) {
			if (canFilter && this.onlyDevice && cands[i].device_match !== true)
				continue;
			if (matchQuery(cands[i], query))
				filtered.push(cands[i]);
		}
		var remembered = (st.remembered && st.remembered.asset) ? st.remembered : null;
		var last = remembered ? remembered.asset :
			(this.history.length ? this.history[0] : ((st.selected && st.selected.name) ? st.selected.name : ''));
		if (this.nodes.candCount)
			this.nodes.candCount.textContent = fmt('%s / %s', filtered.length, cands.length);

		clearNode(this.nodes.candidates);
		if (last) {
			this.nodes.candidates.appendChild(E('div', { 'class': 'wu-muted', 'style': 'margin-bottom:6px;' }, [
				_('Last firmware:') + ' ' + last
			]));
			if (remembered && (remembered.device || remembered.config_name)) {
				var rparts = [];
				if (remembered.device)
					rparts.push(fmt('Remembered device: %s', remembered.device));
				if (remembered.config_name)
					rparts.push(fmt('Remembered config: %s', remembered.config_name));
				this.nodes.candidates.appendChild(E('div', { 'class': 'wu-muted', 'style': 'margin:-4px 0 6px 0;' }, [ rparts.join(' · ') ]));
			}
		} else {
			this.nodes.candidates.appendChild(E('div', { 'class': 'wu-muted', 'style': 'margin-bottom:6px;' }, [ _('No firmware remembered yet') ]));
		}

		if (this.history.length) {
			var chips = E('div', { 'class': 'wu-chips' }, [
				E('span', {}, [ _('History:') ])
			]);
			var shown = this.history.slice(0, 5);
			for (var h = 0; h < shown.length; h++) {
				(function(asset) {
					chips.appendChild(E('button', {
						'class': 'wu-chip',
						'type': 'button',
						'title': asset,
						'click': function() {
							self.searchInput.value = asset;
							self.search = asset;
							self.refreshCandidates();
						}
					}, [ asset.length > 28 ? asset.substring(0, 28) + '...' : asset ]));
				})(shown[h]);
			}
			if (last) {
				chips.appendChild(E('button', {
					'class': 'wu-chip',
					'type': 'button',
					'click': function() {
						self.searchInput.value = last;
						self.search = last;
						self.refreshCandidates();
					}
				}, [ _('Filter Last Firmware') ]));
			}
			this.nodes.candidates.appendChild(chips);
		}

		if (!cands.length) {
			this.nodes.candidates.appendChild(E('div', { 'class': 'wu-empty' }, [
				st.error ? fmt('No candidates: %s', this.errorText(st.error)) : _('No candidate assets yet. Click "Check for Updates".')
			]));
		} else if (!filtered.length) {
			var emptyMsg = (canFilter && this.onlyDevice) ?
				_('No firmware matches the currently detected device. Uncheck "Only show current detected device" to view all firmware.') :
				_('No candidate matches the current filter.');
			this.nodes.candidates.appendChild(E('div', { 'class': 'wu-empty' }, [ emptyMsg ]));
		} else {
			var locked = this.isLocked();
			var selected = st.selected || null;
			var tbl = E('table', { 'class': 'wu-table' });
			tbl.appendChild(E('tr', {}, [
				E('th', {}, [ _('Asset') ]),
				E('th', {}, [ _('Version') ]),
				E('th', {}, [ _('Size') ]),
				E('th', {}, [ _('Checksum') ]),
				E('th', {}, [ _('Action') ])
			]));
			for (var c = 0; c < filtered.length; c++) {
				(function(cand) {
					var isSel = !!(selected && selected.name === cand.name);
					var isRemembered = last === cand.name || self.history.indexOf(cand.name) >= 0;
					var xtext = self.checksumText(cand);
					if (cand.sha256)
						xtext += ' / ' + String(cand.sha256).substring(0, 12) + '...';
					if (cand.blocked_reason)
						xtext = '! ' + self.errorText(cand.blocked_reason);
					var nameChildren = [ E('span', {}, [ String(cand.name) ]) ];
					if (isSel)
						nameChildren.push(E('span', { 'class': 'wu-tag sel' }, [ _('selected') ]));
					if (isRemembered)
						nameChildren.push(E('span', { 'class': 'wu-tag rem' }, [ _('last upgraded') ]));
					if (cand.device_match === false)
						nameChildren.push(E('span', { 'class': 'wu-tag other' }, [ _('Other device') ]));
					var actionCell;
					if (isSel) {
						actionCell = E('span', { 'class': 'wu-muted' }, [ '-' ]);
					} else {
						actionCell = E('button', {
							'class': 'btn cbi-button cbi-button-neutral wu-btn-sm',
							'type': 'button',
							'disabled': locked ? true : null,
							'click': function() { self.doSelect(cand.name); }
						}, [ _('Select') ]);
					}
					tbl.appendChild(E('tr', { 'class': isSel ? 'selected' : '' }, [
						E('td', {}, [ E('div', { 'class': 'wu-mono' }, nameChildren) ]),
						E('td', {}, [ String(cand.version || '-') ]),
						E('td', {}, [ fmtBytes(cand.size) ]),
						E('td', {}, [ xtext ]),
						E('td', {}, [ actionCell ])
					]));
				})(filtered[c]);
			}
			this.nodes.candidates.appendChild(tbl);
		}

		var rejected = Array.isArray(st.rejected) ? st.rejected : [];
		if (rejected.length) {
			var lines = [];
			for (var r = 0; r < rejected.length; r++)
				lines.push(rejected[r].name + '  ->  ' + rejected[r].reason);
			this.nodes.candidates.appendChild(E('details', { 'style': 'margin-top:8px;' }, [
				E('summary', { 'class': 'wu-muted' }, [ fmt('Rejected assets (%s)', rejected.length) ]),
				E('pre', { 'class': 'wu-mono', 'style': 'white-space:pre-wrap;margin:6px 0 0 0;' }, [ lines.join('\n') ])
			]));
		}
	},

	refreshPreview: function() {
		var st = this.status || {};
		var pv = st.preview;
		clearNode(this.nodes.preview);
		if (!pv || typeof pv !== 'object') {
			this.nodes.preview.appendChild(E('div', { 'class': 'wu-empty' }, [ _('Click "Preview Detection" to identify the device and candidate without downloading.') ]));
			return;
		}
		var pdev = pv.device || {};
		var sel = pv.selected || null;
		var rows = [
			[ _('Preview Time'), pv.preview_text || '-' ],
			[ _('Detected Device'), pdev.primary || pdev.board_name || '-' ],
			[ _('Current Version'), pv.current_version || '-' ],
			[ _('Scheme'), pv.scheme_used || pv.scheme || '-' ],
			[ _('Candidate Version'), pv.latest_version || '-' ],
			[ _('Candidate Asset'), sel ? sel.name : (pv.needs_selection ? _('multiple candidates, selection required') : '-') ],
			[ _('Checksum Source'), sel ? (this.checksumText(sel) + (sel.sha256 ? ' / ' + sel.sha256 : '')) : '-' ],
			[ _('Message'), pv.error ? this.errorText(pv.error) : (pv.hint || '-') ]
		];
		var tbl = E('table', { 'class': 'wu-preview-table' });
		for (var i = 0; i < rows.length; i++) {
			tbl.appendChild(E('tr', {}, [
				E('td', {}, [ rows[i][0] ]),
				E('td', {}, [ String(rows[i][1]) ])
			]));
		}
		this.nodes.preview.appendChild(tbl);
	},

	refreshLog: function() {
		var st = this.status || {};
		var lines = Array.isArray(st.log_tail) ? st.log_tail : [];
		this.nodes.log.textContent = lines.length ? lines.join('\n') : _('(no log yet)');
		this.nodes.log.scrollTop = this.nodes.log.scrollHeight;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
