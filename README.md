# luci-app-wrtupdate / wrtupdate

通用 OpenWrt / ImmortalWrt 在线固件升级插件。后端 `wrtupdate` 用 ucode 实现，前端 `luci-app-wrtupdate` 通过 rpcd 调用固定后台任务。

核心逻辑不绑定任何设备、仓库或作者命名规则；`iazhan/RTL9617C-WRT` 与 `iazhan/OpenWrt-Builder` 只是仓库内置的首批默认配置示例。

## 组件

| 目录 | 包名 | 作用 |
| --- | --- | --- |
| `wrtupdate/` | `wrtupdate` | `/usr/sbin/wrtupdate`、procd 服务 `/etc/init.d/wrtupdate`、默认配置 `/etc/config/wrtupdate` |
| `luci-app-wrtupdate/` | `luci-app-wrtupdate` | LuCI 页面 **系统 → 固件在线升级**、菜单/ACL、rpcd 插件 `luci.wrtupdate`、中文语言包源 `po/zh_Hans/wrtupdate.po` |
| `scripts/` | - | 可选辅助脚本（`gen-wrtupdate-manifest.sh`）与离线验证脚本（`test-core.mjs`、`test-ui.mjs`） |

固定约定：

- 菜单：`系统 → 固件在线升级`
- UCI 配置：`/etc/config/wrtupdate`
- 状态目录：`/tmp/wrtupdate`（`state.json`、`preview.json`、下载固件与 `.part` 临时文件）
- 持久化日志：`/etc/wrtupdate.log`（默认上限 128 KiB，可用 `log_max_bytes` 调整，超出后按行裁剪最旧日志；启动服务时自动加入 `/etc/sysupgrade.conf`，重启和升级后保留日志）
- 固件版本文件：`/etc/wrtupdate-version`
- 可选 Release 清单：`wrtupdate.json`
- 命令：`/usr/sbin/wrtupdate`
- 目标环境：OpenWrt 23.05+ / ImmortalWrt 23.05+（ucode），在 25.12 apk 环境中使用；包 Makefile 同时兼容 apk 与 opkg 构建。

## 安装

### 作为 feeds / package 源码

把本仓库两个目录放到 OpenWrt 源码树：

```sh
git clone https://github.com/iazhan/luci-app-wrtupdate /tmp/luci-app-wrtupdate
cp -r /tmp/luci-app-wrtupdate/wrtupdate package/wrtupdate
cp -r /tmp/luci-app-wrtupdate/luci-app-wrtupdate package/luci-app-wrtupdate
```

在 `.config` 中选择 `CONFIG_PACKAGE_luci-app-wrtupdate=y`（会自动拉入 `wrtupdate`），然后：

```sh
make defconfig
make package/wrtupdate/compile package/luci-app-wrtupdate/compile V=s
```

### 作为 feed（apk / opkg）

在 `feeds.conf.default` 中加入：

```text
src-git wrtupdate https://github.com/iazhan/luci-app-wrtupdate.git
```

需要按 OpenWrt feed 布局提供 `packages` 索引时，可在构建脚本中自行映射目录；更常见的是按上面的 `package/` 方式或下面的 CLI 方式安装：

```sh
./scripts/feeds update wrtupdate
./scripts/feeds install wrtupdate luci-app-wrtupdate
```

> 注意：不要使用 `./scripts/feeds install -a`；只安装需要的包即可。

### 在设备上直接安装包

构建后（或从 Releases 下载）得到 `wrtupdate_*.apk`/`.ipk` 与 `luci-app-wrtupdate_*.apk`/`.ipk`，在设备上执行：

```sh
# apk 环境（25.12+）
apk add --allow-untrusted /tmp/wrtupdate_*.apk /tmp/luci-app-wrtupdate_*.apk

# opkg 环境
opkg install /tmp/wrtupdate_*.ipk /tmp/luci-app-wrtupdate_*.ipk
```

安装后可在 `/etc/config/wrtupdate` 配置 `repo`、`device` 等参数，并访问 LuCI 的 **系统 → 固件在线升级**。

## 零配置使用前提（标准 Release 命名）

默认 `scheme=auto` 在 Release 没有 `wrtupdate.json` 时走 `filename` 方案。只要发布满足以下条件即可直接使用：

