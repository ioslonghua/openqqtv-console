# OpenQQTV · 云视听极光远程唤起平台

一套完整的「电视端 App + 云端控制台」方案，把原本只能本地拉起 `com.ktcp.video` 的壳应用，升级为可远程管理的设备群控平台。

## 组成

| 目录 | 内容 | 运行环境 |
|------|------|----------|
| `android/` | TV 端改造源码（心跳 / 云端指令 / 执行回执） | Android TV / 盒子，API 18+ |
| `server/server.js` | 控制台后端，零依赖 Node HTTP 服务 | Node 18+ |
| `web/index.html` | 管理台前端，单文件暗色 UI | 任意现代浏览器 |

## 快速开始

```bash
# 1. 启动控制台
node server/server.js
# 输出 adminToken / deviceKey，浏览器打开 http://127.0.0.1:8686/

# 2. 修改 android/MainActivity.java 顶部三个常量
SERVER     = "http://<管理台IP>:8686"
DEVICE_KEY = "<deviceKey>"
DEVICE_ID  = "tv-livingroom"   # 每台盒子唯一

# 3. 把 android/ 下的文件覆盖回原 Gradle 工程
#    MainActivity.java  ->  app/src/main/java/zgcwkj/openqqtv/
#    AndroidManifest.xml / activity_main.xml / build.gradle  -> 对应位置
#    原工程已补 android:id="@+id/root"
./gradlew assembleDebug
```

## 设备端能力

- **注册**：开机进入 `MainActivity` 后自动 `POST /api/devices/register`
- **心跳**：默认 30 秒一次，服务端可动态下发间隔
- **指令**：`OPEN`（launch intent）`OPEN_ACTIVITY`（强启 Activity）`STOP` `PING`
- **回执**：执行结果回传，控制台显示每条指令延迟与结果
- **自毁**：与原版一致，拉起成功即 `finish()+System.exit(0)`

## 控制台能力

- 设备列表 / 在线状态 / 最近心跳 / 已装应用
- 单设备或广播下发指令
- 24h 统计：请求数、成功率、平均延迟
- 运行配置热更新：目标包名、强启 Activity、心跳间隔、权限开关
- 审计事件流
- 令牌登录，5 秒自动刷新

## 接口一览

| 方法 | 路径 | 鉴权 |
|------|------|------|
| GET | `/api/health` | 无 |
| GET/PUT | `/api/config` | admin |
| POST | `/api/devices/register` | deviceKey |
| POST | `/api/devices/heartbeat` | deviceKey |
| GET | `/api/devices/:id/poll` | deviceKey |
| POST | `/api/commands/:id/ack` | deviceKey |
| GET | `/api/devices` | admin |
| PATCH | `/api/devices/:id` | admin |
| DELETE | `/api/devices/:id` | admin |
| POST | `/api/devices/:id/command` | admin |
| POST | `/api/commands/broadcast` | admin |
| GET | `/api/commands` | admin |
| GET | `/api/stats` | admin |
| GET | `/api/events` | admin |

## 数据持久化

`server/data/db.json`，原子写入（tmp + rename），SIGINT/SIGTERM 时强制落盘。

## 与 BiliTV Relay 的关系

`/user/workspace/src_bilitv/bilitv-main` 是独立的开源 B 站 TV 接口中转（better-sqlite3 存储设备/账号池/黑名单），与本控制台无代码耦合，但同属一个 TV 生态：

- BiliTV Relay 默认端口 8601-8606，管理面板 `/panel`，授权页 `/auth`，状态页 `/status`
- 本控制台默认端口 8686，专注设备群控
- 两者可同机部署：BiliTV 负责内容解析与会员注入，OpenQQTV 负责把盒子拉到目标 App

## 测试结论（本机实测）

- BiliTV Relay：`npm test` 55/55 通过（升级 better-sqlite3 至 12.11.1 后修复了 Node 24 下原生模块退出断言崩溃）
- OpenQQTV 控制台：注册 / 心跳 / 下发 / 轮询 / 回执 / 统计 / 401 保护 全链路实测通过
