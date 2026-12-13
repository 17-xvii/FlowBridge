# FlowBridge

**把 Google Flow 的 Nano Banana 3 / 2.1 / 2 Lite（0 积分生图与 2K/4K/8K 放大）封装成标准 Gemini / OpenAI 本地 API 的 Windows 托盘工具。**

无需付费 API Key，不经第三方中转服务器，完全运行在你自己的电脑本地——打开即用、常驻右下角系统托盘、无黑框、右键彻底退出释放全部端口，适配所有支持自定义 **Base URL + API Key** 的 AI 绘画、修图与对话客户端。

---

## 核心特性

- **原生深色 WebView2 桌面窗口 + 系统托盘常驻**：原生 `.NET` + WebView2 窗口（`FlowBridge.exe`，约 29 KB），支持 Windows 沉浸式深色标题栏、任务栏高清 `FB` 图标、极细暗色胶囊滚动条；点右上角 `×` 弹出 **A. 彻底退出软件 / B. 隐藏到托盘** 二选一弹窗；内置 Windows **Job Object** 进程组管理，彻底退出时自动连根清理 `8787` / `8788` 全部子进程与端口，不留僵尸进程。
- **三款 Flow 模型暴露与真实切换**：`/v1/models` 和 `/v1beta/models` 首位直接返回 **`nano-banana-3`**、**`nano-banana-2.1`**、**`nano-banana-2-lite`**（及 Gemini/OpenAI 兼容别名）。在客户端点「测试连接 / 拉取模型」即可读出并在软件内直接切换；选中 `Nano Banana 2 Lite` 时，非常规长宽比会自动安全回落到其支持的 5 种经典比例。
- **会员档位自动识别 + 分辨率按权限解锁 + 每日额度进度条**：
  - 登录 Google 账号进入 Flow 项目后，后台自动通过 CDP 读取你的账号档位（**Free / Plus / Pro / Ultra**）与剩余视频积分（不保存个人姓名或邮箱）；
  - 按实际权限自动锁定或解锁可用分辨率：**Free / Plus / Pro** 自动锁至最高 **2K**（面板 4K/8K 置灰禁用，客户端请求 4K/8K 时自动平滑降级 2K）；检测到 **Google AI Ultra** 时自动全解锁 **4K / 8K 超分**；
  - 内置本地每日计费账本与可视化进度条：仅统计成功出图（失败或安全拦截不计次），直观显示今日各分辨率剩余参考额度、各模型使用分布及估算省下的官方 API 费用。
- **全软件通用的 4 并发监听与 x4 自动合并**：在本地 HTTP 网关层实时监控并发（对修图轮椅、PS 插件、Cherry Studio、ChatBox 及所有接入 `127.0.0.1:8788` 的客户端通用）：
  - 短窗口（1.4s）内同图同提示词连发 2～4 张，自动合并成 **1 次 Flow `x2/x3/x4` 并行出图**，提速 3～4 倍且只传一次参考图；
  - 检测到单次 `n ≥ 5` 或同时涌入 **≥ 5 张并发**，自动压成最多 **4 张**并拦截超出请求。
- **请求尺寸全链路监听 & 修图深度优化**：
  - 写死 `max_credits: 0`，**绝不误扣**你的 Google Flow 视频积分；
  - 优先采用客户端显式指定的 `aspectRatio` / `size`；未指定时自动读取参考图真实宽高像素，智能匹配 **Nano Banana 3 全部 14 种长宽比**，并在控制面板实时展示「客户端请求 → 参考图实测像素 → Flow 实际比例 → 回传像素」全链路追踪；
  - 通过 `insertText` 直接写入提示词，**100% 保留原始字符（包含正则/滑块使用的半角 `@` 等符号）**，绝不触发 Flow 网页端 `@` 资源搜索弹窗。
- **双协议全兼容（通用适配各类客户端）**：
  - **Gemini 原生格式**：`POST /v1beta/models/:model:generateContent` & `:streamGenerateContent`（支持多张参考图垫图 / 修图、`aspectRatio`、`imageSize`）
  - **OpenAI 兼容格式**：`POST /v1/images/generations`、`POST /v1/images/edits`、`POST /v1/chat/completions`（含流式 SSE）、`GET /v1/models`、`GET /v1beta/models` 及常见中转站余额探活接口
  - **三种认证方式全放行**：`Authorization: Bearer ...`、`?key=...`、`x-goog-api-key`
