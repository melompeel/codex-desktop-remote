# Codex Desktop Remote · Android 和 iPhone

在手机上远程操作 Windows 上的 ChatGPT/Codex Desktop。Android 使用 APK，iPhone 使用随 Windows 管理器打包的 Safari 网页应用（PWA）。两者共用电脑上的 Bridge，无需另租服务器。

## iPhone 快速连接

1. 在电脑和 iPhone 上登录同一个 Tailscale 网络，确保管理员已允许 MagicDNS、HTTPS 证书和 Serve。
2. 打开 Windows 版 `CodexRemoteManager.exe`，点击「iPhone 连接二维码」。首次申请 HTTPS 证书可能需要等待。二维码仅含这台电脑的私有 HTTPS 地址。
3. iPhone 用相机扫码，在 Safari 中点「分享」→「添加到主屏幕」。若有「作为网页 App 打开」选项，请开启。
4. 从主屏幕打开 Codex Remote，再输入电脑上的六位配对码。Safari 和主屏幕可能分别保存授权。配对码过期后，点击管理器的「换一个配对码」。
5. 每台电脑有自己的地址和授权。使用多台电脑时，分别添加主屏幕图标。可在手机「更多」中解除配对，或从管理器的「已授权设备」中删除。

网页支持任务搜索、历史记录、模型设置、新建对话、补充消息、停止、附件、查看代码差异、审批和回答问题。排队取决于桌面连接方式，App Server 模式下不可用。前台自动刷新，回到前台会重新同步。iOS 锁屏或切到后台时不保证刷新，当前版本没有系统推送。升级 Windows 包后重新打开网页即可。电脑需保持运行，Tailscale 需在线。

**连接排查**  请使用管理器给出的 HTTPS 地址。Tailscale Serve 仅向私有网络开放 10443，转发到电脑的 `127.0.0.1:18766`。此入口不提供管理 API。请勿转发 Android 的 8766 端口或启用 Funnel。若按钮不可用，请检查 Bridge 是否运行及 18766 端口是否被占用。停用此入口可执行 `tailscale serve --https=10443 off`。HTTPS 证书签发会将机器域名记入公开的证书透明度日志。

## Android 使用说明

> 本项目与 OpenAI 无关联，也不是官方产品。它依赖 Codex Desktop 的私有本地 IPC；桌面版升级后可能需要更新协议适配。

## 界面预览

| 任务列表 | 连续对话与折叠详情 | 待处理 |
| --- | --- | --- |
| <img src="docs/screenshots/01-task-list.png" width="260" alt="任务列表"> | <img src="docs/screenshots/02-conversation.png" width="260" alt="连续对话与折叠详情"> | <img src="docs/screenshots/03-pending.png" width="260" alt="审批和已完成待查看"> |

| 动态模型列表 | 多 Codex 终端 |
| --- | --- |
| <img src="docs/screenshots/04-model-selector.png" width="260" alt="动态读取 GPT-6-Astra 等模型"> | <img src="docs/screenshots/05-connections.png" width="260" alt="保存并切换多台 Codex 终端"> |

### Windows 管理器

<img src="docs/screenshots/06-windows-manager.png" width="900" alt="Windows 一键 Bridge 管理器">

截图中的配对码和连接 IP 均为演示数据。管理器会显示实际 IP、端口和连接地址，并可展开“已授权设备”删除不再使用的设备。

## 一、准备工作

电脑需要：

- Windows 11
- 已安装并登录 Codex Desktop
- Tailscale（远程使用时需要）

手机需要：

- Android 8.0 或更新版本
- 与电脑登录同一个 Tailscale 账号或 tailnet

## 二、启动电脑端

下载 GitHub Releases 中最新的 Windows 压缩包并解压，然后双击：

```text
CodexRemoteManager.exe
```

管理器会自动启动 Bridge，并直接显示：

