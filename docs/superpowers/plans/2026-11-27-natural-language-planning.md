# Natural Language Planning Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户以自然语言获得真实 LLM 起草的可编辑计划，也能导入已有计划，确认后发布基线。

**Architecture:** 保留现有计划快照与 Markdown/CSV API，增加可编辑 DTO、统一校验、LLM 生成和结构化预览/发布。生成和导入共用一个草稿编辑器，服务器重算所有派生值。

**Tech Stack:** React、TypeScript、NestJS、SQLite、现有 LlmGateway，不新增生产依赖。

**Spec:** `docs/superpowers/specs/2026-11-27-natural-language-planning-design.md`，用户已确认实施。

## Global Constraints

- UI 沿用现有深色、红色边框、直角控件与工作台布局。
- LLM 分析自然语言、生成草稿；仅用户确认发布才增加版本。
- 费率为空不等于 0；没有仓库扫描也能生成。
- 已有 Markdown/CSV 接口、历史计划与变更分析兼容。
- 不增加多轮对话、流式输出、自动保存或任意文档格式导入。

## Review Focus

- 模型输出伪造派生值、路径或费率：仅接收受校验输入，服务端重算，费率清空。
- 空字符串与显式 0：编辑 DTO 保留 null，发布要求有效数字。
- 上下文被裁剪：只关联实际发送给模型的文件或目录并显示覆盖限制。
- 生成失败或请求过期：保留已有草稿，取消或忽略过期响应。
- 删除被引用需求/任务：明确提示并清理引用，不留下不可见的无效依赖。

### Task 1: 统一计划输入与校验

**Files:** `packages/contracts/index.d.ts`、`apps/api/src/plans/build-plan.ts`、新建 `apps/api/src/plans/plan-input.ts`、`apps/api/test/plan-input.test.ts`。

**Interfaces:** `parseEditablePlan(input: unknown): EditablePlanInput` 校验结构与语义、允许草稿数值为空；`buildStructuredPlan(input: unknown): PlanDraft` 要求完整工时与费率并重算；`PlanDraft.planningContext?: PlanPlanningContext` 保存来源说明。

- [x] 先测试空费率拒绝发布而 0 有效、时长默认、忽略派生值、坏引用/重复依赖/环/路径/过量和非法数值均被拒绝。
- [x] 运行 `node --import tsx --test apps/api/test/plan-input.test.ts`，确认新功能缺失而失败。
- [x] 实现 DTO、共同校验内核，CSV 与 recomputePlan 复用它；保存有限且明确的元数据。
- [x] 运行新测试与既有计划/变更回归，确认兼容。

### Task 2: LLM 生成及 HTTP 接口

**Files:** 新建 `apps/api/src/plans/generate-plan.ts`、修改 `plans.module.ts`、新增 `apps/api/test/plan-generation.test.ts` 与 `plans-http.test.ts`、更新 `apps/api/package.json`。

**Interfaces:** `generatePlan(gateway, provider, description, scanContext?, signal?): Promise<EditablePlanInput>`；新增 generate、structured/preview、structured 路由，旧接口保留。

- [x] 测试可替换 provider 接收到自然语言与受限背景，返回无人工费率草稿、过滤未知代码关联；错误 JSON/过量/环报错。
- [x] 运行新测试，确认缺失生成服务/路由而失败。
- [x] 实现有界提示与响应解析、项目/扫描归属检查、超时、结构化预览和发布；生成不写版本。
- [x] HTTP 测试验证配置缺失、跨项目扫描、生成不发布、编辑后预览/发布重算及导入旧接口兼容。

### Task 3: 草稿编辑与请求状态

**Files:** 新建 `apps/web/src/pages/plan-draft.ts`、`PlanEditor.tsx`、`PlanSummary.tsx`、修改 `PlansPage.tsx`、`api.ts`、`App.tsx`、`styles.css`；新增 `apps/api/test/plan-editor-state.test.ts`。

**Interfaces:** 纯草稿辅助函数保留 null、生成稳定 ID、删除时清理引用；生成和导入均调用 `onChange(EditablePlanInput)`。请求使用 AbortSignal 与递增请求序号；编辑使预览失效。

- [x] 先测试空数字、依赖清理、稳定 ID、过期请求结果忽略。
- [x] 运行状态测试确认缺失行为而失败。
- [x] 实现自然语言入口、可选扫描、导入入口、结构化编辑、统一费率、说明及版本历史；提供替换确认、未发布提醒、导航/刷新保护。
- [x] 类型检查与构建；实际浏览器验证主要流程以及窄屏布局。

### Task 4: 整体验证与审阅

**Files:** 更新 `README.md`、设计状态与本计划进度；按需要修正以上实现。

- [x] 运行 `npm run check`、`npm test`、`npm run build`、`git diff --check`。
- [x] 用本地可控 provider 验证生成、修改、导入、预览、发布；真实外部 LLM 未联调时明确说明。
- [x] 按 requesting-code-review 技能进行一次新上下文代码审阅，修复重要问题并补充针对性回归。
- [x] 保留本地可审阅改动，向用户报告行为变化、验证和限制。

## Execution ledger

- 用户已批准设计并要求直接实施，采用当前会话执行，不再次请求计划审批。
- 当前为普通本地 checkout；在当前目录创建 `codex/natural-language-planning` 分支，避免未经请求迁移工作区。
- 保留未提交改动供用户查看，不主动合并、推送或发布。
- Pre-flight: Task 2 消费 Task 1 的 EditablePlanInput 与统一校验；Task 3 消费 Task 2 的生成和结构化接口。字段与路由以上述接口为准。
- Baseline: 原有 47 项测试全部通过。
- Task 1: complete — 结构化输入、空值与 0、统一校验、排程和来源说明已实现。
- Task 2: complete — 真实 LlmGateway 调用、扫描背景限制、结构化预览和发布通过服务与 HTTP 测试。
- Ruling: Nest 模块此前分别注册 provider，导致替换测试 provider 时仍可能调用另一个实例；统一在 LlmModule 注册并导出，计划与变更复用同一实例。
- Ruling: API 测试须在 apps/api 目录运行，或显式指定其 tsconfig；否则 tsx 无法启用 Nest 参数装饰器。初次回归命令已纠正。
- Task 3: complete — 草稿编辑与现有 UI 风格一致；用无头 Chrome 验证生成、编辑、空费率报错、预览失效、发布、失败/取消保留、导入、导航保护与 390px 布局，无运行时错误。
- Review: 独立审阅指出三项重要问题，均先添加失败复现再修复：候选计划移除最后一个任务、结构化需求正文 Markdown 往返损坏、发布误清除未消费输入的离页保护。
- Ruling: 新建基线仍须至少一条任务，候选计划重算允许零任务；方案计算直接使用需求对象；自然语言输入、导入输入和草稿分别跟踪未保存状态。
- Additional regression: 服务端覆盖提示与模型假设去重，避免生成结果因重复说明无法发布。
- Task 4: complete — npm run check、62 项 npm test、npm run build 通过。真实外部 LLM 未联调；自动测试和页面联调使用可替换 provider，未使用用户密钥。
