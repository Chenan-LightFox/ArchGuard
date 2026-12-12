import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Module,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common'
import type {
  AnalysisRevision,
  ChangeRequest,
  ChangeSubmission,
  CreateChangeRequestInput,
  DecideInput,
  ApprovalResult,
  ApprovalDecision,
  ConfirmAnalysisInput,
  DeferredItem,
  ProjectDeferredItem,
  ScenarioDraft,
  ScenarioRevision,
  ScenarioInputSet,
  ScheduleDeferredItemInput,
  DemoIdentity,
  SessionActor,
  UpdateChangeRequestInput,
} from '@archguard/contracts'
import type { AnalysisAdapter, AnalysisContext, ScenarioAdapter } from './adapters'
import { ANALYSIS_ADAPTER, SCENARIO_ADAPTER } from './adapters'
import { ActorResolver, toSessionActor } from './actor'
import { ActorHeader } from './actor-header'
import { createFixtureAdapters } from './fixture-adapters'
import { createProductionAdapters, normalizeScenarioInputs } from './production-adapters'
import { fail, toHttpException } from './errors'
import { SqliteStore } from '../storage/sqlite-store'
import { StorageModule } from '../storage/storage.module'
import { ChangeAnalysesController } from './change-analyses.controller'
import { LlmGateway, LlmModule, OpenAiCompatibleProvider } from '../llm/llm.module'
import {
  aiReviewOpenItems,
  reviewChangeImpact,
  toAnalysisAiReview,
  type ImpactReviewInput,
  type ImpactReviewOutcome,
} from './ai-impact-review'

export const AI_IMPACT_REVIEWER = Symbol('AI_IMPACT_REVIEWER')

/** 变更申请状态机使用的 AI 复核入口；未注入时 AI 复核不可用，确定性分析不受影响。 */
export interface AiImpactReviewer {
  configured(): boolean
  review(input: ImpactReviewInput): Promise<ImpactReviewOutcome>
}

const MAX_OPEN_ITEMS = 200

export { parseAiReview } from './change-analyses.controller'

@Controller()
export class SessionController {
  constructor(@Inject(ActorResolver) private readonly actors: ActorResolver) {}

  /** 当前选择的演示身份；未指定时为默认身份。 */
  @Get('session')
  current(@ActorHeader() authorization: string | undefined): SessionActor {
    try {
      const actor = this.actors.resolve(authorization)
      if (!actor) fail('NOT_AUTHENTICATED', 401, '未知的演示身份。')
      return toSessionActor(actor)
    } catch (error) {
      throw toHttpException(error)
    }
  }

  /** 页面右上角可切换的演示身份。 */
  @Get('identities')
  identities(): DemoIdentity[] {
    return this.actors.identities()
  }
}

function parseCreate(body: unknown): CreateChangeRequestInput {
  const input = body as Partial<CreateChangeRequestInput> | null
  if (typeof input?.title !== 'string' || typeof input.description !== 'string') {
    fail('VALIDATION_ERROR', 400, '请提供变更标题和描述。')
  }
  if (typeof input.basePlanVersion !== 'number' || typeof input.baseScanId !== 'string') {
    fail('VALIDATION_ERROR', 400, '请提供基线计划版本和基线扫描 ID。')
  }
  return {
    title: input.title,
    description: input.description,
    basePlanVersion: input.basePlanVersion,
    baseScanId: input.baseScanId,
  }
}

function parseUpdate(body: unknown): UpdateChangeRequestInput {
  const input = body as Partial<UpdateChangeRequestInput> | null
  if (input?.expectedRevision !== undefined && !Number.isInteger(input.expectedRevision)) {
    fail('VALIDATION_ERROR', 400, 'expectedRevision 必须为整数。')
  }
  return {
    title: input?.title,
    description: input?.description,
    basePlanVersion: input?.basePlanVersion,
    baseScanId: input?.baseScanId,
    expectedRevision: input?.expectedRevision as number,
  }
}

