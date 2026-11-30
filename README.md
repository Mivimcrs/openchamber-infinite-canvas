# 无限画布接入（openchamber-infinite-canvas）

让 OpenChamber 接入 **Infinite Canvas 1.0 CLI 本地版**：发现并复用本机服务，配置 OpenCode V2 MCP，打开本地画布，并显示真实连接状态。

| 动作 | 发生什么 |
| --- | --- |
| **启动并接入** | 复用或启动 1.0 本地服务 → 写入 `mcp.servers["infinite-canvas"]` → 验证 MCP 握手 → 打开本地画布 |
| **断开接入** | 只把 MCP 设为 `disabled: true`；本地服务和已打开的画布保持运行 |
| **打开画布** | 复用或启动本地服务，打开 `/canvas?mode=recent`；不修改 MCP 配置 |
| **停止服务** | 只在当前扩展进程确实启动过该服务时显示；绝不按端口误杀外部服务 |

状态每次从现场读取：服务地址、`/health` 协议版本、画布页面数、MCP 初始化与工具清单。

> 本项目是独立接入扩展，与 Infinite Canvas 和 OpenChamber 没有隶属关系，也不分发它们的代码。

## 前置条件

- **Windows 10/11**：目前只在 Windows 真机验证。
- **OpenChamber ≥ 2.7.0**，扩展 API v1。
- **Node.js 22+**。
- **Infinite Canvas 1.0 CLI**。项目、模型配置和生成记录由 CLI 写入工作区，不再是 `canvas.best` 的浏览器数据。

## 安装

### 1. 安装 Infinite Canvas 1.0（只需一次）

```powershell
npm install --prefix "$env:USERPROFILE\.infinite-canvas\cli" "@basketikun/infinite-canvas@1.0.0"
```

扩展按顺序查找 CLI：

1. 环境变量 `INFINITE_CANVAS_JS` 指向的 `dist/index.js`；
2. `~/.infinite-canvas/cli/node_modules/@basketikun/infinite-canvas/dist/index.js`；
3. `~/.infinite-canvas/node_modules/@basketikun/infinite-canvas/dist/index.js`；
4. 扩展私有数据目录下的 `runtime/node_modules/@basketikun/infinite-canvas/dist/index.js`。

找不到时，卡片会给出安装命令，不会自动联网安装。

### 2. 安装扩展

OpenChamber → 设置 → 扩展 → 添加扩展 → **URL**：

```text
https://github.com/Mivimcrs/openchamber-infinite-canvas
```

安装后批准本地服务权限：`node`（启动 CLI）和 `powershell`（只停止本扩展启动的进程树）。

离线包可从 Release 下载，再通过「文件夹 / zip」安装。仓库根就是可安装包，宿主不会在安装时编译。

## 服务发现

1. 优先使用环境变量 `INFINITE_CANVAS_URL`；
2. 否则读取 `~/.infinite-canvas/canvas-mcp.json` 的 `url`；
3. 都没有时回退到 `http://127.0.0.1:17371`。

因此本机已用其他端口启动 1.0（例如 `17372`）时，扩展会直接复用，不会另起一份。只有 `/health` 返回 `protocolVersion: 12` 才认为是兼容的 1.0 服务。

## OpenCode V2 MCP 配置

扩展写入的形状：

```json
{
  "mcp": {
    "servers": {
      "infinite-canvas": {
        "type": "remote",
        "url": "http://127.0.0.1:17371/mcp",
        "oauth": false,
        "protocol": "legacy",
        "timeout": {
          "startup": 10000,
          "catalog": 30000,
          "execution": 120000
        },
        "disabled": false
      }
    }
  }
}
```

实际 URL 来自上述服务发现结果。Infinite Canvas 1.0 使用经典 MCP 协议，所以显式设置 `protocol: "legacy"`，避免 OpenCode 的新协议探测。

配置修改使用 JSONC 感知编辑：

- 保留注释、其他 MCP 和无关设置；
- 把旧版顶层 `mcp["infinite-canvas"]` 迁移到 `mcp.servers`；
- 写入前备份到扩展私有目录；
- 备份不自动删除；
- 非法 JSONC 会拒绝写入，不覆盖原文件。

OpenCode 会热加载配置。可用下面的命令确认真实连接状态：

```sh
opencode mcp list
```

预期显示：

```text
✓ infinite-canvas  connected
```

## 它动了哪些本机文件