1. Release 至少包含一个升级固件资产，文件名同时满足：
   - 包含 `sysupgrade`（默认规则；或用 `asset_regex` 自定义）
   - 扩展名为 `.bin`、`.itb`、`.img`、`.img.gz`、`.tar.gz`、`.trx` 之一
   - 不包含 `initramfs`、`recovery`、`factory`、`kernel`、`rootfs`、`u-boot`/`uboot`、`sha256sums` 等非 OTA 关键词
   - 多设备仓库中，文件名不必只含当前设备：所有合法的 `sysupgrade` 资产都会进入候选列表，并标记是否匹配当前设备（匹配规则忽略大小写与 `-`、`_`、`,`、空格、厂商前缀差异，设备标识来自 `board_name`、`/etc/board.json` 或 UCI `device`）
2. 版本可以从以下任一来源提取：
   - 资产文件名中的时间戳（如 `20261217_153209` / `2026.12.17-15-32-09`）
   - Release tag 中的时间戳（如 `PT1500-H01-2026.12.17-15-32`，与资产时间戳按共同精度比较）
   - UCI `version_regex` 自定义提取
3. Release 提供校验值之一：
   - `sha256sums_pretty.txt`、`sha256sums.txt`、`sha256sums`、`SHA256SUMS`（可配置列表）
   - 或 `<asset>.sha256` / `<asset>.sha256sum`
   - 或 GitHub API 资产 `digest`（`sha256:...`）
   - 或 `wrtupdate.json` 中的 `sha256`

只配置一个 `repo` 时的选择行为：

- 若仓库只有一个与当前设备匹配的候选，自动选中；若存在多个匹配候选或仅有一个未匹配候选，则在页面列出候选要求手动选择。
- 页面“只显示当前识别的设备”复选框在有设备匹配项时默认勾选，只展示匹配设备固件；取消勾选后显示该仓库 Release 中全部合法固件（其他设备固件带 `Other device` 标记，选择/升级时需确认）。
- 用户手动选择某固件后，会将该固件的版本系列模板（如 `libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_{version}.bin`）连同设备、配置名、版本写入 `/etc/wrtupdate-selection.json`；下次检查更新时按该系列匹配最新版本并自动选中，即使用户选择的是非当前识别的设备也能继续跟踪其新版本。
- 自动下载/刷写（`auto_download=1` / `auto_apply=1`）只对 `device_match=true` 的候选执行，绝不会自动处理标记为其他设备的固件。

示例（无需新增任何 Release 资产）：

- `immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb`
- `libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261217_153209.bin`
- 配套 `sha256sums_pretty.txt`

## 可选清单 `wrtupdate.json`

清单是可选增强，适合多设备仓库、任意资产命名或需要精确控制版本的场景：

```json
{
  "device": "youhua_pt1500_h01_2p5g",
  "version": "20261217153209",
  "asset": "immortalwrt_PT1500-H01_youhua_pt1500_h01_2p5g_sysupgrade_20261217_153209.itb",
  "sha256": "完整64位小写或大写sha256",
  "published_at": "2026-12-17T15:32:09+08:00",
  "notes": "可选更新说明"
}
```

`manifest_name` 可改清单文件名（默认 `wrtupdate.json`）。`device` 使用与资产相同的归一化匹配规则；清单存在但设备不匹配、格式无效或资产缺失时：

- `scheme=manifest` 直接拒绝；
- `scheme=auto` 回退到 `filename` 方案，同时在状态中记录 `manifest_error`。

可选生成脚本：

```sh
bash scripts/gen-wrtupdate-manifest.sh \
  --device zn_m2 \
  --version 20261217153209 \
  --asset libwrt_ZN_M2-NOWiFi_zn_m2_sysupgrade_20261217_153209.bin \
  --sha256 "$(sha256sum firmware.bin | awk '{print $1}')" \
  --published-at 2026-12-17T15:32:09+08:00 \
  --notes "Build notes" \
  --output wrtupdate.json
```

## 资产识别方案

UCI `option scheme` 支持：

- `auto`（默认）：先尝试有效且设备匹配的清单，否则回退 `filename`。
- `filename`：按常见命名的 `sysupgrade` 资产筛选，支持 `asset_match`、`asset_regex`、`version_regex`。
- `manifest`：只使用清单，要求清单存在、设备匹配、资产存在。
- `regex`：必须设置 `asset_regex`，用户自定义匹配；仍强制设备匹配与安全排除（`initramfs`/`recovery` 等永不作为 OTA 资产）。

无论哪种方案：

