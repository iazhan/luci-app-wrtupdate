'use strict';
'require view';
'require rpc';
'require poll';
'require ui';

var callStatus = rpc.declare({
	object: 'luci.wrtupdate',
	method: 'status'
});

var callAction = rpc.declare({
	object: 'luci.wrtupdate',
	method: 'action',
	params: ['action', 'force']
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
	applying: 96,
	applied: 100,
	error: 100,
	cancelled: 100
};

var OPTION_KEYS = [
	'scheme', 'repo', 'device', 'config_name', 'asset_match', 'asset_regex',
	'manifest_name', 'version_regex', 'checksum_files', 'require_checksum',
	'include_prerelease', 'auto_check', 'auto_download', 'auto_apply',
	'keep_config', 'allow_downgrade', 'mirror', 'proxy', 'api_url',
	'web_url', 'token_file'
];

var ERR_KEYS = {
	repo_not_configured: 'err_repo_not_configured',
	task_busy: 'err_task_busy',
	checksum_missing: 'err_checksum_missing',
	checksum_conflict: 'err_checksum_conflict',
	no_matching_asset: 'err_no_matching_asset',
	device_mismatch: 'err_device_mismatch',
	manifest_device_mismatch: 'err_manifest_device_mismatch',
	manifest_asset_missing: 'err_manifest_asset_missing',
	manifest_missing: 'err_manifest_missing',
	multiple_candidates: 'err_multiple_candidates',
	version_incomparable: 'err_version_incomparable',
	downgrade_refused: 'err_downgrade_refused',
	already_current: 'err_already_current',
	asset_regex_required: 'err_asset_regex_required',
	invalid_asset_regex: 'err_invalid_asset_regex',
	unsupported_scheme: 'err_unsupported_scheme'
};

var STRINGS = {
	zh: {
		title: '固件在线升级',
		subtitle: '通用 OpenWrt / ImmortalWrt 在线升级：自动识别设备与版本，支持 filename / manifest / regex 资产匹配、SHA-256 校验与 sysupgrade -T 预检；不做固定分区假设。',
		lang_label: '界面语言',
		lang_zh: '中文',
		lang_en: 'English',
		sec_status: '状态概览',
		sec_progress: '进度与倒计时',
		sec_actions: '操作',
		sec_candidates: '候选与资产',
		sec_preview: '识别预览',
		sec_log: '实时日志',
		sec_config: '配置摘要（/etc/config/wrtupdate）',
		btn_check: '检查更新',
		btn_preview: '测试识别/预览',
		btn_download: '下载',
		btn_verify: '校验 SHA-256',
		btn_upgrade: '升级',
		btn_cancel: '取消任务',
		btn_backup: '下载系统备份',
		btn_select: '选择',
		btn_use_last: '筛选上次固件',
		btn_clear: '清除筛选',
		lbl_force: '允许强制刷写/降级（仅手动升级生效，自动任务始终不使用强制）',
		lbl_search: '模糊搜索候选（空格分隔多个关键词）',
		search_placeholder: '输入资产名或版本关键词，例如 sysupgrade 20261217',
		actions_hint: '页面只通过 rpcd 方法触发固定后台任务，不直接在浏览器执行 shell 命令。配置请在 /etc/config/wrtupdate 中修改。',
		remembered_prefix: '上次升级/选择的固件:',
		remembered_none: '尚未记录上次升级固件，选择或升级后会自动记住。',
		history_prefix: '历史记录:',
		candidates_count: '显示 {0} / {1} 个候选',
		candidates_none: '暂无候选资产，请点击“检查更新”。',
		candidates_nomatch: '当前筛选条件没有匹配的候选，请调整关键词或点击“清除筛选”。',
		candidates_nofilter: '没有候选: {0}',
		rejected_title: '未匹配资产 ({0})',
		col_asset: '资产',
		col_version: '版本',
		col_size: '大小',
		col_checksum: '校验来源 / 状态',
		col_action: '操作',
		selected_badge: '（已选择）',
		remembered_badge: '上次升级',
		dev_identifier: '设备标识',
		dev_board_name: 'board_name',
		dev_aliases: '设备别名',
		dev_target: '目标平台',
		cur_version: '当前版本',
		latest_version: '最新/候选版本',
		status_label: '状态',
		last_check: '最近检查',
		release_tag: 'Release 标签',
		release_published: '发布时间',
		release_source: 'Release 来源',
		release_source_web: '网页兜底',
		notes: '更新说明',
		hint: '提示',
		error_label: '错误',
		blocked_label: '阻止原因',
		phase_idle: '空闲',
		phase_checking: '正在检查更新',
		phase_downloading: '正在下载固件',
		phase_downloaded: '下载完成，等待校验',
		phase_verifying: '正在校验 SHA-256',
		phase_verified: '校验通过，等待预检',
		phase_precheck: '正在执行 sysupgrade -T 预检',
		phase_prechecked: '预检通过，等待刷写',
		phase_applying: '正在执行 sysupgrade 刷写，请勿断电',
		phase_applied: '刷写已触发，系统即将重启',
		phase_error: '任务失败',
		phase_cancelled: '任务已取消',
		status_running: '任务进行中: {0}',
		status_error: '检查/任务错误: {0}',
		status_needs_selection: '匹配到多个候选固件，请选择要升级的资产',
		status_blocked: '候选被阻止: {0}',
		status_update_available: '发现新版本: {0}',
		status_incomparable: '发现候选固件，但无法可靠比较版本（禁止自动刷写，手动需勾选强制）',
		status_same: '当前已是最新版本（如需重刷请勾选强制）',
		status_older: '候选版本低于当前版本（默认禁止降级，可勾选强制）',
		status_idle: '尚未检查更新',
		progress_file: '固件文件',
		progress_size: '文件大小',
		progress_received: '已下载 / 速率',
		progress_verify: '校验状态',
		progress_download_time: '下载时间',
		progress_verify_time: '校验时间',
		progress_target: '目标资产',
		progress_applied_time: '刷写触发时间',
		clock_eta: '下载剩余约 {0}',
		clock_elapsed: '已用时 {0}',
		clock_reboot: '预计 {0} 秒后重启完成',
		clock_rebooting: '设备正在重启，请稍后刷新页面',
		clock_apply_wait: '正在写入固件，请勿断电',
		verified_yes: '已通过',
		verified_no: '未校验',
		checksum_source_manifest: 'manifest',
		checksum_source_digest: 'GitHub digest',
		checksum_source_file: '校验文件: {0}',
		checksum_none: '无校验值',
		preview_empty: '点击“测试识别/预览”只识别设备与候选资产，不会下载固件。',
		preview_time: '预览时间',
		preview_device: '识别设备',
		preview_current: '当前版本',
		preview_scheme: '匹配方案',
		preview_version: '候选版本',
		preview_asset: '候选资产',
		preview_multiple: '多个候选，需选择',
		preview_checksum: '校验值来源',
		preview_error: '错误/提示',
		log_empty: '（暂无日志）',
		config_value: '当前值',
		config_help: '说明',
		configured: '已配置 token_file',
		not_configured: '未配置',
		auto_yes: '是',
		auto_no: '否',
		confirm_upgrade: '确认开始下载、校验、预检并刷写固件？刷写过程中切勿断电。',
		confirm_force: '确认强制刷写？当前版本可能高于候选版本或无法比较，刷写过程中切勿断电。',
		notify_started: '已启动后台任务: {0}',
		notify_failed: '操作失败: {0}',
		notify_rpc_failed: 'RPC 失败: {0}',
		notify_selected: '已选择候选: {0}',
		notify_select_failed: '选择候选失败: {0}',
		notify_cancelled: '已取消任务',
		notify_cancel_failed: '取消失败: {0}',
		notify_backup_ok: '系统备份已下载: {0}',
		notify_backup_failed: '下载系统备份失败: {0}',
		notify_status_failed: '无法读取 wrtupdate 状态: {0}',
		err_repo_not_configured: '尚未配置 repo，请在 /etc/config/wrtupdate 设置 option repo',
		err_task_busy: '已有后台任务在运行，请等待完成或取消',
		err_checksum_missing: '缺少可验证的 SHA-256；请发布 sha256sums_pretty.txt 或显式设置 require_checksum=0',
		err_checksum_conflict: '不同来源的 SHA-256 不一致，已拒绝升级',
		err_no_matching_asset: '没有匹配当前设备的资产；检查 device/asset_match/asset_regex 配置',
		err_device_mismatch: '资产与当前设备不匹配，已拒绝',
		err_manifest_device_mismatch: 'wrtupdate.json 中的 device 与当前设备不匹配',
		err_manifest_asset_missing: 'wrtupdate.json 指向的资产在 Release 中不存在',
		err_manifest_missing: '未找到可用的 wrtupdate.json 清单',
		err_multiple_candidates: '存在多个候选固件，请先选择资产',
		err_version_incomparable: '版本无法可靠比较，禁止自动刷写',
		err_downgrade_refused: '禁止自动降级',
		err_already_current: '当前已是最新版本',
		err_asset_regex_required: 'regex 方案必须配置 asset_regex',
		err_invalid_asset_regex: 'asset_regex 不是合法正则',
		err_unsupported_scheme: '不支持的 scheme 配置',
		cfg_scheme: '资产识别方案：auto | filename | manifest | regex',
		cfg_repo: 'GitHub 仓库，owner/repo 形式',
		cfg_device: '手动设备标识覆盖；留空自动读取 board_name / board.json',
		cfg_config_name: '构建配置名提示，例如 PT1500-H01',
		cfg_asset_match: '额外资产匹配子串或正则',
		cfg_asset_regex: '自定义资产正则；regex 方案必填',
		cfg_manifest_name: 'Release 内可选清单文件名，默认 wrtupdate.json',
		cfg_version_regex: '从资产名或 Release tag 提取版本的正则（捕获组优先）',
		cfg_checksum_files: '空格分隔的校验文件名列表，另自动尝试 <asset>.sha256',
		cfg_require_checksum: '1 缺少校验值时拒绝升级；0 允许仅执行 sysupgrade -T',
		cfg_include_prerelease: '是否在检查更新时包含 prerelease',
		cfg_auto_check: 'procd 每日自动检查（带随机抖动），只更新状态不静默刷机',
		cfg_auto_download: '检查发现可升级候选后自动下载并校验',
		cfg_auto_apply: '必须显式设为 1 才自动刷写；仍完整执行设备匹配、SHA-256 与 sysupgrade -T',
		cfg_keep_config: '1 保留配置；0 在固件 sysupgrade 支持 -n 时不保留配置',
		cfg_allow_downgrade: '1 允许手动升级到更低版本；自动任务始终不降级',
		cfg_mirror: '下载镜像前缀或模板（{url} / {asset}）',
		cfg_proxy: 'curl HTTP 代理地址',
		cfg_api_url: 'GitHub Enterprise API 基址（可含 {repo} 模板）',
		cfg_web_url: '网页兜底基址覆盖（可选）',
		cfg_token_file: '只读 GitHub token 文件路径，仅用于 API 请求，不写入日志'
	},
	en: {
		title: 'Online Firmware Upgrade',
		subtitle: 'Generic OpenWrt / ImmortalWrt online upgrade: auto-detects device and version, supports filename / manifest / regex asset matching, SHA-256 verification and sysupgrade -T precheck; no fixed partition assumptions.',
		lang_label: 'Language',
		lang_zh: '中文',
		lang_en: 'English',
		sec_status: 'Status',
		sec_progress: 'Progress & Countdown',
		sec_actions: 'Actions',
		sec_candidates: 'Candidates & Assets',
		sec_preview: 'Recognition Preview',
		sec_log: 'Live Log',
		sec_config: 'Config Summary (/etc/config/wrtupdate)',
		btn_check: 'Check for Updates',
		btn_preview: 'Test Detection / Preview',
		btn_download: 'Download',
		btn_verify: 'Verify SHA-256',
		btn_upgrade: 'Upgrade',
		btn_cancel: 'Cancel Task',
		btn_backup: 'Download System Backup',
		btn_select: 'Select',
		btn_use_last: 'Filter Last Firmware',
		btn_clear: 'Clear Filter',
		lbl_force: 'Allow forced flash / downgrade (manual upgrades only; automatic tasks never force)',
		lbl_search: 'Fuzzy search candidates (multiple keywords separated by spaces)',
		search_placeholder: 'e.g. sysupgrade 20261217',
		actions_hint: 'This page only triggers fixed background tasks via rpcd methods; it never runs arbitrary shell commands in the browser. Edit configuration in /etc/config/wrtupdate.',
		remembered_prefix: 'Last selected/upgraded firmware:',
		remembered_none: 'No firmware remembered yet; selecting or upgrading will record it automatically.',
		history_prefix: 'History:',
		candidates_count: 'Showing {0} / {1} candidates',
		candidates_none: 'No candidate assets yet. Click "Check for Updates".',
		candidates_nomatch: 'No candidate matches the current filter. Adjust keywords or clear the filter.',
		candidates_nofilter: 'No candidates: {0}',
		rejected_title: 'Rejected assets ({0})',
		col_asset: 'Asset',
		col_version: 'Version',
		col_size: 'Size',
		col_checksum: 'Checksum source / status',
		col_action: 'Action',
		selected_badge: '(selected)',
		remembered_badge: 'last upgraded',
		dev_identifier: 'Device ID',
		dev_board_name: 'board_name',
		dev_aliases: 'Device aliases',
		dev_target: 'Target',
		cur_version: 'Current version',
		latest_version: 'Latest / candidate version',
		status_label: 'Status',
		last_check: 'Last check',
		release_tag: 'Release tag',
		release_published: 'Published at',
		release_source: 'Release source',
		release_source_web: 'web fallback',
		notes: 'Release notes',
		hint: 'Hint',
		error_label: 'Error',
		blocked_label: 'Blocked reason',
		phase_idle: 'Idle',
		phase_checking: 'Checking for updates',
		phase_downloading: 'Downloading firmware',
		phase_downloaded: 'Downloaded, waiting for verification',
		phase_verifying: 'Verifying SHA-256',
		phase_verified: 'Verified, waiting for precheck',
		phase_precheck: 'Running sysupgrade -T precheck',
		phase_prechecked: 'Precheck passed, waiting to flash',
		phase_applying: 'Running sysupgrade, do not power off',
		phase_applied: 'Flash triggered, system is rebooting',
		phase_error: 'Task failed',
		phase_cancelled: 'Task cancelled',
		status_running: 'Task running: {0}',
		status_error: 'Check/task error: {0}',
		status_needs_selection: 'Multiple candidate firmwares found; choose one first',
		status_blocked: 'Candidate blocked: {0}',
		status_update_available: 'New version available: {0}',
		status_incomparable: 'Candidate found, but versions are not reliably comparable (no auto flash; check force for manual upgrade)',
		status_same: 'Already running the latest version (check force to reflash)',
		status_older: 'Candidate is older than current version (downgrade refused unless forced)',
		status_idle: 'Not checked yet',
		progress_file: 'Firmware file',
		progress_size: 'File size',
		progress_received: 'Received / rate',
		progress_verify: 'Verification',
		progress_download_time: 'Downloaded at',
		progress_verify_time: 'Verified at',
		progress_target: 'Target asset',
		progress_applied_time: 'Flash triggered at',
		clock_eta: 'Download ETA {0}',
		clock_elapsed: 'Elapsed {0}',
		clock_reboot: 'Reboot should complete in {0}s',
		clock_rebooting: 'Device is rebooting, refresh shortly',
		clock_apply_wait: 'Writing firmware, do not power off',
		verified_yes: 'Verified',
		verified_no: 'Not verified',
		checksum_source_manifest: 'manifest',
		checksum_source_digest: 'GitHub digest',
		checksum_source_file: 'checksum file: {0}',
		checksum_none: 'no checksum',
		preview_empty: 'Click "Test Detection / Preview" to identify device and candidate without downloading.',
		preview_time: 'Preview time',
		preview_device: 'Detected device',
		preview_current: 'Current version',
		preview_scheme: 'Scheme',
		preview_version: 'Candidate version',
		preview_asset: 'Candidate asset',
		preview_multiple: 'multiple candidates, selection required',
		preview_checksum: 'Checksum source',
		preview_error: 'Error / hint',
		log_empty: '(no log yet)',
		config_value: 'Value',
		config_help: 'Description',
		configured: 'token_file configured',
		not_configured: 'not configured',
		auto_yes: 'yes',
		auto_no: 'no',
		confirm_upgrade: 'Start download, verification, precheck and flash? Never power off during flashing.',
		confirm_force: 'Force flash even though the version may be older or incomparable? Never power off during flashing.',
		notify_started: 'Background task started: {0}',
		notify_failed: 'Operation failed: {0}',
		notify_rpc_failed: 'RPC failed: {0}',
		notify_selected: 'Candidate selected: {0}',
		notify_select_failed: 'Selecting candidate failed: {0}',
		notify_cancelled: 'Task cancelled',
		notify_cancel_failed: 'Cancel failed: {0}',
		notify_backup_ok: 'System backup downloaded: {0}',
		notify_backup_failed: 'Backup download failed: {0}',
		notify_status_failed: 'Failed to read wrtupdate status: {0}',
		err_repo_not_configured: 'repo is not configured; set option repo in /etc/config/wrtupdate',
		err_task_busy: 'Another background task is running; wait or cancel it',
		err_checksum_missing: 'No verifiable SHA-256 found; publish sha256sums_pretty.txt or explicitly set require_checksum=0',
		err_checksum_conflict: 'SHA-256 values from different sources conflict; upgrade refused',
		err_no_matching_asset: 'No asset matches the current device; check device/asset_match/asset_regex',
		err_device_mismatch: 'Asset does not match this device; refused',
		err_manifest_device_mismatch: 'device in wrtupdate.json does not match this device',
		err_manifest_asset_missing: 'Asset referenced by wrtupdate.json is absent from the release',
		err_manifest_missing: 'No usable wrtupdate.json manifest found',
		err_multiple_candidates: 'Multiple candidate firmwares found; select one first',
		err_version_incomparable: 'Versions are not reliably comparable; automatic flashing disabled',
		err_downgrade_refused: 'Automatic downgrade refused',
		err_already_current: 'Already on the latest version',
		err_asset_regex_required: 'scheme regex requires asset_regex',
		err_invalid_asset_regex: 'asset_regex is not a valid regex',
		err_unsupported_scheme: 'Unsupported scheme value',
		cfg_scheme: 'Asset selection scheme: auto | filename | manifest | regex',
		cfg_repo: 'GitHub repository in owner/repo form',
		cfg_device: 'Manual device identifier override; empty means auto-detect from board_name / board.json',
		cfg_config_name: 'Build config name hint, e.g. PT1500-H01',
		cfg_asset_match: 'Extra asset substring or regex requirement',
		cfg_asset_regex: 'Custom asset regex; required for scheme regex',
		cfg_manifest_name: 'Optional manifest asset name inside the release, default wrtupdate.json',
		cfg_version_regex: 'Regex to extract version from asset name or release tag (capture group preferred)',
		cfg_checksum_files: 'Space-separated checksum file names; also tries <asset>.sha256',
		cfg_require_checksum: '1 refuses upgrade without a checksum; 0 allows sysupgrade -T only',
		cfg_include_prerelease: 'Include prerelease releases when checking updates',
		cfg_auto_check: 'procd daily automatic check with jitter; updates status only, never flashes silently',
		cfg_auto_download: 'Automatically download and verify after finding an upgrade candidate',
		cfg_auto_apply: 'Must be explicitly set to 1 to auto flash; still runs device match, SHA-256 and sysupgrade -T',
		cfg_keep_config: '1 keeps configuration; 0 passes -n when the firmware sysupgrade supports it',
		cfg_allow_downgrade: '1 allows manual downgrade; automatic tasks never downgrade',
		cfg_mirror: 'Download mirror prefix or template ({url} / {asset})',
		cfg_proxy: 'curl HTTP proxy URL',
		cfg_api_url: 'GitHub Enterprise API base (may contain {repo} template)',
		cfg_web_url: 'Optional web fallback base override',
		cfg_token_file: 'Read-only GitHub token file path; API requests only, never logged'
	}
};

function tr(lang, key) {
	var table = STRINGS[lang] || STRINGS.zh;
	var s = table[key];
	if (s == null)
		s = STRINGS.en[key];
	if (s == null)
		s = key;
	for (var i = 2; i < arguments.length; i++) {
		var val = arguments[i];
		s = s.replace('{' + (i - 2) + '}', (val == null) ? '' : String(val));
	}
	return s;
}

function trimStr(s) {
	return (s == null ? '' : String(s)).replace(/^\s+|\s+$/g, '');
}

function getLang() {
	var saved = null;
	try {
		saved = window.localStorage.getItem('wrtupdate.lang');
	} catch (e) {}
	if (saved === 'zh' || saved === 'en')
		return saved;
	var nav = (typeof navigator !== 'undefined' && navigator.language) ? String(navigator.language).toLowerCase() : '';
	if (nav && nav.indexOf('zh') !== 0)
		return 'en';
	return 'zh';
}

function setLang(lang) {
	try {
		window.localStorage.setItem('wrtupdate.lang', lang);
	} catch (e) {}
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
	/* Numeric/version fragments must stay contiguous so a date like
	 * 20261218 cannot match scattered digits across unrelated fields. */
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

function makeKvTable(rows) {
	var tbl = E('table', { 'class': 'table' });
	for (var i = 0; i < rows.length; i++) {
		var label = rows[i][0];
		var value = rows[i][1];
		var cell;
		if (value && typeof value === 'object' && value.nodeType)
			cell = value;
		else
			cell = E('span', {}, [ (value == null || value === '') ? '-' : String(value) ]);
		tbl.appendChild(E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'style': 'width:30%;vertical-align:top;' }, [ label ]),
			E('td', { 'class': 'td left', 'style': 'vertical-align:top;' }, [ cell ])
		]));
	}
	return tbl;
}