function parseDecide(body: unknown): DecideInput {
  const input = body as Partial<DecideInput> | null
  if (typeof input?.idempotencyKey !== 'string') fail('VALIDATION_ERROR', 400, '请提供 idempotencyKey。')
  if (input.decision !== 'approved' && input.decision !== 'rejected') {
    fail('VALIDATION_ERROR', 400, 'decision 必须为 approved 或 rejected。')
  }
  if (typeof input.submissionId !== 'string' || !input.submissionId.trim()) {
    fail('VALIDATION_ERROR', 400, '请提供 submissionId。')
  }
  if (typeof input.expectedSnapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedSnapshotHash)) {
    fail('VALIDATION_ERROR', 400, '请提供 64 位十六进制 expectedSnapshotHash。')
  }
  return {
    decision: input.decision,
    comment: typeof input.comment === 'string' ? input.comment : undefined,
    idempotencyKey: input.idempotencyKey,
    submissionId: input.submissionId,
    expectedSnapshotHash: input.expectedSnapshotHash,
  }
}

function parseSchedule(body: unknown): ScheduleDeferredItemInput {
  const input = body as Partial<ScheduleDeferredItemInput> | null
  if (typeof input?.scheduledAt !== 'string') fail('VALIDATION_ERROR', 400, '请提供 scheduledAt。')
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
    fail('VALIDATION_ERROR', 400, '改期原因必须是文本。')
  }
  return { scheduledAt: input.scheduledAt, reason: typeof input.reason === 'string' ? input.reason : undefined }
}

function parseCreateAnalysis(body: unknown): { aiReview: boolean } {
  if (body === undefined || body === null) return { aiReview: false }
  if (typeof body !== 'object' || Array.isArray(body)) fail('VALIDATION_ERROR', 400, '分析请求体应为对象。')
  const value = (body as { aiReview?: unknown }).aiReview
  if (value !== undefined && typeof value !== 'boolean') fail('VALIDATION_ERROR', 400, 'aiReview 必须为布尔值。')
  return { aiReview: value === true }
}

const scenarioKinds = ['accept', 'reduce', 'defer'] as const
const scenarioInputKeys = ['kind', 'includedScope', 'excludedScope', 'acceptanceCriteria', 'taskDiffs', 'tasksCsv', 'estimationInput']

function parseScenarioInputSet(body: unknown): ScenarioInputSet {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    fail('VALIDATION_ERROR', 400, '请提供 accept、reduce、defer 三个方案的输入。')
  }
  const input = body as Record<string, unknown>
  const forbidden = Object.keys(input).filter((key) => !scenarioKinds.includes(key as (typeof scenarioKinds)[number]))
  if (forbidden.length) fail('VALIDATION_ERROR', 400, `不接受直接提交这些字段：${forbidden.join('、')}。metrics 和 candidatePlan 由服务端计算。`)
  const result = {} as Record<(typeof scenarioKinds)[number], unknown>
  for (const kind of scenarioKinds) {
    const scheme = input[kind]
    if (typeof scheme !== 'object' || scheme === null || Array.isArray(scheme)) {
      fail('VALIDATION_ERROR', 400, `${kind} 方案输入无效。`)
    }
    const keys = Object.keys(scheme)
    const extra = keys.filter((key) => !scenarioInputKeys.includes(key))
    if (extra.length) fail('VALIDATION_ERROR', 400, `${kind} 方案不接受字段：${extra.join('、')}。`)
    const typed = scheme as Record<string, unknown>
    if (typed.kind !== kind) fail('VALIDATION_ERROR', 400, `${kind} 方案的 kind 字段必须为 ${kind}。`)
    result[kind] = typed
  }
  return result as unknown as ScenarioInputSet
}

