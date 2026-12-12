import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common'
import type {
  ChangeAnalysis,
  ChangeAnalysisInput,
  ChangeAnalysisSummary,
} from '@archguard/contracts'
import { LlmGateway, OpenAiCompatibleProvider } from '../llm/llm.module'
import { SqliteStore } from '../storage/sqlite-store'
import { reviewChangeImpact } from './ai-impact-review'

export { parseAiReview } from './ai-impact-review'

function parseInput(body: unknown): ChangeAnalysisInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('请输入变更描述、扫描 ID 和计划版本。')
  }
  const input = body as Record<string, unknown>
  if (typeof input.description !== 'string' || input.description.trim().length < 1 ||
      input.description.length > 10_000 || typeof input.scanId !== 'string' ||
      typeof input.planVersion !== 'number' || !Number.isSafeInteger(input.planVersion) || input.planVersion < 1) {
    throw new BadRequestException('变更描述须为 1 到 10,000 个字符，并指定有效扫描 ID 和计划版本。')
  }
  return { description: input.description.trim(), scanId: input.scanId, planVersion: input.planVersion }
}

function parseConfirmedTaskIds(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('请提交有效的 confirmedTaskIds 列表。')
  }
  const rawIds = (body as Record<string, unknown>).confirmedTaskIds
  if (!Array.isArray(rawIds) || rawIds.length > 1000) {
    throw new BadRequestException('请提交有效的 confirmedTaskIds 列表。')
  }
  const values: unknown[] = rawIds
  const ids: string[] = []
  for (const value of values) {
    if (typeof value !== 'string' || value.length > 80) {
      throw new BadRequestException('确认任务编号格式无效。')
    }
    ids.push(value)
  }
  if (ids.length !== new Set(ids).size) throw new BadRequestException('确认任务列表不能包含重复编号。')
  return ids
}

@Controller('projects/:projectId/change-analyses')
export class ChangeAnalysesController {
  constructor(
    @Inject(SqliteStore) private readonly store: SqliteStore,
    @Inject(LlmGateway) private readonly llm: LlmGateway,
    @Inject(OpenAiCompatibleProvider) private readonly provider: OpenAiCompatibleProvider,
  ) {}

  private requireProject(projectId: string): void {
    if (!this.store.hasProject(projectId)) throw new NotFoundException('找不到该项目。')
  }

  @Get()
  list(@Param('projectId', ParseUUIDPipe) projectId: string): ChangeAnalysisSummary[] {
    this.requireProject(projectId)
    return this.store.listChangeAnalyses(projectId)
  }

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  enqueue(@Param('projectId', ParseUUIDPipe) projectId: string, @Body() body: unknown): ChangeAnalysis {
    this.requireProject(projectId)
    const input = parseInput(body)
    const scan = this.store.getScan(projectId, input.scanId)
    if (!scan) throw new NotFoundException('找不到该项目的扫描记录。')
    if (scan.status !== 'succeeded' || !scan.result) throw new ConflictException('请选择已完成的仓库扫描。')
    if (!this.store.getPlan(projectId, input.planVersion)) throw new NotFoundException('找不到该计划版本。')
    return this.store.enqueueChangeAnalysis(projectId, input)
  }

  @Get(':analysisId')
  detail(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('analysisId', ParseUUIDPipe) analysisId: string,
  ): ChangeAnalysis {
    this.requireProject(projectId)
    const analysis = this.store.getChangeAnalysis(projectId, analysisId)
    if (!analysis) throw new NotFoundException('找不到该变更分析。')
    return analysis
  }

  @Post(':analysisId/confirm')
  confirm(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('analysisId', ParseUUIDPipe) analysisId: string,
    @Body() body: unknown,
  ): ChangeAnalysis {
    const analysis = this.detail(projectId, analysisId)
    if (!analysis.result) throw new ConflictException('分析尚未完成，无法确认影响任务。')
    const ids = parseConfirmedTaskIds(body)
    const allowedIds = new Set([
      ...analysis.result.candidates.map(({ taskId }) => taskId),
      ...(analysis.result.upstreamTasks ?? []).map(({ taskId }) => taskId),
    ])
    if (ids.some((id) => !allowedIds.has(id))) {
      throw new BadRequestException('确认列表包含本次影响路径中不存在的任务。')
    }
    const result = { ...analysis.result, confirmedTaskIds: ids }
    const updated = this.store.updateChangeAnalysisResult(analysisId, result)
    if (!updated) throw new ConflictException('变更分析状态已改变，请刷新后重试。')
    return updated
  }

  @Post(':analysisId/ai-candidates')
  async extractAiCandidates(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Param('analysisId', ParseUUIDPipe) analysisId: string,
  ): Promise<ChangeAnalysis> {
    const analysis = this.detail(projectId, analysisId)
    if (!analysis.result) throw new ConflictException('分析尚未完成，无法提取 AI 候选。')
    if (!this.llm.status().configured) throw new ConflictException('请先配置 LLM API Key。')
    const scan = this.store.getScan(projectId, analysis.scanId)
    const plan = this.store.getPlan(projectId, analysis.planVersion)
    if (!scan?.result || scan.status !== 'succeeded' || !plan) {
      throw new ConflictException('分析所引用的扫描或计划已不可用，请重新分析。')
    }
    const { result: reviewed } = await reviewChangeImpact(this.llm, this.provider, {
      description: analysis.description,
      scanId: analysis.scanId,
      planVersion: analysis.planVersion,
      scan: scan.result,
      plan,
      confirmedTaskIds: analysis.result.confirmedTaskIds,
    })
    const updated = this.store.updateChangeAnalysisResult(analysisId, reviewed)
    if (!updated) throw new ConflictException('变更分析状态已改变，请刷新后重试。')
    return updated
  }
}
