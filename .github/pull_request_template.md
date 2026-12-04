<!-- PR 正文模板：管线七段固定（PIPE-PR-002）+ 本仓库既有 `基线验证` / `门禁改动` 两段。 -->
## 问题
- 对应 issue 号与一句话现象（PIPE-ISSUE-002）。
- 复述根因，带 `文件:行号`。

## 改动
- 为何不可拆：<仅当改动超过 10 文件或 500 行时填写；未触发则删除本行，PIPE-PR-003>
- 改了什么、涉及哪些文件；新门禁注明登记进 `scripts/gates.json` 的哪个档位。

## 测试
- 本机原始输出（`node scripts/run-gates.mjs ci` 的逐条结果与 PASS 行）+ CI 证据（`gh pr checks` 原文或 `actions/runs/` 链接），两者缺一不可（PIPE-PR-004、PIPE-PR-006）。
- 门禁原始输出只贴结论不算（见 `doc/PR_GUIDE.md`「正文分段」）。

## 证据
- 行为类改动：真机/现场证据（截图、日志、实测表或 evidence 目录）；无实测写明为何不可测（PIPE-IMPL-003、PIPE-EVID-009）。
- 非行为类：写明「无运行时行为」，由 Reviewer 在 PR 中书面判定。

## 基线验证
- 修「门禁误报 / 测试自身缺陷」时必填：未打补丁 base 必须红且签名与 issue 症状一致，打补丁后转绿；两段输出都贴（`doc/PR_GUIDE.md`「基线验证是硬要求」）。未触发写「未触发」。

## 门禁改动
- 仅当 diff 触及门禁链时必填：逐个文件写清改前/改后、为什么必须改、三种组合的红绿证据；**独立复核**结论放本段最末（`scripts/check-gate-change-review.mjs`）。未触发可删本段。

## 影响面
- 行为变化、兼容性、明确不动的部分；涉及隐私字段须声明已脱敏（PIPE-IMPL-007）。

## 回滚
- 回滚方式（revert commit / 开关关闭 / 配置回退），回滚后默认行为回到基线且不牵连其它改动（PIPE-PR-001）。

## 验收对照
- 逐条对照 issue 四要素与 DoR 判据（PIPE-ISSUE-010）；未完成项显式列出并转新 issue。

---

Refs #<issue>
<!-- 行为类 PR 用 Refs #<issue>；只有纯文档/纯重构且已由 Reviewer 书面判定无行为变更，才用 Closes #<issue>（PIPE-PR-005）。 -->
