/**
 * 路径归一化 —— 判定「两个路径是否指向同一目录」的唯一实现。
 *
 * 为什么必须归一化：`fs::copy(src, src)` 会把原片截断成 0 字节（不可逆）。
 * Windows 下 `D:\shoot\JPG`、`D:/shoot/JPG/`、`d:/shoot/jpg` 是同一个目录，
 * 字符串直接比较会漏判 —— 漏判一次就是原片报废。
 *
 * 不追求与 Rust 侧 `canonicalize` 完全等价（那要碰文件系统、还要处理符号链接），
 * 这里只保证「显然相同的目录被判为相同」；后端仍有强制拒绝作为第二道闸。
 */

/** 统一分隔符为正斜杠、去掉尾部分隔符、统一小写。 */
export const normalizeDir = (p: string): string =>
  p.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();

/**
 * 取文件的父目录（**未归一化**，调用方按需再 `normalizeDir`）。
 *
 * 根目录下的文件（如 `/a`）返回 `/`：`lastIndexOf('/')` 为 0 时不能返回空串，
 * 否则会被当成「无父目录」而漏进源目录集合。
 */
export const parentDirOf = (filePath: string): string => {
  const normalized = filePath.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  return slash > 0 ? normalized.slice(0, slash) : normalized;
};

/**
 * 单遍计算文件的归一化父目录，与 `normalizeDir(parentDirOf(filePath))` 严格等价。
 *
 * 用于 `useExportForm` 构建源目录索引，避免每次调用反复执行多遍正则替换。
 */
export const normalizedParentDirOf = (filePath: string): string => {
  let lastSlash = -1;
  for (let i = filePath.length - 1; i >= 0; i--) {
    const code = filePath.charCodeAt(i);
    if (code === 47 /* / */ || code === 92 /* \ */) {
      lastSlash = i;
      break;
    }
  }
  let end = lastSlash > 0 ? lastSlash : filePath.length;
  while (end > 0) {
    const code = filePath.charCodeAt(end - 1);
    if (code === 47 /* / */ || code === 92 /* \ */) {
      end--;
    } else {
      break;
    }
  }
  if (end === 0) return '';
  const sliced = end === filePath.length ? filePath : filePath.slice(0, end);
  return (sliced.includes('\\') ? sliced.replace(/\\/g, '/') : sliced).toLowerCase();
};

/** 两个路径是否指向同一目录（两侧都归一化后比较）。 */
export const isSameDir = (a: string, b: string): boolean =>
  normalizeDir(a) === normalizeDir(b);

/**
 * 文件路径归一化：统一分隔符 + 小写。
 *
 * 与 `normalizeDir` 的区别：**不去尾部分隔符**。文件路径的尾部分隔符本身就
 * 说明它不是文件（`D:/a/` 是目录），保留它可以让「文件 vs 目录」不会被误判
 * 成同一个东西。
 */
export const normalizeFilePath = (p: string): string =>
  p.replace(/\\/g, '/').toLowerCase();

/**
 * 两个路径是否指向同一个文件（FR-07 判断「源照片是否也在选中里」）。
 *
 * 只做字符串级归一化：不做 canonicalize（会碰文件系统、要处理符号链接）。
 * 这里的用途是**避免对自己重复写盘**，漏判的代价是多写一次同样的值，
 * 远小于误判的代价（把该写的目标跳过），所以保守取「显然相同才算相同」。
 */
export const isSameFile = (a: string, b: string): boolean =>
  normalizeFilePath(a) === normalizeFilePath(b);

/**
 * 取路径末段（文件名）。
 *
 * 默认保留扩展名（顶栏芯片、toast、弹窗等展示位）；`stripExtension: true`
 * 才剥扩展名（LR 匹配键，见 `lrcatMatch.baseNameOf`）。
 *
 * 正反斜杠都切：后端经 Tauri 文件对话框回原生 Windows 路径
 * （`D:\shoot\album.galleryalbum`），只切 `/` 会把整串路径当文件名（#122）。
 * 空串回空串；剥扩展名时 `dot > 0` 才剥，隐藏文件名（`.gallery`）保留。
 */
export function fileNameOf(
  path: string,
  options?: { stripExtension?: boolean },
): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  if (!options?.stripExtension) return file;
  const dot = file.lastIndexOf('.');
  return dot > 0 ? file.slice(0, dot) : file;
}
