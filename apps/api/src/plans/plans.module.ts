import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, GatewayTimeoutException, Get, HttpCode, Inject, Module, NotFoundException, Param, ParseIntPipe, ParseUUIDPipe, Post, Res } from '@nestjs/common'
import type { ServerResponse } from 'node:http'
import type { EditablePlanInput, PlanDraft, PlanScenarioComparison, PlanScenarioInput, PlanVersion, PlanVersionSummary } from '@archguard/contracts'
import { SqliteStore } from '../storage/sqlite-store'
import { StorageModule } from '../storage/storage.module'
import { buildPlan, buildStructuredPlan } from './build-plan'
import { buildScenarios } from './build-scenarios'
import { LlmGateway, LlmModule, OpenAiCompatibleProvider } from '../llm/llm.module'
import { generatePlan } from './generate-plan'

@Controller('projects/:projectId/plan-versions')
class PlansController {
  constructor(
    @Inject(SqliteStore) private readonly store: SqliteStore,
    @Inject(LlmGateway) private readonly llm: LlmGateway,
    @Inject(OpenAiCompatibleProvider) private readonly provider: OpenAiCompatibleProvider,
  ) {}

  private requireProject(id: string) {
    if (!this.store.hasProject(id)) throw new NotFoundException('找不到该项目。')
  }

  private parse(body: unknown): PlanDraft {
    const input = body as { requirementsMarkdown?: unknown; tasksCsv?: unknown } | null
    if (typeof input?.requirementsMarkdown !== 'string' || typeof input.tasksCsv !== 'string' ||
        input.requirementsMarkdown.length > 100_000 || input.tasksCsv.length > 250_000) {
      throw new BadRequestException('请提供需求 Markdown 和任务 CSV，长度上限分别为 100,000 和 250,000 字符。')
    }
    try {
      return buildPlan(input.requirementsMarkdown, input.tasksCsv)
    } catch (error) {
      throw new BadRequestException((error as Error).message)
    }
  }

  private structured(body: unknown): PlanDraft {
    try {
      if (JSON.stringify(body)?.length > 500_000) throw new Error('计划内容不能超过 500,000 字符。')
      return buildStructuredPlan(body)
    } catch (error) {
      throw new BadRequestException((error as Error).message)
    }
  }

  @Post('generate')
  @HttpCode(200)
  async generate(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ): Promise<EditablePlanInput> {
    this.requireProject(projectId)
    const input = body as { description?: unknown; scanId?: unknown } | null
    if (typeof input?.description !== 'string' || !input.description.trim() || input.description.length > 20_000 ||
        (input.scanId !== undefined && (typeof input.scanId !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.scanId)))) {
      throw new BadRequestException('请提供 1 到 20,000 字符的需求描述和有效的可选扫描编号。')
    }
    const scan = typeof input.scanId === 'string' ? this.store.getScan(projectId, input.scanId) : undefined
    if (input.scanId && !scan) throw new NotFoundException('找不到本项目的该次扫描。')
    if (scan && (scan.status !== 'succeeded' || !scan.result)) throw new ConflictException('请选择已成功完成的扫描作为背景。')
    if (!this.llm.status().configured) throw new ConflictException('请先在「LLM 设置」配置 API Key。')
    const abort = new AbortController()
    const onClose = () => { if (!response.writableEnded) abort.abort() }
    response.on('close', onClose)
    try {
      return await generatePlan(this.llm, this.provider, input.description,
        scan?.result ? { scanId: scan.id, result: scan.result } : undefined, abort.signal)
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new GatewayTimeoutException('计划生成超时或已取消，请重试。')
      }
      throw new BadGatewayException(error instanceof Error ? error.message : 'LLM 计划生成失败，请重试。')
    } finally {
      response.off('close', onClose)
    }
  }

  @Post('structured/preview')
  @HttpCode(200)
  previewStructured(@Param('projectId', ParseUUIDPipe) projectId: string, @Body() body: unknown): PlanDraft {
    this.requireProject(projectId)
    return this.structured(body)
  }

  @Post('structured')
  createStructured(@Param('projectId', ParseUUIDPipe) projectId: string, @Body() body: unknown): PlanVersion {
    this.requireProject(projectId)
    return this.store.createPlan(projectId, this.structured(body))
  }

  @Post('preview')
  @HttpCode(200)
  preview(@Param('projectId', ParseUUIDPipe) projectId: string, @Body() body: unknown): PlanDraft {
    this.requireProject(projectId)
    return this.parse(body)
  }

  @Post()
  create(@Param('projectId', ParseUUIDPipe) projectId: string, @Body() body: unknown): PlanVersion {
    this.requireProject(projectId)
    return this.store.createPlan(projectId, this.parse(body))
  }

  @Get()
  list(@Param('projectId', ParseUUIDPipe) projectId: string): PlanVersionSummary[] {
    this.requireProject(projectId)
    return this.store.listPlans(projectId)
  }

  @Get(':version')
  detail(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('version', ParseIntPipe) version: number,
  ): PlanVersion {
    const plan = this.store.getPlan(projectId, version)
    if (!plan) throw new NotFoundException('找不到该计划版本。')
    return plan
  }

  @Post(':version/scenarios/preview')
  @HttpCode(200)
  previewScenarios(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('version', ParseIntPipe) version: number,
    @Body() body: unknown,
  ): PlanScenarioComparison {
    this.requireProject(projectId)
    const base = this.store.getPlan(projectId, version)
    if (!base) throw new NotFoundException('找不到该计划版本。')
    const input = body as Partial<PlanScenarioInput> | null
    if (typeof input?.acceptTasksCsv !== 'string' || typeof input?.reduceTasksCsv !== 'string' ||
        typeof input?.deferTasksCsv !== 'string' || input.acceptTasksCsv.length > 250_000 ||
        input.reduceTasksCsv.length > 250_000 || input.deferTasksCsv.length > 250_000) {
      throw new BadRequestException('请提供接受、缩小范围和延期三个方案的任务 CSV。')
    }
    try {
      return buildScenarios(base, version, input as PlanScenarioInput)
    } catch (error) {
      throw new BadRequestException((error as Error).message)
    }
  }
}

@Module({ imports: [StorageModule, LlmModule], controllers: [PlansController] })
export class PlansModule {}