- Windows 客户端版本/构建提交、Bridge、桌面 IPC 和 Codex Desktop 版本状态
- 六位临时配对码与剩余有效时间
- 监听 IP、端口、Tailscale 地址和局域网地址
- 启动、停止、重启和打开 Codex Desktop
- 从 GitHub Releases 检查并下载新版 Windows x64 压缩包
- 登录 Windows 后自启动

关闭管理器窗口后默认缩到系统托盘，Bridge 会继续运行，手机不会断开。现有脚本仍保留给开发和故障排查使用，普通使用不再需要 PowerShell、CMD 或单独安装 Node.js。
管理器会每 2 秒检查 Bridge；连续两次无响应时自动重新启动，恢复失败则等待 15 秒后重试。手动点击“停止”会暂停自动恢复。

## 三、安装 Android App

把下面的 APK 发送到手机并安装：

```text
android\app\build\outputs\apk\debug\app-debug.apk
```

Android 如果提示“禁止安装未知应用”，请临时允许当前文件管理器安装 APK。

## 四、使用 Tailscale 配对

1. 确认电脑和手机的 Tailscale 都显示在线。
2. 在 Windows 管理器中找到标记为 `Tailscale` 的连接地址并点击复制。
3. 管理器会同时显示当前 IP、端口和完整 URL。
4. 打开手机上的 Codex Remote，电脑地址填写：

   ```text
   http://<电脑的 Tailscale IP>:8766
   ```

5. 输入 Bridge 窗口显示的六位配对码，然后点击“连接”。
6. 允许通知权限，以便在后台收到审批提醒。

六位配对码是临时随机码，有效期为 10 分钟，并不是固定密码。配对成功后手机会为这台终端保存独立的加密令牌，日常切换已保存终端不需要重复输入配对码。

一部手机可以保存多台 Codex Desktop 终端。新增另一台电脑时，需要输入那台电脑当前显示的六位配对码；之后点选已保存终端即可直接切换。若只是同一台电脑的 IP、Tailscale 地址或名称变化，点击该终端右侧的编辑按钮即可沿用原授权，不需要新验证码。

## 五、日常使用

1. 双击 Windows 包内的 `CodexRemoteManager.exe`。
2. 如果管理器显示桌面未连接，完全退出 ChatGPT/Codex Desktop，再点击管理器的“打开 Codex Desktop”。日常也可以双击包内的 `Open Codex Remote.cmd` 直接启动并接入本机 App Server。
3. 打开手机 App，进入对应项目和任务。
4. 在底部输入框发送消息，或使用手机输入法的语音按钮。

主要功能：

- 查看项目和任务列表
- 默认优先显示“最近任务”，运行中的任务在卡片右侧显示进度动画；“所有任务”保留完整历史入口
- 在“待处理”中查看权限审批和已完成待查看的任务
- 保存并切换多台 Codex Desktop 终端；编辑已保存终端的 IP 时沿用原授权
- 左侧“连接路由”可按终端选择通过系统 VPN/代理或局域网直连，App 不会根据 IP 自动切换
- 查看 Codex 实时回复、Markdown 表格和电脑端生成的图片；宽表格可横向滑动
- 每轮默认只显示用户输入和最终回复，中间分析、命令与文件活动合并为可展开的“用时”行
- 长任务首次只加载最近 50 条记录，并确保带上最近一次用户要求；向上滚动到顶部时按需加载更早内容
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

只有被 Codex Desktop 接管并拥有 owner 的任务可以远程发送和审批。用户在手机上点击历史任务时，Bridge 会验证任务并请求电脑端自动载入；成功后自动解除只读状态，失败时仍可查看历史记录。

模型列表从电脑动态读取。打开“模型与推理强度”或新建任务窗口时会重新查询；桌面新增模型后无需修改 App 内置列表。模型和支持的推理强度以当前账号的电脑端返回结果为准。

## 六、自动更新与自启动

