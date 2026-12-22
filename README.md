# Codex Desktop Remote · iOS 与 Android

在 iPhone 或 Android 手机上继续 Windows 电脑上的 Codex 对话。离开电脑后，你可以查看任务进度、补充要求、回答问题、审批操作，也可以检查代码差异。任务在电脑上执行，无需另租服务器。

**[下载最新版本](https://github.com/melompeel/codex-desktop-remote/releases/latest)** · [iPhone 连接与功能](#iphone) · [Android 安装与配对](#android) · [连接排查](#help)

| 使用设备 | 需要下载什么 | 如何连接 |
| --- | --- | --- |
| Windows 11 x64 | `CodexRemote-Windows-x64-*.zip` | 解压后运行 `CodexRemoteManager.exe`，保持电脑开机 |
| iPhone（iOS） | 网页应用（PWA）随 Windows 包提供，无需安装 IPA | 扫描管理器的「iPhone 连接二维码」，在 Safari 打开 |
| Android 8.0 及以上 | `CodexRemote-Android-*-debug.apk` | 在 App 内填写管理器显示的连接地址和六位配对码 |

> 本项目由社区开发，与 OpenAI 无关联。桌面连接依赖 ChatGPT/Codex Desktop 的本地接口，桌面版升级后可能需要更新适配。

## 先启动 Windows 电脑端

1. 在电脑上安装并登录 ChatGPT/Codex Desktop。从 [GitHub Releases](https://github.com/melompeel/codex-desktop-remote/releases/latest) 下载 Windows x64 压缩包，完整解压后双击 `CodexRemoteManager.exe`。包内已包含 Bridge、Node.js 和 iPhone 网页应用。
2. 确认管理器显示 Bridge 运行正常、桌面已连接。若桌面未连接，等当前任务结束后完全退出 ChatGPT/Codex Desktop，再点击管理器的「打开 Codex Desktop」。也可以双击包内的 `Open Codex Remote.cmd`。
3. 远程使用时，让电脑和手机加入同一个 [Tailscale](https://tailscale.com/download) 私有网络。管理器可以缩到系统托盘，电脑和 Tailscale 需保持在线。

六位配对码有效期为 10 分钟。过期后在管理器中点击「换一个配对码」。已配对的设备会保留独立授权，换码不会让其他已授权设备退出。

<a name="iphone"></a>

## iPhone · iOS 网页应用

### 第一次连接

1. 确认 Tailscale 网络已启用 MagicDNS，允许申请 HTTPS 证书和使用 Tailscale Serve。
2. 在 Windows 管理器点击 **「iPhone 连接二维码」**。首次申请证书可能需要稍等。二维码只包含这台电脑的私有 HTTPS 地址，配对码另行输入。
3. 用 iPhone 相机扫码，在 Safari 打开。点「分享」→「添加到主屏幕」。若有「作为网页 App 打开」选项，请开启。
4. **从主屏幕图标打开 Codex Remote**，输入管理器显示的六位配对码，点「连接电脑」。以后直接点图标即可。

也可以直接在 Safari 使用。Safari 和主屏幕网页应用可能分别保存授权，建议在日常使用的入口完成配对。连接多台电脑时，为每台电脑分别扫码、添加图标并配对。

### 在 iPhone 上可以做什么

| 想做的事 | 在哪里操作 |
| --- | --- |
| 找到正在运行的任务 | 在「任务」页按标题搜索，查看所属项目、更新时间和运行状态。点「加载更多」继续浏览。 |
| 回看对话 | 打开任务后点「加载更早的消息」，每页最多 50 条。可展开「查看执行过程」，阅读 Markdown、保存图片、下载回复中列出的文件。 |
| 新建任务或切换模型 | 点「＋ 新建」，选择快速任务或已有项目，设置模型和推理强度。在已有对话中可点输入框下方的模型名称调整设置。 |
| 继续或停止任务 | 空闲时点「发送」，运行中点「补充」追加要求，也可以点「停止」。桌面支持排队时可发送排队消息或取消排队。 |
| 上传照片和文件 | 点输入框下方的「＋」。一次最多 10 个附件，每个不超过 10 MB。HEIC 照片会尝试转为 JPEG。 |
| 审批和回答问题 | 打开「待处理」，选择「允许本次」或「拒绝」。回答问题时可选预设选项，也可自己填写。涉及密码等敏感输入请回电脑处理。 |
| 查看改动并请求提交 | 在对话右上角点「•••」→「查看代码差异」。确认后可选「请求提交并推送」，由 Codex 在电脑上检查并执行。 |

**同步和通知**　网页在前台自动刷新，回到前台或网络恢复后会重新同步。iOS 锁屏或切到后台时不保证刷新，当前没有系统推送。App Server 模式下不支持消息排队。模型、附件和可执行操作取决于电脑端能力与任务状态。

**更新和解除配对**　更新 Windows 包后，在 iPhone 上点「•••」→「重新载入网页版」。要移除授权，点「解除本机配对」，或在 Windows 管理器的「已授权设备」中删除对应设备。

<a name="android"></a>

## Android · 原生 App

### 安装与配对

从 [最新版本](https://github.com/melompeel/codex-desktop-remote/releases/latest) 下载 APK 并安装。如果 Android 提示「禁止安装未知应用」，请临时允许当前文件管理器安装 APK。

1. 确认电脑和手机的 Tailscale 都在线，在 Windows 管理器复制标记为 `Tailscale` 的地址。
2. 打开手机上的 Codex Remote，将完整地址填入「电脑地址」，格式为 `http://<电脑的 Tailscale IP>:8766`。同一可信局域网内也可以使用管理器显示的局域网地址。
3. 输入管理器显示的六位配对码，点「连接」。允许通知权限后，就能在后台收到审批提醒。

一部手机可以保存多台 Codex Desktop 终端。新增另一台电脑时，需要输入那台电脑当前显示的六位配对码；之后点选已保存终端即可直接切换。若只是同一台电脑的 IP、Tailscale 地址或名称变化，点击该终端右侧的编辑按钮即可沿用原授权，不需要新验证码。

### Android 日常使用

- 查看项目和任务列表
- 默认优先显示“最近任务”，运行中的任务在卡片右侧显示进度动画；“所有任务”保留完整历史入口
- 在“待处理”中查看权限审批和已完成待查看的任务
- 保存并切换多台 Codex Desktop 终端；编辑已保存终端的 IP 时沿用原授权
- 左侧“连接路由”可按终端选择通过系统 VPN/代理或局域网直连，App 不会根据 IP 自动切换
- 查看 Codex 实时回复、Markdown 表格和电脑端生成的图片；宽表格可横向滑动
- 每轮默认只显示用户输入和最终回复，中间分析、命令与文件活动合并为可展开的“用时”行
- 长任务首次只加载最近 50 条记录，并确保带上最近一次用户要求；上滑到顶部自动加载前两页，之后可选「加载更早记录」或「加载全部历史记录」。手动翻页时保留当前阅读位置
- 任务列表和最近查看的文字会话会缓存在手机本地，重新打开时可先看缓存，再在后台同步最新内容
- 下载并打开回复中明确引用的电脑文件
- “正在编辑文件”默认折叠，按需展开文件列表
- 先选择附件和模型、填写输入，再决定补充当前轮次或排队并发送
- 停止正在运行的任务
- 处理命令、文件和权限审批
- 切换模型与推理强度
- 模型与推理强度使用与字段等宽、限高可滚动的选择菜单
- 查看完整 Diff
- 创建新任务
- 从手机或当前任务的电脑工作目录添加图片和文件附件；手机发送的图片会回显在对话记录中
- 请求 Codex 检查、提交并推送代码

桌面端接管任务后，手机才能发送消息和处理审批。打开历史任务时，Bridge 会请求电脑载入对话。接管成功后自动解除只读状态，失败时仍可查看历史记录。

模型列表从电脑动态读取。打开“模型与推理强度”或新建任务窗口时会重新查询；桌面新增模型后无需修改 App 内置列表。模型和支持的推理强度以当前账号的电脑端返回结果为准。

## 更新与 Windows 自启动

- iPhone 网页版随 Windows 包更新。升级后在「更多」中点「重新载入网页版」即可。
- 在 Android App 左侧菜单点击“检查更新”，App 会从本项目 GitHub Releases 对比版本并下载新版 APK。
- 下载由 Android 系统 `DownloadManager` 接管。关闭更新弹窗或把 App 切到后台不会中断下载，状态栏会显示系统下载进度。
- 下载完成后会出现“点击安装更新”通知；点击后进入 Android 系统安装器。App 进程被系统回收后，重新打开仍能恢复下载/待安装状态。
- Windows 管理器会在启动后静默检查更新，也可点击“检查更新”立即查询。发现新版本后可直接下载 Windows x64 ZIP，进度显示在管理器内；下载完成后关闭管理器、解压并覆盖旧目录即可。
- 已安装的旧版 Windows 包如果还没有“软件更新”区域，需要先手动更新一次；之后的版本才能从管理器内检查。
- 勾选“登录 Windows 后自动启动管理器”可在登录时启动远控服务。另一个选项“登录 Windows 后自动打开 ChatGPT”默认关闭，勾选后会在下次登录时打开新版 ChatGPT。两项可独立设置，取消勾选只会移除本管理器添加的对应启动项。

Android 上的审批、回答请求和完成提醒通知都携带对应任务位置。点击通知会直接打开待处理项或已完成任务，不需要再手动寻找；“待处理”里的整张任务卡也可以点击进入。

## 界面预览

### Android App

| 任务列表 | 连续对话与折叠详情 | 待处理 |
| --- | --- | --- |
| <img src="docs/screenshots/01-task-list.png" width="260" alt="任务列表"> | <img src="docs/screenshots/02-conversation.png" width="260" alt="连续对话与折叠详情"> | <img src="docs/screenshots/03-pending.png" width="260" alt="审批和已完成待查看"> |

| 动态模型列表 | 多 Codex 终端 |
| --- | --- |
| <img src="docs/screenshots/04-model-selector.png" width="260" alt="动态读取 GPT-6-Astra 等模型"> | <img src="docs/screenshots/05-connections.png" width="260" alt="保存并切换多台 Codex 终端"> |

### Windows 管理器

<img src="docs/screenshots/06-windows-manager.png" width="900" alt="Windows 一键 Bridge 管理器">

截图中的配对码和连接 IP 均为演示数据。管理器会显示实际 IP、端口和连接地址，并可展开“已授权设备”删除不再使用的设备。

管理器显示版本号、构建提交、手机连接地址和桌面连接状态。关闭窗口后默认缩到系统托盘。管理器每 2 秒检查一次 Bridge，连续三次无响应后会复查服务和端口归属。确认无响应时只重启 Bridge，保留桌面应用。恢复失败后等待 15 秒再试。手动点「停止」会暂停自动恢复。

<a name="help"></a>

## 连接排查

### iPhone 无法扫码或网页打不开

- 管理器里没有「iPhone 连接二维码」时，先更新 Windows 包。按钮为灰色时，确认 Bridge 正在运行，电脑本地端口 `18766` 没有被其他程序占用。
- 用 Safari 打开二维码提供的 `https://<电脑的 Tailscale 域名>:10443/`。检查两端 Tailscale 是否在线，以及 MagicDNS、HTTPS 证书和 Serve 是否已启用。Android 的 `http://…:8766` 地址不能用来打开 iPhone 网页。
- 如果提示端口冲突，先在电脑运行 `tailscale serve status` 查看现有配置。管理器不会覆盖其他服务。

### iPhone 只显示最近一轮，或历史任务只读

点右上角「↻」刷新，重新同步对话。如果仍提示只读，先在电脑上打开对应任务，确认桌面已连接，再回到 iPhone 刷新。锁屏后没有收到提醒时，打开网页查看「待处理」。

### Android 无法连接或收不到通知

- 打开 Windows 管理器，确认顶部显示“运行正常”。
- 确认电脑和手机的 Tailscale 都在线。
- 确认地址带有 `http://` 和端口 `:8766`。
- 不要配置路由器公网端口映射。
- 检查 Windows 防火墙是否允许 `8766/TCP`。

手机换网或连接中断后会自动重连。若电脑上的 Bridge 没有响应，可在 Windows 管理器里重启 Bridge，已有配对不受影响。

首次打开 App 时，Bridge 和 Codex Desktop 的连接状态会先于任务历史显示。任务较多时任务页展示加载动画并在超时后后台重试，不再把历史加载超时误报为 Codex Desktop 未连接。局域网地址受手机 VPN 影响时，可在左侧关闭“通过系统 VPN / 代理”改用当前终端的局域网直连；使用 Tailscale 地址时通常应保持开启，但最终由用户决定。

手机 App 退到后台后，前台服务会继续监听；活动任务期间每 15 秒补偿刷新并保持 CPU 可执行，任务结束后自动释放并降频。请保留通知权限；若手机厂商仍强制冻结后台应用，请在系统电池设置中允许 Codex Desktop Remote 后台运行。

### 显示 `request-timestamp-out-of-range`

打开手机的“自动设置日期和时间”。Bridge 为防止请求重放，只接受电脑时间前后 60 秒内的请求。

### Android 任务显示“历史记录”

直接在手机上点击该任务，App 会显示“正在电脑端载入此对话”，并等待 Codex Desktop 接管。若电脑端未能在限定时间内载入，历史记录仍可查看，也可以稍后重试。

## 安全说明

- 只在可信局域网或同一 Tailscale tailnet 中使用。
- iPhone 入口通过 Tailscale Serve 将私有 HTTPS 端口 `10443` 转发到 `127.0.0.1:18766`，此入口不提供管理 API。HTTPS 证书签发会将机器域名记入公开的证书透明度日志。
- 如需停用本项目的 iPhone 入口，可在电脑执行 `tailscale serve --https=10443 off`。请勿启用公网 Funnel，也不要把 Android 的 `8766` 端口映射到公网。
- 普通公网 IP 和域名会被 Android 客户端拒绝。
- 每台手机使用独立令牌，请不要复制 Bridge 的设备数据目录。
- 涉及密码等秘密输入时，请回到电脑端处理。

## 许可证

项目代码按 [MIT License](./LICENSE) 开源。

更详细的开发和协议说明：

- [iPhone 网页应用源码](./desktop_bridge/web)
- [Android 说明](./android/README.md)
- [Bridge 说明](./desktop_bridge/README.md)
- [Bridge API](./desktop_bridge/API_CONTRACT.md)
- [Windows 管理器说明](./windows_launcher/WINDOWS_README.txt)

## v0.7.8 安卓网页预览修复

- 修复部分 HTML 预览中只显示按钮和时间、画面缩成小点的问题。更新 Android App 后，在原对话中重新打开链接即可。
- Windows 管理器仅同步版本号，已使用 v0.7.7 的电脑无需重启或重新配对。

## v0.7.7 安卓预览与历史附件

- 重连后，手机缓存的旧消息仍可按原消息查找图片和文件，避免同名图片混淆。请同时更新 Windows 管理器与 Android App。
- 安卓对话中的 GIF 可自动播放，点击放大后继续播放。
- 点击单文件 HTML 链接可在 App 内操作滑块和播放按钮。预览仅使用页面自带的资源，无法访问外部网络、电脑目录或手机本地文件。

## v0.7.6 桌面连接修复

- 修复 Bridge 连接失败时可能导致桌面 App Server 栈溢出退出的问题。更新 Windows 包后，等当前任务结束，完全退出并重新打开 ChatGPT 一次，让新版连接组件生效。
- 重新连接时先恢复会话和待审批请求。支持分页的桌面版本在打开对话时才按需读取历史。用约 706 MB 的本地记录连续读取四页，连接保持正常。
- Android 和 iPhone 网页版共用这项修复。已配对的手机无需重新配对。Android 客户端仅同步版本号。
