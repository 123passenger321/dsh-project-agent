# @local/dsh-review-auto

评审页自动切换插件：当代码评审页保留了一个尚未开始的空白会话（本地引用来源 `forgeReview`）时，自动把该会话的 preset 切到 `project`（项目总管，已合并代码评审能力）；首条消息开始后会话锁定，不再改动。普通新会话不受影响。

依赖 `preset/` 中的「项目总管」预设（preset id `project`）与 DSH 客户端 `sessions` / `remote.agentPresets` 接口。

安装：`plugin_manager({ action: 'install_bundle', target: '<仓库目录>/plugins/review-auto' })`。修改 `client.js` 后可用 `plugin_manager set_plugin` 开关该插件热重载，或在插件页重载。