- `filename`、`regex` 与 `auto` 的 Release 资产扫描都会列出全部合法的 `sysupgrade` 候选（不再按设备硬过滤），每个候选带 `device_match` 标记；页面默认只显示当前识别设备的候选，可取消勾选查看全部。
- 自动选中顺序：已选/升级流程保留的候选 → 记住的固件系列（`/etc/wrtupdate-selection.json`）中匹配当前 Release 的最新版本 → 仅有 1 个 `device_match=true` 的候选；否则需要手动选择或确认。
- 当前设备没有匹配候选、仅有其他设备候选时不会自动下载或刷写；页面会提示并保留候选供手动选择。
- 资产本身仍须通过 `asset_match`/`asset_regex`/排除关键词等校验；`initramfs`/`recovery` 镜像永不进入 OTA 候选。
- 任何方案都不会把 `initramfs`/`recovery` 镜像当成在线升级包。

配置示例：

```text
# filename 方案
config wrtupdate 'main'
    option scheme 'filename'
    option repo 'iazhan/OpenWrt-Builder'
    option device 'zn_m2'

# manifest 方案
config wrtupdate 'main'
    option scheme 'manifest'
    option repo 'your-org/your-repo'
    option manifest_name 'wrtupdate.json'

# regex 方案
config wrtupdate 'main'
    option scheme 'regex'
    option repo 'your-org/your-repo'
    option asset_regex '^myfirmware-.*-sysupgrade\\.(bin|itb)$'
    option version_regex '([0-9]{8}_[0-9]{6})'
```

## 设备与版本识别

运行时读取：

- `/tmp/sysinfo/board_name`
- `/etc/board.json`
- `/etc/openwrt_release`（`DISTRIB_TARGET`、`DISTRIB_DESCRIPTION`、`DISTRIB_REVISION`）

设备名归一化：忽略大小写，移除常见分隔符（`-`、`_`、`,`、`.`、空格），并生成去厂商前缀别名（如 `youhua,pt1500-h01-2p5g` 生成 `pt1500h012p5g`）。UCI `device` 设置后作为手动覆盖（优先于自动识别）。

当前版本优先级：

1. `/etc/wrtupdate-version`（构建期可写入，推荐写入完整 `YYYYMMDDHHMMSS`）
2. `/etc/openwrt_release` 的 `DISTRIB_REVISION`
3. 用户配置 `option current_version`（或 `option version`）

版本比较：

- 时间戳格式按共同精度比较（14 位资产时间戳与 12 位 Release tag 时间不会互相误判为降级）。
- 数字版本（如 `1.10.0`）按段比较。
- 无法可靠比较时，页面提示候选更新，`update_available` 为未知，**自动刷写永不执行**；手动升级必须显式勾选强制（CLI 使用 `--force`）。

## 校验值来源与优先级

按以下优先级收集期望 SHA-256，并做交叉校验：

1. `wrtupdate.json` 的 `sha256`
2. GitHub API release asset 的 `digest`（`sha256:...`）
3. Release 校验文件：`checksum_files` 中的名称（默认 `sha256sums_pretty.txt sha256sums.txt sha256sums SHA256SUMS`）以及 `<asset>.sha256`、`<asset>.sha256sum`
4. 以上都没有时：
   - `require_checksum=1`（默认）：拒绝下载/升级，页面提示解决办法；
   - `require_checksum=0`：跳过 SHA-256，只允许继续做 `sysupgrade -T` 格式检查（仍会在页面和日志中警告）。

多个来源给出不同哈希时视为冲突并拒绝升级。下载完成后会验证文件大小与 SHA-256；失败会删除临时文件并清空待验证状态。

校验文件支持：

- GNU `sha256sum` 格式：`<hash>  filename` / `<hash> *filename`
- BSD 格式：`SHA256 (filename) = <hash>`
- 单文件裸哈希（`<asset>.sha256`）

## GitHub 访问

- `repo`：`owner/repo`，默认适配 `github.com`；`api_url` 可指向 GitHub Enterprise（如 `https://ghe.example.com/api/v3`）；`web_url` 可选覆盖网页兜底基址。
- 检查更新先调用 API：
  - `include_prerelease=0`：`/releases/latest`
  - `include_prerelease=1`：`/releases?per_page=20` 取首个非 draft
- API 返回 403/限流/网络错误/无效 JSON 时自动走网页兜底：
  - `/releases/latest` 重定向获取 tag（或 `/releases` 页面）
  - `/releases/expanded_assets/<tag>` 解析资产链接，失败再解析 release 页面
