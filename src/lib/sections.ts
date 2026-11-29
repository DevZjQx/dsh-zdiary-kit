/**
 * 「空模板小节」的唯一判定：模板里装正文 / 论断 / 摘录的二级小节空着，
 * 而同一篇里另有自己起的、有内容的二级小节 —— 内容在，只是被写到了别处，模板槽只剩一个标题。
 *
 * 根因是模板的 `{{content}}` 位置：`ENTRY_TEMPLATE` 是 `## Summary` → `## Content` → `{{content}}`，
 * `SOURCE_TEMPLATE` 是 `## Summary` → `## Key claims` → `## Quotes` → `{{content}}`。
 * 正文第一行就是 `## 一句话` / `## 问题：…` 时，前面那些槽必然空着 —— 这不是内容缺失，
 * 是排版噪声（`zk_new` 的返回值与 `zk_lint` 都只提示，不改正文）。
 *
 * 为什么只认这三个槽：
 *   · `## Summary` 本来就选填（`zk_new` 给了 summary 才填），空着不是问题；
 *   · `## Links` 大多数笔记没有出链，空着是常态；
 *   · 其余标题（`## 一句话` / `## 问题：…`）是正文自己的结构，空不空由作者决定。
 *
 * 只看「槽空着」不够：`## Content` 空 + 整篇没有正文（新建的空笔记）不算错位。
 * 所以再加一条：必须存在另一个有内容的二级小节，才说明内容在、只是没放进槽里。
 *
 * 只认 ATX 标题，收尾井号是装饰。frontmatter 和 HTML 块注释不算内容；
 * 围栏代码块算内容，但里面的 `##` 不算标题。
 */
import { fenceMarker, type FenceMarker } from './fence.ts'

/** 模板里装正文 / 论断 / 摘录的二级小节（英文模板标题，小写比较） */
export const TEMPLATE_CONTENT_SLOTS: readonly string[] = ['content', 'key claims', 'quotes']

/** 空着也不代表错位的二级小节：Summary 选填，Links 常年为空 */
const NEUTRAL_SECTIONS: readonly string[] = ['summary', '摘要', 'links', '链接']

export interface EmptyTemplateSlot {
  /** 原文里的标题文本（不含 #） */
  heading: string
  /** 原文行号（1 起；frontmatter / 围栏代码同样占行） */
  line: number
}

interface Heading {
  /** 1 起 */
  line: number
  level: number
  title: string
}

function normalizeHeading(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** 分开保留正文与可识别标题的行；两份都保持原行号。 */
function sectionLines(input: string[]): { body: string[]; headingLines: string[] } {
  const body = input.slice()
  if ((body[0] ?? '').trim() === '---') {
    for (let i = 1; i < body.length; i++) {
      const text = body[i]!.trim()
      if (text === '---' || text === '...') {
        body.fill('', 0, i + 1)
        break
      }
    }
  }

  const headingLines = body.slice()
  let fence: FenceMarker | null = null
  let inComment = false
  for (let i = 0; i < body.length; i++) {
    const line = body[i]!
    // 注释内的围栏与围栏内的注释都只是文本，不开启另一种块。
    if (inComment || (!fence && /^ {0,3}<!--/.test(line))) {
      headingLines[i] = ''
      let rest: string = inComment ? line : line.trimStart().slice(4)
      while (true) {
        const end = rest.indexOf('-->')
        inComment = end === -1
        rest = inComment ? '' : rest.slice(end + 3).trimStart()
        if (!rest.startsWith('<!--')) break
        rest = rest.slice(4)
      }
      body[i] = rest
      continue
    }
    const marker = fenceMarker(line)
    if (fence || marker) headingLines[i] = ''
    if (!fence) fence = marker
    else if (marker && marker.char === fence.char && marker.len >= fence.len && !marker.info) fence = null
  }
  return { body, headingLines }
}

function headingsOf(masked: string[]): Heading[] {
  const heads: Heading[] = []
  for (let i = 0; i < masked.length; i++) {
    const m = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(masked[i] ?? '')
    if (!m) continue
    const title = (m[2] ?? '').replace(/[ \t]+#+$/, '').trim()
    if (!title) continue
    heads.push({ line: i + 1, level: (m[1] ?? '').length, title })
  }
  return heads
}

/**
 * 找出空着的内容槽；没有（或没有「正文写到了别处」这个前提）就给空数组。
 * 纯函数、只读文本：`zk_new` 建完收尾与 `zk_lint` 巡检共用同一份判定。
 */
export function emptyTemplateSlots(content: string): EmptyTemplateSlot[] {
  const { body, headingLines } = sectionLines(String(content ?? '').split(/\r?\n/))
  const heads = headingsOf(headingLines)
  const slots = new Set(TEMPLATE_CONTENT_SLOTS)
  const neutral = new Set(NEUTRAL_SECTIONS)

  /** 这一节到下一个同级 / 更高级标题之间（1 起、含上界） */
  const sectionEnd = (k: number): number => {
    for (let i = k + 1; i < heads.length; i++) {
      if (heads[i]!.level <= heads[k]!.level) return heads[i]!.line - 1
    }
    return body.length
  }
  const isEmptySection = (k: number): boolean => {
    const end = sectionEnd(k)
    for (let ln = heads[k]!.line + 1; ln <= end; ln++) {
      if (body[ln - 1]!.trim() !== '') return false
    }
    return true
  }

  const adHoc = heads.some((h, k) =>
    h.level === 2
    && !slots.has(normalizeHeading(h.title))
    && !neutral.has(normalizeHeading(h.title))
    && !isEmptySection(k))
  if (!adHoc) return []

  return heads
    .filter((h, k) => h.level === 2 && slots.has(normalizeHeading(h.title)) && isEmptySection(k))
    .map((h) => ({ heading: h.title, line: h.line }))
}
