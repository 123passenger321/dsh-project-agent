/**
 * dsh-draft-keep —— 让输入框的草稿图片/文件跟着会话"保活"。
 *
 * 问题（DSH 0.2.2 及更早）：
 *   在会话 A 的输入框贴了图 / 加了文件，点左侧切到会话 B 再切回 A：
 *   文字草稿还在，但图片和附件条全没了。
 *   原因：草稿附件只活在内存里。切换会话时 A 的 Client 作用域被销毁，
 *   `SessionInputShell.dispose()` 把全部草稿附件 id 交还给 `InputHub`，
 *   后者逐个 `releaseDraftAttachment`（回收 objectURL + 从 Map 删除），
 *   之后没有任何通道能重建它们。
 *
 * 做法（与上游 v0.2.3-alpha.1「修复切换会话时草稿附件丢失」同一思路）：
 *   只要草稿里还有附件，就用 `ctx.sessions.retain(sessionId, { source: 'draft' })`
 *   持有该会话的 Client 作用域。作用域不销毁 → 同一个 `SessionInputShell`
 *   （含 attachmentIds 与图片预览）原样保留；切回来时输入框复用同一 shell，
 *   附件与缩略图直接重现，上传也不会被打断。
 *
 * 释放时机：
 *   - 草稿附件被清空（发送成功、手动删除）；
 *   - 切回会话时附件已经为空（清理上一次遗留的持有）；
 *   - 会话被删除；
 *   - 持有的会话数超过上限（LRU 淘汰，防止内存无限增长）。
 *   **切走时不释放** —— 这正是保活的关键。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-draft-keep',
  factory(require) {
    const React = require('react')

    /** 官方输入区上方的 list 型插槽：hero 与 composer 两种变体都渲染，随会话挂载/卸载。 */
    const SLOT = 'conversation.input.dock'
    const ENTRY_ID = 'dsh-draft-keep'
    const ORDER = 900
    /** 最多同时保活几个「带着草稿附件离开」的会话。 */
    const MAX_HELD = 4

    /** sessionId -> SessionReference（模块级：dock 卸载后引用仍需存活）。 */
    const held = new Map()

    /** 释放一个会话的草稿保活引用（幂等）。 */
    function releaseHeld(sessionId) {
      const ref = held.get(sessionId)
      if (ref === undefined) return false
      held.delete(sessionId)
      try { ref.release() } catch (_) { /* 作用域可能已随应用销毁 */ }
      return true
    }

    /** 持有（或续期）一个会话的草稿保活引用；同一会话只持有一份。 */
    function holdFor(sessions, sessionId) {
      if (sessions === undefined || sessions === null || typeof sessions.retain !== 'function') return false
      const existing = held.get(sessionId)
      if (existing !== undefined) {
        // 命中即续期：移到队尾，避免被 LRU 先淘汰。
        held.delete(sessionId)
        held.set(sessionId, existing)
        return true
      }
      let ref
      try {
        ref = sessions.retain(sessionId, { source: 'draft' })
      } catch (_) {
        // 例如会话还没进目录（未知 id）：退化为官方原行为，不影响输入。
        return false
      }
      if (ref === undefined || ref === null) return false
      held.set(sessionId, ref)
      try {
        if (ref.ready !== undefined && typeof ref.ready.catch === 'function') {
          ref.ready.catch(() => { /* 打开失败由会话自身报错，这里只吞掉未处理的拒绝 */ })
        }
      } catch (_) { /* 忽略 */ }
      evictOverflow()
      return true
    }

    /** 超过上限时按最久未续期的顺序释放。 */
    function evictOverflow() {
      while (held.size > MAX_HELD) {
        const oldest = held.keys().next().value
        if (oldest === undefined) return
        releaseHeld(oldest)
      }
    }

    /**
     * 不可见哨兵：跟随输入区挂载，按 input 快照里的 attachmentIds 决定持有/释放。
     * 卸载（切走会话）时故意不释放。
     */
    function DraftKeepSentinel(props) {
      const useSession = props.useSession
      const useInput = props.useInput
      const bridge = props.draftKeep
      if (typeof useSession !== 'function' || typeof useInput !== 'function'
        || bridge === undefined || bridge === null) {
        return null
      }
      const session = useSession(snapshot => snapshot)
      const input = useInput(snapshot => snapshot)
      const sessionId = session === null || session === undefined ? undefined : session.sessionId
      const removed = session !== null && session !== undefined && session.removed === true
      const ids = input === null || input === undefined ? undefined : input.attachmentIds
      const hasAttachments = Array.isArray(ids) && ids.length > 0

      React.useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) return
        if (removed) {
          bridge.release(sessionId)
          return
        }
        if (hasAttachments) bridge.hold(sessionId)
        else bridge.release(sessionId)
      }, [bridge, sessionId, hasAttachments, removed])

      return null
    }

    /**
     * 客户端插件入口：等 sessions / slots 就绪后注册输入区哨兵。
     * @param ctx - 浏览器半的 Cordis 上下文。
     */
    function apply(ctx) {
      const mount = (scope) => {
        const sessions = scope.sessions !== undefined ? scope.sessions : scope.get('sessions')
        const slots = scope.slots !== undefined ? scope.slots : scope.get('slots')
        if (sessions === undefined || slots === undefined) return
        if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
        const bridge = {
          hold: sessionId => holdFor(sessions, sessionId),
          release: sessionId => releaseHeld(sessionId),
        }
        slots.inject(SLOT, () => slots.register({
          name: SLOT,
          id: ENTRY_ID,
          order: ORDER,
          inject: () => ({ draftKeep: bridge }),
        }, DraftKeepSentinel))
      }
      try {
        if (typeof ctx.inject === 'function') ctx.inject(['sessions', 'slots'], mount)
        else mount(ctx)
      } catch (_) { /* 组合缺件时保持官方原行为 */ }
    }

    const plugin = { name: 'dsh-draft-keep', inject: ['slots'], apply }

    // 测试用内部句柄（浏览器端无副作用）。
    plugin.__test = { held, holdFor, releaseHeld, evictOverflow, DraftKeepSentinel, MAX_HELD }

    return plugin
  },
})