- 镜像加速（`option mirror_mode`）：
  - `auto`（推荐）：先直连 GitHub；连接失败、超时或下载失败时自动按顺序尝试内置镜像；若同时配置了自定义 `mirror`，会加入回退链。
  - `direct`：只使用 GitHub 官方地址，不使用任何镜像。
  - `preset`：优先使用 `mirror_preset` 指定的内置镜像，失败后回退 GitHub 直连。
  - `custom`：使用 `mirror` 自定义模板或前缀，失败后回退 GitHub 直连。
- 内置镜像（`option mirror_preset`，均为 `{url}` 模板，第三方代理可用性可能变化）：
  - `ghproxy`：`https://gh-proxy.com/{url}`
  - `ghfast`：`https://ghfast.top/{url}`
  - `mirror-ghproxy`：`https://mirror.ghproxy.com/{url}`
  - `moeyy`：`https://github.moeyy.xyz/{url}`
- `mirror`：自定义镜像前缀/模板（旧配置只有 `mirror` 且无 `mirror_mode` 时按 `custom` 处理，`mirror` 为空按 `direct` 处理）：
  - 目录前缀（自动追加 `/<asset>`）：`mirror 'https://mirror.example.com/releases'`
  - 模板：`mirror 'https://ghproxy.example.net/{url}'` 或 `mirror 'https://mirror.example.com/{asset}'`
- 镜像/回退适用于固件下载、校验文件下载以及 GitHub 网页兜底；GitHub API 仍直连 `api.github.com`（或 `api_url`）。镜像只承担传输，仍强制校验大小与 SHA-256，多来源哈希冲突仍拒绝升级；`token_file` 的 token 只发给 GitHub API，绝不发送给镜像。
- `proxy`：传给 `curl -x` 的 HTTP 代理。
- `token_file`：只读 token 文件路径；仅用于 GitHub API 请求，不会写入日志或状态 JSON。API 受限时可配置。

## 编译期预配置

两个构建仓库（`RTL9617C-WRT`、`OpenWrt-Builder`）支持在编译时预置默认升级设置，固件首次启动后页面“升级设置”即显示这些值，用户仍可在页面或 UCI 中修改；升级时默认保留配置。

优先级：环境变量 `WRTUPDATE_*` > `configs/<配置名>.wrtupdate.conf` > `scripts/diy-6-wrtupdate.sh` 默认值。

示例 `configs/<配置名>.wrtupdate.conf`：

```sh
WRTUPDATE_REPO=iazhan/RTL9617C-WRT
WRTUPDATE_DEVICE=youhua_pt1500_h01_2p5g
WRTUPDATE_CONFIG_NAME=PT1500-H01
WRTUPDATE_SCHEME=auto
WRTUPDATE_MIRROR_MODE=auto
WRTUPDATE_MIRROR_PRESET=
WRTUPDATE_MIRROR=
WRTUPDATE_AUTO_CHECK=1
WRTUPDATE_AUTO_DOWNLOAD=0
WRTUPDATE_AUTO_APPLY=0
```

支持的变量与 UCI 选项一一对应：`WRTUPDATE_REPO`、`WRTUPDATE_DEVICE`、`WRTUPDATE_CONFIG_NAME`、`WRTUPDATE_SCHEME`、`WRTUPDATE_ASSET_MATCH`、`WRTUPDATE_ASSET_REGEX`、`WRTUPDATE_MANIFEST_NAME`、`WRTUPDATE_VERSION_REGEX`、`WRTUPDATE_CHECKSUM_FILES`、`WRTUPDATE_REQUIRE_CHECKSUM`、`WRTUPDATE_INCLUDE_PRERELEASE`、`WRTUPDATE_AUTO_CHECK`、`WRTUPDATE_AUTO_DOWNLOAD`、`WRTUPDATE_AUTO_APPLY`、`WRTUPDATE_KEEP_CONFIG`、`WRTUPDATE_ALLOW_DOWNGRADE`、`WRTUPDATE_MIRROR_MODE`、`WRTUPDATE_MIRROR_PRESET`、`WRTUPDATE_MIRROR`、`WRTUPDATE_PROXY`、`WRTUPDATE_API_URL`、`WRTUPDATE_WEB_URL`、`WRTUPDATE_TOKEN_FILE`。构建脚本会校验 `repo` 格式、枚举值、布尔值、内置镜像 ID 与自定义镜像 HTTPS 前缀，校验失败会终止构建。

## 升级流程

