# Spawning sub-agents and review cycles

## Intent

A parent session delegates work by mounting a child context, and the opt-in review workflow runs coder and reviewer children in rounds. This page shows the two entry points. The isolation and trust rules are in [Spawning sub-agents and running review cycles](../design/spawning-subagents-and-running-review-cycles.md).

## Spawning a child session (`spawnSubagent`)

```ts
const res = await spawnSubagent(
  parentCtx,
  { sessionId: parentId, rootSessionId: rootId, depth: 0 },
  frozenParentConfig,
  { mode: 'readonly', role: 'reviewer', task: 'Audit auth changes' },
  rootPolicy.createRootBreakerBridge(),
  activeChildren,
  { kreeyaHome, repoRoot, runner },
)
```

## Invoking the opt-in workflow (`ReviewWorkflowService`)

Register `new ReviewWorkflowService(rootCtx, defaultRunners)` on the daemon root context and call `session.runReviewCycle(spec)` (or send `{ op: 'run_cycle', ... }` over `kreeyad.sock`).
