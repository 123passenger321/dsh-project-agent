window.__ModuleLoader__.load({
  id: '@local/dsh-command-labels-zh',
  factory(require) {
    // 中文菜单标题：表达作用，命令名/技能名保持英文，输入方式不变。
    const LABELS = {
      // 命令
      clarify: '追问澄清',
      'find-plugin': '找插件',
      multi: '批量执行',
      'resume-guard': '断点续跑',
      selfcheck: '缺陷自查',
      atp: '协作规程',
      'agent-teams': '多智能体团队',
      'agent-teams-kimi': '团队·Kimi',
      'agent-teams-dsh-workflows': '团队·工作流',
      // 技能
      'diagnose-windows-sandbox-acl': '沙箱诊断',
      office: 'Office 文档',
      'office-docx': 'Word 文档',
      'office-pptx': '演示文稿',
      'office-xlsx': '表格工作簿',
      ouroboros: '规格工作流',
    }

    function withLabels(rows) {
      try {
        if (!Array.isArray(rows)) return rows
        return rows.map((row) => {
          const zh = row && LABELS[row.name]
          return zh ? { ...row, label: zh } : row
        })
      } catch (_) {
        return rows
      }
    }

    function wrapCommandUi(commandUi) {
      if (!commandUi || typeof commandUi.candidates !== 'function') return () => {}
      const original = commandUi.candidates
      const wrapped = async function (session, req) {
        return withLabels(await original.call(this, session, req))
      }
      commandUi.candidates = wrapped
      return () => {
        if (commandUi.candidates === wrapped) commandUi.candidates = original
      }
    }

    function patchSkillSource(src) {
      try {
        if (!src || src.trigger !== '/' || src.name !== 'skill') return false
        if (src.__zhLabelsWrapped === true || typeof src.candidates !== 'function') return false
        const original = src.candidates
        src.candidates = async function (session, req) {
          return withLabels(await original.call(this, session, req))
        }
        src.__zhLabelsWrapped = true
        return true
      } catch (_) {
        return false
      }
    }

    function wrapSkillSources(inputTriggers) {
      if (!inputTriggers) return false
      let patched = false
      try {
        if (typeof inputTriggers.registerSource === 'function' && inputTriggers.__zhRegisterWrapped !== true) {
          const originalRegister = inputTriggers.registerSource
          inputTriggers.registerSource = function (src) {
            patchSkillSource(src)
            return originalRegister.call(this, src)
          }
          inputTriggers.__zhRegisterWrapped = true
          patched = true
        }
      } catch (_) { /* 保持原行为 */ }
      try {
        const live = inputTriggers.live
        const sources = live && Array.isArray(live.sources) ? live.sources : undefined
        if (sources) {
          for (const src of sources) {
            if (patchSkillSource(src)) patched = true
          }
        }
      } catch (_) { /* 保持原行为 */ }
      return patched
    }

    return {
      name: 'dsh-command-labels-zh',
      inject: ['slots'],
      apply(ctx) {
        try {
          ctx.inject(['commandUi'], (scope) => {
            try {
              scope.effect(() => wrapCommandUi(scope.commandUi), 'command-labels-zh: commandUi')
            } catch (_) { /* 保持原行为 */ }
          })
        } catch (_) { /* 保持原行为 */ }
        try {
          ctx.inject(['inputTriggers'], (scope) => {
            try {
              scope.effect(() => {
                wrapSkillSources(scope.inputTriggers)
                let tries = 0
                const timer = setInterval(() => {
                  tries += 1
                  if (wrapSkillSources(scope.inputTriggers) || tries >= 20) clearInterval(timer)
                }, 250)
                return () => clearInterval(timer)
              }, 'command-labels-zh: skill sources')
            } catch (_) { /* 保持原行为 */ }
          })
        } catch (_) { /* 保持原行为 */ }
      },
    }
  },
})