@Controller('projects/:projectId/change-requests')
export class ChangesController {
  constructor(
    @Inject(SqliteStore) private readonly store: SqliteStore,
    @Inject(ActorResolver) private readonly actors: ActorResolver,
    @Inject(ANALYSIS_ADAPTER) private readonly analysisAdapter: AnalysisAdapter,
    @Inject(SCENARIO_ADAPTER) private readonly scenarioAdapter: ScenarioAdapter,
    @Optional() @Inject(AI_IMPACT_REVIEWER) private readonly aiReviewer?: AiImpactReviewer,
  ) {}

  private run<T>(callback: () => T): T {
    try {
      return callback()
    } catch (error) {
      throw toHttpException(error)
    }
  }

  private computeScenarios(projectId: string, changeId: string, authorization: string | undefined, body: unknown):
    { context: AnalysisContext; draft: ScenarioDraft } {
    const changeRequest = this.store.getChangeRequest(projectId, changeId)
    if (!changeRequest) fail('NOT_FOUND', 404, '找不到该变更申请。')
    const context = this.analysisContext(projectId, changeRequest, authorization)
    const analysis = this.store.listAnalysisRevisions(projectId, changeId)[0]
    if (!analysis) fail('STATE_CONFLICT', 409, '请先创建分析版本。')
    const input = normalizeScenarioInputs(context.baselinePlan, parseScenarioInputSet(body))
    const draft = this.scenarioAdapter.compute({ ...context, analysis, existingScenarios: this.store.listScenarioRevisions(projectId, changeId) }, input)
    return { context, draft }
  }

  private analysisContext(projectId: string, changeRequest: ChangeRequest, actorHeader: string | undefined): AnalysisContext {
    const member = this.store.authorizeMember(this.actors.resolve(actorHeader), projectId)
    return {
      projectId,
      changeRequest,
      baselinePlan: this.store.getPlan(projectId, changeRequest.basePlanVersion) ?? undefined,
      baselineScan: this.store.getScan(projectId, changeRequest.baseScanId),
      actor: member,
    }
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): ChangeRequest {
    return this.run(() => this.store.createChangeRequest(projectId, this.actors.resolve(authorization), parseCreate(body)))
  }

  @Get()
  list(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @ActorHeader() authorization: string | undefined,
  ): ChangeRequest[] {
    return this.run(() => {
      this.store.authorizeMember(this.actors.resolve(authorization), projectId)
      return this.store.listChangeRequests(projectId)
    })
  }

  @Get(':changeId')
  detail(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
  ): ChangeRequest {
    return this.run(() => {
      this.store.authorizeMember(this.actors.resolve(authorization), projectId)
      const row = this.store.getChangeRequest(projectId, changeId)
      if (!row) fail('NOT_FOUND', 404, '找不到该变更申请。')
      return row
    })
  }

  @Patch(':changeId')
  update(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): ChangeRequest {
    return this.run(() => this.store.updateChangeRequest(projectId, changeId, this.actors.resolve(authorization), parseUpdate(body)))
  }

