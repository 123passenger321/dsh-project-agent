# @local/dsh-capability-guard（能力优先闸门）

解决：DSH 对已装插件和 skill 往往开头用一下、后面就不用了，退回裸手写。

## 机制
1. **常驻系统提示段**（order 41）：开工先做能力匹配；每个子任务/连续 2 次失败/切换方向时复检；明显适用的能力没用要写原因。
2. **技能 `capability-map`**：完整能力地图（场景 → 该调哪个 skill / 插件工具），可在斜杠菜单「技能」区加载。
3. **工具 `capability_list`**：一次性取回完整地图，不靠记忆。
4. **指令 `/cap`**：让当前会话立即做一次能力匹配并继续执行。

## 配置
```yaml
enabled: true          # 总开关
includeInPrompt: true  # 是否注入系统提示
promptOrder: 41        # 系统提示段顺序
```

## 维护
- 改 `index.js` 后：`node --check index.js`，再热重载（plugin_manager 关开）或重启 DSH。
- 卸载：`plugin_manager remove_bundle @local/dsh-capability-guard`。
