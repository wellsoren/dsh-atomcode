/**
 * AtomCode 路由的图片请求预算。
 *
 * AtomGit 网关的 OpenAI 兼容层**单请求只接受 1 张图片**，超限时返回：
 *
 *   400 litellm.BadRequestError: ... At most 1 image(s) may be provided in one
 *   prompt. (parameter=image)
 *
 * 这个限制由网关决定，不是可以调大的参数；Qwen4-35B-A3B 又不在网关的
 * fallback map 里，失败会整轮抛回 DSH。所以本地必须把上限卡在 1，超出的
 * 历史图片交给 `@deepseek-ai/dsh-compaction-image-offload` 换成只读占位文本。
 *
 * @module dsh-atomcode/image-budget
 */

/** 网关硬限制：一次模型请求最多 1 张图片。 */
export const GATEWAY_MAX_REQUEST_IMAGES = 1

/**
 * provider profile 的默认图片预算。
 *
 * `maxRequestImages` / `imageOffloadCountQuantum` 必须与网关硬限制一致；
 * 其余项是本地编码预算（原样沿用 0.3.1 的值）。
 *
 * 注意：DSH 0.4.0 起，`ResolvedPiAiProviderProfile` 把硬上限字段改名为
 * `maxImageBytes`（配置层的 `requestImageMaxBytes` 只用于解析前的 profile），
 * 并新增必填字段 `requestImageBudgetCount`。本模块直接构造已解析的 profile，
 * 因此必须同时提供 `maxImageBytes` 和 `requestImageBudgetCount`：
 * 缺省后者会让 `maxRequestImageBytes / undefined` 变成 NaN，触发
 * `Image request maxImageBytes must be a positive integer.`（INVALID_ATTACHMENT_REF）。
 * 网关单请求只保留 1 张图，所以聚合字节预算的除数取 1；单图硬上限仍由
 * `maxImageBytes` 的 1 MiB 兜住。
 */
export const REQUEST_IMAGE_BUDGETS = Object.freeze({
  maxRequestImages: GATEWAY_MAX_REQUEST_IMAGES,
  imageOffloadCountQuantum: 1,
  requestImageBudgetCount: 1,
  maxRequestImageBytes: 20_971_520,
  requestImagePixelBudget: 4_194_304,
  maxImageBytes: 1_048_576,
})

/**
 * 把配置里的图片预算夹紧成宿主能接受的值。
 *
 * pi-ai 注册 provider 时要求两者都是正整数，且
 * `imageOffloadCountQuantum <= maxRequestImages`；配置写错会让**整个 provider
 * 注册失败**。这里宁可退回默认值 1，也不让一个坏配置把路由从模型选择器里拿掉。
 *
 * @param {{maxRequestImages?: unknown, imageOffloadCountQuantum?: unknown}} [config]
 * @returns {{maxRequestImages: number, imageOffloadCountQuantum: number}}
 */
export function resolveImageBudget(config = {}) {
  const rawMax = config.maxRequestImages
  const maxRequestImages = Number.isSafeInteger(rawMax) && rawMax > 0
    ? rawMax
    : GATEWAY_MAX_REQUEST_IMAGES
  const rawQuantum = config.imageOffloadCountQuantum
  const quantum = Number.isSafeInteger(rawQuantum) && rawQuantum > 0
    ? rawQuantum
    : REQUEST_IMAGE_BUDGETS.imageOffloadCountQuantum
  return {
    maxRequestImages,
    imageOffloadCountQuantum: Math.min(quantum, maxRequestImages),
  }
}
