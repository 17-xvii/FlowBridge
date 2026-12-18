# FlowBridge

**把 Google Flow（Nano Banana 3 / 2.1 / 2 Lite）与 Gemini 网页版（`gemini.google.com/image`）封装成标准 Gemini / OpenAI 本地 API 的 Windows 桌面托盘工具。**

无需付费 API Key，不经第三方中转服务器，完全运行在你自己的电脑本地——打开即用、常驻右下角系统托盘、无黑框、右键彻底退出释放全部端口，适配所有支持自定义 **Base URL + API Key** 的 AI 绘画、修图与对话客户端。

---

## 核心特性

- **四板块原生桌面 UI + 黑夜 / 明亮 / 跟随系统双主题**：全新拆分为 **「配置 / 运行 / 设置 / 使用须知」** 四大板块，原生 `.NET` + WebView2 窗体同步切换 Windows DWM 标题栏深浅色；点右上角 `×` 默认收进右下角系统托盘后台运行（可在「设置」页改为直接彻底退出）；关键操作（清零计数、清理临时图、恢复默认、彻底退出）均带主题确认弹窗；内置 Windows **Job Object** 进程组托管，彻底退出零残留。
- **双渠道独立额度池与按需手动切换（推荐优先 Flow，用完再切 Gemini）**：
  - 共享同一个独立隔离浏览器登录态，无需二次登录；
  - 在「运行」页手动二选一：**Google Flow（默认推荐，4 并发 + 原生无水印 + 画质可控）** 或 **Gemini 网页版（1 并发兜底）**；
  - **绝不越权乱弹页面**：仅使用 Flow 时浏览器只保留 Flow 单个标签页、绝不在后台探测或调出 Gemini；只有切到 Gemini 网页版并按下生图时，才复用登录态自动调出 Gemini 网页（切回 Flow 后自动关闭多余 Gemini 标签页）。
- **Flow 首次协议弹窗自动检测、代点与手动提醒**：配置页实时扫描 Flow 欢迎/条款/引导弹窗并一键自动勾选点掉（严格黑名单防误点登出/删除）；底层上传参考图自动点击首次 `Rights to use this image`（`I agree`），若遇无法自动点掉的特殊弹窗立刻置顶浏览器提醒用户手动确认。
- **自定义出图文件夹与磁盘自动清理保护**：支持原生 Windows 选文件夹自定义出图目录；可自由调整保留上限（默认 **10 GB**，最低不得小于 **1 GB**，小于 1 GB 弹窗拦截），超出上限自动按时间清理最旧出图，磁盘剩余不足 1 GB 自动预警。
- **三款 Flow 模型直出 + 会员自动解锁画质 + 全软件通用 4 并发调度 & 极速并行下载**：`/v1/models` 与 `/v1beta/models` 精简直出 `nano-banana-3`、`nano-banana-2.1`、`nano-banana-2-lite`；登录后自动识别 Free / Plus / Pro / Ultra 档位锁/解锁 2K/4K/8K；短窗口同图 2～4 张自动合并 Flow `x2/x3/x4`（攒满 4 张 0ms 立刻发车），≥5 张自动压回 4 张；单页连续触发多张并行 2K 下载并逐张流式秒回，支持超大无透明 PNG 参考图自动原分辨率高清轻量化加速首次上传。
- **请求尺寸全链路监听 & 修图深度优化**：
  - 写死 `max_credits: 0`，**绝不误扣**你的 Google Flow 视频积分；
  - 自动读取参考图真实宽高像素并匹配输出规格，在控制面板实时展示「客户端请求 → 参考图实测像素 → 实际规格与画质 → 回传像素」全链路追踪；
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
| **Google AI Ultra** | 最高 **8K 放大全解锁** | 1K 原生约 **600 张/日** · 2K 原生约 **300 张/日** · 4K 放大约 **200 张/日** · 8K 放大约 **50 张/日** |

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
  └── app/flow-daemon.mjs  (http://127.0.0.1:18787 · 基于 GTAI-1/flow-mcp 增强内核，独立端口防冲突)
        │
        │  Chrome DevTools Protocol (127.0.0.1:9333 · 独立隔离浏览器配置)
        ▼
Google Flow (https://flow.google.com/?hl=en · Nano Banana 3 · 0 积分)
```

---

## 快速开始

> **无需安装 Node.js、Git 或任何开发环境**，仅需 Windows 10/11 以及已安装的 Chrome / Edge / Brave 浏览器。

1. 前往本仓库 **[Releases](https://github.com/17-xvii/FlowBridge/releases)** 下载最新的 `FlowBridge-v1.3.10-win-portable.zip`。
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
git clone https://github.com/17-xvii/FlowBridge.git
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