return view.extend({
	lang: 'zh',
	status: {},
	history: [],
	search: '',
	busy: false,
	pendingAction: null,
	etaBase: null,
	forceFlag: false,
	nodes: {},
	buttons: {},

	load: function() {
		return callStatus().catch(function(err) {
			return { error: 'status_rpc_failed', detail: (err && err.message) ? err.message : String(err) };
		});
	},

	t: function(key) {
		var args = [ this.lang, key ];
		for (var i = 1; i < arguments.length; i++)
			args.push(arguments[i]);
		return tr.apply(null, args);
	},

	label: function(tag, key, attrs, children) {
		attrs = attrs || {};
		attrs['data-i18n'] = key;
		return E(tag, attrs, children || [ this.t(key) ]);
	},

	relabel: function(root) {
		var self = this;
		var nodes = root.querySelectorAll('[data-i18n]');
		for (var i = 0; i < nodes.length; i++) {
			var key = nodes[i].getAttribute('data-i18n');
			if (key)
				nodes[i].textContent = self.t(key);
		}
		var inputs = root.querySelectorAll('[data-i18n-placeholder]');
		for (var j = 0; j < inputs.length; j++) {
			var pkey = inputs[j].getAttribute('data-i18n-placeholder');
			if (pkey)
				inputs[j].setAttribute('placeholder', self.t(pkey));
		}
	},

	notify: function(msg, type) {
		if (ui && typeof ui.addNotification === 'function')
			ui.addNotification(null, E('p', {}, [ msg ]), type || 'info');
		var flashNode = this.nodes.flash;
		if (flashNode) {
			clearNode(flashNode);
			var cls = type === 'danger' ? 'alert-message error' :
				(type === 'warning' ? 'alert-message warning' : 'alert-message notice');
			flashNode.appendChild(E('div', { 'class': cls, 'style': 'margin-bottom:8px;' }, [ msg ]));
		}
	},

	isLocked: function() {
		var st = this.status || {};
		if (st.running || this.busy)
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

	doAction: function(action, force) {
		var self = this;
		if (this.busy || this.isLocked())
			return;
		if (action === 'upgrade' && force && !window.confirm(this.t('confirm_force')))
			return;
		if (action === 'upgrade' && !force && !window.confirm(this.t('confirm_upgrade')))
			return;
		var st = this.status || {};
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
		callAction(action, force ? true : false).then(function(res) {
			self.busy = false;
			if (!res || res.result === false) {
				self.pendingAction = null;
				self.notify(self.t('notify_failed', (res && res.error) ? res.error : 'unknown'), 'danger');
			} else {
				self.notify(self.t('notify_started', action), 'info');
			}
			self.refreshButtons();
			return self.pollStatus();
		}).catch(function(err) {
			self.busy = false;
			self.pendingAction = null;
			self.notify(self.t('notify_rpc_failed', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	doSelect: function(asset) {
		var self = this;
		if (this.busy || this.isLocked())
			return;
		this.busy = true;
		this.refreshButtons();
		callSelect(asset).then(function(res) {
			self.busy = false;
			if (!res || res.result === false) {
				self.notify(self.t('notify_select_failed', (res && res.error) ? res.error : 'unknown'), 'danger');
			} else {
				self.rememberAsset(asset);
				self.notify(self.t('notify_selected', asset), 'info');
			}
			self.refreshButtons();
			return self.pollStatus();
		}).catch(function(err) {
			self.busy = false;
			self.notify(self.t('notify_rpc_failed', (err && err.message) ? err.message : err), 'danger');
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
				self.notify(self.t('notify_cancel_failed', res.error || 'unknown'), 'danger');
			else
				self.notify(self.t('notify_cancelled'), 'info');
			self.refreshButtons();
			return self.pollStatus();
		}).catch(function(err) {
			self.busy = false;
			self.notify(self.t('notify_rpc_failed', (err && err.message) ? err.message : err), 'danger');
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
				self.notify(self.t('notify_backup_failed', (res && res.error) ? res.error : 'unknown'), 'danger');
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
				self.notify(self.t('notify_backup_ok', a.download), 'info');
			} catch (e) {
				self.notify(self.t('notify_backup_failed', (e && e.message) ? e.message : e), 'danger');
			}
			self.refreshButtons();
		}).catch(function(err) {
			self.busy = false;
			self.notify(self.t('notify_rpc_failed', (err && err.message) ? err.message : err), 'danger');
			self.refreshButtons();
		});
	},

	errorText: function(code) {
		if (!code)
			return '';
		var key = ERR_KEYS[code];
		return key ? (this.t(key) + ' [' + code + ']') : String(code);
	},

	phaseText: function(phase) {
		return this.t('phase_' + (phase || 'idle'));
	},

	checksumText: function(c) {
		var cs = (c && c.checksum_source) ? c.checksum_source : 'none';
		if (cs === 'none')
			return this.t('checksum_none');
		if (cs === 'manifest')
			return this.t('checksum_source_manifest');
		if (cs === 'github_digest')
			return this.t('checksum_source_digest');
		if (cs.indexOf('checksum_file:') === 0)
			return this.t('checksum_source_file', cs.substring('checksum_file:'.length));
		return cs;
	},

	statusText: function(st) {
		var rel = st.release || {};
		if (st.running)
			return this.t('status_running', this.phaseText(st.phase || st.task));
		if (st.error)
			return this.t('status_error', this.errorText(st.error));
		if (st.needs_selection)
			return this.t('status_needs_selection');
		if (st.blocked_reason)
			return this.t('status_blocked', this.errorText(st.blocked_reason));
		if (st.update_available === true)
			return this.t('status_update_available', st.latest_version || rel.tag || '');
		if (st.version_reason === 'incomparable' && st.selected)
			return this.t('status_incomparable');
		if (st.selected && st.version_reason === 'same')
			return this.t('status_same');
		if (st.selected && st.version_reason === 'older')
			return this.t('status_older');
		return this.t('status_idle');
	},

	needsForce: function(st) {
		if (!st.selected)
			return false;
		return st.version_reason === 'incomparable' || st.version_reason === 'older' || st.version_reason === 'same';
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
		if (this.forceCb)
			this.forceCb.disabled = locked;
	},

	buildStatic: function() {
		var self = this;
		var css = [
			'.wrtupdate-grid{display:grid;grid-template-columns:repeat(10,minmax(0,1fr));gap:12px;align-items:start;}',
			'.wrtupdate-col-10{grid-column:span 10;}',
			'.wrtupdate-col-7{grid-column:span 7;}',
			'.wrtupdate-col-5{grid-column:span 5;}',
			'.wrtupdate-col-3{grid-column:span 3;}',
			'.wrtupdate-card{border:1px solid rgba(127,127,127,0.28);border-radius:6px;padding:12px;min-width:0;background:var(--background-color-high,rgba(127,127,127,0.04));}',
			'.wrtupdate-card h3{margin-top:0;}',
			'.wrtupdate-card .table{width:100%;}',
			'.wrtupdate-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
			'.wrtupdate-asset{word-break:break-all;}',
			'.wrtupdate-bar{height:10px;background:rgba(127,127,127,0.25);border-radius:3px;overflow:hidden;margin:6px 0;}',
			'.wrtupdate-bar>div{height:10px;transition:width .3s ease;}',
			'.wrtupdate-clock{font-variant-numeric:tabular-nums;margin:6px 0 8px 0;}',
			'.wrtupdate-chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0;}',
			'.wrtupdate-chip{font-size:12px;}',
			'@media (max-width:900px){.wrtupdate-grid{grid-template-columns:repeat(2,minmax(0,1fr));}',
			'.wrtupdate-col-10,.wrtupdate-col-7,.wrtupdate-col-5,.wrtupdate-col-3{grid-column:span 2;}}',
			'@media (max-width:560px){.wrtupdate-grid{grid-template-columns:minmax(0,1fr);}',
			'.wrtupdate-col-10,.wrtupdate-col-7,.wrtupdate-col-5,.wrtupdate-col-3{grid-column:span 1;}}'
		].join('\n');

		this.nodes.flash = E('div', {});
		this.nodes.summary = E('div', {});
		this.nodes.progress = E('div', {});
		this.nodes.clock = E('div', { 'class': 'wrtupdate-clock' });
		this.nodes.candidates = E('div', {});
		this.nodes.preview = E('div', {});
		this.nodes.config = E('div', {});
		this.nodes.log = E('pre', {
			'style': 'white-space:pre-wrap;max-height:360px;overflow:auto;margin:0;padding:10px;background:rgba(127,127,127,0.08);border:1px solid rgba(127,127,127,0.25);font-family:monospace;font-size:12px;'
		});

		var mkBtn = function(key, cls, handler) {
			return self.label('button', key, {
				'class': 'btn cbi-button ' + cls,
				'type': 'button',
				'click': handler
			});
		};

		this.buttons.check = mkBtn('btn_check', 'cbi-button-action', function() { self.doAction('check', false); });
		this.buttons.preview = mkBtn('btn_preview', 'cbi-button-action', function() { self.doAction('preview', false); });
		this.buttons.download = mkBtn('btn_download', 'cbi-button-action', function() { self.doAction('download', false); });
		this.buttons.verify = mkBtn('btn_verify', 'cbi-button-action', function() { self.doAction('verify', false); });
		this.buttons.upgrade = mkBtn('btn_upgrade', 'cbi-button-apply', function() { self.doAction('upgrade', self.forceFlag); });
		this.buttons.cancel = mkBtn('btn_cancel', 'cbi-button-reset', function() { self.doCancel(); });
		this.buttons.backup = mkBtn('btn_backup', 'cbi-button-action', function() { self.doBackup(); });

		this.forceCb = E('input', {
			'type': 'checkbox',
			'change': function(ev) {
				self.forceFlag = !!(ev.target && ev.target.checked);
				self.refreshButtons();
			}
		});

		this.langSelect = E('select', {
			'class': 'cbi-input-select',
			'change': function(ev) {
				self.lang = ev.target.value;
				setLang(self.lang);
				self.relabel(self.nodes.root);
				self.refresh();
			}
		}, [
			E('option', { 'value': 'zh' }, [ '中文' ]),
			E('option', { 'value': 'en' }, [ 'English' ])
		]);
		this.langSelect.value = this.lang;

		this.searchInput = E('input', {
			'type': 'text',
			'class': 'cbi-input-text',
			'style': 'flex:1 1 260px;min-width:200px;',
			'data-i18n-placeholder': 'search_placeholder',
			'placeholder': this.t('search_placeholder'),
			'input': function(ev) {
				self.search = ev.target.value || '';
				self.refreshCandidates();
			}
		});

		var toolbar = E('div', { 'class': 'cbi-section' }, [
			E('div', { 'class': 'wrtupdate-toolbar' }, [
				this.buttons.check,
				this.buttons.preview,
				this.buttons.download,
				this.buttons.verify,
				this.buttons.upgrade,
				this.buttons.cancel,
				this.buttons.backup
			]),
			E('div', { 'style': 'margin-top:10px;' }, [
				E('label', { 'style': 'display:inline-flex;align-items:center;gap:6px;' }, [
					this.forceCb,
					this.label('span', 'lbl_force')
				])
			]),
			this.label('div', 'actions_hint', { 'class': 'cbi-section-descr' })
		]);

		var cards = E('div', { 'class': 'wrtupdate-grid' }, [
			E('div', { 'class': 'wrtupdate-col-10', 'style': 'display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:flex-end;' }, [
				E('div', { 'style': 'flex:1 1 320px;min-width:0;' }, [
					this.label('h2', 'title', { 'style': 'margin:0 0 4px 0;' }),
					this.label('div', 'subtitle', { 'class': 'cbi-section-descr' })
				]),
				E('div', { 'style': 'display:flex;align-items:center;gap:6px;' }, [
					this.label('span', 'lang_label'),
					this.langSelect
				])
			]),
			E('div', { 'class': 'wrtupdate-card wrtupdate-col-5' }, [
				this.label('h3', 'sec_status'),
				this.nodes.summary
			]),
			E('div', { 'class': 'wrtupdate-card wrtupdate-col-5' }, [
				this.label('h3', 'sec_progress'),
				this.nodes.clock,
				this.nodes.progress
			]),
			E('div', { 'class': 'wrtupdate-card wrtupdate-col-10' }, [
				this.label('h3', 'sec_actions'),
				toolbar
			]),
			E('div', { 'class': 'wrtupdate-card wrtupdate-col-7' }, [
				this.label('h3', 'sec_candidates'),
				E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;' }, [
					this.label('label', 'lbl_search', { 'style': 'flex:0 0 100%;' }),
					this.searchInput,
					this.label('button', 'btn_clear', {
						'class': 'btn cbi-button cbi-button-reset',
						'type': 'button',
						'click': function() {
							self.searchInput.value = '';
							self.search = '';
							self.refreshCandidates();
						}
					})
				]),
				this.nodes.candidates
			]),
			E('div', { 'class': 'wrtupdate-card wrtupdate-col-3' }, [
				this.label('h3', 'sec_preview'),
				this.nodes.preview
			]),
			E('div', { 'class': 'wrtupdate-card wrtupdate-col-10' }, [
				this.label('h3', 'sec_log'),
				this.nodes.log
			]),
			E('div', { 'class': 'wrtupdate-card wrtupdate-col-10' }, [
				this.label('h3', 'sec_config'),
				this.nodes.config
			])
		]);

		this.nodes.root = E('div', { 'class': 'wrtupdate-root' }, [
			E('style', {}, [ css ]),
			this.nodes.flash,
			cards
		]);
		return this.nodes.root;
	},

	render: function(data) {
		var self = this;
		this.lang = getLang();
		this.history = getHistory();
		this.status = (data && typeof data === 'object') ? data : {};
		if (this.status && this.status.error === 'status_rpc_failed')
			this.notify(this.t('notify_status_failed', this.status.detail || ''), 'danger');
		if (this.status && this.status.selected && this.status.selected.name)
			this.rememberAsset(this.status.selected.name);
		this.forceFlag = false;
		this.busy = false;
		this.pendingAction = null;
		this.nodes = {};
		this.buttons = {};

		this.buildStatic();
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
				parts.push(this.t('clock_eta', fmtDuration(left)));
			}
		}
		if (st.running && st.phase_started_at) {
			var elapsed = Math.max(0, now / 1000 - Number(st.phase_started_at));
			parts.push(this.t('clock_elapsed', fmtDuration(elapsed)));
		}
		if (st.phase === 'applying')
			parts.push(this.t('clock_apply_wait'));
		if (st.phase === 'applied' && st.applied_at) {
			var rebootLeft = 60 - (now / 1000 - Number(st.applied_at));
			if (rebootLeft > 0)
				parts.push(this.t('clock_reboot', Math.ceil(rebootLeft)));
			else
				parts.push(this.t('clock_rebooting'));
		}
		this.nodes.clock.textContent = parts.join(' · ');
	},

	refresh: function() {
		this.refreshSummary();
		this.refreshProgress();
		this.refreshCandidates();
		this.refreshPreview();
		this.refreshLog();
		this.refreshConfig();
		this.refreshButtons();
		if (this.langSelect && this.langSelect.value !== this.lang)
			this.langSelect.value = this.lang;
		this.updateClock();
	},

	refreshSummary: function() {
		var st = this.status || {};
		var dev = st.device || {};
		var tbl = makeKvTable([
			[ this.t('dev_identifier'), dev.primary || dev.board_name || '-' ],
			[ this.t('dev_board_name'), dev.board_name || '-' ],
			[ this.t('dev_aliases'), Array.isArray(dev.identifiers) ? dev.identifiers.join(', ') : '-' ],
			[ this.t('dev_target'), dev.target || '-' ],
			[ this.t('cur_version'), (st.current_version || '-') + (st.current_version_source ? ' (' + st.current_version_source + ')' : '') ],
			[ this.t('latest_version'), st.latest_version || (st.release && st.release.tag) || '-' ],
			[ this.t('status_label'), this.statusText(st) ],
			[ this.t('last_check'), st.last_check_text || fmtTime(st.last_check) ]
		]);
		if (st.release) {
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'style': 'width:30%;' }, [ this.t('release_tag') ]),
				E('td', { 'class': 'td left' }, [ String(st.release.tag || '-') ])
			]));
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ this.t('release_published') ]),
				E('td', { 'class': 'td left' }, [ String(st.release.published_at || '-') ])
			]));
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ this.t('release_source') ]),
				E('td', { 'class': 'td left' }, [ st.release_source === 'web' ? this.t('release_source_web') : String(st.release_source || '-') ])
			]));
		}
		if (st.error && !st.running) {
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ this.t('error_label') ]),
				E('td', { 'class': 'td left' }, [ this.errorText(st.error) ])
			]));
		}
		if (st.hint && st.error && !st.running) {
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ this.t('hint') ]),
				E('td', { 'class': 'td left' }, [ String(st.hint) ])
			]));
		}
		if (st.blocked_reason) {
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left' }, [ this.t('blocked_label') ]),
				E('td', { 'class': 'td left' }, [ this.errorText(st.blocked_reason) ])
			]));
		}
		clearNode(this.nodes.summary);
		this.nodes.summary.appendChild(tbl);
		var notes = st.notes || (st.release && (st.release.notes || st.release.body)) || '';
		if (notes) {
			this.nodes.summary.appendChild(E('div', { 'style': 'margin-top:8px;' }, [
				E('strong', {}, [ this.t('notes') + ': ' ]),
				E('pre', { 'style': 'white-space:pre-wrap;margin:6px 0 0 0;' }, [ String(notes) ])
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

		clearNode(this.nodes.progress);
		var color = phase === 'error' ? '#d9534f' : (phase === 'applied' ? '#5cb85c' : '#337ab7');
		this.nodes.progress.appendChild(E('div', { 'style': 'display:flex;justify-content:space-between;margin-bottom:2px;' }, [
			E('span', {}, [ this.phaseText(phase) + (st.task ? ' [' + st.task + ']' : '') ]),
			E('span', {}, [ pct + '%' ])
		]));
		this.nodes.progress.appendChild(E('div', { 'class': 'wrtupdate-bar' }, [
			E('div', { 'style': 'width:' + pct + '%;background:' + color + ';' })
		]));

		var rows = [];
		if (st.download) {
			rows.push([ this.t('progress_file'), st.download.path || '-' ]);
			rows.push([ this.t('progress_size'), fmtBytes(st.download.size) ]);
			if (phase === 'downloading' || st.download.received != null) {
				var recv = Number(st.download.received || 0);
				var rate = Number(st.download.rate_bps || 0);
				rows.push([ this.t('progress_received'), fmtBytes(recv) + (rate > 0 ? ' / ' + fmtBytes(rate) + '/s' : '') ]);
			}
			rows.push([ this.t('progress_verify'), st.download.verified ? (this.t('verified_yes') + ' ' + (st.download.sha256 || '')) : this.t('verified_no') ]);
			rows.push([ this.t('progress_download_time'), fmtTime(st.download.downloaded_at) ]);
			rows.push([ this.t('progress_verify_time'), fmtTime(st.download.verified_at) ]);
		}
		if (st.selected)
			rows.push([ this.t('progress_target'), st.selected.name || '-' ]);
		if (st.applied_at)
			rows.push([ this.t('progress_applied_time'), fmtTime(st.applied_at) ]);
		if (rows.length)
			this.nodes.progress.appendChild(makeKvTable(rows));

		this.etaBase = null;
		if (phase === 'downloading' && st.download && st.download.eta_seconds != null)
			this.etaBase = { seconds: Number(st.download.eta_seconds), at: Date.now() };
	},

	refreshCandidates: function() {
		var self = this;
		var st = this.status || {};
		var cands = Array.isArray(st.candidates) ? st.candidates : [];
		var query = this.searchInput ? (this.searchInput.value || '') : '';
		this.search = query;
		var filtered = [];
		for (var i = 0; i < cands.length; i++) {
			if (matchQuery(cands[i], query))
				filtered.push(cands[i]);
		}
		var last = this.history.length ? this.history[0] : ((st.selected && st.selected.name) ? st.selected.name : '');
		clearNode(this.nodes.candidates);

		if (last) {
			this.nodes.candidates.appendChild(E('div', { 'class': 'cbi-section-descr', 'style': 'margin:4px 0;' }, [
				E('span', {}, [ this.t('remembered_prefix') + ' ' ]),
				E('code', { 'class': 'wrtupdate-asset' }, [ last ])
			]));
		} else {
			this.nodes.candidates.appendChild(E('div', { 'class': 'cbi-section-descr' }, [ this.t('remembered_none') ]));
		}

		if (this.history.length) {
			var chips = E('div', { 'class': 'wrtupdate-chips' }, [
				E('span', { 'style': 'font-size:12px;' }, [ this.t('history_prefix') ])
			]);
			var shown = this.history.slice(0, 5);
			for (var h = 0; h < shown.length; h++) {
				(function(asset) {
					chips.appendChild(E('button', {
						'class': 'btn cbi-button cbi-button-action wrtupdate-chip',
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
					'class': 'btn cbi-button cbi-button-action wrtupdate-chip',
					'type': 'button',
					'click': function() {
						self.searchInput.value = last;
						self.search = last;
						self.refreshCandidates();
					}
				}, [ this.t('btn_use_last') ]));
			}
			this.nodes.candidates.appendChild(chips);
		}

		if (!cands.length) {
			this.nodes.candidates.appendChild(E('div', { 'class': 'cbi-section-descr' }, [
				st.error ? this.t('candidates_nofilter', this.errorText(st.error)) : this.t('candidates_none')
			]));
		} else {
			this.nodes.candidates.appendChild(E('div', { 'class': 'cbi-section-descr' }, [
				this.t('candidates_count', filtered.length, cands.length)
			]));
			if (!filtered.length) {
				this.nodes.candidates.appendChild(E('div', { 'class': 'cbi-section-descr' }, [ this.t('candidates_nomatch') ]));
			} else {
				var locked = this.isLocked();
				var selected = st.selected || null;
				var tbl = E('table', { 'class': 'table' });
				tbl.appendChild(E('tr', { 'class': 'tr' }, [
					E('th', { 'class': 'th left' }, [ this.t('col_asset') ]),
					E('th', { 'class': 'th left' }, [ this.t('col_version') ]),
					E('th', { 'class': 'th left' }, [ this.t('col_size') ]),
					E('th', { 'class': 'th left' }, [ this.t('col_checksum') ]),
					E('th', { 'class': 'th left' }, [ this.t('col_action') ])
				]));
				for (var c = 0; c < filtered.length; c++) {
					(function(cand) {
						var isSel = !!(selected && selected.name === cand.name);
						var isRemembered = last === cand.name || self.history.indexOf(cand.name) >= 0;
						var xtext = self.checksumText(cand);
						if (cand.sha256)
							xtext += ' / ' + String(cand.sha256).substring(0, 16) + '...';
						if (cand.blocked_reason)
							xtext = '! ' + self.errorText(cand.blocked_reason);
						var nameCell = E('div', { 'class': 'wrtupdate-asset' }, [
							E('span', {}, [ String(cand.name) ]),
							isSel ? E('span', { 'style': 'margin-left:6px;color:#337ab7;' }, [ self.t('selected_badge') ]) : '',
							isRemembered ? E('span', { 'style': 'margin-left:6px;color:#5cb85c;' }, [ self.t('remembered_badge') ]) : ''
						]);
						var actionCell;
						if (isSel) {
							actionCell = E('span', {}, [ '-' ]);
						} else {
							actionCell = E('button', {
								'class': 'btn cbi-button cbi-button-action',
								'type': 'button',
								'disabled': locked ? true : null,
								'click': function() { self.doSelect(cand.name); }
							}, [ self.t('btn_select') ]);
						}
						tbl.appendChild(E('tr', { 'class': 'tr' + (isSel ? ' cbi-section-table-row-selected' : '') }, [
							E('td', { 'class': 'td left' }, [ nameCell ]),
							E('td', { 'class': 'td left' }, [ String(cand.version || '-') ]),
							E('td', { 'class': 'td left' }, [ fmtBytes(cand.size) ]),
							E('td', { 'class': 'td left' }, [ xtext ]),
							E('td', { 'class': 'td left' }, [ actionCell ])
						]));
					})(filtered[c]);
				}
				this.nodes.candidates.appendChild(tbl);
			}
		}

		var rejected = Array.isArray(st.rejected) ? st.rejected : [];
		if (rejected.length) {
			var lines = [];
			for (var r = 0; r < rejected.length; r++)
				lines.push(rejected[r].name + '  ->  ' + rejected[r].reason);
			var details = E('details', { 'style': 'margin-top:8px;' }, [
				E('summary', {}, [ this.t('rejected_title', rejected.length) ]),
				E('pre', { 'style': 'white-space:pre-wrap;margin:4px 0 0 0;font-size:12px;' }, [ lines.join('\n') ])
			]);
			this.nodes.candidates.appendChild(details);
		}
	},

	refreshPreview: function() {
		var st = this.status || {};
		var pv = st.preview;
		clearNode(this.nodes.preview);
		if (!pv || typeof pv !== 'object') {
			this.nodes.preview.appendChild(E('div', { 'class': 'cbi-section-descr' }, [ this.t('preview_empty') ]));
			return;
		}
		var pdev = pv.device || {};
		var sel = pv.selected || null;
		var rows = [
			[ this.t('preview_time'), pv.preview_text || '-' ],
			[ this.t('preview_device'), pdev.primary || pdev.board_name || '-' ],
			[ this.t('preview_current'), pv.current_version || '-' ],
			[ this.t('preview_scheme'), pv.scheme_used || pv.scheme || '-' ],
			[ this.t('preview_version'), pv.latest_version || '-' ],
			[ this.t('preview_asset'), sel ? sel.name : (pv.needs_selection ? this.t('preview_multiple') : '-') ],
			[ this.t('preview_checksum'), sel ? (this.checksumText(sel) + (sel.sha256 ? ' / ' + sel.sha256 : '')) : '-' ],
			[ this.t('preview_error'), pv.error ? this.errorText(pv.error) : (pv.hint || '-') ]
		];
		this.nodes.preview.appendChild(makeKvTable(rows));
	},

	refreshLog: function() {
		var st = this.status || {};
		var lines = Array.isArray(st.log_tail) ? st.log_tail : [];
		this.nodes.log.textContent = lines.length ? lines.join('\n') : this.t('log_empty');
		this.nodes.log.scrollTop = this.nodes.log.scrollHeight;
	},

	refreshConfig: function() {
		var st = this.status || {};
		var cfg = st.config || {};
		var tbl = E('table', { 'class': 'table' });
		tbl.appendChild(E('tr', { 'class': 'tr' }, [
			E('th', { 'class': 'th left' }, [ 'option' ]),
			E('th', { 'class': 'th left' }, [ this.t('config_value') ]),
			E('th', { 'class': 'th left' }, [ this.t('config_help') ])
		]));
		for (var i = 0; i < OPTION_KEYS.length; i++) {
			var key = OPTION_KEYS[i];
			var val;
			if (key === 'token_file')
				val = cfg.token_configured ? this.t('configured') : this.t('not_configured');
			else if (typeof cfg[key] === 'boolean')
				val = cfg[key] ? this.t('auto_yes') : this.t('auto_no');
			else
				val = (cfg[key] == null || cfg[key] === '') ? '-' : String(cfg[key]);
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'style': 'vertical-align:top;white-space:nowrap;' }, [ E('code', {}, [ key ]) ]),
				E('td', { 'class': 'td left', 'style': 'vertical-align:top;word-break:break-all;' }, [ val ]),
				E('td', { 'class': 'td left', 'style': 'vertical-align:top;' }, [ this.t('cfg_' + key) ])
			]));
		}
		clearNode(this.nodes.config);
		this.nodes.config.appendChild(tbl);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