- **开箱即用 & 可视化中文控制面板**：
  - 自动探测本机 **Chrome / Microsoft Edge / Brave**（使用独立隔离配置目录 `~/.flow-mcp/chrome-profile`，不影响日常浏览器，重启电脑不掉登录）；
  - 控制面板支持一键复制接入参数、在线切换默认模型/画质/冷却间隔/自定义日限额、**一键开关开机自动静默启动**、实时查看运行日志与一键打开出图目录。

---

## 各会员档位每日参考额度与解锁分辨率

> Google Flow 图像额度采用 **24 小时滚动周期**，生成失败或被安全策略拦截不扣次，且**不消耗**每月视频积分（Flow Credits）。

| 账号档位 | 自动解锁最高画质 | 每日参考额度池（0 积分） |
| :--- | :--- | :--- |
| **普通免费账号 (Free)** | 1K 原生 / 2K 放大 | 1K 原生约 **20 张/日** · 2K 放大约 **200 次/日** |
| **Google AI Plus / Pro** | 2K 原生 / 2K 放大 | 1K 原生约 **150 张/日** · 2K 原生约 **75 张/日** · 2K 放大约 **500 次/日** |
| **Google AI Ultra** | 最高 **8K 超分全解锁** | 1K 原生约 **600 张/日** · 2K 原生约 **300 张/日** · 4K 约 **200 张/日** · 8K 约 **50 张/日** |

---

## 架构简图

```text
任意支持自定义 URL + API Key 的软件
（修图轮椅 V7 / Cherry Studio / ChatBox / ComfyUI / PS 插件 / 脚本等）
        │
        │  Gemini API (/v1beta/models/...:generateContent)
        │  或 OpenAI API (/v1/images/*, /v1/chat/completions)
        ▼
FlowBridge.exe（Windows 托盘宿主 · Job Object 进程托管）
  ├── app/server.mjs       (http://127.0.0.1:8788 · 双协议网关 + 中文控制面板)
  └── app/flow-daemon.mjs  (http://127.0.0.1:8787 · 基于 GTAI-1/flow-mcp 内核)
        │
        │  Chrome DevTools Protocol (127.0.0.1:9333 · 独立隔离浏览器配置)
        ▼
Google Flow (https://flow.google.com/?hl=en · Nano Banana 3 · 0 积分)
```

---

## 快速开始（推荐：直接下载绿色免装包）

> **无需安装 Node.js、Git 或任何开发环境**，仅需 Windows 10/11 以及已安装的 Chrome / Edge / Brave 浏览器。

