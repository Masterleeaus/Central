/** Feature flags declared for this deployment (docs/CONFIG.md section 2). A key that is not listed here is
 * refused with 404 undeclared_flag. Adding a flag is a code change that names its owner, type, allowed values
 * and default, reviewed with the owning product team.
 *
 * Declared flags:
 * - central.smart_task_orchestration (issue #159): boolean, default false. Gates smart-task-orchestration.mjs.
 *   Off means every orchestrator command is refused with feature_disabled. No route is mounted for it yet. */
export const FLAG_DECLARATIONS = Object.freeze([
  Object.freeze({
    product: 'central',
    key: 'smart_task_orchestration',
    owner: 'central-team',
    spec: Object.freeze({ type: 'boolean' }),
    default: false,
  }),
]);