1. `wrtupdate check`：获取 Release、识别设备/当前版本、选择目标资产与校验值来源。
2. 确认设备匹配、资产匹配、版本比较结果与校验值。
3. 检查 `/tmp` 可用空间（`df -kP`，需覆盖固件大小 + 1 MiB 余量）后下载到 `/tmp/wrtupdate/<asset>`（先写 `.part`）；下载过程中持续写入 `received/percent/rate_bps/eta_seconds`，页面据此显示实时进度与倒计时。
4. 校验文件大小与 SHA-256（多来源交叉校验）。
5. 执行 `<sysupgrade> -T <image>` 预检。
6. 刷写前（默认 `release_wan_before_upgrade=1`）先通过 `ifdown <wan_interface>` 优雅释放 WAN 接口，避免 PPPoE 旧会话占用导致重启后等待重拨；若 sysupgrade 未进入写入阶段会尝试重新拉起 WAN。
7. 通过后执行 `<sysupgrade> [ -n ] <image>`（默认保留配置；`keep_config=0` 时先确认本固件帮助支持 `-n` 才传 `-n`）。
8. 每一步失败都会删除临时/下载文件、记录明确错误、清除待验证状态；不会留下可被误判为已通过的状态。
9. 任意阶段可通过 `wrtupdate cancel` 取消；取消会终止任务与下载子进程并清理 `.part` 与临时控制文件。

硬性约束（代码中坚守）：

- 不调用 `export_partdevice`，不探测 p1/p2/p3，不要求 `/mnt/fwstore`
- 不修改 `/lib/upgrade/keep.d/*`
- 不做固定分区容量假设
- 刷写前必须通过 `sysupgrade -T`
- 设备不匹配或资产不匹配一律拒绝
- 默认禁止降级；除非显式配置 `allow_downgrade=1` 或手动 `--force`

## 自动检查与手动操作

```text
config wrtupdate 'main'
    option scheme 'auto'
    option repo 'owner/repo'
    option device ''
    option config_name ''
    option asset_match ''
    option asset_regex ''
    option manifest_name 'wrtupdate.json'
    option version_regex ''
    option checksum_files 'sha256sums_pretty.txt sha256sums.txt sha256sums SHA256SUMS'
    option require_checksum '1'
    option include_prerelease '0'
    option auto_check '1'
    option auto_download '0'
    option auto_apply '0'
    option keep_config '1'
    option allow_downgrade '0'
    option mirror_mode 'auto'
    option mirror_preset ''
    option mirror ''
    option proxy ''
    option api_url ''
    option web_url ''
    option token_file ''
```

| 选项 | 说明 |
| --- | --- |
| `scheme` | `auto` / `filename` / `manifest` / `regex` |
| `repo` | GitHub 仓库 `owner/repo`，为空时检查返回 `repo_not_configured` |
| `device` | 手动设备标识覆盖；留空自动读取 board_name/board.json |
| `config_name` | 构建配置名提示（如 `PT1500-H01`），用于展示/识别辅助 |
| `asset_match` | 额外资产子串/正则要求 |
| `asset_regex` | 自定义资产正则；`regex` 方案必填，`filename` 方案可选 |
| `manifest_name` | 可选的清单资产名，默认 `wrtupdate.json` |
| `version_regex` | 从资产名或 Release tag 提取版本的正则（捕获组优先） |
| `checksum_files` | 空格分隔的校验文件名列表；另自动尝试 `<asset>.sha256` |
| `require_checksum` | 1 无校验值拒绝升级；0 允许仅做 `sysupgrade -T` |
| `include_prerelease` | 是否包含 prerelease |
| `auto_check` | procd 守护进程每日检查（带随机抖动），只更新页面/状态，绝不静默刷机 |
| `auto_download` | 检查发现可升级候选后自动下载并校验 |
| `auto_apply` | 必须显式设为 1 才会自动刷写；仍完整执行设备匹配、SHA-256、`sysupgrade -T`，且只自动升级可比较的新版本 |
| `keep_config` | 1 保留配置；0 在固件 `sysupgrade` 支持 `-n` 时不保留配置 |
| `allow_downgrade` | 0 禁止降级；1 允许手动升级到更低版本（自动任务仍不会降级） |
| `mirror_mode` | `auto` 直连失败后自动用镜像 / `direct` 不使用镜像 / `preset` 使用指定内置镜像 / `custom` 使用自定义镜像 |
| `mirror_preset` | 内置镜像 ID：`ghproxy`、`ghfast`、`mirror-ghproxy`、`moeyy` |
| `mirror` | 自定义下载镜像前缀或模板（`{url}` / `{asset}`） |
| `log_max_bytes` | 持久化日志 `/etc/wrtupdate.log` 大小上限（4096–1048576，默认 131072） |
| `release_wan_before_upgrade` | 1（默认）升级刷写前先 `ifdown` 释放 WAN/PPPoE 会话；0 关闭 |
| `wan_interface` | 升级前释放的 WAN 接口名，默认 `wan` |
| `proxy` | curl HTTP 代理 |
| `api_url` | GitHub Enterprise API 基址（可含 `{repo}` 模板） |
| `web_url` | 可选网页兜底基址覆盖 |
| `token_file` | 只读 token 文件，仅用于 API 请求 |