1. 前往本仓库 **[Releases](https://github.com/arr1chino/FlowBridge/releases)** 下载最新的 `FlowBridge-v1.2.0-win-portable.zip`。
2. 解压到**非 OneDrive 同步目录**（例如 `D:\FlowBridge`）。
3. 双击运行 **`FlowBridge.exe`**：
   - 首次运行会自动弹出独立的深色中文控制面板，右下角托盘出现 `FB` 图标。
4. 点击控制面板上的 **「打开 Flow 浏览器 / 去登录」**：
   - 在弹出的独立干净浏览器窗口中登录你自己的 Google 账号（免费号每日约 20 张 1K；Google AI Pro 会员每日约 150 张 1K + 75 张 2K），并新建或点进任意一个 Flow 项目。
   - **首次上传参考图**时，Flow 会弹出一次 `Rights to use this image` 版权确认弹窗，点击 **`I agree`** 后以后不再弹出。
5. 在你的软件里填写接入参数：

| 配置项 | 填写内容 |
| :--- | :--- |
| **接口地址（Base URL）** | `http://127.0.0.1:8788/` |
| **接口密钥（API Key）** | 任意填写，例如 `sk-flow-local` |
| **修图轮椅 V7 推荐设置** | 生图接口格式：`Gemini 生图格式` · 密钥验证方式：`标准 Bearer (中转站通用)` · 拉取模型后可选 `nano-banana-3` / `nano-banana-2.1` / `nano-banana-2-lite` |
| **其他通用客户端** | 支持 Gemini `/v1beta` 与 OpenAI `/v1` 双协议，测试连接即可拉取 3 款原生 Flow 模型并实时切换 |

---

## 从源码构建（开发者）

前置要求：Windows 10/11、Node.js 22+（系统自带 `.NET Framework 4.x` 的 `csc.exe`，无需安装 Visual Studio）。

```bat
:: 1. 克隆本仓库
git clone https://github.com/arr1chino/FlowBridge.git
cd FlowBridge

:: 2. 运行一键构建脚本（自动拉取并编译 flow-mcp 内核 + 编译 FlowBridge.exe）
build.cmd
```

---

## 常见问题

- **为什么单张出图需要几十秒？**
  底层通过真实浏览器操作 Google Flow 网页完成上传、排队出图与 2K 放大下载，属于串行拟人节奏（可在面板调低冷却间隔或切换 1K 极速模式，但建议保留合理间隔以保护账号）。
- **如何开启开机自启？**
  在控制面板勾选 **「开机自动静默启动」**（或右键托盘图标勾选），软件会在当前用户的 Windows `Startup` 文件夹创建带 `--silent` 参数的快捷方式，开机后无感缩在右下角托盘，不弹窗打扰。
- **如何确保彻底关闭无残留？**
  右键右下角 `FB` 托盘图标 → 点击 **「彻底退出（关闭所有监听）」**（或点面板底部红色退出按钮），托盘宿主会立刻释放 Job Object 并终止 `8787` / `8788` 全部子进程。

---

## 安全、隐私与账号风险说明

很多人看到「把网页端封装成 API」会担心两件事：**是不是反代、会不会封号？会不会盗用我的 Google 账号？** 这里直接把底层机制透明说明：

1. **完全不是中转站反代 / 逆向抓包方案**：
   - 市面上有封号风险的反代中转，通常是把 Cookie 提取到外部服务器，脱壳伪造官方私有协议接口，再用共享代理池高频并发刷请求。
   - **FlowBridge 采用的是「纯本机回环监听（`127.0.0.1`）+ 本机真实浏览器自动化（CDP）」**：所有 API 请求仅在你自己的电脑内部流转，网关收到请求后直接驱动你本机的 Chrome / Edge 在官方 `flow.google.com` 网页上模拟正常用户点按上传、输入与下载——用的是**你自己的电脑、自己的浏览器环境、自己的网络 IP**，且内置拟人冷却间隔（默认 5～15 秒）、最多 4 并发压限与 `max_credits: 0` 保护。只要按正常个人修图/创作节奏使用，不触碰反代中转的封号红线。
2. **100% 本地闭环，绝不盗用或上传你的账号**：
   - **无任何第三方服务器**：整个数据链路只有 `你的生图软件 → 本机 127.0.0.1:8788 → 本机浏览器 → Google 官方网页`，无云端中转、无遥测上报、无暗桩。
   - **不碰密码、不导出 Cookie**：你在独立浏览器官方页面亲自登录，登录态仅由浏览器加密缓存在你自己电脑的 `~/.flow-mcp/chrome-profile` 中；程序既不读取你的密码，也不提取或上传 Cookie，连自动探测会员档位也只保存 `PRO / ULTRA` 档位标签与剩余积分数字，**绝不落盘你的姓名和邮箱**。
   - **全量开源、随时可审计**：本仓库全部源码公开，且仅监听 `127.0.0.1` 本机回环地址（外部网络不可访问），彻底退出时通过 Windows Job Object 连根关闭所有本地端口与进程。

---

## 开源协议与声明

- 本项目基于 **ISC License** 开源，详见 [LICENSE](LICENSE)。
- 底层 Google Flow 驱动内核基于开源项目 [GTAI-1/flow-mcp](https://github.com/GTAI-1/flow-mcp)（ISC License），特此致谢。
- 本工具仅作个人本地工作流效率辅助使用，所有登录态与生成文件均完全保存在用户自己电脑本地，请按正常创作节奏使用并遵守 Google 服务条款。
