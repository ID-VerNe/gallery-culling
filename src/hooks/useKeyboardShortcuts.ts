import { useEffect, useRef } from 'react';
import type { ColorLabel, ShortcutPreset } from '../types';

/**
 * 左手色标（issue #61）：`Shift+1…5` = 红 / 黄 / 绿 / 蓝 / 紫。
 *
 * 必须按物理键位 `e.code` 判定：美式布局下 `Shift+1` 的 `e.key` 是 `!`、
 * `Shift+5` 是 `%`，按字符匹配永远落空。
 * 右手 `6`–`9` 仅在 `lightroom_classic` 预设下启用。
 */
const LABEL_BY_DIGIT_CODE: Record<string, ColorLabel> = {
  Digit1: 'Red',
  Digit2: 'Yellow',
  Digit3: 'Green',
  Digit4: 'Blue',
  Digit5: 'Purple',
};

/** Lightroom Classic 预设下的数字色标键：6-9 = 红 / 黄 / 绿 / 蓝。 */
const LIGHTROOM_LABEL_BY_KEY: Record<string, ColorLabel> = {
  '6': 'Red',
  '7': 'Yellow',
  '8': 'Green',
  '9': 'Blue',
};

interface KeyboardShortcutsProps {
  onPrev: () => void;
  onNext: () => void;
  onRate: (rating: number) => void;
  onFlag: (flag: 'pick' | 'reject' | 'none') => void;
  /**
   * 五色色标：`Shift+1…5` = 红/黄/绿/蓝/紫（issue #61，右手 6–9 已删除）。
   * 重复按同一个色标由宿主实现为"取消"。
   */
  onLabel?: (label: ColorLabel) => void;
  /**
   * B2：清除评级与旗标（绑定左手 `R`）。
   *
   * 提供时走这一个回调（宿主把"清零 + 清旗标"合并成**单次写盘**，避免两次 IPC
   * 各写一遍 XMP 造成闪烁与两次磁盘写入）；未提供时退回旧的 `onRate(0)` +
   * `onFlag('none')` 两次调用，保证独立使用本 hook 的调用方向后兼容。
   */
  onClear?: () => void;
  onOpenExternal: () => void;
  /** 在系统文件管理器（Finder / 资源管理器）中定位当前照片，绑定 `Ctrl/Cmd+R`。 */
  onRevealInFileManager?: () => void;
  onToggleCompare: () => void;
  onSwapCompare?: () => void;
  onTogglePinReference?: () => void;
  onPinLeft?: () => void;
  onPinRight?: () => void;
  /**
   * 空格：把当前照片设为对比基准，已钉住则取消（落在 currentGroup，不落在右窗格）。
   *
   * 返回 `false` 表示 pin 实际没有生效（如无 currentGroup 时是 no-op），
   * 用于决定要不要给反馈；返回 `true` 或历史的 `void` 视为已生效（issue #35）。
   */
  onTogglePinCurrent?: () => boolean | void;
  /**
   * 空格生效后的可感知反馈（SH-03，issue #32）。
   *
   * 焦点停在按钮/链接/`role=option` 上时过去是静默 return，用户看不出空格
   * 做了什么。宿主传入后（App 用 `toast.info`），每次触发都播报一句。
   * 保持可选：独立使用本 hook 的调用方不接也能正常工作。
   */
  onNotify?: (message: string) => void;
  onOpenMetadataModal?: () => void;
  onToggleBeforeAfter?: () => void;
  onToggleTonalPanel?: () => void;
  /** 切换高光/暗部溢出警告叠加层，绑定 `J`。 */
  onToggleClipping?: () => void;
  /** 循环切换视口 EXIF 信息浮层（compact -> detailed -> off），绑定 `I`。 */
  onCycleLoupeOverlay?: () => void;
  /** 打开 / 关闭右侧 EXIF 信息检查面板，绑定 `Shift + I`。 */
  onToggleExifInspector?: () => void;
  /** 显示 / 隐藏顶部 Library Filter Bar，绑定 `\`。 */
  onToggleFilterBar?: () => void;
  /** 切换实时峰值对焦叠加层，绑定 `K`。 */
  onToggleFocusPeaking?: () => void;
  /** 切换多图筛选视图（Survey），绑定 `N`。 */
  onToggleSurvey?: () => void;
  /** 切换配对照片图像源（JPG / RAW），绑定 `Shift + R`。 */
  onTogglePairSource?: () => void;
  /**
   * 1:1 细节开关（FR-05），绑定 `Z`。
   *
   * 只做键位映射，真正的缩放状态在视口里（`oneToOneRef` 通道）。放在
   * switch 里而不是前面的组合键分支 —— `Ctrl+Z` / `Ctrl+Shift+Z` 已经在
   * 更早的位置 return，这里天然只收「无修饰键的 z」。
   */
  onToggleOneToOne?: () => void;
  /** 锁定 / 解锁缩放开关，绑定 `Shift + Z`（切换照片时保持当前缩放与平移）。 */
  onToggleZoomLock?: () => void;
  onHoldOriginalStart?: () => void;
  onHoldOriginalEnd?: () => void;
  onFocusSearch?: () => void;
  onOpenShortcutHelp?: () => void;
  /**
   * 打开批量导出弹窗，绑定 `Ctrl/Cmd+E`。
   *
   * 必须单独开一档（放在通用守卫之后、组合键让路之前）：步骤 6 会把所有
   * 带修饰键的按键直接 return，晚一步就永远收不到。
   */
  onOpenExport?: () => void;
  /** 打开原地批量重命名弹窗，绑定 `F2` 或 `Ctrl/Cmd+M`。 */
  onOpenBatchRename?: () => void;
  /**
   * 多步撤销（FR-04），绑定 `Ctrl/Cmd+Z`。
   *
   * 位置很关键：本分支排在**通用守卫之后**，所以焦点在输入框/文本域内时
   * `Ctrl+Z` 仍是原生「撤销输入」，不会被照片撤销抢走。
   */
  onUndo?: () => void;
  /**
   * 重做（FR-04），绑定 `Ctrl/Cmd+Shift+Z`。
   *
   * issue #61 删除了 `Ctrl+Y`：`Y` 在键盘右半区，不属于左手可达入口。
   */
  onRedo?: () => void;
  /** 逆时针旋转 90°，绑定 `Ctrl/Cmd+[`（支持单张与多选）。 */
  onRotateCcw?: () => void;
  /** 顺时针旋转 90°，绑定 `Ctrl/Cmd+]`（支持单张与多选）。 */
  onRotateCw?: () => void;
  /** 快捷键方案预设；缺省 `'left_hand'`，仅 `'lightroom_classic'` 启用 Lightroom 键位。 */
  shortcutPreset?: ShortcutPreset;
}