  @Post(':changeId/analyses')
  @HttpCode(HttpStatus.CREATED)
  async addAnalysis(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): Promise<AnalysisRevision> {
    try {
      const options = parseCreateAnalysis(body)
      const changeRequest = this.store.getChangeRequest(projectId, changeId)
      if (!changeRequest) fail('NOT_FOUND', 404, '找不到该变更申请。')
      const context = this.analysisContext(projectId, changeRequest, authorization)
      if (changeRequest.status !== 'draft') fail('STATE_CONFLICT', 409, '只有草稿状态的申请可以创建分析版本。')
      let draft = this.analysisAdapter.analyze(context, body)
      if (options.aiReview) {
        if (!this.aiReviewer?.configured()) {
          fail('NOT_READY', 503, '请先在「LLM 设置」配置 API Key 后再使用 AI 复核。')
        }
        if (!context.baselinePlan || !context.baselineScan?.result) {
          fail('NOT_FOUND', 404, '找不到变更申请的基线计划或扫描结果，无法进行 AI 复核。')
        }
        const outcome = await this.aiReviewer.review({
          description: changeRequest.description,
          scanId: changeRequest.baseScanId,
          planVersion: changeRequest.basePlanVersion,
          scan: context.baselineScan.result,
          plan: { ...context.baselinePlan, version: changeRequest.basePlanVersion, createdAt: changeRequest.createdAt },
        })
        const review = toAnalysisAiReview(outcome, context.actor.id)
        const room = Math.max(0, MAX_OPEN_ITEMS - draft.openItems.length)
        draft = {
          ...draft,
          aiReview: review,
          openItems: [...new Set([...draft.openItems, ...aiReviewOpenItems(review).slice(0, room)])],
        }
      }
      // AI 复核期间申请可能被修改：按开始分析时的修订号保存，变化则拒绝，避免旧分析绑定新修订。
      return this.store.saveAnalysisRevision(projectId, changeId, context.actor, draft, changeRequest.draftRevision)
    } catch (error) {
      throw toHttpException(error)
    }
  }

  @Get(':changeId/analyses')
  listAnalyses(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
  ): AnalysisRevision[] {
    return this.run(() => {
      this.store.authorizeMember(this.actors.resolve(authorization), projectId)
      return this.store.listAnalysisRevisions(projectId, changeId)
    })
  }

  @Post(':changeId/analyses/:analysisId/confirm')
  @HttpCode(HttpStatus.OK)
  confirmAnalysis(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @Param('analysisId', ParseUUIDPipe) analysisId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): AnalysisRevision {
    return this.run(() => {
      const input = body as Partial<ConfirmAnalysisInput> | null
      if (!Number.isInteger(input?.expectedRevision) || !Array.isArray(input?.acknowledgedOpenItems) ||
          input.acknowledgedOpenItems.length > 200 ||
          input.acknowledgedOpenItems.some((item) => typeof item !== 'string' || !item.trim() || item.length > 4000) ||
          new Set(input.acknowledgedOpenItems).size !== input.acknowledgedOpenItems.length) {
        fail('VALIDATION_ERROR', 400, '请提供预期修订号和已确认事项。')
      }
      return this.store.confirmAnalysisRevision(projectId, changeId, analysisId, this.actors.resolve(authorization), {
        expectedRevision: input.expectedRevision as number,
        acknowledgedOpenItems: input.acknowledgedOpenItems as string[],
      })
    })
  }

  @Post(':changeId/scenarios')
  @HttpCode(HttpStatus.CREATED)
  addScenarios(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): ScenarioRevision {
    return this.run(() => {
      const { context, draft } = this.computeScenarios(projectId, changeId, authorization, body)
      return this.store.saveScenarioRevision(projectId, changeId, context.actor, draft)
    })
  }

  /** 只计算不保存：页面可先比较三个方案的工时、成本和工期，再决定是否保存为方案版本。 */
  @Post(':changeId/scenarios/preview')
  @HttpCode(HttpStatus.OK)
  previewScenarios(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): ScenarioDraft {
    return this.run(() => this.computeScenarios(projectId, changeId, authorization, body).draft)
  }

  @Get(':changeId/scenarios')
  listScenarios(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
  ): ScenarioRevision[] {
    return this.run(() => {
      this.store.authorizeMember(this.actors.resolve(authorization), projectId)
      return this.store.listScenarioRevisions(projectId, changeId)
    })
  }

  @Post(':changeId/submit')
  @HttpCode(HttpStatus.OK)
  submit(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): ChangeSubmission {
    return this.run(() => {
      const input = body as { selectedKind?: unknown } | null
      if (!input || (input.selectedKind !== 'accept' && input.selectedKind !== 'reduce' && input.selectedKind !== 'defer')) {
        fail('VALIDATION_ERROR', 400, '请选择 accept、reduce 或 defer 方案。')
      }
      return this.store.submitChangeRequest(projectId, changeId, this.actors.resolve(authorization), input.selectedKind)
    })
  }

