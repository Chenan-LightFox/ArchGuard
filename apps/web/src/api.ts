import type {
  AnalysisRevision, ArchitectureComparison, ArchitectureRules, ChangeAnalysis, ChangeAnalysisInput,
  ChangeAnalysisSummary, ApprovalDecision, ApprovalResult, ChangeReport, ChangeRequest, ChangeSubmission,
  CreateChangeRequestInput, CreateProjectInput, DeferredItem, DemoIdentity, EditablePlanInput, GeneratePlanInput,
  HealthStatus, ImplementationCheck, ImplementationCheckInput, LlmSettingsInput, LlmSettingsStatus, PlanDraft,
  PlanInput, PlanScenarioComparison, PlanScenarioInput, PlanVersion, PlanVersionSummary, Project,
  ProjectDeferredItem, RepositoryScan, RepositoryScanDetail, ScanPreflight, ScenarioDraft, ScenarioInputSet,
  ScenarioRevision, ScheduleDeferredItemInput, SessionActor, UpdateChangeRequestInput,
} from '@archguard/contracts'
import { identityHeaders } from './identity-store'

const siteBase = import.meta.env.BASE_URL.replace(/\/+$/, '')
const apiBase = import.meta.env.VITE_API_BASE_URL?.replace(/\/+$/, '') ||
  (siteBase ? `${siteBase}/backend` : '/api')

const healthPath = '/health'

class ApiResponseError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message)
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const url = `${apiBase}${path}`
  let response: Response
  try {
    const headers = new Headers(init?.headers)
    for (const [key, value] of Object.entries(identityHeaders() ?? {})) headers.set(key, value)
    response = await fetch(url, { ...init, headers })
  } catch (error) {
    if (init?.signal?.aborted) throw error
    throw new Error(`无法请求 ${url}。`)
  }
  if (!response.ok) {
    const body: { message?: unknown; code?: unknown } | null = await response.json().catch(() => null)
    const message = typeof body?.message === 'string' ? body.message : `${url} 返回 HTTP ${response.status}。`
    throw new ApiResponseError(response.status, message, typeof body?.code === 'string' ? body.code : undefined)
  }
  try {
    return await response.json() as T
  } catch (error) {
    if (init?.signal?.aborted) throw error
    const format = response.headers.get('Content-Type')?.includes('text/html') ? 'HTML 页面' : '无法解析的响应'
    throw new ApiResponseError(response.status, `${url} 返回 HTTP ${response.status} 和${format}，应返回 JSON。`)
  }
}

function json(method: 'POST' | 'PUT' | 'PATCH', body: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
}

