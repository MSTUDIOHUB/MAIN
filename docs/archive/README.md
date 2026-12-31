# 历史文档归档

> 修改当前 MAIN 时，从[维护说明](../../AGENT.md)或[按问题查找代码和测试](../README.md)进入。下列记录中的操作顺序、阈值和测试环境只适用于对应版本。

这些文档记录了当时的设计、修复和验证。现行行为见[架构](../ARCHITECTURE.md)、[运行时生命周期](../RUNTIME_LIFECYCLE.md)和[会话持久化](../SESSION_PERSISTENCE.md)。

## 模式迁移和设计记录

- [MAIN 排查记录（2026-12-31）](RUNTIME_REVIEW_2026-12-31_ZH.md) · 增量检查点恢复、脚本型技能完成判定、模块行数、会话多选与推理降档测试。
- [MAIN 入口与旧模式迁移](8_Nexus_Modes_Guide_ZH.md)
- [Runtime v2 重构计划与实施记录](RUNTIME_V2_REFACTOR_PLAN_ZH.md)
- [本地模型 Agent Loop 复评](LOCAL_MODEL_AGENT_LOOP_AUDIT_ZH.md)
- [工作区隐藏目录的设计取舍](WORKSPACE_STORAGE_DESIGN_2026-10-23_ZH.md)

## 修复与验证记录

- [聊天与工作区完成判定修复](CHAT_COMPLETION_REPAIR_2026-09-05.md)
- [审批、恢复与持久暂停修复记录](ORNITH_SYSTEM_REPAIR_2026-10-22_ZH.md)
- [补充修复与 Ornith 两轮验证](ORNITH_SUPPLEMENT_REPAIR_2026-10-23_ZH.md)
- [未执行动作与步骤展示补充修复](ORNITH_UNEXECUTED_REPAIR_2026-10-23_ZH.md)

Ornith 记录里的 `test-results/` 和本机日志路径指向当时的取证环境。版本库收录了报告正文，原始日志、截图和测试产物由当时的本机环境另行保存。