- 在 Android App 左侧菜单点击“检查更新”，App 会从本项目 GitHub Releases 对比版本并下载新版 APK。
- 下载由 Android 系统 `DownloadManager` 接管。关闭更新弹窗或把 App 切到后台不会中断下载，状态栏会显示系统下载进度。
- 下载完成后会出现“点击安装更新”通知；点击后进入 Android 系统安装器。App 进程被系统回收后，重新打开仍能恢复下载/待安装状态。
- Windows 管理器会在启动后静默检查更新，也可点击“检查更新”立即查询。发现新版本后可直接下载 Windows x64 ZIP，进度显示在管理器内；下载完成后关闭管理器、解压并覆盖旧目录即可。
- 已安装的旧版 Windows 包如果还没有“软件更新”区域，需要先手动更新一次；之后的版本才能从管理器内检查。
- 勾选“登录 Windows 后自动启动管理器”可在登录时启动远控服务。另一个选项“登录 Windows 后自动打开 ChatGPT”默认关闭，勾选后会在下次登录时打开新版 ChatGPT。两项可独立设置，取消勾选只会移除本管理器添加的对应启动项。

审批、回答请求和完成提醒的系统通知都携带对应任务位置。点击通知会直接打开待处理项或已完成任务，不需要再手动寻找；“待处理”里的整张任务卡也可以点击进入。

## 常见问题

### 手机连接不上

- 打开 Windows 管理器，确认顶部显示“运行正常”。
- 确认电脑和手机的 Tailscale 都在线。
- 确认地址带有 `http://` 和端口 `:8766`。
- 不要配置路由器公网端口映射。
- 检查 Windows 防火墙是否允许 `8766/TCP`。

手机换网或连接中断后会自动重连。Bridge 会重建超时的桌面 IPC 连接并恢复任务订阅，辅助任务目录进程失败后也会重新启动。如果本机服务没有响应，重新双击 `launch-codex-remote.cmd` 可恢复本项目 Bridge，已有配对不受影响。

首次打开 App 时，Bridge 和 Codex Desktop 的连接状态会先于任务历史显示。任务较多时任务页展示加载动画并在超时后后台重试，不再把历史加载超时误报为 Codex Desktop 未连接。局域网地址受手机 VPN 影响时，可在左侧关闭“通过系统 VPN / 代理”改用当前终端的局域网直连；使用 Tailscale 地址时通常应保持开启，但最终由用户决定。

手机 App 退到后台后，前台服务会继续监听；活动任务期间每 15 秒补偿刷新并保持 CPU 可执行，任务结束后自动释放并降频。请保留通知权限；若手机厂商仍强制冻结后台应用，请在系统电池设置中允许 Codex Desktop Remote 后台运行。

### 显示 `request-timestamp-out-of-range`

打开手机的“自动设置日期和时间”。Bridge 为防止请求重放，只接受电脑时间前后 60 秒内的请求。

### 任务显示“历史记录”

直接在手机上点击该任务，App 会显示“正在电脑端载入此对话”，并等待 Codex Desktop 接管。若电脑端未能在限定时间内载入，历史记录仍可查看，也可以稍后重试。

## 安全说明

- 只在可信局域网或同一 Tailscale tailnet 中使用。
- 不要把 `8766` 端口映射到公网。
- 普通公网 IP 和域名会被 Android 客户端拒绝。
- 每台手机使用独立令牌，请不要复制 Bridge 的设备数据目录。
- 涉及密码等秘密输入时，请回到电脑端处理。

## 许可证

项目代码按 [MIT License](./LICENSE) 开源。

更详细的开发和协议说明：

- [Android 说明](./android/README.md)
- [Bridge 说明](./desktop_bridge/README.md)
- [Bridge API](./desktop_bridge/API_CONTRACT.md)
- [Windows 管理器说明](./windows_launcher/WINDOWS_README.txt)

## 当前验证状态

- Bridge：104 项测试、类型检查和构建通过
- Android：74 项单元测试、主 APK 和 Lint 通过
- Compose UI 测试 APK：26 项用例已编译；本轮没有连接模拟器或真机，交互用例尚未实际运行
- Windows 管理器：Release 构建 0 警告、0 错误，UI 绑定、版本比较和更新资产筛选冒烟测试通过
- Tailscale：配对、任务加载、实时会话和 Bridge 冷重启恢复均已验证
