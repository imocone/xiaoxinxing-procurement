# Client Engineering Rules (`client/`)

> Auto-loaded when working on frontend code. Keep **≤ 40 lines**.

## 固定 UI 配色与组件复用
- 遵循根目录 [DESIGN.md](../DESIGN.md)、[视觉与交互规范](../docs/UI-COLORS.md) 和 `src/index.css`，未经采购负责人明确要求不得换色或放宽检查。界面调整先核对真机效果，不得从其他版本整页覆盖。
- 清单、询价单、询价范围和报价单统一复用 `EquipmentTreeRow`、`EquipmentBranchList`、`EquipmentBranch`、`EquipmentSections`、`RequirementBlocks` 及唯一树线样式 `equipment-tree.css`，树几何与分组字典复用 `shared/equipment-tree.ts`，禁止其他 CSS 覆写树行 `row-gap`、`padding-block` 或 `td.eq-information` 锚点。长文复用 `OneLine`，报价状态与条款复用 `quote-presentation`。验收以 [DESIGN.md](../DESIGN.md)、[ui-colors.test.ts](../tests/domain/ui-colors.test.ts) 和 [ui-design-tokens.test.ts](../tests/domain/ui-design-tokens.test.ts) 为准。

## 1. Network & Caching Discipline
- Global React Query defaults (`client/src/app.tsx`) keep `staleTime: 45_000`, `refetchOnWindowFocus: false`, `mutations.retry: false`.
- **Lazy-load non-visible data**: Modals, history drawers (`comparison-scenarios`), all-company `suppliers`, and inactive tabs (`clarifications-all`) MUST stay disabled (`enabled: false`) until opened.
- **Use BFF endpoints**: Never bypass React Query cache to fire cascading multi-endpoint waterfalls on a button click (e.g., use `getInvitationWorkspace`, `getPackageCompareTargets`).
- **Targeted invalidations**: Mutations must invalidate only affected query keys; never blindly blast unrelated queries.
- **Debounce live recalculations**: Numeric filter/exchange-rate inputs that trigger server evaluation must debounce (≥ 300 ms).

## 2. Render & State Safety
- **Never render closed heavy modals**: Always guard large tables/matrices inside `<Dialog>` with `{open ? renderHeavyContent() : null}`.
- **Never show empty state while loading**: Distinguish `isLoading` (Skeleton), `isError` (retry button), and real empty data.
- **No stale-view freeze/export**: Disable `冻结归档` and `导出 Excel` while `isFetching` is true so archived/exported output always matches the screen.

## 3. Lossless Editing & Draft Safety
- **Preserve unsaved work across navigation**: Long workbench editors (`QuoteSheetWorkspace`) must preserve unsaved drafts per ``quote:${viewer}:${projectId}:${invitation.id}:${editProposalId ?? 'new'}`` when switching suppliers/proposals and clear cache only on save/publish/cancel.
- **Pin edit-start `lockVersion`**: Capture `expectedLockVersion` when entering edit mode; never pull `lockVersion` from a newer background refetch on submit.
- **Lossless form round-trips**: Preserve untouched structured fields (`specs`, `sourceNote`, `documentLinks`, `originalItemLinks`, `commercialConditions`, `included_in_line` / `info_breakdown`).
- **Validate money before submit**: Block invalid numeric strings before calling API; convert with `decimalInputToMinorString` (`client/src/utils/format.ts`, delegating to `decimalToMinorString` in `shared/money.ts`).
