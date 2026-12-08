# Knowledge Hub Android（M2）

Kotlin + Compose 多模块工程。设计与交互原型见 `docs/design/07-安卓APP总体设计.md` 与 `docs/design/prototype/android/index.html`（`docs` 目录不在本仓库）。

## 截图

| 首页 | 随手贴 | 全文搜索 |
| --- | --- | --- |
| <img src="screenshots/home.jpeg" alt="首页" width="100%"> | <img src="screenshots/pinboard.jpeg" alt="随手贴" width="100%"> | <img src="screenshots/search.jpeg" alt="全文搜索" width="100%"> |

截图来自本地演示环境，内容为示例数据。

## 构建

需要 JDK 17+（本机可直接用 Android Studio 自带 JBR 21）与 Android SDK 36：

```bash
export JAVA_HOME="/c/Program Files/Android/Android Studio/jbr"
export PATH="$JAVA_HOME/bin:$PATH"
./gradlew assembleDebug testDebugUnitTest
```

APK 输出：`app/build/outputs/apk/debug/app-debug.apk`。

`local.properties` 由本机生成（`sdk.dir=...`），不入库。Debug 允许明文流量便于连局域网 KH；Release 强制 HTTPS。

## 模块

| 模块 | 状态 |
| --- | --- |
| `:app` | 装配、Hilt 根、MainActivity |
| `:core:designsystem` | 品牌色与 Material3 主题（`#2563EB`） |
| `:feature:login` | 登录壳：服务器地址必填（无默认）+ 本地校验 |

其余 core/feature 模块随 C1–C6 切片逐个加入，避免空壳。
