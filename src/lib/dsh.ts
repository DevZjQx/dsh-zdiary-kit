/**
 * DSH 宿主契约（纯类型，编译后被完全擦除）—— 插件只知道这么多。
 *
 * 自己写一份的理由和 dsh-bili-lite 一样：DSH 的类型包不随插件分发。
 * 工具走「裸 JSON Schema 注册」（ctx.tools.register），所以运行时零依赖。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

export type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

export type RouteAuth = 'required' | 'anonymous' | 'deny'

export interface WebServerLike {
  register(spec: { kind: 'exact'; path: string; auth?: RouteAuth; handler: RouteHandler }): () => void
}

export interface ContentBlockLike {
  type: 'text'
  text: string
}

export interface ToolRunContextLike {
  /** 调用方取消信号：长任务必须转发 */
  signal?: AbortSignal
  /** 发起这次调用的 Agent（宿主只保证 id = 会话 id；用它反查会话工作区） */
  agent?: { id?: string }
}

/** 裸工具定义（ToolDefinition 的最小可用子集；output 是必填） */
export interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => ContentBlockLike[]
  }
  execute: (args: unknown, exec: ToolRunContextLike) => Promise<unknown>
}

export interface ToolActivationContextLike extends ToolRunContextLike {
  agent: NonNullable<ToolRunContextLike['agent']>
  signal: AbortSignal
}

export interface ToolRegistrationOptionsLike {
  when?: (context: ToolActivationContextLike) => boolean | Promise<boolean>
}

export interface ToolRegistryLike {
  get(name: string, scope?: ToolRunContextLike['agent']): ToolDefinitionLike | undefined
  getAll(scope?: ToolRunContextLike['agent']): readonly ToolDefinitionLike[]
}

export interface ToolsLike {
  register(definition: ToolDefinitionLike, options?: ToolRegistrationOptionsLike): () => void
  get?(name: string, scope?: ToolRunContextLike['agent']): ToolDefinitionLike | undefined
  /** 0.3 的按作用域包含注册表：include 在每次查询时现读 get/getAll。 */
  include?(registry: ToolRegistryLike): () => void
  /** 0.2.2-rc.5 的逐步选择能力。插件只检测，不自行调用。 */
  resolve?(context: ToolActivationContextLike): Promise<unknown>
}

export interface SkillRegistrationLike {
  name: string
  description: string
  content: string
  source: string
  provider: string
  invocation: { modelInvocable: boolean; userInvocable: boolean }
}

export interface SkillsLike {
  register(skill: SkillRegistrationLike): () => void
}

export interface PeerAdmissionLike {
  readonly peer?: unknown
  readonly rejection?: 401 | 403 | 503
}

export interface ConnectionLike {
  /** 0.2：undefined / null / false = 放行；否则是拒绝码（同时含 Host/Origin 与浏览器会话认证） */
  requestRejection?(req: IncomingMessage): unknown
  /** 0.3：Host/Origin 与凭据统一入口；返回 { peer } 或 { rejection } */
  admit?(req: unknown): PeerAdmissionLike
}

/**
 * system-prompt 的装配上下文（AssembleContext 的最小可用子集）。
 * 真身还有 scope / signal；dsh-agent 用声明合并追加了 agent ——
 * 裸装配（预览之类）不带这些字段，提供方必须容忍缺席。
 */
export interface AssemblyContextLike {
  agent?: { id?: string }
}

export interface SystemPromptSectionLike {
  name: string
  order: number
  /** 静态文本，或每步装配时用当时的上下文求值的函数（ctx 可能整个缺席） */
  text: string | ((ctx?: AssemblyContextLike) => string)
  /** 是否把 `{{name}}` 当提示变量插值（默认 true）。记忆是文件原文，必须关掉 */
  interpolate?: boolean
}

/**
 * 系统提示注册表（dsh-system-prompt 提供；headless 宿主可能没有）
 */
export interface SystemPromptLike {
  section(spec: SystemPromptSectionLike): () => void
}

export interface PluginContext {
  on?(event: 'tools/result', listener: (
    exec: ToolRunContextLike & { name: string }, result: { isError: boolean; value?: unknown },
  ) => void): () => void
  get<T = unknown>(name: string): T | undefined
  /** cordis 延迟注入：service 就绪后回调；宿主没有该 service 时永不回调 */
  inject?(deps: string[], callback: (ctx: PluginContext) => void): unknown
  tools?: ToolsLike
  webServer?: WebServerLike
  connection?: ConnectionLike
  systemPrompt?: SystemPromptLike
  effect(fn: () => undefined | (() => void)): void
}