export function useKeyboardShortcuts(props: KeyboardShortcutsProps) {
  /** 最新回调与预设的 ref 镜像：全局监听只在挂载时注册一次，避免 AppShell 每次渲染解绑重绑。 */
  const propsRef = useRef(props);
  propsRef.current = props;

  /** 按住看原片（`V`，以及 Lightroom 方案下的 `\`）是否处于按住态 —— 供 blur / visibilitychange 复位兜底。 */
  const holdActiveRef = useRef(false);

  useEffect(() => {
    /**
     * True when a modal dialog owns the screen.
     *
     * Without this, the global single-handed shortcuts keep firing on the
     * photo behind the scrim while the export / settings / metadata dialog is
     * open — e.g. pressing `3` with a radio focused rates an invisible photo
     * and desyncs the modal's live count (F-05).
     */
    const isDialogOpen = () =>
      document.querySelector('[role="dialog"][aria-modal="true"]') !== null;

    /**
     * 通用守卫：**任意** INPUT（含 range/checkbox/radio，不得按 type 过滤）+
     * TEXTAREA + contentEditable + SELECT。
     *
     * 唯一命名（勿改名为 isValueOrText）。**绝不加入 `[role="listbox"]`**：项目
     * 唯一的 listbox 是缩略图宫格，其全局单键（`A`/`D`、`F`/`X` 等）都依赖本
     * handler；只有三个基准键例外 —— 见 `isFocusInsideGrid`（issue #95 · PB-2）。
     */
    const isFormControlOrEditing = (el: Element | null): boolean =>
      !!el &&
      (el.tagName === 'INPUT' ||
        el.tagName === 'TEXTAREA' ||
        (el as HTMLElement).isContentEditable ||
        el.tagName === 'SELECT');

    /**
     * issue #95 · PB-2：焦点是否落在宫格 listbox 内。
     *
     * 宫格只画 `pinnedId` 角标、不展示对比结果，此时改基准用户看不见效果，
     * 切回单图/对比才发现基准被静默钉住。因此三个基准键在宫格内让路。
     *
     * 判定读**真实焦点**：宫格的焦点由 listbox 容器持有（`tabIndex={0}`；单元格
     * 本身不可聚焦，焦点模型是容器上的 `aria-activedescendant`），`closest` 用来
     * 兼容宫内可能出现的可聚焦子孙节点。不用「宫格是否可见」这类间接信号；
     * 焦点离开即恢复。
     */
    const isFocusInsideGrid = (): boolean => {
      const active = document.activeElement;
      return !!active && active.closest('[role="listbox"]') !== null;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const p = propsRef.current;
      const isLightroom = (p.shortcutPreset ?? 'left_hand') === 'lightroom_classic';

      // 1 模态对话框独占屏幕时，任何单键快捷键都失效（防止误改背后的照片）。
      if (isDialogOpen()) return;

      // 2 中文 IME 合成期（拼音上屏）不得触发快捷键。
      if (e.isComposing || e.keyCode === 229) return;

      const el = e.target as Element | null;

      // 3 `V`（以及 Lightroom 方案下未接线筛选栏时的 `\`）按住查看原片：**必须早于通用守卫**，
      //   否则 range/宫格聚焦时无法触发。文本/表单控件内让位，避免抢 `Ctrl+V` 粘贴
      //   或 SELECT 的首字母跳转。
      const isHoldOriginalKey =
        (e.key === 'v' ||
          e.key === 'V' ||
          (isLightroom && !p.onToggleFilterBar && e.key === '\\')) &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey;
      if (isHoldOriginalKey) {
        if (isFormControlOrEditing(el)) return;
        if (!e.repeat && p.onHoldOriginalStart) {
          e.preventDefault();
          holdActiveRef.current = true;
          p.onHoldOriginalStart();
        }
        return;
      }

      // 4 值/文本控件（任意 INPUT / TEXTAREA / contentEditable / SELECT）不劫持单键。
      //   这是 H-01 的核心修复：SELECT 曾被漏掉，导致聚焦下拉时按键改评级并写盘。
      if (isFormControlOrEditing(el)) return;

      // 5 空格：**不再对可激活元素静默让位**（SH-03，issue #32）。
      //   过去焦点停在底栏按钮/链接/role=option 上时，这里直接 return：空格
      //   要么原生再次激活那个按钮（例如重开导出弹窗），要么什么也不发生，
      //   既不设基准也没有任何反馈，与帮助弹窗「空格 = 设为基准」矛盾。
      //   现在交给下面的 `case ' '` 统一处理（触发 + preventDefault + 通知）。
      //   代价：BUTTON/SUMMARY 上空格不再触发原生激活（Enter 仍可激活）——
      //   这是「空格不吞键」的取舍，写进 PR 影响面。

      // 5.4 重做：Ctrl/Cmd+Shift+Z（issue #61 删除了右手 `Ctrl+Y`）。
      //     必须排在撤销分支**之前** —— 撤销只判 key，会连 Shift+Z 一起吞掉。
      //     同理也排在通用守卫之后：输入框里保持原生重做输入。
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.shiftKey &&
        (e.key === 'z' || e.key === 'Z')
      ) {
        if (p.onRedo) {
          e.preventDefault();
          p.onRedo();
        }
        return;
      }

      // 5.5 撤销：Ctrl/Cmd+Z（L-11，FR-04 起为多步）。刻意放在通用守卫**之后**——
      //     焦点在输入框/文本域里时，Ctrl+Z 必须留给原生「撤销输入」。
      //     也不与步骤 6 的组合键让路冲突：这里先返回，不会落到那句 return。
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.key === 'z' || e.key === 'Z')
      ) {
        if (p.onUndo) {
          e.preventDefault();
          p.onUndo();
        }
        return;
      }

      // 5.6 打开导出弹窗：Ctrl/Cmd+E。
      //     单独一档的原因：步骤 6 会把所有带修饰键的按键直接 return，
      //     晚一步就永远收不到。也不与步骤 6 冲突 —— 这里先返回。
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (e.key === 'e' || e.key === 'E')
      ) {
        if (p.onOpenExport) {
          e.preventDefault();
          p.onOpenExport();
        }
        return;
      }

      // 5.7 非破坏性 90° 旋转：Ctrl/Cmd+[（逆时针）与 Ctrl/Cmd+]（顺时针），两套预设共用。
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === '[' || e.code === 'BracketLeft')
      ) {
        if (p.onRotateCcw) {
          e.preventDefault();
          p.onRotateCcw();
        }
        return;
      }

      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === ']' || e.code === 'BracketRight')
      ) {
        if (p.onRotateCw) {
          e.preventDefault();
          p.onRotateCw();
        }
        return;
      }

      // 5.7 在系统文件管理器中显示当前照片：Ctrl/Cmd+R。
      //     仅匹配 Ctrl/Cmd + R（不含 Shift/Alt），与裸 R（清除）和 Shift+R（切 JPG/RAW）严格隔离。
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'r' || e.key === 'R')
      ) {
        if (p.onRevealInFileManager) {
          e.preventDefault();
          p.onRevealInFileManager();
        }
        return;
      }

      // 5.8 原地批量重命名：Ctrl/Cmd+M（不抢占输入框）。
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'm' || e.key === 'M')
      ) {
        if (p.onOpenBatchRename) {
          e.preventDefault();
          p.onOpenBatchRename();
        }
        return;
      }

      // 6 组合键让路（Ctrl+X/Ctrl+P 等不再误触评级/旗标并写盘）；Ctrl/Cmd+F 显式豁免。
      if ((e.ctrlKey || e.metaKey || e.altKey) && e.key !== 'f') return;

      // 6.4 左手色标：Shift+1…5 = 红/黄/绿/蓝/紫（issue #61）。
      //     按物理键位判断（Shift+1 的 e.key 是 `!`）。右手 6–9 / Shift+6 已删除。
      if (e.shiftKey && LABEL_BY_DIGIT_CODE[e.code]) {
        if (p.onLabel) {
          e.preventDefault();
          p.onLabel(LABEL_BY_DIGIT_CODE[e.code]);
        }
        return;
      }

      // Focus the grid search field via Ctrl/Cmd+F（issue #61 删除了右手 `/`）。
      //
      // 即使调用方没有接线 onFocusSearch，也必须在这里 return；否则 Ctrl+F
      // 会穿过第 6 步例外落进 `case 'f'`，误触「保留」。
      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        if (p.onFocusSearch) {
          e.preventDefault();
          p.onFocusSearch();
        }
        return;
      }

      // 6.6 Alt 组合键一律让路。第 6 步对 `e.key !== 'f'` 留了例外（为了放过
      //     Ctrl/Cmd+F），Alt+F 也会穿过；issue #45 新增 `f` = 保留后，必须在
      //     这里把 Alt+F 关掉，否则浏览器菜单键会误触保留。
      if (e.altKey) return;

      // 6.7 钉左 / 钉右基准：Q / Shift+Q（issue #61，替代右手 `[` / `]`）。
      //     用物理键位 `e.code` 判定；Shift+Q 的 `e.key` 仍是 `Q`，靠 shiftKey 分流。
      //     issue #95：两个方向都是**切换**语义，长按的系统重复会按重复率反复
      //     「钉 → 取消」，松手时机决定最终状态 —— 只认首次 keydown。
      //     PB-2：焦点在宫格内时让路 —— 宫格不展示对比结果，改基准看不见效果；
      //     不 preventDefault，事件留给宫格自己的键盘导航。
      //     翻页键 A / D 刻意不拦重复（连续翻页是正常用法），也不受宫格焦点影响。
      if (e.code === 'KeyQ') {
        if (e.repeat) return;
        if (isFocusInsideGrid()) return;
        if (e.shiftKey) {
          if (p.onPinRight) {
            e.preventDefault();
            p.onPinRight();
          }
        } else if (p.onPinLeft) {
          e.preventDefault();
          p.onPinLeft();
        }
        return;
      }

      // 6.7.5 切换配对照片图像源（JPG / RAW）：Shift+R。
      //       必须在 switch (e.key) 之前按 e.code === 'KeyR' + e.shiftKey 处理，
      //       确保裸 R 仍正常走清除星级/旗标，J 仍正常走溢出叠加层。
      if (e.code === 'KeyR' && e.shiftKey) {
        if (e.repeat) return;
        if (p.onTogglePairSource) {
          e.preventDefault();
          p.onTogglePairSource();
        }
        return;
      }

      // 6.8 F1 打开帮助；Lightroom 方案下额外支持 `?`（Shift+/）。
      if (e.key === 'F1' || (isLightroom && e.key === '?')) {
        if (p.onOpenShortcutHelp) {
          e.preventDefault();
          p.onOpenShortcutHelp();
        }
        return;
      }

      // 6.8.5 F2 打开原地批量重命名。
      if (e.key === 'F2' && !e.shiftKey) {
        if (p.onOpenBatchRename) {
          e.preventDefault();
          p.onOpenBatchRename();
        }
        return;
      }

      // 6.9 Lightroom 方案下 `/` 聚焦宫格搜索（位于通用守卫之后，不劫持输入框）。
      if (isLightroom && e.key === '/' && !e.shiftKey) {
        if (p.onFocusSearch) {
          e.preventDefault();
          p.onFocusSearch();
        }
        return;
      }

      switch (e.key) {
        // Navigation（默认仅 A / D；Lightroom 方案恢复 ArrowLeft / ArrowRight）
        case 'a':
        case 'A':
          e.preventDefault();
          p.onPrev();
          break;
        case 'd':
        case 'D':
          e.preventDefault();
          p.onNext();
          break;
        case 'ArrowLeft':
          if (isLightroom && !e.shiftKey && !e.defaultPrevented) {
            e.preventDefault();
            p.onPrev();
          }
          break;
        case 'ArrowRight':
          if (isLightroom && !e.shiftKey && !e.defaultPrevented) {
            e.preventDefault();
            p.onNext();
          }
          break;

        // Rating: 1 to 5
        case '1':
          e.preventDefault();
          p.onRate(1);
          break;
        case '2':
          e.preventDefault();
          p.onRate(2);
          break;
        case '3':
          e.preventDefault();
          p.onRate(3);
          break;
        case '4':
          e.preventDefault();
          p.onRate(4);
          break;
        case '5':
          e.preventDefault();
          p.onRate(5);
          break;
        // 清除评级与旗标：默认 R；Lightroom 方案额外支持 U / 0。
        case 'r':
        case 'R':
          e.preventDefault();
          // B2：优先走合并后的单次清除（一次写盘）；未接线时保留旧的双回调。
          if (p.onClear) p.onClear();
          else {
            p.onRate(0);
            p.onFlag('none');
          }
          break;
        case 'u':
        case 'U':
        case '0':
          if (isLightroom) {
            e.preventDefault();
            if (p.onClear) p.onClear();
            else {
              p.onRate(0);
              p.onFlag('none');
            }
          }
          break;

        // Pick / Reject（默认 F / X；Lightroom 方案额外支持 P）
        case 'f':
        case 'F':
          e.preventDefault();
          p.onFlag('pick');
          break;
        case 'p':
        case 'P':
          if (isLightroom) {
            e.preventDefault();
            p.onFlag('pick');
          }
          break;
        case 'x':
        case 'X':
          e.preventDefault();
          p.onFlag('reject');
          break;

        // Lightroom 方案下的色标键 6-9（红 / 黄 / 绿 / 蓝）；左手方案默认不响应。
        case '6':
        case '7':
        case '8':
        case '9':
          if (isLightroom && !e.shiftKey && p.onLabel) {
            e.preventDefault();
            p.onLabel(LIGHTROOM_LABEL_BY_KEY[e.key]);
          }
          break;

        // 1:1 细节开关 (Z) / 锁定缩放开关 (Shift+Z)。与 Ctrl+Z / Ctrl+Shift+Z 只差
        // Ctrl/Cmd 修饰键 —— 那两条已在更早的分支 return，这里只收无 Ctrl/Cmd/Alt 的 z。
        case 'z':
        case 'Z':
          if (e.shiftKey) {
            if (e.repeat) break;
            if (p.onToggleZoomLock) {
              e.preventDefault();
              p.onToggleZoomLock();
            }
          } else if (p.onToggleOneToOne) {
            e.preventDefault();
            p.onToggleOneToOne();
          }
          break;

        // Open in Photoshop / External app（issue #61：W 替代右手 O）
        case 'w':
        case 'W':
          e.preventDefault();
          p.onOpenExternal();
          break;

        // View mode toggles
        case 'c':
        case 'C':
          e.preventDefault();
          p.onToggleCompare();
          break;

        // Compare Swap (S)
        case 's':
        case 'S':
          if (p.onSwapCompare) {
            e.preventDefault();
            p.onSwapCompare();
          }
          break;

        // Pin Reference (B - Benchmark/Base)
        // issue #95：切换语义 + 长按重复 = 基准不确定，只认首次 keydown；
        // PB-2：焦点在宫格内时让路（不 preventDefault，事件留给宫格导航）。
        case 'b':
        case 'B':
          if (e.repeat) break;
          if (isFocusInsideGrid()) break;
          if (p.onTogglePinReference) {
            e.preventDefault();
            p.onTogglePinReference();
          }
          break;

        // 空格 = 把**当前照片**设为对比基准（已钉住则取消）。
        //
        // 曾复用 onPinRight，但无基准时 deriveCompareGroups 总让 right = compareIndex
        // 那张，于是单图视口下按空格会把**另一张**照片钉为基准，界面上完全看不出
        // 发生了什么 —— 与 ShortcutHelpModal 承诺的「空格 = 设为基准」矛盾。
        // `Shift+Q` 仍是"钉右窗格"（见上面的 KeyQ 分支），语义与空格不同。
        case ' ':
          if (isFocusInsideGrid()) break;
          if (p.onTogglePinCurrent) {
            e.preventDefault();
            // SH-03：无论焦点停在宫格、按钮还是链接，失败都不该是静默的。
            // #35：但 no-op（无 currentGroup）并非失败，而是「什么都没发生」，
            // 此时必须闭嘴 —— 否则用户会以为基准变了。
            const applied = p.onTogglePinCurrent();
            if (applied !== false) p.onNotify?.('已切换对比基准。');
          }
          break;

        // Metadata Editor（issue #61：G 替代右手 M）
        case 'g':
        case 'G':
          if (p.onOpenMetadataModal) {
            e.preventDefault();
            p.onOpenMetadataModal();
          }
          break;

        // Before / After Intra-Photo View Toggle（issue #61：只留左手 T，
        // 右手 Y 已删除）。
        case 't':
        case 'T':
          if (p.onToggleBeforeAfter) {
            e.preventDefault();
            p.onToggleBeforeAfter();
          }
          break;

        // Tonal Adjuster Panel Toggle (E)
        case 'e':
        case 'E':
          if (p.onToggleTonalPanel) {
            e.preventDefault();
            p.onToggleTonalPanel();
          }
          break;

        // Highlight & Shadow Clipping Overlay Toggle (J)
        case 'j':
        case 'J':
          if (e.repeat) break;
          if (p.onToggleClipping) {
            e.preventDefault();
            p.onToggleClipping();
          }
          break;

        // Loupe Info Overlay Cycle (I) & Right-Sidebar EXIF Inspector Toggle (Shift+I)
        case 'i':
        case 'I':
          if (e.repeat) break;
          if (e.shiftKey) {
            if (p.onToggleExifInspector) {
              e.preventDefault();
              p.onToggleExifInspector();
            }
          } else if (p.onCycleLoupeOverlay) {
            e.preventDefault();
            p.onCycleLoupeOverlay();
          }
          break;

        // Collapsible Library Filter Bar Toggle (\)
        case '\\':
          if (e.repeat || e.shiftKey) break;
          if (p.onToggleFilterBar) {
            e.preventDefault();
            p.onToggleFilterBar();
          }
          break;

        // Real-Time Focus Peaking Overlay Toggle (K)
        case 'k':
        case 'K':
          if (e.repeat) break;
          if (p.onToggleFocusPeaking) {
            e.preventDefault();
            p.onToggleFocusPeaking();
          }
          break;

        // Multi-Photo Survey View Toggle (N)
        case 'n':
        case 'N':
          if (e.repeat) break;
          if (p.onToggleSurvey) {
            e.preventDefault();
            p.onToggleSurvey();
          }
          break;

        default:
          break;
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const p = propsRef.current;
      const isLightroom = (p.shortcutPreset ?? 'left_hand') === 'lightroom_classic';
      const el = e.target as Element | null;

      // 按住 `V` 的复位必须早于 isDialogOpen 守卫（S-03）。按住期间若打开了
      // 任何弹窗，松键会被守卫整段吞掉 -> holdActiveRef 复位不了 -> 预览横幅常亮。
      // 松键复位是幂等的，故上提到守卫之前是安全的。
      //
      // issue #61：右手的 `\` 已删除；只有 holdActiveRef 为真时才复位，这样
      // `Ctrl+V` / 在文本框里键入 v 的松键不会误触；若按住期间弹窗抢走焦点，
      // 仍能正常结束（不依赖 keyup 目标）。
      if (e.key === 'v' || e.key === 'V' || (isLightroom && e.key === '\\')) {
        if (!holdActiveRef.current) return;
        e.preventDefault();
        holdActiveRef.current = false;
        p.onHoldOriginalEnd?.();
        return;
      }

      if (isDialogOpen()) return;
      if (isFormControlOrEditing(el)) return;
    };

    // 复位兜底：窗口失焦 / 页面隐藏时若 `V` 仍处于按住态，强制结束预览，
    // 避免「松手事件丢失」导致横幅常亮。仅在真正按住时才调用（防误复位）。
    const resetHold = () => {
      if (!holdActiveRef.current) return;
      holdActiveRef.current = false;
      propsRef.current.onHoldOriginalEnd?.();
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', resetHold);
    document.addEventListener('visibilitychange', resetHold);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', resetHold);
      document.removeEventListener('visibilitychange', resetHold);
    };
  }, []);
}