  @Get(':changeId/submissions')
  listSubmissions(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
  ): ChangeSubmission[] {
    return this.run(() => {
      this.store.authorizeMember(this.actors.resolve(authorization), projectId)
      return this.store.listSubmissions(projectId, changeId)
    })
  }

  @Post(':changeId/decisions')
  @HttpCode(HttpStatus.OK)
  decide(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): ApprovalResult {
    return this.run(() => this.store.decideChangeRequest(projectId, changeId, this.actors.resolve(authorization), parseDecide(body)))
  }

  @Get(':changeId/decisions')
  listDecisions(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
  ): ApprovalDecision[] {
    return this.run(() => {
      this.store.authorizeMember(this.actors.resolve(authorization), projectId)
      return this.store.listDecisions(projectId, changeId)
    })
  }

  @Get(':changeId/deferred-items')
  listDeferredItems(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @ActorHeader() authorization: string | undefined,
  ): DeferredItem[] {
    return this.run(() => {
      this.store.authorizeMember(this.actors.resolve(authorization), projectId)
      return this.store.listDeferredItems(projectId, changeId)
    })
  }

  @Patch(':changeId/deferred-items/:deferredItemId')
  scheduleDeferredItem(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('changeId', ParseUUIDPipe) changeId: string,
    @Param('deferredItemId', ParseUUIDPipe) deferredItemId: string,
    @ActorHeader() authorization: string | undefined,
    @Body() body: unknown,
  ): DeferredItem {
    return this.run(() => this.store.scheduleDeferredItem(
      projectId, changeId, deferredItemId, this.actors.resolve(authorization), parseSchedule(body),
    ))
  }
}

/** 项目级延期事项列表：集中查看待排期和已排期事项。 */
@Controller('projects/:projectId/deferred-items')
export class ProjectDeferredItemsController {
  constructor(
    @Inject(SqliteStore) private readonly store: SqliteStore,
    @Inject(ActorResolver) private readonly actors: ActorResolver,
  ) {}

  @Get()
  list(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @ActorHeader() authorization: string | undefined,
    @Query('status') status: string | undefined,
  ): ProjectDeferredItem[] {
    try {
      if (status !== undefined && status !== 'pending' && status !== 'scheduled') {
        fail('VALIDATION_ERROR', 400, 'status 只能是 pending 或 scheduled。')
      }
      return this.store.listProjectDeferredItems(projectId, this.actors.resolve(authorization), status)
    } catch (error) {
      throw toHttpException(error)
    }
  }
}

@Module({
  imports: [StorageModule, LlmModule],
  controllers: [ChangesController, ChangeAnalysesController, SessionController, ProjectDeferredItemsController],
  providers: [
    { provide: ActorResolver, useFactory: () => new ActorResolver() },
    {
      provide: AI_IMPACT_REVIEWER,
      inject: [LlmGateway, OpenAiCompatibleProvider],
      useFactory: (llm: LlmGateway, provider: OpenAiCompatibleProvider): AiImpactReviewer => ({
        configured: () => llm.status().configured,
        review: (input) => reviewChangeImpact(llm, provider, input),
      }),
    },
    {
      provide: ANALYSIS_ADAPTER,
      useFactory: () => process.env.ARCHGUARD_ENABLE_DEMO_FIXTURES === '1'
        ? createFixtureAdapters().analysis
        : createProductionAdapters().analysis,
    },
    {
      provide: SCENARIO_ADAPTER,
      useFactory: () => process.env.ARCHGUARD_ENABLE_DEMO_FIXTURES === '1'
        ? createFixtureAdapters().scenario
        : createProductionAdapters().scenario,
    },
  ],
  exports: [ActorResolver],
})
export class ChangesModule {}
