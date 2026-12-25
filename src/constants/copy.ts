/**
 * 用户可见的领域术语与公共文案单一真值。
 *
 * 约定：
 * - XMP 附属文件统一称「XMP 附属文件」，避免与右侧缩略图栏混淆。
 * - RAW 引擎统一称「LUMEN RAW 引擎」及其程序路径，不向用户暴露内部可执行文件名、
 *   数据库文件名、XML 命名空间或推理运行时名称。
 */

export const XMP_SIDECAR = 'XMP 附属文件';

export const LUMEN_ENGINE_NAME = 'LUMEN RAW 引擎';
export const LUMEN_ENGINE_PATH_LABEL = 'LUMEN RAW 引擎程序路径';
export const LUMEN_GPU_ENGINE_NAME = 'GPU 加速版引擎';

export const LUMEN_ENGINE_UNAVAILABLE_FALLBACK = `未检测到可用的 ${LUMEN_ENGINE_NAME}`;
export const LUMEN_ENGINE_CONNECT_ERROR_FALLBACK = `未能连接 ${LUMEN_ENGINE_NAME}（请检查引擎程序路径）`;
export const LUMEN_ENGINE_MANUAL_PATH_HINT = `也可以在「设置」里手动指定 ${LUMEN_ENGINE_PATH_LABEL}`;
export const LUMEN_ENGINE_PICK_TITLE = `选择 ${LUMEN_ENGINE_NAME}程序`;
export const LUMEN_ENGINE_PICK_BUTTON_LABEL = `选择 ${LUMEN_ENGINE_PATH_LABEL}`;
export const LUMEN_ENGINE_RETRY_NEXT_STEP = `下一步：检查网络后重试，或在设置中手动指定 ${LUMEN_ENGINE_PATH_LABEL}。`;
