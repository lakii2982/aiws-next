# Feature Specification: [功能名称]

**Feature Branch**: `[功能分支]`

**Created**: [DATE]

**Status**: Draft

**Issue**: [本仓库 Issue 链接]

**Input**: "$ARGUMENTS"

## User Scenarios & Testing *(mandatory)*

<!-- 先写用户在 DSH 中能拿到的结果和验收证据，再推导需求。按用户价值排列故事，每条都能独立验收。 -->

### User Story 1 - [用户可得结果] (Priority: P1)

[用户从哪个 DSH 入口开始，要完成什么，能拿到什么可用结果。]

**Why this priority**: [这个结果的用户价值]

**Independent Test**: [复现所需的桌面环境、起始状态及留证方式]

**Acceptance Scenarios**:

1. **Given** [起始状态]，**When** [用户操作]，**Then** [用户可看到、打开或核对的结果]。

### Edge Cases

- [相关业务反例及用户应看到的结果，引用受影响的 D 用例。没有现成用例时写明需补的验收。]

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: [由用户结果和验收推导出的可验证行为，引用 docs/sdd 中受影响的 R 条款和对应 D 用例。规格有变化时写清本次修改的约定。]

### Key Entities *(include if feature involves data)*

- [相关业务对象及用户能看到的关联或版本。]

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: [验收通过时能观察到的结果、必要的量化条件与证据。相关 P0-B 业务反例附结果链接和已测范围，另记本变更的验证状态。]

## Assumptions

- [依赖的 DSH 插件与宿主能力、适用版本或环境，以及文档或实测依据。尚待确认的能力写明验证条件及其对用户流程的影响。]