`auto_check=1` 时服务开机后延迟 30–630 秒（随机抖动）执行第一次检查，之后约每 24 小时 + 随机 1–2 小时检查一次。自动任务不会调用强制刷写；`auto_apply` 只在 `version_comparable=true` 且候选版本严格更新时执行。

手动操作（LuCI 页面或 CLI）：

```sh
wrtupdate status     # 输出当前状态 JSON
wrtupdate preview    # 仅识别设备/当前版本/候选/资产/校验值来源，不下载
wrtupdate check      # 检查更新
wrtupdate download   # 下载当前选中候选
wrtupdate verify     # 校验大小与 SHA-256
wrtupdate upgrade    # 完整流程（必要时重新检查、下载、校验、预检、刷写）
wrtupdate upgrade --force   # 显式强制刷写（不可比较版本/同版本/降级；同时向 sysupgrade 传递 --force）
wrtupdate upgrade --no-keep           # 本次升级不保留配置（传递 -n）
wrtupdate upgrade --skip-unchanged    # 跳过与 /rom 相同的备份文件（传递 -u）
wrtupdate upgrade --backup-packages   # 备份已安装包列表（传递 -k）
wrtupdate select <asset>    # 从当前 Release 全部合法候选中选择资产并记住其版本系列
wrtupdate cancel     # 取消后台任务并清理临时文件
wrtupdate backup     # 调用 sysupgrade --create-backup 生成系统配置备份到 /tmp/wrtupdate/
wrtupdate backup --output /tmp/backup.tar.gz          # 指定备份输出路径
wrtupdate backup --base64                             # 输出 JSON 并附带 base64 内容（供 rpcd 下载）
wrtupdate daemon     # procd 守护进程运行入口
wrtupdate selftest   # 纯函数自检（设备归一化/版本/资产/校验/方案）
```

LuCI 页面功能：

- 顶部胶囊标签页 + 卡片式响应式布局（无外层大卡片）：
  - **运行状态**：主卡片只保留当前/候选版本、设备、最近检查、更新说明、进度和“检查更新 / 升级”主按钮；手动下载、校验、识别预览、取消、备份、强制刷写开关、发布时间/校验来源/资产名收进“高级操作”折叠区；候选固件列表默认折叠，仅在需要手动选择时自动展开
  - **升级设置**：基础配置表单（设备/仓库/识别方案等）、可折叠的网络与镜像选项（镜像模式 auto/direct/preset/custom、内置镜像选择、自定义模板、代理等）、升级选项（保留配置、SHA-256、自动检查/下载/刷写等）与保存/重新加载
  - **运行日志**：深色实时日志区（2 秒轮询）
- 卡片保持当前 LuCI 主题底色与边框；配色、按钮、标签页和状态色均跟随当前 LuCI 主题变量（`--mf-*` / `--primary-color-*` / `--*-color-*`）与原生 `btn cbi-button-*` 样式
- 状态概览：设备、当前版本、候选版本、发布时间、更新说明、资产名/大小、校验值来源、最近检查
- 按钮：检查更新、测试识别/预览、下载（完成后自动校验 SHA-256）、校验 SHA-256、升级（LuCI 确认弹窗，可选择保留配置、跳过 `/rom` 相同文件、备份已安装包列表；进入刷写阶段显示“请勿断电/等待重连”弹窗并自动等待重连刷新）、取消、下载系统备份、强制刷写开关
- 进度、下载速率、已用时间/下载剩余倒计时、刷写后重启倒计时；实时日志轮询（2 秒）
- 后台任务期间锁定关键按钮，失败或结束后自动恢复；RPC 调用期间同样防重复点击
- 多候选列表（手动选择）：“只显示当前识别的设备”复选框（偏好保存到浏览器 `localStorage` 的 `wrtupdate.only_device`），默认仅展示当前设备匹配项；取消勾选显示 Release 中全部设备固件并给其他设备固件加 `Other device` 标签；选择/升级非当前设备固件时弹确认；未匹配资产及原因折叠列表
- 选择记忆：手动选择固件后保存其版本系列模板到 `/etc/wrtupdate-selection.json`，下次检查自动匹配该系列新版本并在页面显示记住的固件、设备与配置名；删除该文件即可重置选择
- 记住上次升级/选择的固件名与最近历史，支持空格分隔多关键词模糊搜索与一键筛选上次固件
- 系统备份下载（基于 `sysupgrade --create-backup`，通过 rpcd 返回 base64 由浏览器保存为 `.tar.gz`）
- 中文界面通过 LuCI 语言包实现：`po/zh_Hans/wrtupdate.po` 由 `luci.mk` 编译为 `luci-i18n-wrtupdate-zh-cn`（安装 `wrtupdate.zh-cn.lmo`），页面只使用 `_()` 与 msgid，不再提供页内语言切换；其他语言回退英文
- “基础配置”表单通过 LuCI `uci` 模块读写和保存 `/etc/config/wrtupdate`（上游仓库、设备、方案、过滤/正则、校验文件、自动任务、网络镜像等），不再显示只读配置摘要表