export const api = {
  health: async (signal: AbortSignal): Promise<HealthStatus> => {
    const health = await request<HealthStatus>(healthPath, { signal, cache: 'no-store' })
    if (health?.status !== 'ok' || health.database !== 'ready') {
      throw new ApiResponseError(200, `${apiBase}${healthPath} 返回的 JSON 不是 ArchGuard 健康检查结果。`)
    }
    return health
  },
  listProjects: (signal: AbortSignal) => request<Project[]>('/projects', { signal, cache: 'no-store' }),
  createProject: (input: CreateProjectInput) => request<Project>('/projects', json('POST', input)),
  updateProject: (id: string, input: CreateProjectInput) =>
    request<Project>(`/projects/${id}`, json('PUT', input)),
  deleteProject: (id: string) => request<{ id: string }>(`/projects/${id}`, { method: 'DELETE' }),
  listPreflights: (projectId: string, signal: AbortSignal) =>
    request<ScanPreflight[]>(`/projects/${projectId}/scans/preflights`, { signal }),
  startPreflight: (projectId: string) =>
    request<ScanPreflight>(`/projects/${projectId}/scans/preflights`, { method: 'POST' }),
  listScans: (projectId: string, signal: AbortSignal) =>
    request<RepositoryScan[]>(`/projects/${projectId}/scans`, { signal }),
  getScan: (projectId: string, scanId: string, signal: AbortSignal) =>
    request<RepositoryScanDetail>(`/projects/${projectId}/scans/${scanId}`, { signal }),
  startScan: (projectId: string, ref: string, rules?: ArchitectureRules) =>
    request<RepositoryScan>(`/projects/${projectId}/scans`, json('POST', { ref, rules })),
  compareScans: (projectId: string, scanId: string, baselineId: string, signal: AbortSignal) =>
    request<ArchitectureComparison>(`/projects/${projectId}/scans/${scanId}/compare/${baselineId}`, { signal }),
  listPlans: (projectId: string, signal: AbortSignal) =>
    request<PlanVersionSummary[]>(`/projects/${projectId}/plan-versions`, { signal }),
  getPlan: (projectId: string, version: number, signal: AbortSignal) =>
    request<PlanVersion>(`/projects/${projectId}/plan-versions/${version}`, { signal }),
  previewPlan: (projectId: string, input: PlanInput, signal?: AbortSignal) =>
    request<PlanDraft>(`/projects/${projectId}/plan-versions/preview`, { ...json('POST', input), signal }),
  generatePlan: (projectId: string, input: GeneratePlanInput, signal: AbortSignal) =>
    request<EditablePlanInput>(`/projects/${projectId}/plan-versions/generate`, { ...json('POST', input), signal }),
  previewStructuredPlan: (projectId: string, input: EditablePlanInput, signal: AbortSignal) =>
    request<PlanDraft>(`/projects/${projectId}/plan-versions/structured/preview`, { ...json('POST', input), signal }),
  createStructuredPlan: (projectId: string, input: EditablePlanInput, signal: AbortSignal) =>
    request<PlanVersion>(`/projects/${projectId}/plan-versions/structured`, { ...json('POST', input), signal }),
  createPlan: (projectId: string, input: PlanInput) =>
    request<PlanVersion>(`/projects/${projectId}/plan-versions`, json('POST', input)),
  previewScenarios: (projectId: string, version: number, input: PlanScenarioInput) =>
    request<PlanScenarioComparison>(`/projects/${projectId}/plan-versions/${version}/scenarios/preview`, json('POST', input)),
  llmStatus: (signal: AbortSignal) => request<LlmSettingsStatus>('/llm/settings', { signal }),
  configureLlm: (input: LlmSettingsInput) => request<LlmSettingsStatus>('/llm/settings', json('PUT', input)),
  clearLlm: () => request<LlmSettingsStatus>('/llm/settings', { method: 'DELETE' }),
  listChangeAnalyses: (projectId: string, signal: AbortSignal) =>
    request<ChangeAnalysisSummary[]>(`/projects/${projectId}/change-analyses`, { signal, cache: 'no-store' }),
  getChangeAnalysis: (projectId: string, analysisId: string, signal: AbortSignal) =>
    request<ChangeAnalysis>(`/projects/${projectId}/change-analyses/${analysisId}`, { signal, cache: 'no-store' }),
  startChangeAnalysis: (projectId: string, input: ChangeAnalysisInput) =>
    request<ChangeAnalysis>(`/projects/${projectId}/change-analyses`, json('POST', input)),
  confirmChangeAnalysis: (projectId: string, analysisId: string, confirmedTaskIds: string[]) =>
    request<ChangeAnalysis>(`/projects/${projectId}/change-analyses/${analysisId}/confirm`,
      json('POST', { confirmedTaskIds })),
  extractAiCandidates: (projectId: string, analysisId: string) =>
    request<ChangeAnalysis>(`/projects/${projectId}/change-analyses/${analysisId}/ai-candidates`,
      json('POST', {})),
  getSession: (signal: AbortSignal) => request<SessionActor>('/session', { signal, cache: 'no-store' }),
  listIdentities: (signal: AbortSignal) => request<DemoIdentity[]>('/identities', { signal, cache: 'no-store' }),
  listProjectDeferredItems: (projectId: string, signal: AbortSignal) =>
    request<ProjectDeferredItem[]>(`/projects/${projectId}/deferred-items`, { signal, cache: 'no-store' }),
  listDeferredItems: (projectId: string, changeId: string, signal: AbortSignal) =>
    request<DeferredItem[]>(`/projects/${projectId}/change-requests/${changeId}/deferred-items`, { signal, cache: 'no-store' }),
  scheduleDeferredItem: (projectId: string, changeId: string, deferredItemId: string, input: ScheduleDeferredItemInput) =>
    request<DeferredItem>(`/projects/${projectId}/change-requests/${changeId}/deferred-items/${deferredItemId}`,
      json('PATCH', input)),
  listChangeRequests: (projectId: string, signal: AbortSignal) =>
    request<ChangeRequest[]>(`/projects/${projectId}/change-requests`, { signal, cache: 'no-store' }),
  getChangeRequest: (projectId: string, changeId: string, signal: AbortSignal) =>
    request<ChangeRequest>(`/projects/${projectId}/change-requests/${changeId}`, { signal, cache: 'no-store' }),
  createChangeRequest: (projectId: string, input: CreateChangeRequestInput) =>
    request<ChangeRequest>(`/projects/${projectId}/change-requests`, json('POST', input)),
  updateChangeRequest: (projectId: string, changeId: string, input: UpdateChangeRequestInput) =>
    request<ChangeRequest>(`/projects/${projectId}/change-requests/${changeId}`, json('PATCH', input)),
  listAnalysisRevisions: (projectId: string, changeId: string, signal: AbortSignal) =>
    request<AnalysisRevision[]>(
      `/projects/${projectId}/change-requests/${changeId}/analyses`, { signal, cache: 'no-store' }),
  createAnalysisRevision: (projectId: string, changeId: string, aiReview = false, signal?: AbortSignal) =>
    request<AnalysisRevision>(
      `/projects/${projectId}/change-requests/${changeId}/analyses`, { ...json('POST', { aiReview }), signal }),
  confirmAnalysisRevision: (projectId: string, changeId: string, analysisId: string, expectedRevision: number,
    acknowledgedOpenItems: string[]) =>
    request<AnalysisRevision>(
      `/projects/${projectId}/change-requests/${changeId}/analyses/${analysisId}/confirm`,
      json('POST', { expectedRevision, acknowledgedOpenItems })),
  listScenarioRevisions: (projectId: string, changeId: string, signal: AbortSignal) =>
    request<ScenarioRevision[]>(`/projects/${projectId}/change-requests/${changeId}/scenarios`,
      { signal, cache: 'no-store' }),
  createScenarioRevision: (projectId: string, changeId: string, input: ScenarioInputSet) =>
    request<ScenarioRevision>(`/projects/${projectId}/change-requests/${changeId}/scenarios`, json('POST', input)),
  previewScenarioRevision: (projectId: string, changeId: string, input: ScenarioInputSet) =>
    request<ScenarioDraft>(`/projects/${projectId}/change-requests/${changeId}/scenarios/preview`, json('POST', input)),
  submitChangeRequest: (projectId: string, changeId: string, selectedKind: 'accept' | 'reduce' | 'defer') =>
    request<ChangeSubmission>(`/projects/${projectId}/change-requests/${changeId}/submit`,
      json('POST', { selectedKind })),
  listSubmissions: (projectId: string, changeId: string, signal: AbortSignal) =>
    request<ChangeSubmission[]>(`/projects/${projectId}/change-requests/${changeId}/submissions`, { signal }),
  listDecisions: (projectId: string, changeId: string, signal: AbortSignal) =>
    request<ApprovalDecision[]>(`/projects/${projectId}/change-requests/${changeId}/decisions`, { signal }),
  decideChangeRequest: (projectId: string, changeId: string, input: {
    decision: 'approved' | 'rejected'
    comment: string
    idempotencyKey: string
    submissionId: string
    expectedSnapshotHash: string
  }) => request<ApprovalResult>(`/projects/${projectId}/change-requests/${changeId}/decisions`, json('POST', input)),
  listImplementationChecks: (projectId: string, changeId: string, signal: AbortSignal) =>
    request<ImplementationCheck[]>(`/projects/${projectId}/change-requests/${changeId}/implementation-checks`, { signal }),
  recordImplementationCheck: (projectId: string, changeId: string, input: ImplementationCheckInput) =>
    request<ImplementationCheck>(`/projects/${projectId}/change-requests/${changeId}/implementation-checks`,
      json('POST', input)),
  getChangeReport: (projectId: string, changeId: string, signal: AbortSignal,
    submissionId?: string, implementationCheckId?: string) => {
    const query = new URLSearchParams()
    if (submissionId) query.set('submissionId', submissionId)
    if (implementationCheckId) query.set('implementationCheckId', implementationCheckId)
    const suffix = query.size ? `?${query.toString()}` : ''
    return request<ChangeReport>(`/projects/${projectId}/change-requests/${changeId}/report${suffix}`,
      { signal, cache: 'no-store' })
  },
}
