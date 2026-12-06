# 429 自动换节点（TauriTavern 扩展）

检测到 429 限流时，自动通过 Clash/mihomo 外部控制器切换节点。
策略与之前的看门狗脚本一致：

- 主力四国轮换：**港澳台 → 日本 → 新加坡 → 美国**
- 四国本轮全部 429 后，临时启用二线：**韩国 → 英国 → 德国 → 法国 → 土耳其 → 印度**
- 429 停止超过 10 分钟自动复位，回到主力四国
- 429 过的节点进黑名单，本轮不再选中
- 香港 / 台湾 / 澳门视为同一区，换区时整组排除

## 检测通道（四条，任一命中即触发）

1. 包裹 `window.fetch`，响应状态码 429 即触发
2. 包裹 `jQuery.ajax`，jqXHR 失败且状态码 429 即触发
3. 监听 `tauritavern:backend-error` 事件 + 观察 toastr 错误弹窗文本
4. **观察聊天区 DOM**（TauriTavern 的 LLM 请求由 Rust 后端发起，前端 fetch 看不到 429；
   错误会以文本形式直接渲染进聊天正文，如 `status: 429`、`Resource exhausted`）——
   这是 TT 上的主力通道

触发关键词：`429` / `Too Many Requests` / `rate limit` / `Resource exhausted`

## 安装

把 `429-auto-switch` 整个文件夹放进 TauriTavern 的第三方扩展目录：

- 全局：`data/extensions/third-party/429-auto-switch/`
- 或 local：`data/default-user/extensions/429-auto-switch/`

然后**完全重启 TauriTavern**，在设置 → 扩展里确认已启用。

## 配置

打开酒馆的「扩展」页面，找到「429 自动换节点」一栏，点开折叠面板即可配置：

- **接口**：Clash/mihomo 外部控制器地址，默认 `http://127.0.0.1:9090`
- **密钥**：external-controller 的 secret，没有就留空
- **策略组**：要切换的策略组名，默认 `🔰 节点选择`
- **立即切换**：手动触发一次换区（调试用）
- **测试连接**：请求 `/version` 验证接口是否通
- **复位状态**：清空本轮记录，从头轮换

状态行实时显示最近一次检测/切换结果。

## 已知边界：CORS

扩展在 WebView 里直接向 `127.0.0.1:9090` 发请求，mihomo 默认
`external-controller-cors` 只允许同源，可能被浏览器拦截。
如果「测试连接」失败但 CMFA 的外部控制器确实开着，多半就是这个问题，
两种解法任选其一：

1. 在 CMFA（或你的 mihomo 配置）里给外部控制器加 CORS 放行：
   ```yaml
   external-controller-cors:
     allow-origins:
       - '*'
   ```
2. 手机上有 Tauri http 插件能力时扩展会自动用 Rust 侧请求绕开 CORS
   （代码已内置兜底，无需操作）；不支持时才需要第 1 种。

## 前提

- CMFA（或任意 mihomo 客户端）已开启外部控制器并监听 `127.0.0.1:9090`
- 酒馆流量走的是面板里配置的那个策略组