前端不直接执行 shell；通过 rpcd 对象 `luci.wrtupdate` 的 `status` / `backup`（读权限）与 `action` / `select` / `cancel`（写权限）方法调用后端固定命令，并通过受 ACL 限制的 `uci` 模块读写 `wrtupdate` 配置；ACL 最小化且不暴露任意命令参数。

## GitHub Actions 发布示例

仓库中的两个默认示例（`RTL9617C-WRT`、`OpenWrt-Builder`）已在构建 workflow 中：

1. 编译前统一生成 `BUILD_VERSION=YYYYMMDDHHMMSS`（北京时间），并派生：
   - 资产时间戳 `BUILD_TS=YYYYMMDD_HHMMSS`
   - Release tag `${CONFIG_NAME}-YYYY.MM.DD-HH-MM`
2. `diy-6-wrtupdate.sh` 写入 `/etc/wrtupdate-version` 和默认 `/etc/config/wrtupdate`
3. 整理资产为 `<prefix>_<config>_<device>_<type>_<BUILD_TS>.<ext>`
4. 生成 `sha256sums_pretty.txt` 与可选 `wrtupdate.json`

最小 workflow 片段示例：

```yaml
- name: Generate build version
  run: |
    set -euo pipefail
    NOW="$(TZ=Asia/Shanghai date +%Y%m%d%H%M%S)"
    {
      echo "BUILD_VERSION=$NOW"
      echo "BUILD_TS=${NOW:0:8}_${NOW:8:6}"
      echo "RELEASE_TAG=${CONFIG_NAME}-${NOW:0:4}.${NOW:4:2}.${NOW:6:2}-${NOW:8:2}-${NOW:10:2}"
    } >> "$GITHUB_ENV"

- name: Write firmware version
  run: |
    mkdir -p files/etc/config
    printf '%s\n' "$BUILD_VERSION" > files/etc/wrtupdate-version
```

发布资产时保留 `sha256sums_pretty.txt`；如果生成 `wrtupdate.json`，确保 `device`、`version`、`asset`、`sha256` 与最终资产一致。插件默认不依赖 `wrtupdate.json`。

## 常见故障排查