| 位置 | 动作 |
| --- | --- |
| `~/.config/opencode/opencode.json` 或 `OPENCODE_CONFIG_FILE` | 增删改 `mcp.servers["infinite-canvas"]`，迁移旧顶层块；修改前备份 |
| `~/.infinite-canvas/canvas-mcp.json` | 只读服务地址；旧版 `canvas-agent.json` 不再读取，也不会删除 |
| `~/.infinite-canvas/workspace` | 仅在扩展需要启动 CLI 时作为 1.0 工作区；复用外部服务时不写入 |
| 扩展私有数据目录 | `logs/service.log` 与 `logs/opencode.backup.*.json` |

扩展不读写模型密钥，不生成图片，不迁移画布数据。

## 配置项

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `INFINITE_CANVAS_URL` | 空 | 显式指定本机服务地址；设置后不再回退 |
| `INFINITE_CANVAS_JS` | 空 | CLI `dist/index.js` 的绝对路径 |
| `INFINITE_CANVAS_PORT` | `17371` | 没有可用服务时启动 CLI 使用的端口 |
| `INFINITE_CANVAS_DATA_DIR` | `~/.infinite-canvas/workspace` | 扩展启动 CLI 时的工作区 |
| `INFINITE_CANVAS_CONFIG_FILE` | `~/.infinite-canvas/canvas-mcp.json` | 1.0 服务地址文件 |
| `OPENCODE_CONFIG_FILE` | `~/.config/opencode/opencode.json` | OpenCode 配置文件；测试时可指向临时文件 |
| `OPENCHAMBER_SERVICE_DATA_DIR` | 宿主提供 | 扩展日志与配置备份目录 |

## 组成

| 路径 | 说明 |
| --- | --- |
| `package.json` | 扩展 manifest 与版本号 |
| `status/index.html` + `status/main.js` | 状态卡片 / 侧边栏面板 |
| `service/main.mjs` | 服务发现、进程控制、JSONC 配置与 MCP 探测 |
| `源码/status/main.ts` | 面板源码 |
| `源码/service/main.ts` | 服务源码 |
| `源码/scripts/smoke-test.mjs` | 假 1.0 服务与临时 JSONC 的端到端验收 |
| `源码/scripts/check-*.mjs` | manifest、官方 guest 与公开仓库卫生检查 |
| `.github/workflows/` | CI 与 tag Release |

## 构建与自检

```powershell
cd 源码
npm install
npm run check
```

`check` = typecheck → build → manifest 校验 → 官方 guest 检查 → 服务 smoke 验收 → 仓库卫生检查。构建产物会覆盖仓库根的 `status/` 与 `service/`，必须与源码一起提交。

## 发布

1. 同时修改根 `package.json` 与 `源码/package.json` 的版本号。
2. 提交源码、文档和构建产物，推送 `main`。
3. 打 tag 并推送：

```powershell
git tag v0.2.0
git push origin v0.2.0
```

CI 会重新构建、自检、打 zip 并创建 Release。

## 排障

| 现象 | 处理 |
| --- | --- |
| 提示找不到 Infinite Canvas CLI | 按卡片命令安装 1.0，或设置 `INFINITE_CANVAS_JS` |
| 提示协议版本不兼容 | 当前端口不是 1.0；停止旧服务或设置正确的 `INFINITE_CANVAS_URL` |
| MCP 显示握手失败 | 确认 `/health` 正常、本地服务未被代理拦截，再点「启动并接入」 |
| `opencode mcp list` 没有 connected | 检查配置是否在 `mcp.servers`；确认 `disabled: false`、`protocol: "legacy"` |
| 工具提示目标网页断开 | 打开本地画布页面并保持前台；扩展会显示 `clients` 和 `hasCanvas` |
| 关闭接入后画布仍运行 | 这是预期行为；「断开接入」不停止服务 |
| 旧 `canvas-agent.json` 仍在 | 1.0 不再使用它；为避免误删用户数据，扩展保留旧文件 |

## 边界

- 本地 1.0 服务没有登录保护，只能监听回环地址，不能开放给他人。
- 扩展不会按端口停止进程；外部启动的服务只能由用户自己停止。
- 关闭浏览器页面会使 MCP 返回 `CANVAS_DISCONNECTED`，重新打开画布即可。
- 生成结果以 Infinite Canvas 的 `generation_get_status` 为准；提交成功不代表生成成功。

## 许可

[MIT](LICENSE) © 2026 Yiyu Luo (Mivimcrs)