| 现象 | 原因与处理 |
| --- | --- |
| `checksum_missing` | Release 没有可识别的校验文件、digest 或 manifest `sha256`。发布 `sha256sums_pretty.txt`，或在 `/etc/config/wrtupdate` 显式 `require_checksum '0'`（仅做 `sysupgrade -T`，风险自负）。 |
| `checksum_conflict` | manifest / GitHub digest / 校验文件给出的哈希不一致。检查发布流程是否重新计算了全部校验值。 |
| `api_rate_limited` / `release_fetch_failed` | GitHub API 限流或网络问题。插件会自动尝试网页兜底（网页兜底也可走 `auto`/镜像），仍失败时检查网络/`proxy`/`mirror_mode`，或配置只读 `token_file` 后重试。 |
| `device_mismatch` / `no_matching_asset` | 资产名不含当前设备标识或缺少 `sysupgrade`。在页面查看排除原因；确认 `board_name`，必要时设置 `option device` 或 `asset_match`/`asset_regex`。 |
| `manifest_device_mismatch` / `manifest_asset_missing` | `wrtupdate.json` 的目标设备或资产名与发布内容不一致。修正清单；`auto` 会回退 filename，`manifest` 会拒绝。 |
| `multiple_candidates` / 需选择 | 同一 Release 有多个候选（或存在其他设备候选）。页面默认只显示当前设备，取消勾选“只显示当前识别的设备”可查看全部并选择；选择后自动记住该固件系列。 |
| 空间不足 | 下载前检查 `/tmp` 可用空间（固件大小 + 1 MiB）。清理 `/tmp/wrtupdate` 或旧日志/临时文件后重试。 |
| `sysupgrade -T` 失败 | 镜像格式/平台与当前固件不匹配或下载损坏。校验通过仍失败时不要强行绕过，重新检查资产来源。 |
| 下载失败 / 网络超时 | 检查 DNS、`proxy`、`mirror_mode`；使用 `auto` 时下载失败会按顺序切换镜像并记录 `download_source`/尝试来源，下载使用 `--connect-timeout 20 --speed-time 60 --speed-limit 1024` 并在每次失败时清理 `.part`。 |
| 版本无法比较（`incomparable`） | `/etc/wrtupdate-version`、`DISTRIB_REVISION` 与资产版本格式无法统一。建议构建期写入完整 `YYYYMMDDHHMMSS` 到 `/etc/wrtupdate-version`；页面仍会提示候选，但禁止自动刷写，手动需强制。 |
| 自动检查不运行 | 确认 `/etc/init.d/wrtupdate` 已启用、`auto_check=1`；首次检查有 30–630 秒随机延迟。 |

## 兼容范围

只要目标固件提供标准 `sysupgrade` 与 `/usr/sbin/sysupgrade -T`，本插件不依赖具体存储布局，可运行于 NAND/UBI、eMMC、x86 等设备；不做 `p1/p2/p3` 或 `/mnt/fwstore` 假设，也不修改 `/lib/upgrade/keep.d/*`。包构建同时适用于 apk 与 opkg 环境。

## 本地/CI 验证

有 ucode 的主机或设备上可直接运行：

```sh
wrtupdate selftest
sh -n wrtupdate/files/wrtupdate.init
bash -n scripts/gen-wrtupdate-manifest.sh
```

没有 ucode 的 Windows/Linux 开发环境可用自带 Node 离线验证脚本（读取真实 `wrtupdate.uc` 纯函数并用 shim 执行，不涉及网络与真实设备）：

```sh
node scripts/test-core.mjs
node scripts/test-ui.mjs
```

覆盖范围：

- `wrtupdate selftest` 与 `node scripts/test-core.mjs` 均覆盖设备归一化、资产匹配、版本提取/比较、校验解析、`filename`/`manifest`/`regex`/`auto`、多候选、设备不匹配拒绝。
- `scripts/test-core.mjs` 额外覆盖 UCI 解析、版本检测优先级、`require_checksum` 缺失拒绝、跨来源校验冲突、`check_digest` 失败拒绝、版本门禁（不可比较/降级/同版本）、镜像模式与回退链、镜像/网页兜底解析与官方示例资产名。
- `scripts/test-ui.mjs` 用最小 DOM/RPC/UCI shim 执行真实 `overview.js`，覆盖渲染、配置表单读取与 UCI 保存、候选与模糊搜索、选择记忆、识别预览、下载进度与倒计时、按钮锁定与失败恢复、系统备份下载、强制刷写门禁及单条通知行为。
- 构建仓库中验证：`bash -n scripts/*.sh`、YAML 可解析、禁用命令 grep 为零。
- 真机 `sysupgrade -T` / 刷写与 LuCI 浏览器交互仍需在设备或 CI 构建后的固件上确认。

## 内置示例配置

- `iazhan/RTL9617C-WRT`：`scheme=auto`、`repo=iazhan/RTL9617C-WRT`、`device=youhua_pt1500_h01_2p5g`、`config_name=PT1500-H01`；资产 `*-squashfs-sysupgrade.itb`，`*-initramfs-recovery.itb` 不是 OTA 资产。
- `iazhan/OpenWrt-Builder`：`scheme=auto`、`repo=iazhan/OpenWrt-Builder`、`device=zn_m2`、`config_name=ZN_M2-NOWiFi`；资产 `*-squashfs-sysupgrade.bin`。

这些只是示例配置，其他仓库/设备只需修改 `/etc/config/wrtupdate`，无需改插件代码。

## 许可

MIT（见 `LICENSE`）。本实现为独立编写，未复制 GPL-2.0 的 ZWRT `fwupdate` 代码。
